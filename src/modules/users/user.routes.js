// src/modules/users/user.routes.js
const express = require('express');
const router = express.Router();
const { allowsMention } = require('./mentionPolicy');
const crypto = require('crypto');
const prisma = require('../../config/prisma');
const { authRequired, optionalAuth } = require('../../middleware/auth');
const { canViewProfile } = require('../../lib/profilePrivacy');
const { isUniqueViolation } = require('../../lib/prismaErrors');
const { sensitiveLimiter, wsTicketLimiter, postWriteLimiter } = require('../../middleware/rateLimit');
const { hashDoc, docHashLookupCandidates, normalizeDocNumber, validateDocNumber } = require('../../lib/docHash');
const { validateUpload } = require('../../lib/fileType');
const { describeProviderError } = require('../../lib/providerLog');
const { redisFailFast, withTimeout } = require('../../lib/redis');
const { parsePagination } = require('../../lib/pagination');
const { canRequestKycAppeal } = require('../../lib/kycAppealLifecycle');
const { boundedText, matchesIfPresent, oneOf, LIMITS } = require('../../lib/validators');

const axios = require('axios');
const multer = require('multer');
const FormData = require('form-data');
const log = require('../../lib/logger');
const { hasBlockBetween } = require('../../lib/blocks');
const { safeUserView } = require('../../lib/userView');
const { getSetting, getCashfreeConfig } = require('../../lib/platformConfig');
const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } }); // in-memory upload, 10MB max (README §6)

// ---------- Cashfree config ----------

const CF_API_VERSION = process.env.CASHFREE_API_VERSION || '2024-12-01';

// Provider timeout (finding 2C): never leave a KYC request hanging
// indefinitely. Exactly ONE attempt per submission — no automatic retries,
// so a transient failure can never double-submit a document to the provider
// (idempotency would otherwise depend solely on verification_id reuse).
const CF_TIMEOUT_MS = (() => {
  const n = Number.parseInt(process.env.CASHFREE_TIMEOUT_MS, 10);
  return Number.isFinite(n) && n > 0 ? n : 15000;
})();

// ---------- Helpers ----------
// Document hashing lives in src/lib/docHash.js (keyed HMAC-SHA256).

function normalizeUsername(username) {
  return username.trim().toLowerCase();
}

// Username validation
function isValidUsername(username) {
  return /^[a-z0-9_]{3,20}$/.test(username);
}

// Name helpers for KYC

function normalizeName(name = '') {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' '); // collapse multiple spaces
}

function namesRoughlyMatch(userName, docName) {
  if (!userName || !docName) return false;
  const n1 = normalizeName(userName);
  const n2 = normalizeName(docName);
  return n1 === n2;
}

function last4(str = '') {
  const digits = (str.match(/\d/g) || []).join('');
  if (digits.length < 4) return null;
  return digits.slice(-4);
}

// ---------- Extra KYC helpers (for new flow) ----------

function safeDate(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  return isNaN(d.getTime()) ? null : d;
}

function makeMaskedDoc(docType, numberOnDoc) {
  if (!numberOnDoc) return null;
  const n = String(numberOnDoc).trim();

  if (!n) return null;

  if (docType === 'aadhaar') {
    // XXXX XXXX 9012 style
    const last4 = n.slice(-4);
    return `XXXX XXXX ${last4}`;
  }

  // For PAN / DL / VOTER / PASSPORT: mask all but last 4
  if (n.length <= 4) return `XXXX${n}`;
  const visible = n.slice(-4);
  const masked = 'X'.repeat(n.length - 4);
  return `${masked}${visible}`;
}

function makeAddressSummary(docType, docFields, qr, verificationDetails) {
  // Aadhaar: use split_address if present
  if (docType === 'aadhaar') {
    const split = qr.split_address || {};
    const city = split.vtc || split.dist || null;
    const state = split.state || null;
    const pin = split.pincode || null;
    if (city || state || pin) {
      return [city, state, pin].filter(Boolean).join(', ');
    }
    return docFields.address || qr.address || null;
  }

  // DL: use verification_details.address or address_list[0]
  if (docType === 'dl') {
    const details = verificationDetails.details_of_driving_licence || {};
    const addrList = details.address_list || [];
    if (Array.isArray(addrList) && addrList.length > 0 && addrList[0].complete_address) {
      return addrList[0].complete_address;
    }
    if (details.address) return details.address;
    return docFields.address || null;
  }

  // Voter ID: address is usually on back
  if (docType === 'voter') {
    return docFields.address || null;
  }

  // Passport: we only have front here; fall back to city + nationality
  if (docType === 'passport') {
    const city = docFields.birth_city || docFields.issue_city || null;
    const country = docFields.nationality || null;
    if (city || country) {
      return [city, country].filter(Boolean).join(', ');
    }
    return null;
  }

  // PAN usually has no address
  return null;
}

