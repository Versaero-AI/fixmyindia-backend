// src/modules/storage/storage.routes.js
const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { authRequired } = require('../../middleware/auth');
const { isAllowedMime, validateUpload } = require('../../lib/fileType');
const { isSanitizableImage, sanitizeImage } = require('../../lib/imageSanitizer');
const prisma = require('../../config/prisma');
const log = require('../../lib/logger');
const { isValidUploadRequestId, uploadRequestHash } = require('../../lib/uploadIdempotency');
const {
  PUBLIC_DIR,
  PRIVATE_DIR,
  STAGING_DIR,
  ensureUploadDirs,
  pruneStagedUploads
} = require('./paths');

// uploads/public/ + uploads/private/ (created with least-privilege modes)
ensureUploadDirs();
pruneStagedUploads();

// Declared visibility: `?visibility=public|private` (query preferred — it is
// available before the multipart body is parsed; a `visibility` form field
// placed BEFORE the file field works too). DEFAULT IS PRIVATE: an upload
// whose intended visibility was never declared is never world-readable
// (Phase 1 closure — fail safe, README §7.14.1 / §9.11).
function declaredVisibility(req) {
  const raw =
    req.query && req.query.visibility !== undefined
      ? req.query.visibility
      : req.body && req.body.visibility !== undefined
        ? req.body.visibility
        : 'private';
  return String(raw).trim().toLowerCase();
}

// Every write lands in private/ first (staging): a file is only ever moved
// into public/ after full validation AND an explicit public declaration.
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, STAGING_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '');
    const base = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, base + ext);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB per README §6
  },
  // First gate: declared MIME must be on the allow-list. The real content is
  // verified by magic-byte sniffing in the route handler below — a lying
  // client that passes this filter still fails there.
  fileFilter: (req, file, cb) => {
    if (!isAllowedMime(file.mimetype)) {
      const err = new Error('Unsupported file type');
      err.status = 415;
      return cb(err);
    }
    cb(null, true);
  }
});

async function discard(filePath) {
  await fs.promises.unlink(filePath).catch(() => {});
}

