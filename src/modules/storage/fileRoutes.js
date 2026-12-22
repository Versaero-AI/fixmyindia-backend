// src/modules/storage/fileRoutes.js
// Controlled delivery for uploaded files — GET /files/<name>.
//
// This REPLACED `express.static(uploads/)`, which served the entire uploads
// directory to anyone who knew (or guessed) a filename: private chat
// attachments, profile images and anything else landed world-readable.
// (Phase 1 closure finding 1 — see README §9.11.)
//
// Access policy — explicit and database-backed:
//   1. The filename is validated (generated-name charset, no separators, no
//      "..") before it is ever joined to a path; the resolved realpath must
//      stay inside the uploads root (symlink-escape defence).
//   2. Classification comes ONLY from the Upload row — never from the
//      requester's path and never from incidental references:
//        public  -> served to everyone
//        private -> served to the owner, or to participants of EVERY
//                   conversation that references the file, and only while no
//                   block exists between them and the other participants
//        no row  -> 404 (unclassified files are never exposed)
//   3. Credentials presented in `Authorization` are verified BEFORE any file
//      lookup, so a bad token yields 401 for every request — it can never be
//      used as an existence oracle for someone else's private file.
//   4. Every denial is an identical 404 ("Not found") whether the file does
//      not exist, is private, or is unclassified: probing reveals nothing.
//
// Response headers:
//   X-Content-Type-Options: nosniff  (never let the browser sniff a type)
//   public  -> Cache-Control: public, max-age=86400
//   private -> Cache-Control: private, no-store  + Vary: Authorization
//              (restricted files must never sit in a shared cache)
//   Content-Disposition: inline for images, attachment for PDFs
// Content-Type comes from the verified MIME recorded at upload time (never
// from the requester). Access decisions for restricted files are logged —
// file name and user id only, never document contents, tokens or paths.
const express = require('express');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const prisma = require('../../config/prisma');
const log = require('../../lib/logger');
const metrics = require('../../lib/metrics');
const {
  UPLOADS_ROOT,
  PUBLIC_DIR,
  PRIVATE_DIR,
  EXT_TYPES,
  ensureUploadDirs,
  isValidName,
  extContentType
} = require('./paths');

const router = express.Router();

ensureUploadDirs();

const NOT_FOUND = { error: 'Not found' };
const UNAUTHORIZED = { error: 'Unauthorized' };
const BAD_NAME = { error: 'Invalid file name' };

// OBS-02 (Phase 2 M3): `file_access_total{result}` — one sample per request,
// never two. Denials and errors are recorded at the moment of the decision;
// a served file is recorded when the response finishes. The flag is what
// makes a late stream failure count as `error` instead of a second sample,
// and keeps the label set bounded (C-19).
const FILE_RESULTS = ['allowed', 'denied', 'error'];

function countFileAccess(res, result) {
  if (res.__fileAccessCounted) return;
  res.__fileAccessCounted = true;
  metrics.inc('file_access_total', { result: metrics.bounded(result, FILE_RESULTS) }, 1);
}

// Every non-200 answer carries nosniff + no-store: denials (and errors) are
// never cacheable, so a shared cache can never replay a refused file fetch.
function deny(res, status, body) {
  countFileAccess(res, status >= 500 ? 'error' : 'denied');
  res.status(status);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  return res.json(body);
}

const BLOCKED_STATUSES = ['banned', 'deleted', 'suspended', 'disabled'];

// Resolve an already-validated name to a real, regular file inside the
// uploads root. Tries the classified directory first, then the legacy root
// (files not yet moved by the backfill). Returns the absolute path or null.
async function resolveExistingFile(classifiedDir, name) {
  const candidates = classifiedDir ? [classifiedDir, UPLOADS_ROOT] : [];
  for (const dir of candidates) {
    const candidate = path.join(dir, name);
    let real;
    try {
      real = await fs.promises.realpath(candidate);
    } catch {
      continue; // not here (or broken symlink) — try the next location
    }
    // Containment: the fully resolved path must still be inside uploads/.
    if (real !== UPLOADS_ROOT && !real.startsWith(UPLOADS_ROOT + path.sep)) continue;
    try {
      const stat = await fs.promises.stat(real);
      if (stat.isFile()) return real;
    } catch {
      continue;
    }
  }
  return null;
}