function makeDob(docType, docFields, qr, verificationDetails) {
  // Aadhaar
  if (docType === 'aadhaar') {
    const dobStr = qr.dob || docFields.dob || null;
    return safeDate(dobStr);
  }

  // PAN
  if (docType === 'pan') {
    const dobStr = docFields.dob || verificationDetails.dob || null;
    return safeDate(dobStr);
  }

  // DL
  if (docType === 'dl') {
    const dobStr = docFields.date_of_birth || verificationDetails.dob || null;
    return safeDate(dobStr);
  }

  // Voter
  if (docType === 'voter') {
    const dobStr = docFields.dob || null;
    return safeDate(dobStr);
  }

  // Passport
  if (docType === 'passport') {
    const dobStr = docFields.dob || null;
    return safeDate(dobStr);
  }

  return null;
}

function makeDocMeta(docType, docFields, qr, verificationDetails) {
  const meta = {};

  if (docType === 'aadhaar') {
    meta.qrStatus = qr.status || null;
    meta.emailLinked = qr.email_linked ?? null;
    meta.mobileLinked = qr.mobile_linked ?? null;
  }

  if (docType === 'pan') {
    meta.panStatus = verificationDetails.pan_status || null;
    meta.aadhaarSeedingStatus = verificationDetails.aadhaar_seeding_status || null;
    meta.aadhaarSeedingStatusDesc =
      verificationDetails.aadhaar_seeding_status_desc || null;
  }

  if (docType === 'dl') {
    meta.issuingAuthority = docFields.issuing_authority || null;
    meta.licenseIssueDate = docFields.license_issue_date || null;
    meta.licenseExpiryDate = docFields.license_expiry_date || null;
    meta.dlValidity = verificationDetails.dl_validity || null;
    meta.badgeDetails = verificationDetails.badge_details || null;
  }

  if (docType === 'passport') {
    meta.nationality = docFields.nationality || null;
    meta.expiryDate = docFields.expiry_date || null;
    meta.issueCity = docFields.issue_city || null;
    meta.issueDate = docFields.issue_date || null;
  }

  // Voter: we could add extra if needed later
  return meta;
}

// ---------- Current user profile ----------