// POST /storage/upload[?visibility=public|private]
// form-data: file=<file>  (optional: visibility, before the file field)
// Validates declared MIME + extension + actual file bytes (magic numbers),
// places the file in uploads/{public,private}/ under a GENERATED name and
// records an Upload row — the row, not the path, is what authorizes reads.
// On any failure the saved file is deleted and never referenced.
router.post('/upload', authRequired, upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const visibility = declaredVisibility(req);
  if (visibility !== 'public' && visibility !== 'private') {
    await discard(req.file.path);
    return res
      .status(400)
      .json({ error: 'visibility must be "public" or "private"' });
  }

  let buffer;
  try {
    buffer = await fs.promises.readFile(req.file.path);
  } catch (err) {
    log.error({ mod: 'storage' }, 'Error reading uploaded file:', err);
    await discard(req.file.path);
    return res.status(500).json({ error: 'Server error' });
  }

  const check = validateUpload({
    mimetype: req.file.mimetype,
    originalname: req.file.originalname,
    buffer
  });

  if (!check.ok) {
    // Content failed validation — never leave a rejected file on disk.
    await discard(req.file.path);
    return res.status(415).json({ error: 'Unsupported file type', reason: check.reason });
  }

  // Voice recordings contain personal data and must never be world-readable.
  if (check.mime.startsWith('audio/') && visibility !== 'private') {
    await discard(req.file.path);
    return res.status(415).json({ error: 'Unsupported file type', reason: 'audio_must_be_private' });
  }

  // Optional upload idempotency key. Mobile report evidence uses the same
  // stable request ID as POST /posts, so a lost multipart response can be
  // recovered without storing a second copy of the image.
  const uploadRequestId = req.query && req.query.uploadRequestId;
  if (uploadRequestId !== undefined && !isValidUploadRequestId(uploadRequestId)) {
    await discard(req.file.path);
    return res.status(400).json({ error: 'uploadRequestId must be a valid UUID v4' });
  }
  const requestHash = uploadRequestId ? uploadRequestHash(buffer, visibility) : null;
  if (uploadRequestId) {
    try {
      const existing = await prisma.upload.findUnique({
        where: { ownerId_uploadRequestId: { ownerId: req.user.id, uploadRequestId } },
        select: { id: true, storageName: true, visibility: true, sizeBytes: true, mimeType: true, uploadRequestHash: true },
      });
      if (existing) {
        await discard(req.file.path);
        if (existing.uploadRequestHash !== requestHash || existing.visibility !== visibility) {
          return res.status(409).json({ error: 'uploadRequestId was already used for different file content' });
        }
        return res.json({
          uploadId: existing.id,
          path: '/files/' + existing.storageName,
          visibility: existing.visibility,
          size: existing.sizeBytes,
          mimeType: existing.mimeType,
          replayed: true,
        });
      }
    } catch (err) {
      log.error({ mod: 'storage' }, 'Error checking upload idempotency:', err);
      await discard(req.file.path);
      return res.status(500).json({ error: 'Server error' });
    }
  }

  // ---------------------------------------------------------------------------
  // PDF publication restriction (evidence privacy remediation §3).
  //
  // A PDF carries metadata that cannot be removed byte-safely without a
  // maintained PDF library (none is a dependency): an XMP packet, the /Info
  // document dictionary (Author, Title, Producer, CreationDate), GPS /
  // identity fields, embedded-file streams and incremental-update history
  // that keeps earlier revisions of every edited document. Naive string
  // replacement or byte deletion corrupts cross-reference tables and can
  // silently keep metadata reachable in the remaining revisions.
  //
  // So public PDF uploads are RESTRICTED rather than sanitised: the staged
  // file is discarded and nothing is published. PDFs remain fully available
  // as PRIVATE evidence through the existing authorisation path — the
  // restriction removes only world-readable publication.
  // ---------------------------------------------------------------------------
  if (visibility === 'public' && check.mime === 'application/pdf') {
    await discard(req.file.path);
    return res.status(415).json({
      error: 'Unsupported file type',
      reason: 'pdf_publication_restricted'
    });
  }

  let filePath = req.file.path;
  let filename = req.file.filename;

  // Store with the extension derived from VERIFIED content, not the client's.
  const storedExt = path.extname(filename).toLowerCase();
  if (storedExt !== check.ext) {
    const base = filename.slice(0, filename.length - storedExt.length);
    const target = base + check.ext;
    try {
      const nextPath = path.join(PRIVATE_DIR, target);
      await fs.promises.rename(filePath, nextPath);
      filePath = nextPath;
      filename = target;
    } catch (err) {
      // keep the original name rather than failing a valid upload
      log.error({ mod: 'storage' }, 'Error renaming uploaded file:', err);
    }
  }

  // ---------------------------------------------------------------------------
  // Public-image sanitisation (final location-privacy correction 2).
  //
  // A PUBLIC image is served world-readable at GET /files/<name>, so its OWN
  // EXIF is part of the public surface: GPS coordinates, Make/Model, body
  // serial numbers and the embedded thumbnail would re-identify the exact
  // incident location and defeat every API rounding rule
  // (src/lib/locationPrivacy.js). Masking the lat/lng columns is not enough —
  // the photograph carries its own location inside the file.
  //
  // Before anything is placed in uploads/public/:
  //   * the container is walked and every metadata region is dropped
  //     (LOSSLESS: scan data / IDAT / image chunks are copied byte-for-byte,
  //     so visual content and quality are provably untouched);
  //   * sanitised bytes -> uploads/public/<name>   (0644, world-readable)
  //   * ORIGINAL bytes   -> uploads/private/<name> (0600, never published)
  //     plus its own PRIVATE Upload row, so the uploader keeps retrieval
  //     through the EXISTING /files/:name permission path (owner, or a
  //     conversation participant — in practice owner only, since no message
  //     ever references the ".orig" name). No new endpoint, no schema change.
  //   * if the container cannot be walked with confidence the upload is
  //     REJECTED (415) and nothing at all is published — a processing failure
  //     must never fall back to serving the original bytes.
  //
  // Private uploads are untouched (they are never world-readable), and a
  // public image with NO removable metadata keeps the original code path
  // byte-for-byte — `sanitised` stays null, so existing behaviour for clean
  // files is unchanged.
  // ---------------------------------------------------------------------------
  let sanitised = null;
  let originalName = null;
  if (visibility === 'public' && isSanitizableImage(check.mime)) {
    // Fail closed on a sanitizer EXCEPTION too: a thrown error must behave
    // exactly like {ok:false} — discard the staged file, publish nothing,
    // answer with an error. It must never fall through to the placement
    // branch below, which would move the UNSANITISED bytes into public/.
    let result;
    try {
      result = sanitizeImage(buffer, check.mime);
    } catch (err) {
      log.error({ mod: 'storage' }, 'image sanitiser threw:', err);
      await discard(filePath);
      return res.status(415).json({
        error: 'Unsupported file type',
        reason: 'image_sanitization_failed:exception'
      });
    }
    if (!result.ok) {
      log.warn(
        { mod: 'storage' },
        `image sanitisation refused this upload (${result.reason}) — nothing published`
      );
      await discard(filePath);
      return res.status(415).json({
        error: 'Unsupported file type',
        reason: `image_sanitization_failed:${result.reason}`
      });
    }
    if (result.changed) {
      const ext = path.extname(filename);
      sanitised = result.buffer;
      originalName = filename.slice(0, filename.length - ext.length) + '.orig' + ext;
    }
  }

  // Final placement: public files move out of the private staging dir.
  const finalDir = visibility === 'public' ? PUBLIC_DIR : PRIVATE_DIR;
  const finalPath = path.join(finalDir, filename);
  const originalPath = originalName ? path.join(PRIVATE_DIR, originalName) : null;

  if (sanitised) {
    // Two files now exist: the preserved original (private, 0600) and the
    // sanitised derivative (public, 0644). All-or-nothing — any failure here
    // removes BOTH, so a half-published pair is never left addressable.
    try {
      if (filePath !== originalPath) {
        await fs.promises.rename(filePath, originalPath);
      }
      await fs.promises.chmod(originalPath, 0o600);
      await fs.promises.writeFile(finalPath, sanitised, { mode: 0o644 });
      await fs.promises.chmod(finalPath, 0o644);
    } catch (err) {
      log.error({ mod: 'storage' }, 'Error placing sanitised upload:', err);
      await discard(filePath);
      await discard(originalPath);
      await discard(finalPath);
      return res.status(500).json({ error: 'Server error' });
    }
  } else {
    try {
      if (filePath !== finalPath) {
        await fs.promises.rename(filePath, finalPath);
      }
      // Least-privilege file modes (defence in depth alongside the HTTP layer).
      await fs.promises.chmod(finalPath, visibility === 'public' ? 0o644 : 0o600);
    } catch (err) {
      log.error({ mod: 'storage' }, 'Error placing uploaded file:', err);
      await discard(filePath);
      return res.status(500).json({ error: 'Server error' });
    }
  }

  // The Upload row is the source of truth for every later read. If it cannot
  // be written the file must not remain addressable — delete it and fail.
  let uploadId = null;
  let originalUploadId = null;
  try {
    if (sanitised) {
      // Both rows commit together: the public derivative and the preserved
      // original must never end up half-recorded (bytes without an
      // authorisation row, or a row without its bytes).
      const [publicRecord, originalRecord] = await prisma.$transaction([
        prisma.upload.create({
          data: {
            storageName: filename,
            visibility,
            ownerId: req.user.id,
            mimeType: check.mime, // verified content type, not client claim
            sizeBytes: sanitised.length,
            uploadRequestId: uploadRequestId || null,
            uploadRequestHash: requestHash
          },
          select: { id: true }
        }),
        prisma.upload.create({
          data: {
            storageName: originalName,
            visibility: 'private', // owner-only through the existing path
            ownerId: req.user.id,
            mimeType: check.mime,
            sizeBytes: buffer.length
          },
          select: { id: true }
        })
      ]);
      uploadId = publicRecord.id;
      originalUploadId = originalRecord.id;
    } else {
      const record = await prisma.upload.create({
        data: {
          storageName: filename,
          visibility,
          ownerId: req.user.id,
          mimeType: check.mime, // verified content type, not client claim
          sizeBytes: req.file.size
        },
        select: { id: true }
      });
      uploadId = record.id;
    }
  } catch (err) {
    log.error({ mod: 'storage' }, 'Error recording upload:', err);
    if (sanitised) {
      // Belt and braces: $transaction already rolls back, but never leave a
      // name addressable if a row somehow landed.
      await prisma.upload
        .deleteMany({ where: { storageName: { in: [filename, originalName] } } })
        .catch(() => {});
      await discard(filePath);
      await discard(originalPath);
      await discard(finalPath);
    } else {
      await discard(finalPath);
    }
    if (err && err.code === 'P2002' && uploadRequestId) {
      const winner = await prisma.upload.findUnique({
        where: { ownerId_uploadRequestId: { ownerId: req.user.id, uploadRequestId } },
        select: { id: true, storageName: true, visibility: true, sizeBytes: true, mimeType: true, uploadRequestHash: true },
      }).catch(() => null);
      if (winner) {
        if (winner.uploadRequestHash !== requestHash || winner.visibility !== visibility) {
          return res.status(409).json({ error: 'uploadRequestId was already used for different file content' });
        }
        return res.json({
          uploadId: winner.id,
          path: '/files/' + winner.storageName,
          visibility: winner.visibility,
          size: winner.sizeBytes,
          mimeType: winner.mimeType,
          replayed: true,
        });
      }
    }
    return res.status(500).json({ error: 'Server error' });
  }

  const relativePath = '/files/' + filename;

  const body = {
    uploadId,                        // opaque row id used by authorised attachment APIs
    path: relativePath,               // store this in DB (imageUrl / mediaUrl)
    visibility,                       // "public" | "private" — how it will be served
    originalName: req.file.originalname,
    size: sanitised ? sanitised.length : req.file.size, // bytes actually at `path`
    mimeType: check.mime              // verified content type, not client claim
  };
  if (sanitised) {
    // The public copy was stripped of its EXIF; the untouched original is
    // kept behind its own PRIVATE row. Only the uploader can read it — this
    // response (sent to that uploader alone) is the sole place its name is
    // disclosed. The public URL never resolves to the original bytes.
    body.sanitized = true;
    body.originalUploadId = originalUploadId; // private original is the attachable evidence upload
    body.originalPath = '/files/' + originalName;
  }
  res.json(body);
});

module.exports = router;
