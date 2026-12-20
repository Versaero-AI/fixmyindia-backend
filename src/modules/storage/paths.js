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
const STAGING_DIR = path.join(UPLOADS_ROOT, 'staging');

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
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.mpeg': 'audio/mpeg',
  '.mpga': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac'
};

// Create the layout with least-privilege permissions AND re-assert them on
// every boot (README §9.11):
//   root    0755
//   public  0755, its files 0644 (served by the app user only anyway; the
//                   HTTP layer is the access control, this is defence in depth)
//   private 0700, its files 0600 — even a local shell user without the app
//                   account cannot read restricted files.
//
// Why chmod and not just mkdir's `mode`: mkdir's mode is (a) masked by the
// process umask and (b) IGNORED entirely for a directory that already exists,
// so neither a restored volume (README §9.8), a container recreation with a
// pre-seeded volume, nor manual tampering would ever be corrected by mkdir
// alone. chmod is what actually guarantees the posture at startup. Every
// chmod is best-effort (an exotic filesystem or a foreign-owned file must
// never prevent boot) and file modes are only re-asserted inside public/ and
// private/ — legacy root files are deliberately left untouched because their
// visibility is not yet classified by the backfill (§9.12).
function ensureUploadDirs() {
  fs.mkdirSync(UPLOADS_ROOT, { recursive: true, mode: 0o755 });
  fs.mkdirSync(PUBLIC_DIR, { recursive: true, mode: 0o755 });
  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(STAGING_DIR, { recursive: true, mode: 0o700 });
  chmodBestEffort(UPLOADS_ROOT, 0o755);
  chmodBestEffort(PUBLIC_DIR, 0o755);
  chmodBestEffort(PRIVATE_DIR, 0o700);
  chmodBestEffort(STAGING_DIR, 0o700);
  reassertFileModes(PUBLIC_DIR, 0o644);
  reassertFileModes(PRIVATE_DIR, 0o600);
  reassertFileModes(STAGING_DIR, 0o600);
}

// Multer writes only uncommitted request bodies here. A process crash can
// leave a partial file behind, so remove regular staging files older than
// one day at boot. Committed private/public uploads live in separate dirs and
// are never candidates for this cleanup. Symlinks and directories are ignored.
function pruneStagedUploads({ directory = STAGING_DIR, maxAgeMs = 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const target = path.join(directory, entry.name);
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || now - stat.mtimeMs < maxAgeMs) continue;
      fs.unlinkSync(target);
      removed += 1;
    } catch { /* a concurrently removed or inaccessible staging file is safe to skip */ }
  }
  return removed;
}

function chmodBestEffort(target, mode) {
  try {
    fs.chmodSync(target, mode);
  } catch { /* best effort on exotic filesystems / foreign-owned files */ }
}

// Re-assert the documented mode for every REGULAR file directly inside dir.
// Symlinks are never touched (chmod would follow them out of the tree) and a
// directory we cannot read is skipped rather than fatal.
function reassertFileModes(dir, mode) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch { return; }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    chmodBestEffort(path.join(dir, entry.name), mode);
  }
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
  STAGING_DIR,
  NAME_RE,
  EXT_TYPES,
  ensureUploadDirs,
  pruneStagedUploads,
  isValidName,
  extContentType
};