// GET /users/me
router.get('/me', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        // Explicit allowlist (privacy finding 2A): the full UserKyc row used
        // to be returned here, leaking docHash, providerVerificationId,
        // docMeta and reviewer diagnostics. Mirror the sanitized
        // GET /users/kyc field set instead — nothing the client does not
        // legitimately need is selected.
        kyc: {
          select: {
            id: true,
            userId: true,
            docType: true,
            fullName: true,
            nameOnDoc: true,
            dob: true,
            addressSummary: true,
            maskedDocNumber: true,
            aadhaarLast4: true,
            method: true,
            provider: true,
            status: true,
            rejectionReason: true,
            verifiedAt: true,
            createdAt: true,
          },
        },
        _count: {
          select: {
            posts: true,
            comments: true,
            votes: true,
            followers: true,
            following: true
          }
        }
      }
    });

    if (!user) return res.status(404).json({ error: 'User not found' });

    res.json(safeUserView(user));
  } catch (err) {
    log.error({ mod: 'user' }, 'Error fetching current user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /users/me  → update profile
// { displayName?, username?, bio?, avatarPath?, profileVisibility?, defaultAnonymous? }
router.patch('/me', authRequired, async (req, res) => {
  const userId = req.user.id;
  const {
    displayName,
    username,
    bio,
    avatarPath,
    profileVisibility,
    mentionPolicy,
    defaultAnonymous
  } = req.body;

  const data = {};

  if (displayName !== undefined) {
    if (displayName && displayName.trim().length < 3) {
      return res.status(400).json({ error: 'displayName too short' });
    }
    data.displayName = displayName;
  }

  if (username !== undefined) {
    if (!isValidUsername(username)) {
      return res.status(400).json({
        error:
          'Invalid username. Use 3–20 chars: lowercase letters, numbers, underscore.'
      });
    }
    const normalized = normalizeUsername(username);
    // check uniqueness
    const existing = await prisma.user.findUnique({
      where: { username: normalized }
    });
    if (existing && existing.id !== userId) {
      return res.status(409).json({ error: 'Username already taken' });
    }
    data.username = normalized;
  }

  if (bio !== undefined) {
    data.bio = bio;
  }

  if (avatarPath !== undefined) {
    // Avatars are public profile data: only a generated upload path whose
    // Upload row is PUBLIC may be stored (null clears the avatar). Anything
    // else — absolute URLs, traversal, private files — is refused (README §7.3.3).
    if (avatarPath !== null && avatarPath !== '') {
      if (!/^\/files\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(avatarPath)) {
        return res
          .status(400)
          .json({ error: 'avatarPath must be a /files/<name> upload path' });
      }
      const avatarUpload = await prisma.upload.findUnique({
        where: { storageName: avatarPath.slice(7) }
      });
      if (!avatarUpload || avatarUpload.visibility !== 'public') {
        return res.status(400).json({
          error: 'avatarPath must reference a PUBLIC upload (POST /storage/upload?visibility=public)'
        });
      }
    }
    data.avatarPath = avatarPath;
  }

  if (profileVisibility !== undefined) {
    if (!['public', 'private'].includes(profileVisibility)) {
      return res.status(400).json({ error: 'Invalid profileVisibility' });
    }
    data.profileVisibility = profileVisibility;
  }

  if (mentionPolicy !== undefined) {
    if (!["everyone", "following", "nobody"].includes(mentionPolicy)) {
      return res.status(400).json({ error: 'Invalid mentionPolicy' });
    }
    data.mentionPolicy = mentionPolicy;
  }

  if (defaultAnonymous !== undefined) {
    data.defaultAnonymous = !!defaultAnonymous;
  }

  try {
    const updated = await prisma.user.update({
      where: { id: userId },
      data
    });

    res.json(safeUserView(updated));
  } catch (err) {
    // Two concurrent PATCHes can both pass the uniqueness pre-check; the
    // loser hits the @unique index (P2002). That is a 409 conflict, never a
    // 500 (Phase 2 finding DB-07).
    if (isUniqueViolation(err)) {
      return res.status(409).json({ error: 'Username already taken' });
    }
    log.error({ mod: 'user', reqId: req.id }, 'Error updating user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/mention-suggestions?q=username — privacy-aware @mention lookup.
router.get('/mention-suggestions', authRequired, async (req, res) => {
  const q = String(req.query.q || '').replace(/^@/, '').trim().toLowerCase();
  if (q.length < 1 || q.length > 20 || !/^[a-z0-9_]+$/.test(q)) return res.json([]);
  try {
    const users = await prisma.user.findMany({
      where: {
        username: { contains: q, mode: 'insensitive' },
        status: 'active',
        NOT: { id: req.user.id },
        OR: [
          { mentionPolicy: 'everyone' },
          { mentionPolicy: 'following', followers: { some: { followerId: req.user.id } } },
        ],
      },
      select: { id: true, username: true, displayName: true, avatarPath: true, mentionPolicy: true, followers: { where: { followerId: req.user.id }, select: { id: true } } },
      orderBy: { username: 'asc' }, take: 10,
    });
    const visibleUsers = users
      .filter(user => allowsMention(user.mentionPolicy, user.followers?.length > 0))
      .map(({ id, username, displayName, avatarPath }) => ({ id, username, displayName, avatarPath }));
    res.json(visibleUsers);
  } catch (err) {
    log.error({ mod: 'user', reqId: req.id }, 'Mention suggestions failed:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /users/ws-ticket — short-lived, single-use WebSocket ticket.
// Finding 3B: JWTs must never travel in query strings (URLs are recorded in
// reverse-proxy and monitoring logs). The client exchanges its normal
// Authorization-header JWT for a ticket that:
//   - expires after WS_TICKET_TTL_SEC (Redis TTL),
//   - is single-use (ws-server.js redeems it with an atomic GET+DEL),
//   - is bound to this user (the stored value IS the user id),
//   - is never logged.
// ws-server.js accepts ONLY tickets — there is deliberately no `?token=`
// JWT fallback. CLIENT CHANGE: call this endpoint before connecting.
const WS_TICKET_TTL_SEC = 30;
router.post('/ws-ticket', wsTicketLimiter, authRequired, async (req, res) => {
  const userId = req.user.id;
  // 24 random bytes → 32-char base64url string (unguessable, URL-safe)
  const ticket = crypto.randomBytes(24).toString('base64url');
  try {
    // Fail-fast client + hard time bound: without Redis the WS server cannot
    // verify tickets anyway, so a slow/dead Redis must surface as 503 here
    // instead of hanging the request.
    await withTimeout(
      redisFailFast.set(`ws-ticket:${ticket}`, userId, 'EX', WS_TICKET_TTL_SEC),
      1000,
      'ws-ticket-issue'
    );
  } catch (err) {
    // Fail CLOSED — without Redis the WS server cannot verify tickets anyway.
    log.error({ mod: 'user' }, 'ws-ticket issue failed:', err && err.name, err && err.code);
    return res.status(503).json({ error: 'Service temporarily unavailable' });
  }
  // The ticket value itself is never written to any log.
  res.json({ ticket, expiresIn: WS_TICKET_TTL_SEC });
});

// GET /users/check-username?username=...
router.get('/check-username', optionalAuth, async (req, res) => {
  const { username } = req.query;
  if (!username) {
    return res.status(400).json({ error: 'username query param required' });
  }
  if (!isValidUsername(username)) {
    return res.status(400).json({
      error:
        'Invalid username. Use 3–20 chars: lowercase letters, numbers, underscore.'
    });
  }
  const normalized = normalizeUsername(username);
  const existing = await prisma.user.findUnique({
    where: { username: normalized },
    select: { id: true },
  });
  res.json({
    username: normalized,
    available: !existing || (req.user && existing.id === req.user.id),
  });
});

// ---------- KYC (Smart OCR via Cashfree) ----------

const DOC_TYPE_MAP = {
  aadhaar: {
    cfType: 'AADHAAR',
    doVerification: 'false',
    expectQr: true,
  },
  pan: {
    cfType: 'PAN',
    doVerification: 'true',
    expectQr: false,
  },
  dl: {
    cfType: 'DRIVING_LICENCE',
    doVerification: 'true',
    expectQr: false,
  },
  voter: {
    cfType: 'VOTER_ID',
    doVerification: 'false',
    expectQr: false,
  },
  passport: {
    cfType: 'PASSPORT',
    doVerification: 'false',
    expectQr: false,
  },
};

router.post(
  '/kyc',
  authRequired,
  sensitiveLimiter,
  upload.single('file'),
  async (req, res) => {
    const userId = req.user.id;
    const { docType, docNumber, fullName } = req.body;
    const file = req.file;

    let kycEnabled;
    try {
      kycEnabled = await getSetting('kyc_enabled', true);
    } catch (err) {
      log.error({ mod: 'user', reqId: req.id }, 'Could not read KYC platform setting');
      return res.status(503).json({ error: 'KYC availability could not be determined' });
    }
    if (kycEnabled !== true) {
      return res.status(503).json({ error: 'KYC submissions are temporarily disabled' });
    }

    let pendingAppeal;
    try {
      pendingAppeal = await prisma.kycAppeal.findFirst({
        where: { userId, status: 'pending' },
        select: { id: true },
      });
    } catch (err) {
      log.error({ mod: 'user', reqId: req.id }, 'Error checking pending KYC appeal:', err);
      return res.status(500).json({ error: 'Server error' });
    }
    if (pendingAppeal) {
      return res.status(409).json({ error: 'A KYC appeal is already pending review' });
    }

    if (!docType || !docNumber || !fullName || !file) {
      return res.status(400).json({
        error: 'docType, docNumber, fullName and file are required',
      });
    }

    const cfg = DOC_TYPE_MAP[docType];
    if (!cfg) {
      return res.status(400).json({
        error: 'Unsupported docType. Use aadhaar | pan | dl | voter | passport',
      });
    }

    // Validate + normalize the document identifier once, per document type,
    // BEFORE hashing, duplicate lookup or any provider call: empty /
    // whitespace-only input and malformed Aadhaar numbers are rejected with
    // 400 here (see lib/docHash.validateDocNumber). The error text never
    // echoes the submitted number.
    const check = validateDocNumber(docType, docNumber);
    if (!check.ok) {
      return res.status(400).json({ error: check.error });
    }
    const normalizedDocNumber = check.normalized;

    // Content validation: declared MIME + extension + actual bytes (magic
    // numbers) must agree — the client-provided mimetype alone is never
    // trusted. KYC documents are images or PDFs (README §7.x).
    const fileCheck = validateUpload({
      mimetype: file.mimetype,
      originalname: file.originalname,
      buffer: file.buffer,
    });
    if (!fileCheck.ok) {
      return res.status(415).json({
        error: 'Unsupported file type',
        reason: fileCheck.reason,
      });
    }

    let cashfree;
    try {
      cashfree = await getCashfreeConfig();
    } catch (err) {
      log.error({ mod: 'user', reqId: req.id }, 'Could not load Cashfree configuration');
      return res.status(503).json({ error: 'KYC provider configuration is unavailable' });
    }
    if (!cashfree.enabled || !cashfree.clientId || !cashfree.clientSecret) {
      log.warn({ mod: 'user' }, 'Cashfree is disabled or not configured');
      return res.status(503).json({ error: 'KYC provider is currently unavailable' });
    }

    const verificationId = `kyc_${userId}_${Date.now()}`.slice(0, 50); // Smart OCR limit 50 chars

    try {
      // 1) Build form-data for Cashfree Smart OCR
      const formData = new FormData();
      formData.append('verification_id', verificationId);
      formData.append('document_type', cfg.cfType);
      formData.append('do_verification', cfg.doVerification);

      formData.append('file', file.buffer, {
        filename: file.originalname || 'document.jpg',
        contentType: file.mimetype || 'image/jpeg',
      });

      const headers = {
        ...formData.getHeaders(),
        'x-client-id': cashfree.clientId,
        'x-client-secret': cashfree.clientSecret,
        'x-api-version': CF_API_VERSION,
      };

      // 2) Call Cashfree Smart OCR API — one attempt, bounded timeout
      const cfResp = await axios.post(
        `${cashfree.baseUrl}/verification/bharat-ocr`,
        formData,
        { headers, timeout: CF_TIMEOUT_MS }
      );
      // Cost is an admin-configured estimate, not a Cashfree invoice. Store
      // one event per successful provider response; never store document data.
      try {
        const estimatedCostPaise = await getSetting('cashfree_cost_paise', 0);
        await prisma.providerUsageEvent.create({
          data: {
            provider: 'cashfree',
            operation: 'kyc_ocr',
            status: 'success',
            costPaise: Number.isInteger(estimatedCostPaise) ? estimatedCostPaise : 0,
          },
        });
      } catch (usageErr) {
        log.warn({ mod: 'user', reqId: req.id }, 'Could not record Cashfree usage event');
      }

      const data = cfResp.data || {};
      const qr = data.qr_details || {};
      const docFields = data.document_fields || {};
      const quality = data.quality_checks || {};
      const fraud = data.fraud_checks || {};
      const verificationDetails = data.verification_details || {};

      // -------- Extract name & doc number based on docType --------
      let nameOnDoc = null;
      let numberOnDoc = null;
      let aadhaarLast4 = null;

      switch (docType) {
        case 'aadhaar':
          nameOnDoc = qr.name || docFields.name || null;
          aadhaarLast4 =
            qr.aadhaar_last_four_digit ||
            (docFields.uid ? String(docFields.uid).slice(-4) : null);
          numberOnDoc = docFields.uid || null;
          break;

        case 'pan':
          nameOnDoc =
            docFields.name || verificationDetails.name || null;
          numberOnDoc =
            docFields.pan || verificationDetails.pan || null;
          break;

        case 'dl':
          nameOnDoc =
            docFields.full_name ||
            (verificationDetails.details_of_driving_licence
              ? verificationDetails.details_of_driving_licence.name
              : null) ||
            null;
          numberOnDoc =
            docFields.license_number || verificationDetails.dl_number || null;
          break;

        case 'voter':
          nameOnDoc = docFields.name || null;
          numberOnDoc = docFields.epic_number || null;
          break;

        case 'passport': {
          const given = docFields.given_name || '';
          const surname = docFields.surname || '';
          const combined = `${given} ${surname}`.trim();
          nameOnDoc = combined || null;
          numberOnDoc =
            docFields.passport_number ||
            docFields.passport_num ||
            null;
          break;
        }

        default:
          break;
      }

      // 3) Fraud / quality checks (common)
      let status = 'verified';
      let rejectionReason = null;

      if (
        fraud.is_forged === true ||
        fraud.is_screenshot === true ||
        fraud.is_photo_of_screen === true ||
        fraud.is_photo_imposed === true ||
        fraud.is_overwritten === true
      ) {
        status = 'rejected';
        rejectionReason = 'fraud_suspected';
      } else if (
        quality.blur === true ||
        quality.glare === true ||
        quality.partially_present === true ||
        quality.obscured === true
      ) {
        status = 'rejected';
        rejectionReason = 'poor_image_quality';
      }

      // Aadhaar-only: QR status check
      if (status === 'verified' && cfg.expectQr) {
        if (!qr.status || ['NOT_PRESENT', 'UNPROCESSABLE'].includes(qr.status)) {
          status = 'rejected';
          rejectionReason = 'qr_invalid_or_missing';
        }
      }

      // FAIL CLOSED: required OCR fields must be present before any match
      // check can pass. Previously a missing document number simply skipped
      // the number-match branch (empty values were tolerated) and the KYC
      // stayed "verified" with no name/number extracted at all.
      if (status === 'verified') {
        const nameMissing = !nameOnDoc || !String(nameOnDoc).trim();
        const numberMissing =
          docType === 'aadhaar'
            ? !aadhaarLast4 || !String(aadhaarLast4).trim()
            : !numberOnDoc || !String(numberOnDoc).trim();

        if (nameMissing || numberMissing) {
          status = 'rejected';
          rejectionReason = 'missing_ocr_fields';
        }
      }

      // 4) Name & doc number match checks (only if still "verified")
      if (status === 'verified') {
        // Name match
        if (!nameOnDoc || !namesRoughlyMatch(fullName, nameOnDoc)) {
          status = 'rejected';
          rejectionReason = 'name_mismatch';
        }
      }

      if (status === 'verified') {
        // Doc number match
        if (docType === 'aadhaar') {
          // The last-four comparison MUST be performable and valid before an
          // Aadhaar KYC can stay "verified": the OCR value has to be exactly
          // 4 digits and the supplied (normalized) number has to yield a last
          // four. If either side is unusable the comparison cannot be done —
          // fail closed, never verify.
          const userLast4 = last4(normalizedDocNumber);
          const ocrLast4 =
            aadhaarLast4 && /^\d{4}$/.test(String(aadhaarLast4))
              ? String(aadhaarLast4)
              : null;

          if (!ocrLast4 || !userLast4) {
            status = 'rejected';
            rejectionReason = 'missing_ocr_fields';
          } else if (userLast4 !== ocrLast4) {
            status = 'rejected';
            rejectionReason = 'aadhaar_number_mismatch';
          }
        } else {
          // Same per-type normalization as hashing/duplicate lookup, so
          // " abcde 1234f " typed by the user matches OCR "ABCDE1234F".
          const userDocNorm = normalizeDocNumber(docType, docNumber);
          const docNorm = normalizeDocNumber(docType, numberOnDoc);
          if (userDocNorm && docNorm && userDocNorm !== docNorm) {
            status = 'rejected';
            rejectionReason = 'document_number_mismatch';
          }
        }
      }

      // Hash of the NORMALIZED identifier (see lib/docHash) — case and
      // formatting variations of the same document hash identically.
      const docHash = hashDoc(docType, docNumber);
      const now = new Date();

      // Duplicate protection across accounts: current HMAC (+ previous key
      // during rotation) AND every legacy unsalted SHA-256 form a historical
      // submission could have produced, excluding this user's own row so
      // resubmission still works.
      const existingDoc = await prisma.userKyc.findFirst({
        where: {
          docType,
          docHash: { in: docHashLookupCandidates(docType, docNumber) },
          NOT: { userId },
        },
        select: { id: true },
      });
      if (existingDoc) {
        return res.status(409).json({
          error: 'This document is already linked to another account',
        });
      }

      // NEW: derived fields for long-term identity
      const dob = makeDob(docType, docFields, qr, verificationDetails);
      const addressSummary = makeAddressSummary(
        docType,
        docFields,
        qr,
        verificationDetails
      );
      const maskedDocNumber = makeMaskedDoc(docType, numberOnDoc);
      const docMeta = makeDocMeta(docType, docFields, qr, verificationDetails);

      // 5) Upsert into DB
      const kyc = await prisma.userKyc.upsert({
        where: { userId },
        update: {
          docType,
          docHash,
          fullName,
          status,
          rejectionReason,
          verifiedAt: status === 'verified' ? now : null,
          reviewedById: null,
          reviewedAt: null,
          method: 'smart_ocr',
          provider: 'cashfree',
          providerVerificationId: verificationId,
          aadhaarLast4: docType === 'aadhaar' ? aadhaarLast4 : null,
          nameOnDoc,
          dob,
          addressSummary,
          maskedDocNumber,
          docMeta,
        },
        create: {
          userId,
          docType,
          docHash,
          fullName,
          status,
          rejectionReason,
          verifiedAt: status === 'verified' ? now : null,
          method: 'smart_ocr',
          provider: 'cashfree',
          providerVerificationId: verificationId,
          aadhaarLast4: docType === 'aadhaar' ? aadhaarLast4 : null,
          nameOnDoc,
          dob,
          addressSummary,
          maskedDocNumber,
          docMeta,
        },
      });

      // 6) Return a sanitized response
      res.json({
        success: true,
        kycId: kyc.id,
        status: kyc.status,
        rejectionReason: kyc.rejectionReason,
        docType: kyc.docType,
        fullName: kyc.fullName,
        method: kyc.method,
        provider: kyc.provider,
        verifiedAt: kyc.verifiedAt,
        aadhaarLast4: kyc.aadhaarLast4,
        nameOnDoc: kyc.nameOnDoc,
        dob: kyc.dob,
        addressSummary: kyc.addressSummary,
        maskedDocNumber: kyc.maskedDocNumber,
      });
    } catch (err) {
      if (err && err.code === 'P2002') {
        // Unique constraint (docType, docHash) lost a race — the same
        // document was submitted by another account concurrently.
        return res.status(409).json({
          error: 'This document is already linked to another account',
        });
      }
      // Sanitized provider logging (finding 2B): HTTP status, safe error code
      // and our own correlation id ONLY — never the response body (it echoes
      // OCR'd Aadhaar/PAN fields), never headers (x-client-id/secret), never
      // raw error objects. Timeouts get a distinct `kind` in the log (2C).
      // The client response stays generic below.
      log.error({ mod: 'user' }, '[kyc] provider request failed', describeProviderError(err, {
        verificationId,
        timeoutMs: CF_TIMEOUT_MS,
      }));
      return res.status(502).json({ error: 'KYC provider error' });
    }
  }
);

// GET /users/kyc
router.get('/kyc', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const kyc = await prisma.userKyc.findUnique({
      where: { userId },
      select: {
        id: true, status: true, docType: true, fullName: true,
        method: true, provider: true, verifiedAt: true, rejectionReason: true,
        aadhaarLast4: true, nameOnDoc: true, dob: true, addressSummary: true,
        maskedDocNumber: true, createdAt: true,
        appeals: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true, status: true, reason: true, reviewNote: true,
            reviewedAt: true, createdAt: true,
          },
        },
      },
    });

    if (!kyc) {
      return res.status(404).json({ error: 'No KYC found' });
    }

    // Don’t leak docHash
    res.json({
      kycId: kyc.id,
      status: kyc.status,
      docType: kyc.docType,
      fullName: kyc.fullName,
      method: kyc.method,
      provider: kyc.provider,
      verifiedAt: kyc.verifiedAt,
      rejectionReason: kyc.rejectionReason,
      aadhaarLast4: kyc.aadhaarLast4,
      nameOnDoc: kyc.nameOnDoc,
      dob: kyc.dob,
      addressSummary: kyc.addressSummary,
      maskedDocNumber: kyc.maskedDocNumber,
      createdAt: kyc.createdAt,
      appeal: kyc.appeals[0] || null,
    });
  } catch (err) {
    log.error({ mod: 'user' }, 'Error fetching KYC:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- E2EE Public Keys ----------

// POST /users/kyc/appeal { reason }
router.post('/kyc/appeal', authRequired, postWriteLimiter, async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length < 10 || reason.length > 1000) {
    return res.status(400).json({ error: 'reason must be between 10 and 1000 characters' });
  }

  try {
    const kyc = await prisma.userKyc.findUnique({
      where: { userId: req.user.id },
      select: { id: true, status: true },
    });
    if (!kyc) return res.status(404).json({ error: 'No KYC found' });

    const pending = await prisma.kycAppeal.findFirst({
      where: { userId: req.user.id, status: 'pending' },
      select: { id: true },
    });
    if (!canRequestKycAppeal(kyc.status, Boolean(pending))) {
      return res.status(409).json({ error: 'A KYC appeal is only available for rejected KYC with no pending appeal' });
    }

    const appeal = await prisma.kycAppeal.create({
      data: { kycId: kyc.id, userId: req.user.id, pendingKey: kyc.id, reason },
      select: { id: true, status: true, createdAt: true },
    });
    return res.status(201).json({ success: true, appeal });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return res.status(409).json({ error: 'A KYC appeal is already pending review' });
    }
    log.error({ mod: 'user', reqId: req.id }, 'Error creating KYC appeal:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /users/keys
// { publicKey, algorithm, deviceId? }
router.post('/keys', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { publicKey, algorithm, deviceId } = req.body;

  if (!publicKey || !algorithm) {
    return res
      .status(400)
      .json({ error: 'publicKey and algorithm are required' });
  }
  // API-03 caps: the key material is stored and served to chat peers, so it
  // must be a bounded string of key-shaped text — not a megabyte blob.
  const keyErr = boundedText(publicKey, { min: 1, max: LIMITS.publicKey, name: 'publicKey' });
  if (keyErr) return res.status(400).json({ error: keyErr });
  const algErr = matchesIfPresent(algorithm, LIMITS.algorithm, 'algorithm');
  if (algErr) return res.status(400).json({ error: algErr });
  const devErr = boundedText(deviceId, { max: LIMITS.deviceId, name: 'deviceId', required: false });
  if (devErr) return res.status(400).json({ error: devErr });

  try {
    // Deactivating the previous key and inserting the new one is ONE
    // atomic unit (DB-01): a failure between them used to leave both keys
    // active (or none), and a retry could produce duplicate active rows.
    const ops = [
      ...(deviceId
        ? [prisma.userKey.updateMany({
            where: { userId, deviceId },
            data: { isActive: false }
          })]
        : []),
      prisma.userKey.create({
        data: {
          userId,
          publicKey,
          algorithm,
          deviceId: deviceId || null,
          isActive: true
        }
      })
    ];

    // $transaction returns one result PER op, in order — the create is
    // always the LAST op, so take the last result (not the first: with a
    // deviceId the first op is the deactivation).
    const results = await prisma.$transaction(ops);
    const key = results[results.length - 1];

    res.json(key);
  } catch (err) {
    log.error({ mod: 'user', reqId: req.id }, 'Error saving public key:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/keys/me
// API-02: paginated (default 50, cap 100).
router.get('/keys/me', authRequired, async (req, res) => {
  const userId = req.user.id;

  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) {
    return res.status(400).json({ error: page.error });
  }

  try {
    const keys = await prisma.userKey.findMany({
      where: { userId, isActive: true },
      orderBy: { createdAt: 'desc' },
      take: page.limit,
      skip: page.offset
    });

    res.json(keys);
  } catch (err) {
    log.error({ mod: 'user' }, 'Error fetching my keys:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/keys/:userId
// E2EE public keys are profile-derived data: keys of a profileVisibility
// 'private' account are returned only to its owner and to staff (the same
// rule as the profile page). optionalAuth because a token can only GRANT
// access — anonymous callers keep reading public accounts unchanged.
router.get('/keys/:userId', optionalAuth, async (req, res) => {
  const userId = req.params.userId;

  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) {
    return res.status(400).json({ error: page.error });
  }

  try {
    const owner = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, profileVisibility: true }
    });
    if (!owner) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (req.user && await hasBlockBetween(prisma, req.user.id, userId)) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (!canViewProfile(req.user, owner)) {
      return res.status(403).json({ error: 'Private profile' });
    }

    const keys = await prisma.userKey.findMany({
      where: { userId, isActive: true },
      orderBy: { createdAt: 'desc' },
      take: page.limit,
      skip: page.offset
    });

    res.json(keys);
  } catch (err) {
    log.error({ mod: 'user' }, 'Error fetching user keys:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- Blocking ----------

// POST /users/block/:userId
router.post('/block/:userId', authRequired, async (req, res) => {
  const blockerId = req.user.id;
  const blockedId = req.params.userId;

  if (blockerId === blockedId) {
    return res.status(400).json({ error: 'Cannot block yourself' });
  }

  try {
    const target = await prisma.user.findUnique({ where: { id: blockedId } });
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }

    const block = await prisma.block.upsert({
      where: {
        blockerId_blockedId: { blockerId, blockedId }
      },
      update: {},
      create: {
        blockerId,
        blockedId
      }
    });

    res.json(block);
  } catch (err) {
    log.error({ mod: 'user' }, 'Error blocking user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /users/block/:userId
router.delete('/block/:userId', authRequired, async (req, res) => {
  const blockerId = req.user.id;
  const blockedId = req.params.userId;

  try {
    await prisma.block.deleteMany({
      where: { blockerId, blockedId }
    });

    res.json({ success: true });
  } catch (err) {
    log.error({ mod: 'user' }, 'Error unblocking user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/blocked
// API-02: paginated (default 100, cap 100).
router.get('/blocked', authRequired, async (req, res) => {
  const userId = req.user.id;

  const page = parsePagination(req.query, { defaultLimit: 100 });
  if (!page.ok) {
    return res.status(400).json({ error: page.error });
  }

  try {
    const blocks = await prisma.block.findMany({
      where: { blockerId: userId },
      take: page.limit,
      skip: page.offset,
      include: {
        blocked: {
          select: { id: true, displayName: true, username: true }
        }
      }
    });

    res.json(blocks.map(b => b.blocked));
  } catch (err) {
    log.error({ mod: 'user' }, 'Error listing blocked users:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- Consents (T&C, privacy) ----------

// POST /users/consent
// { type: "terms"|"privacy"|"marketing", version, accepted }
router.post('/consent', authRequired, async (req, res) => {
  const userId = req.user.id;
  const { type, version, accepted } = req.body;

  if (!type || !version || accepted === undefined) {
    return res
      .status(400)
      .json({ error: 'type, version, accepted are required' });
  }
  // API-03: `type` is a documented enum (README §7.5), `version` a bounded
  // document-version string — free text here would let arbitrary rows into
  // the consent record that backs account deletion/ToS disputes.
  const typeErr = oneOf(type, LIMITS.consentType, 'type');
  if (typeErr) return res.status(400).json({ error: typeErr });
  const versionErr = matchesIfPresent(version, LIMITS.consentVersion, 'version');
  if (versionErr) return res.status(400).json({ error: versionErr });

  try {
    const consent = await prisma.userConsent.create({
      data: {
        userId,
        type,
        version,
        accepted: !!accepted
      }
    });

    res.json(consent);
  } catch (err) {
    log.error({ mod: 'user' }, 'Error saving consent:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/consent
// API-02: paginated (default 50, cap 100).
router.get('/consent', authRequired, async (req, res) => {
  const userId = req.user.id;

  const page = parsePagination(req.query, { defaultLimit: 50 });
  if (!page.ok) {
    return res.status(400).json({ error: page.error });
  }

  try {
    const consents = await prisma.userConsent.findMany({
      where: { userId },
      orderBy: { acceptedAt: 'desc' },
      take: page.limit,
      skip: page.offset
    });

    res.json(consents);
  } catch (err) {
    log.error({ mod: 'user' }, 'Error fetching consents:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- Account disable / delete ----------

// POST /users/me/disable  (take a break)
router.post('/me/disable', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        status: 'disabled',
        disabledAt: new Date()
      }
    });

    res.json({ success: true, user: safeUserView(user) });
  } catch (err) {
    log.error({ mod: 'user' }, 'Error disabling account:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /users/me/delete-request
router.post('/me/delete-request', authRequired, async (req, res) => {
  const userId = req.user.id;

  try {
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        status: 'deleted',
        deletedAt: new Date(),
        // basic anonymisation
        displayName: null,
        username: null,
        bio: null,
        avatarPath: null
      }
    });

    res.json({ success: true, user: safeUserView(user) });
  } catch (err) {
    log.error({ mod: 'user' }, 'Error requesting delete:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- Public profile (LAST) ----------

// GET /users/search?q=... — public people search for message requests.
router.get('/search', optionalAuth, async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (q.length < 2 || q.length > 80) {
    return res.status(400).json({ error: 'Search text must be 2–80 characters' });
  }
  const page = parsePagination(req.query, { defaultLimit: 30, maxLimit: 50 });
  if (!page.ok) return res.status(400).json({ error: page.error });
  try {
    const rows = await prisma.user.findMany({
      where: {
        status: 'active',
        profileVisibility: 'public',
        deletedAt: null,
        OR: [
          { username: { contains: q, mode: 'insensitive' } },
          { displayName: { contains: q, mode: 'insensitive' } },
        ],
      },
      orderBy: { displayName: 'asc' },
      take: page.limit,
      skip: page.offset,
      select: { id: true, username: true, displayName: true, avatarPath: true, bio: true },
    });
    if (!req.user) return res.json(rows);
    const visible = [];
    for (const row of rows) {
      if (!(await hasBlockBetween(prisma, req.user.id, row.id))) visible.push(row);
    }
    return res.json(visible);
  } catch (err) {
    log.error({ mod: 'user', reqId: req.id }, 'Error searching users:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /users/:id
// Public profile identity is discoverable even when the account is private.
// Privacy restrictions apply to profile activity, not profile existence.
router.get('/:id', optionalAuth, async (req, res) => {
  const userId = req.params.id;

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        displayName: true,
        username: true,
        avatarPath: true,
        bio: true,
        profileVisibility: true,
        status: true,
        createdAt: true,
        _count: {
          select: {
            posts: true,
            followers: true,
            following: true
          }
        }
      }
    });

    if (!user) return res.status(404).json({ error: 'User not found' });
    if (req.user && await hasBlockBetween(prisma, req.user.id, userId)) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Profile identity remains discoverable. Privacy is enforced on profile
    // content (posts), not by hiding the account itself from search.
    res.json(user);
  } catch (err) {
    log.error({ mod: 'user' }, 'Error fetching user:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
