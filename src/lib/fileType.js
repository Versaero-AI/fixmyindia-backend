// src/lib/fileType.js
// Upload validation: declared MIME type, filename extension and the ACTUAL
// file bytes must all agree. Never trust the client-provided mimetype or
// extension alone — both are attacker-controlled.

const path = require('path');

// Allow-list. key = accepted declared MIME, exts = canonical extensions.
const ALLOWED = {
  'image/jpeg': { exts: ['.jpg', '.jpeg'] },
  'image/png': { exts: ['.png'] },
  'image/webp': { exts: ['.webp'] },
  'image/gif': { exts: ['.gif'] },
  'video/mp4': { exts: ['.mp4', '.m4v'] },
  'application/pdf': { exts: ['.pdf'] },
  'audio/mpeg': { exts: ['.mp3', '.mpeg', '.mpga'] },
  'audio/mp4': { exts: ['.m4a', '.mp4'] },
  'audio/wav': { exts: ['.wav'] },
  'audio/ogg': { exts: ['.ogg'] },
  'audio/webm': { exts: ['.webm'] },
  'audio/flac': { exts: ['.flac'] }
};

function normalizeMime(mimetype) {
  const normalized = String(mimetype || '').toLowerCase().split(';')[0].trim();
  return normalized === 'audio/x-wav' ? 'audio/wav' : normalized;
}

function isAllowedMime(mimetype) {
  const normalized = normalizeMime(mimetype);
  // Some mobile multipart clients send application/octet-stream even when
  // the bytes are a JPEG. Permit the generic declaration through Multer only;
  // validateUpload below still requires verified image magic bytes + matching
  // image extension before anything can be stored.
  return normalized === 'application/octet-stream' ||
    Object.prototype.hasOwnProperty.call(ALLOWED, normalized);
}

// Magic-byte sniffing — detects the real content regardless of what the
// client claimed. Returns the detected MIME or null.
function sniffMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  // GIF: "GIF8" (GIF87a / GIF89a)
  if (buffer.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  // WEBP: "RIFF" .... "WEBP"
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  // PDF: "%PDF-"
  if (buffer.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  // Audio containers/codecs accepted for private voice submissions.
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if (buffer.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (buffer.toString('ascii', 0, 4) === 'fLaC') return 'audio/flac';
  if (buffer.toString('ascii', 0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return 'audio/webm';
  if (buffer.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buffer.toString('ascii', 8, 12).toLowerCase();
    return ['m4a ', 'm4b ', 'f4a ', 'f4b '].includes(brand) ? 'audio/mp4' : 'video/mp4';
  }

  return null;
}

// Full validation of an uploaded file.
// Returns:
//   { ok: false, reason }            — reject
//   { ok: true, mime, ext }          — accept; mime = verified content type,
//                                      ext = canonical extension for it
function validateUpload({ mimetype, originalname, buffer } = {}) {
  const declared = normalizeMime(mimetype);
  const genericBinary = declared === 'application/octet-stream';
  if (!genericBinary && !Object.prototype.hasOwnProperty.call(ALLOWED, declared)) {
    return { ok: false, reason: 'mime_not_allowed' };
  }

  const sniffed = sniffMime(buffer);
  if (!sniffed) {
    return { ok: false, reason: 'unrecognized_content' };
  }

  // Generic binary is accepted ONLY for verified raster images. Never use a
  // client-supplied octet-stream declaration to admit PDFs or audio. The
  // extension, when present, must still match the sniffed image format.
  if (genericBinary && !sniffed.startsWith('image/')) {
    return { ok: false, reason: 'generic_binary_must_be_image' };
  }

  const effectiveMime = genericBinary ? sniffed : declared;
  const ext = path.extname(String(originalname || '')).toLowerCase();
  if (ext && !ALLOWED[effectiveMime].exts.includes(ext)) {
    return { ok: false, reason: 'extension_mismatch' };
  }
  if (sniffed !== effectiveMime) {
    return { ok: false, reason: 'content_mismatch' };
  }

  return { ok: true, mime: sniffed, ext: ALLOWED[sniffed].exts[0] };
}

module.exports = { ALLOWED, isAllowedMime, normalizeMime, sniffMime, validateUpload };