// Private-file authorization: the requester must be a participant of EVERY
// conversation that references the file (a single reference by someone else
// can never grant — or revoke — access on its own) and must not be blocked
// to/from any other participant of those conversations.
async function participantAllowed(storageName, userId) {
  const url = '/files/' + storageName;
  const msgs = await prisma.message.findMany({
    where: { mediaUrl: url },
    select: { conversationId: true }
  });
  if (msgs.length === 0) return false;

  const convoIds = [...new Set(msgs.map((m) => m.conversationId))];
  const mine = await prisma.conversationParticipant.findMany({
    where: { conversationId: { in: convoIds }, userId },
    select: { conversationId: true }
  });
  if (mine.length !== convoIds.length) return false; // not in every conversation

  const others = await prisma.conversationParticipant.findMany({
    where: { conversationId: { in: convoIds }, userId: { not: userId } },
    select: { userId: true }
  });
  const otherIds = [...new Set(others.map((p) => p.userId))];
  if (otherIds.length) {
    const block = await prisma.block.findFirst({
      where: {
        OR: [
          { blockerId: userId, blockedId: { in: otherIds } },
          { blockedId: userId, blockerId: { in: otherIds } }
        ]
      },
      select: { id: true }
    });
    if (block) return false;
  }
  return true;
}

// Independent outcome reviewers may read evidence only while its verification
// request is pending, and only when they are not members of the initiative
// organisation. This is a narrow extension of private-file access.
async function outcomeReviewerAllowed(storageName, userId) {
  const reviewer = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, status: true } });
  if (!reviewer || !['moderator', 'admin'].includes(reviewer.role) || reviewer.status !== 'active') return false;
  const evidence = await prisma.initiativeMilestoneEvidence.findFirst({
    where: { upload: { storageName }, milestone: { outcomeVerifications: { some: { status: 'pending' } } } },
    select: { milestone: { select: { initiative: { select: { organizationId: true } } } } }
  });
  if (!evidence) return false;
  const membership = await prisma.organizationMember.findFirst({
    where: { organizationId: evidence.milestone.initiative.organizationId, userId }, select: { id: true }
  });
  return !membership;
}

// Initiative and named contributor organisation managers may inspect private
// attribution evidence. Access is scoped to the exact attached upload.
async function contributionEvidenceAllowed(storageName, userId) {
  const evidence = await prisma.initiativeContributionEvidence.findFirst({
    where: { upload: { storageName } },
    select: { contribution: { select: { initiative: { select: { organizationId: true } }, contributorOrganizationId: true } } }
  });
  if (!evidence) return false;
  const organizationIds = [evidence.contribution.initiative.organizationId, evidence.contribution.contributorOrganizationId].filter(Boolean);
  const membership = await prisma.organizationMember.findFirst({
    where: { organizationId: { in: organizationIds }, userId, role: { in: ['owner', 'admin'] }, organization: { verificationStatus: 'verified' } },
    select: { id: true }
  });
  return Boolean(membership);
}

// Moderators/admins may inspect private delivery or resolution evidence attached to a
// government case event. The original uploader retains ordinary owner access.
async function governmentCaseReviewerAllowed(storageName, userId) {
  const reviewer = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, status: true } });
  if (!reviewer || !['moderator', 'admin'].includes(reviewer.role) || reviewer.status !== 'active') return false;
  const event = await prisma.governmentCaseEvent.findFirst({ where: { upload: { storageName }, eventType: { in: ['delivery_recorded', 'resolution_reported'] } }, select: { id: true } });
  return Boolean(event);
}

// Verify credentials when they are PRESENT — before any file lookup, so the
// 401 outcome depends only on the token and never on whether a file exists.
// Returns { userId } or { error: 401 }.
async function verifyPresentedCredentials(req, res) {
  const authHeader = req.headers.authorization;
  if (!authHeader) return { userId: null };

  if (!authHeader.startsWith('Bearer ')) {
    deny(res, 401, UNAUTHORIZED);
    return { denied: true };
  }
  let payload;
  try {
    payload = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET);
  } catch {
    deny(res, 401, UNAUTHORIZED);
    return { denied: true };
  }
  const userId = payload.sub || payload.id || null;
  if (!userId) {
    deny(res, 401, UNAUTHORIZED);
    return { denied: true };
  }
  return { userId };
}

