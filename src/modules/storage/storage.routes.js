// src/modules/storage/storage.routes.js
const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { authRequired } = require('../../middleware/auth');
const { isAllowedMime, validateUpload } = require('../../lib/fileType');

const uploadDir = path.join(__dirname, '..', '..', '..', 'uploads');

// ensure uploads directory exists
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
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

// POST /storage/upload
// form-data: file=<file>
// Validates declared MIME + extension + actual file bytes (magic numbers).
// On any mismatch the saved file is deleted and 415 is returned.
router.post('/upload', authRequired, upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  let buffer;
  try {
    buffer = await fs.promises.readFile(req.file.path);
  } catch (err) {
    console.error('Error reading uploaded file:', err);
    return res.status(500).json({ error: 'Server error' });
  }

  const check = validateUpload({
    mimetype: req.file.mimetype,
    originalname: req.file.originalname,
    buffer
  });

  if (!check.ok) {
    // Content failed validation — never leave a rejected file on disk.
    await fs.promises.unlink(req.file.path).catch(() => {});
    return res.status(415).json({ error: 'Unsupported file type', reason: check.reason });
  }

  // Store with the extension derived from VERIFIED content, not the client's.
  let filename = req.file.filename;
  const storedExt = path.extname(filename).toLowerCase();
  if (storedExt !== check.ext) {
    const base = filename.slice(0, filename.length - storedExt.length);
    const target = base + check.ext;
    try {
      await fs.promises.rename(req.file.path, path.join(uploadDir, target));
      filename = target;
    } catch (err) {
      // keep the original name rather than failing a valid upload
      console.error('Error renaming uploaded file:', err);
    }
  }

  const relativePath = '/files/' + filename;

  res.json({
    path: relativePath,               // store this in DB (imageUrl / mediaUrl)
    originalName: req.file.originalname,
    size: req.file.size,
    mimeType: check.mime              // verified content type, not client claim
  });
});

module.exports = router;
