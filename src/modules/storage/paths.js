// src/modules/storage/paths.js
// Shared storage layout + name rules for uploaded files.
//
// Layout (see README §9.11):
//   uploads/public/<generated-name>   world-readable files (post images, avatars)
//   uploads/private/<generated-name>  restricted files (chat attachments, previews)
//   uploads/<generated-name>          LEGACY location — files written before the
//                                     public/private split; they keep working via
//                                     the root fallback in fileRoutes.js until the
//                                     backfill script (scripts/backfill-uploads.js)
//                                     moves them. No URL ever exposes a directory:
//                                     every file is addressed as /files/<name>.
//
// The Upload table (prisma) is the source of truth for visibility; the
// directories are physical separation, not the authorization decision.
const fs = require('fs');
const path = require('path');

const UPLOADS_ROOT = path.join(__dirname, '..', '..', '..', 'uploads');
const PUBLIC_DIR = path.join(UPLOADS_ROOT, 'public');
const PRIVATE_DIR = path.join(UPLOADS_ROOT, 'private');

// Generated names: "<timestamp>-<random><ext>" — first char alphanumeric, no
// path separators, no dot-files, no "..". Rejecting anything else means a
// requester can never steer a read outside the uploads root.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/;

// Extension → content type for files whose row carries no MIME (legacy/
// backfilled). Only the upload allow-list types are ever served inline as
// images; everything else is downloaded.
const EXT_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf'
};

// Create the layout with least-privilege permissions:
//   public  0755 (served by the app user only anyway; the HTTP layer is the
//                  access control, this is defence in depth)
//   private 0700, its files 0600 — even a local shell user without the app
//                  account cannot read restricted files.
function ensureUploadDirs() {
  fs.mkdirSync(UPLOADS_ROOT, { recursive: true, mode: 0o755 });
  fs.mkdirSync(PUBLIC_DIR, { recursive: true, mode: 0o755 });
  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(PRIVATE_DIR, 0o700);
  } catch { /* best effort on exotic filesystems */ }
}

function isValidName(name) {
  return typeof name === 'string' && NAME_RE.test(name) && !name.includes('..');
}

function extContentType(name) {
  return EXT_TYPES[path.extname(String(name || '')).toLowerCase()] || null;
}

module.exports = {
  UPLOADS_ROOT,
  PUBLIC_DIR,
  PRIVATE_DIR,
  NAME_RE,
  EXT_TYPES,
  ensureUploadDirs,
  isValidName,
  extContentType
};