// GET /files/:name
router.get('/:name', async (req, res) => {
  const name = req.params.name;

  // 1) Canonical name validation — traversal, encoded traversal, absolute
  //    paths, null bytes, dot-files and over-long names all die here.
  if (!isValidName(name)) {
    return deny(res, 400, BAD_NAME);
  }

  // 2) Credentials first (file-independent 401 — no existence oracle).
  const creds = await verifyPresentedCredentials(req, res);
  if (creds.denied) return;
  const userId = creds.userId;

  // 3) Classification — the Upload row is the only source of truth.
  let upload = null;
  try {
    upload = await prisma.upload.findUnique({ where: { storageName: name }, select: { visibility: true, ownerId: true, mimeType: true, storageProvider: true, remoteUrl: true } });
  } catch (err) {
    log.error({ mod: 'files' }, 'upload lookup failed', err);
    return deny(res, 500, { error: 'Server error' });
  }

  let visibility;
  let allowed = false;

  if (!upload) {
    // Unclassified: no proven visibility — never served (404), regardless of
    // whether the file happens to exist on disk.
    visibility = 'none';
  } else if (upload.visibility === 'public') {
    visibility = 'public';
    allowed = true;
  } else {
    // private
    visibility = 'private';
    if (userId) {
      // Fresh status check for restricted files — a suspended/banned/deleted
      // account loses access exactly like on every other authenticated route.
      const account = await prisma.user.findUnique({
        where: { id: userId },
        select: { status: true }
      });
      if (account && !BLOCKED_STATUSES.includes(account.status)) {
        if (upload.ownerId && upload.ownerId === userId) {
          allowed = true;
        } else {
          allowed = await participantAllowed(name, userId) || await outcomeReviewerAllowed(name, userId) || await contributionEvidenceAllowed(name, userId) || await governmentCaseReviewerAllowed(name, userId);
        }
      }
    }
  }

  if (!allowed) {
    // Identical 404 for nonexistent / unclassified / unauthorized — probing
    // cannot distinguish "not yours" from "does not exist".
    log.info({ mod: 'files' }, 'file access denied', {
      name,
      visibility,
      userId: userId || null
    });
    return deny(res, 404, NOT_FOUND);
  }

  // ImageKit-backed public media keeps the same FMI authorization URL.
  // Only the server-verified remote URL stored at registration is redirected.
  if (upload.storageProvider === 'imagekit' && upload.remoteUrl && visibility === 'public') {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.redirect(302, upload.remoteUrl);
  }

  // 4) Locate the bytes (classified dir first, then legacy root).
  const classifiedDir =
    visibility === 'public' ? PUBLIC_DIR : visibility === 'private' ? PRIVATE_DIR : null;
  const filePath = await resolveExistingFile(classifiedDir, name);
  if (!filePath) {
    log.info({ mod: 'files' }, 'file access denied', {
      name,
      visibility,
      userId: userId || null,
      reason: 'missing_on_disk'
    });
    return deny(res, 404, NOT_FOUND);
  }

  // 5) Headers — verified type, no sniffing, policy-correct caching.
  const known = upload.mimeType;
  const contentType =
    known && Object.values(EXT_TYPES).includes(known)
      ? known
      : extContentType(name) || 'application/octet-stream';
  const isImage = contentType.startsWith('image/');

  res.status(200);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Type', contentType);
  res.setHeader(
    'Content-Disposition',
    `${isImage ? 'inline' : 'attachment'}; filename="${name}"`
  );
  if (visibility === 'public') {
    res.setHeader('Cache-Control', 'public, max-age=86400');
  } else {
    // Restricted files must never sit in a shared/public cache.
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Authorization');
  }

  if (visibility !== 'public') {
    log.info({ mod: 'files' }, 'file access allowed', { name, visibility, userId });
  }

  // 6) Stream the bytes. The single `allowed` sample is recorded when the
  //    response actually finishes; a stream failure records `error` first and
  //    the flag keeps it from being counted twice.
  res.on('finish', () => countFileAccess(res, 'allowed'));
  const stream = fs.createReadStream(filePath);
  stream.on('error', (err) => {
    log.error({ mod: 'files' }, 'file read failed', err);
    countFileAccess(res, 'error');
    if (!res.headersSent) {
      deny(res, 404, NOT_FOUND);
    } else {
      res.destroy(err);
    }
  });
  stream.pipe(res);
});

// Anything else under /files (no name, sub-paths, other methods) is a plain
// JSON 404 — there is no directory listing and no alternate route.
router.use((req, res) => {
  deny(res, 404, NOT_FOUND);
});

module.exports = router;
