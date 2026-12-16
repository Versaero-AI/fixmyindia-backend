// src/modules/storage/storage.routes.js
const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { authRequired } = require('../../middleware/auth');
const { isAllowedMime, validateUpload } = require('../../lib/fileType');
const prisma = require('../../config/prisma');
const log = require('../../lib/logger');
const {
  PUBLIC_DIR,
  PRIVATE_DIR,
  ensureUploadDirs
} = require('./paths');

// uploads/public/ + uploads/private/ (created with least-privilege modes)
ensureUploadDirs();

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
    cb(null, PRIVATE_DIR);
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

  // Final placement: public files move out of the private staging dir.
  const finalDir = visibility === 'public' ? PUBLIC_DIR : PRIVATE_DIR;
  const finalPath = path.join(finalDir, filename);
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

  // The Upload row is the source of truth for every later read. If it cannot
  // be written the file must not remain addressable — delete it and fail.
  try {
    await prisma.upload.create({
      data: {
        storageName: filename,
        visibility,
        ownerId: req.user.id,
        mimeType: check.mime, // verified content type, not client claim
        sizeBytes: req.file.size
      }
    });
  } catch (err) {
    log.error({ mod: 'storage' }, 'Error recording upload:', err);
    await discard(finalPath);
    return res.status(500).json({ error: 'Server error' });
  }

  const relativePath = '/files/' + filename;

  res.json({
    path: relativePath,               // store this in DB (imageUrl / mediaUrl)
    visibility,                       // "public" | "private" — how it will be served
    originalName: req.file.originalname,
    size: req.file.size,
    mimeType: check.mime              // verified content type, not client claim
  });
});

module.exports = router;
