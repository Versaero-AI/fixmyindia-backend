#!/usr/bin/env node
// scripts/backfill-uploads.js — classify EXISTING legacy upload files
// (Phase 1 closure, README §9.12 "Upgrade procedure").
//
// Before this remediation every upload was written flat into uploads/ and
// served anonymously by express.static, so the database had no idea which
// files were public post images and which were private chat attachments.
// This script gives every REFERENCED legacy file an Upload row — the row
// that authorizes all future reads (fileRoutes.js: no row -> 404) — and
// places the bytes in the matching directory:
//
//   referenced by >=1 Message.mediaUrl   -> visibility "private"
//   referenced only by Post.imageUrl /
//                 User.avatarPath       -> visibility "public"
//   ownerId = the single unique owner among (post authors, avatar owners,
//             message senders); ambiguous or missing -> null
//
// WHAT MAKES THIS DIFFERENT FROM THE ORIGINAL VERSION OF THIS SCRIPT
// ------------------------------------------------------------------
// The original was an unconditional `--apply` mover: extension-only MIME
// checks, `renameSync` (which silently CLOBBERS an existing target), no
// hash verification, no sanitisation, no per-file isolation and an
// unconditional main() on require. This rewrite closes every one of those:
//
// 1. DRY RUN IS THE DEFAULT and READ-ONLY: only readdir / lstat / readFile
//    and database SELECTs. Zero filesystem or database modifications without
//    `--apply --confirm`. `--dry-run` is accepted as an explicit no-op (and
//    overrides `--apply` if both are given — the safe direction).
// 2. `--apply` REQUIRES TWO GATES, both checked BEFORE anything is touched:
//      a. explicit acknowledgement: `--apply --confirm` ("I have reviewed
//         the dry-run report"); --apply alone refuses (exit 2);
//      b. assessEnvironment(): DATABASE_URL must be set and parse, its host
//         must be local, its database name must not look like production,
//         NODE_ENV — when set — must not be "production". ANY unsafe signal
//         refuses the run (exit 2) before a single byte or row is written.
// 3. CONTENT VERIFIED, NOT JUST THE EXTENSION: every candidate's bytes are
//    read into memory during planning (that read is the snapshot used for
//    TOCTOU checks and rollback), sniffed with fileType.sniffMime and
//    required to match the extension-derived MIME. A .jpg holding PNG bytes
//    is manual review, never moved.
// 4. PUBLIC EVIDENCE IS SANITISED BEFORE IT IS PUBLISHED. Legacy files are
//    the worst case — they predate the upload route's sanitisation — so a
//    public candidate runs through src/lib/imageSanitizer.js during
//    planning:
//      - clean bytes      -> published as-is (byte-identical move);
//      - dirty bytes      -> the ORIGINAL is preserved first at
//                            uploads/private/<name>.orig<ext> (0600, O_EXCL)
//                            with a PRIVATE Upload row, the sanitised
//                            derivative is staged in private/ and verified
//                            BEFORE publication, then renamed into place;
//      - malformed bytes  -> manual review, NO row is invented, nothing is
//                            published (fail closed: no row means 404);
//      - unsupported (PDF)-> manual review, NO row: public PDF publication
//                            is restricted (storage.routes.js 415), so a
//                            legacy public PDF must never gain a row here.
//    Private candidates are moved WITHOUT sanitisation: their bytes are
//    only ever served to authorized participants, and the original evidence
//    must stay byte-intact.
// 5. NO CLOBBER, NO GUESSING: the target directory is checked to be free at
//    apply start AND again immediately before every rename (renameSync would
//    overwrite, so the lstat check is the O_EXCL-equivalent). A target that
//    appears concurrently fails THAT file only — the source is never
//    overwritten. A referenced name present in more than one directory is
//    reported as duplicate_copies for manual review and never auto-merged
//    — with ONE provable exception: a publish interrupted between the
//    rename into public/ and the cleanup of its now-redundant source
//    leaves three copies (source bytes, preserved original at
//    private/<name>.orig<ext>, public derivative). When all three
//    byte-match that history exactly, finish-publish completes it (row
//    ensured, redundant source dropped). ANY mismatch -> duplicate_copies,
//    change nothing.
// 6. PER-FILE ISOLATION + VERIFIED ROLLBACK: one failing file never stops
//    the run. Every apply attempt records exactly which modifications it
//    made (row created / row size updated / target created / target
//    replaced / source moved / source deleted). On failure:
//      - NOTHING modified -> failed: staging cleaned, the preserved original
//        (file and/or row) KEPT for resume, source untouched;
//      - SOMETHING modified -> full rollback in reverse order, every step
//        verified by reading the state back (bytes, mode, row) before success
//        is claimed; outcome "rolledBack";
//      - rollback itself fails -> CRITICAL: NOTHING is deleted, every
//        recoverable copy (original file + its row, target, source, staged)
//        is retained and listed for a human. The preserved original is
//        never lost — not by the op, not by the rollback.
// 7. IDEMPOTENT / RESUMABLE: a run interrupted at any point is completed by
//    the next run — or, when the interrupted state cannot be proven safe,
//    reported for manual review (rule 8) with every copy retained. An
//    existing original is reused only after byte-for-byte
//    comparison against the source snapshot AND full verification of its DB
//    record (private, same owner, same mime, same size); anything ambiguous
//    -> manual review, change nothing. A file already correctly placed with
//    a consistent row becomes a no-op (verify-placed: mode fix only).
// 8. HANDLED-NEVER-AS-SET (manual review, never modified):
//      - referenced name with no file on disk (missingFiles, row or not);
//      - the same name in >1 directory (duplicate_copies:<dirs>);
//      - extension not in the upload allow-list (unsupported_extension);
//      - sniffed content != extension MIME (content_mime_mismatch);
//      - an existing row that disagrees with the classification
//        (row_conflict:visibility|owner|mime|size);
//      - public dirty file whose owner cannot be derived
//        (public_row_has_no_owner — mirrors sanitize-public-images BF-8);
//      - ambiguous preserved originals (original_* — bytes/row/owner
//        disagreements from an interrupted earlier run);
//      - invalid /files/ references (invalidRefs — reported, never guessed).
//
// OPS (exactly one per referenced name; the buckets partition the plan):
//   move-private          root/public -> private/  + PRIVATE row
//   publish-clean         root/private -> public/  + PUBLIC row (bytes kept)
//   publish-dirty         root/private -> public/  : original preserved,
//                         derivative published, source cleaned up last
//   publish-dirty-inplace public/ file replaced by its own derivative
//   create-row            already placed, row missing -> row created
//   finish-publish        interrupted publish completed: derivative verified
//                         in public/, row ensured, redundant source dropped
//                         (only when every copy proves the history)
//   verify-placed         already placed + row -> mode fix only, no hooks
//
// HOOKS (fault-injection points, same call convention as
// scripts/sanitize-public-images.js: `async (point, item) => {}`):
//   dirty ops:   before-preserve, after-preserve-file, before-preserve-db,
//                after-preserve-db, before-stage, after-stage, before-publish,
//                after-publish, before-row, after-row, before-cleanup,
//                after-cleanup            (+ before-rollback, after-rollback)
//   move ops:    before-publish, after-publish, before-row, after-row
//   create-row:  before-row, after-row
//   finish-publish: before-row, after-row, before-cleanup, after-cleanup
//   verify-placed: none (mode fix only)
//
// REPORT CATEGORIES (every referenced name falls in exactly one bucket, so
//   referenced == missingFiles + manualReview + sum(planned)):
//   referenced | missing files | duplicates (subset of manual) | manual
//   review | invalid references | orphans (on disk, no ref, no row -> 404)
//   | stale staging residue (never touched, never evidence)
//   | planned{movePrivate,publishClean,publishDirty,publishDirtyInplace,
//             createRow,finishPublish,verifyPlaced} | completed | failed |
//   rolledBack | critical
//
// ORDERING (documented plan, NOT executed by this repository's tests):
//   1. node scripts/backfill-uploads.js       — classify + place legacy files
//                                               and give referenced files an
//                                               Upload row;
//   2. node scripts/sanitize-public-images.js — dry-run first, then
//                                               --apply --confirm, to
//                                               sanitise public files that
//                                               were already in public/.
//   Running them in the other order would leave files that this backfill
//   later moves into public/ unsanitised — hence: backfill first, sanitise
//   second. (This script sanitises everything IT publishes itself, so its
//   own output never needs the second pass.)
//
// Usage:
//   DATABASE_URL=postgresql://… node scripts/backfill-uploads.js                    # DRY RUN (read-only)
//   DATABASE_URL=postgresql://… node scripts/backfill-uploads.js --apply --confirm # execute
//
// Exit codes: 0 = ok (dry run always, or apply with every file completed);
//             1 = apply finished but some files failed / rolled back / went
//                 critical;
//             2 = --apply refused (missing --confirm or unsafe environment).
require('dotenv').config();

const fs = require('fs');
const path = require('path');

const {
  UPLOADS_ROOT,
  PUBLIC_DIR,
  PRIVATE_DIR,
  EXT_TYPES,
  isValidName,
  ensureUploadDirs
} = require('../src/modules/storage/paths');
const { isSanitizableImage, sanitizeImage } = require('../src/lib/imageSanitizer');
const { sniffMime } = require('../src/lib/fileType');
const {
  assessEnvironment,
  originalNameOf,
  STAGING_SUFFIX,
  sha256
} = require('./sanitize-public-images');

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// "/files/<name>" -> storage name, or null when the reference is not a
// canonical file URL (wrong prefix, traversal, bad charset, dot-file…).
// Invalid references are reported, never guessed at.
function storageNameOf(url) {
  const u = typeof url === 'string' ? url : '';
  if (!u.startsWith('/files/')) return null;
  const name = u.slice('/files/'.length);
  return isValidName(name) ? name : null;
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function fileMode(p) {
  const st = lstatOrNull(p);
  return st ? st.mode & 0o777 : null;
}

// Make a file's mode exactly `want`, verified by re-reading it.
function ensureMode(p, want) {
  if ((fileMode(p) || 0) !== want) {
    fs.chmodSync(p, want);
    if ((fileMode(p) || 0) !== want) throw new Error('permission_fix_failed');
  }
}

async function callHook(hooks, point, item) {
  const fn = hooks[point];
  if (typeof fn === 'function') await fn(point, item);
}

const PLANNED_KEYS = {
  'move-private': 'movePrivate',
  'publish-clean': 'publishClean',
  'publish-dirty': 'publishDirty',
  'publish-dirty-inplace': 'publishDirtyInplace',
  'create-row': 'createRow',
  'finish-publish': 'finishPublish',
  'verify-placed': 'verifyPlaced'
};

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------
function newReport(apply) {
  return {
    mode: apply ? 'apply' : 'dry-run',
    totals: {
      referenced: 0,
      missingFiles: 0,
      duplicates: 0, // subset of manualReview
      manualReview: 0,
      invalidRefs: 0,
      orphans: 0,
      staleStaging: 0, // residue of an interrupted run — never touched
      planned: {
        movePrivate: 0,
        publishClean: 0,
        publishDirty: 0,
        publishDirtyInplace: 0,
        createRow: 0,
        finishPublish: 0,
        verifyPlaced: 0
      },
      // apply-mode results
      completed: 0,
      failed: 0,
      rolledBack: 0,
      critical: 0
    },
    details: {
      plan: [], // { name, op }
      manualReview: [], // { name, reason }
      missingFiles: [], // { name, rowExists }
      orphans: [], // "dir/name"
      staleStaging: [], // "dir/name" — staging residue, never touched
      completed: [], // { name, op, sha256, publishedSha256 }
      failed: [], // { name, op, reason }
      rolledBack: [], // { name, op, reason, restoredSha256, verified }
      critical: [] // { name, op, reason, retained, origRowExists }
    }
  };
}

function noteManual(report, name, reason) {
  report.totals.manualReview += 1;
  report.details.manualReview.push({ name, reason });
}

// ---------------------------------------------------------------------------
// Plan phase (READ-ONLY) — shared by dry run and apply.
//
// Gathers every referenced name, reads each candidate's bytes into memory
// (the snapshot used later for TOCTOU checks and rollback), verifies
// content/placement/rows and picks exactly one bucket per name.
// ---------------------------------------------------------------------------
async function planPhase(ctx) {
  const { db, report, namePrefix, rootDir, publicDir, privateDir } = ctx;
  const prefixUrl = '/files/' + (namePrefix || '');

  // --- 1. references (scoped by prefix so other suites' rows are invisible)
  const [posts, avatars, messages] = await Promise.all([
    db.post.findMany({
      where: { imageUrl: { startsWith: prefixUrl } },
      select: { id: true, userId: true, imageUrl: true }
    }),
    db.user.findMany({
      where: { avatarPath: { startsWith: prefixUrl } },
      select: { id: true, avatarPath: true }
    }),
    db.message.findMany({
      where: { mediaUrl: { startsWith: prefixUrl } },
      select: { id: true, senderId: true, mediaUrl: true }
    })
  ]);

  const owners = new Map(); // name -> Set<userId>
  const byMessage = new Set(); // names referenced by >=1 chat message
  const addRef = (url, ownerId, viaMessage) => {
    const name = storageNameOf(url);
    if (!name) {
      report.totals.invalidRefs += 1;
      return;
    }
    if (namePrefix && !name.startsWith(namePrefix)) return; // out of scope
    if (!owners.has(name)) owners.set(name, new Set());
    if (ownerId) owners.get(name).add(ownerId);
    if (viaMessage) byMessage.add(name);
  };
  for (const p of posts) addRef(p.imageUrl, p.userId, false);
  for (const a of avatars) addRef(a.avatarPath, a.id, false);
  for (const m of messages) addRef(m.mediaUrl, m.senderId, true);

  const names = [...owners.keys()].sort();
  report.totals.referenced = names.length;

  // --- 2. files on disk (root, public, private — files only, never dirs)
  const listDir = (dir, label) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((e) => e.isFile())
      .map((e) => ({ name: e.name, dir: label, path: path.join(dir, e.name) }));
  };
  const diskFiles = [
    ...listDir(rootDir, 'root'),
    ...listDir(publicDir, 'public'),
    ...listDir(privateDir, 'private')
  ];
  const byDiskName = new Map();
  for (const f of diskFiles) {
    if (!byDiskName.has(f.name)) byDiskName.set(f.name, []);
    byDiskName.get(f.name).push(f);
  }

  // --- 3. rows for every name we are about to look at (candidates, their
  //        possible originals, and every disk file for orphan detection)
  const rowNames = new Set(names);
  for (const n of names) rowNames.add(originalNameOf(n));
  for (const f of diskFiles) rowNames.add(f.name);
  const rows = rowNames.size
    ? await db.upload.findMany({
        where: { storageName: { in: [...rowNames] } },
        select: {
          id: true,
          storageName: true,
          visibility: true,
          ownerId: true,
          mimeType: true,
          sizeBytes: true
        }
      })
    : [];
  const rowByName = new Map(rows.map((r) => [r.storageName, r]));

  // --- 4. orphans: on disk, referenced by nothing, no row -> never served.
  //        Staging residue is its own bucket: it is never evidence (the
  //        preserved original is written BEFORE staging) and never touched.
  const origCandidates = new Set(names.map((n) => originalNameOf(n)));
  for (const f of diskFiles) {
    if (owners.has(f.name) || origCandidates.has(f.name)) continue;
    if (rowByName.has(f.name)) continue;
    if (f.name.endsWith(STAGING_SUFFIX)) {
      report.totals.staleStaging += 1;
      report.details.staleStaging.push(`${f.dir}/${f.name}`);
      continue;
    }
    report.totals.orphans += 1;
    report.details.orphans.push(`${f.dir}/${f.name}`);
  }

  // --- 5. classify every referenced name into exactly one bucket
  const toApply = [];
  for (const name of names) {
    const locs = byDiskName.get(name) || [];

    if (locs.length === 0) {
      report.totals.missingFiles += 1;
      report.details.missingFiles.push({ name, rowExists: rowByName.has(name) });
      continue;
    }
    if (locs.length > 1) {
      // The same name in two directories. Normally that is ambiguous state
      // (an external copy, a half-merged restore): never auto-merged, a
      // human decides. The ONE provable case is a publish interrupted
      // between the rename into public/ and the cleanup of its redundant
      // source — then source bytes + preserved original + public
      // derivative byte-match the history exactly and finish-publish
      // completes it safely. ANY mismatch stays manual.
      const fin = planFinishPublish(name, locs, { owners, byMessage, rowByName, privateDir, publicDir });
      if (fin) {
        report.totals.planned.finishPublish += 1;
        report.details.plan.push({ name, op: 'finish-publish' });
        toApply.push(fin);
      } else {
        report.totals.duplicates += 1;
        noteManual(report, name, `duplicate_copies:${locs.map((l) => l.dir).join('+')}`);
      }
      continue;
    }

    const loc = locs[0];
    const ext = path.extname(name).toLowerCase();
    const extMime = EXT_TYPES[ext];
    if (!extMime) {
      noteManual(report, name, `unsupported_extension:${ext || 'none'}`);
      continue;
    }

    let st;
    try {
      st = fs.statSync(loc.path);
    } catch (err) {
      noteManual(report, name, `unreadable:${err.code || err.message}`);
      continue;
    }
    if (!st.isFile()) {
      noteManual(report, name, 'not_a_regular_file');
      continue;
    }

    let bytes;
    try {
      bytes = fs.readFileSync(loc.path);
    } catch (err) {
      noteManual(report, name, `unreadable:${err.code || err.message}`);
      continue;
    }

    // Content must be what the extension claims — extension-only checks were
    // a defect of the original script.
    const sniffed = sniffMime(bytes);
    if (sniffed !== extMime) {
      noteManual(report, name, `content_mime_mismatch:${sniffed || 'unknown'}`);
      continue;
    }

    const row = rowByName.get(name) || null;
    const ownerSet = owners.get(name);
    const ownerId = ownerSet.size === 1 ? [...ownerSet][0] : null;
    const visibility = byMessage.has(name) ? 'private' : 'public';

    // An existing row must AGREE with the classification. Any disagreement
    // is ambiguous state: report it, change nothing.
    if (row) {
      if (row.visibility !== visibility) {
        noteManual(report, name, `row_conflict:visibility=${row.visibility}`);
        continue;
      }
      if ((row.ownerId ?? null) !== (ownerId ?? null)) {
        noteManual(report, name, `row_conflict:owner=${row.ownerId ?? 'null'}`);
        continue;
      }
      if (row.mimeType !== extMime) {
        noteManual(report, name, `row_conflict:mime=${row.mimeType}`);
        continue;
      }
      if (row.sizeBytes !== bytes.length) {
        noteManual(report, name, `row_conflict:size=${row.sizeBytes}`);
        continue;
      }
    }

    let op = null;
    let sanitised = null;
    let origName = null;
    let origPath = null;
    let origMode = null;

    if (visibility === 'private') {
      // Restricted evidence: place it, never rewrite it.
      op = loc.dir === 'private' ? (row ? 'verify-placed' : 'create-row') : 'move-private';
    } else if (!isSanitizableImage(extMime)) {
      // Public PDF (or any non-image): publication is restricted, so no row
      // is invented here — without a row the file 404s (fail closed).
      noteManual(report, name, `public_unsupported_format:${extMime}`);
      continue;
    } else {
      const result = sanitizeImage(bytes, extMime);
      if (!result.ok) {
        // Malformed container: publish nothing, invent no row.
        noteManual(report, name, `public_invalid_malformed:${result.reason}`);
        continue;
      }
      if (!result.changed) {
        // Already clean — placement only, bytes byte-identical.
        op = loc.dir === 'public' ? (row ? 'verify-placed' : 'create-row') : 'publish-clean';
      } else {
        // Dirty public evidence: without an owner the preserved original
        // could not be given a correct PRIVATE row (mirrors BF-8).
        if (!ownerId) {
          noteManual(report, name, 'public_row_has_no_owner');
          continue;
        }
        sanitised = result.buffer;
        origName = originalNameOf(name);
        origPath = path.join(privateDir, origName);
        const origRow = rowByName.get(origName) || null;
        const origSt = lstatOrNull(origPath);

        if (origSt || origRow) {
          // An original already exists (earlier interrupted run?): verify
          // every property before trusting it — nothing is guessed.
          if (origSt && !origSt.isFile()) {
            noteManual(report, name, 'original_not_a_regular_file');
            continue;
          }
          if (origRow && !origSt) {
            noteManual(report, name, 'original_row_without_file');
            continue;
          }
          if (origRow) {
            if (origRow.visibility !== 'private') {
              noteManual(report, name, 'original_row_not_private');
              continue;
            }
            if ((origRow.ownerId ?? null) !== ownerId) {
              noteManual(report, name, 'original_owner_mismatch');
              continue;
            }
            if (origRow.mimeType !== extMime) {
              noteManual(report, name, 'original_mime_mismatch');
              continue;
            }
            if (origRow.sizeBytes !== bytes.length) {
              noteManual(report, name, 'original_size_mismatch');
              continue;
            }
          }
          // origRow && !origSt already continued above, so origSt exists here.
          let kept;
          try {
            kept = fs.readFileSync(origPath);
          } catch (err) {
            noteManual(report, name, `original_unreadable:${err.code || err.message}`);
            continue;
          }
          if (!kept.equals(bytes)) {
            noteManual(report, name, 'original_bytes_differ');
            continue;
          }
          origMode = origRow ? 'resumable' : 'repairRow';
        } else {
          origMode = 'fresh';
        }

        op = loc.dir === 'public' ? 'publish-dirty-inplace' : 'publish-dirty';
      }
    }

    const item = {
      name,
      op,
      visibility,
      ownerId,
      mime: extMime,
      sourcePath: loc.path,
      sourceDir: loc.dir,
      sourceMode: st.mode & 0o777,
      targetPath:
        op === 'move-private'
          ? path.join(privateDir, name)
          : op === 'publish-clean' || op === 'publish-dirty' || op === 'publish-dirty-inplace'
            ? path.join(publicDir, name)
            : loc.path, // create-row / verify-placed happen in place
      bytes,
      sha256: sha256(bytes),
      row,
      rowWillUpdateSize: !!(row && sanitised && row.sizeBytes !== sanitised.length),
      sanitised,
      origName,
      origPath,
      origMode,
      stagedPath: sanitised ? path.join(privateDir, name + STAGING_SUFFIX) : null
    };

    report.totals.planned[PLANNED_KEYS[op]] += 1;
    report.details.plan.push({ name, op });
    toApply.push(item);
  }

  return toApply;
}

// ---------------------------------------------------------------------------
// The ONE provable duplicate: a publish interrupted between the rename into
// public/ and the cleanup of its (now redundant) source. Three copies must
// byte-match that history exactly, or this returns null and the caller
// reports duplicate_copies for manual review — nothing is ever guessed:
//
//   source   <root|private>/<name>       original bytes (still in place)
//   original private/<name>.orig<ext>    preserved copy, 0600 + PRIVATE row
//   public   public/<name>               sanitised derivative of the source
//
// With all three proven, only bookkeeping remains: ensure the public row,
// drop the redundant source. That is finish-publish.
// ---------------------------------------------------------------------------
function planFinishPublish(name, locs, env) {
  const { owners, byMessage, rowByName, privateDir, publicDir } = env;

  if (locs.length !== 2) return null;
  const pubLoc = locs.find((l) => l.dir === 'public');
  const srcLoc = locs.find((l) => l.dir !== 'public');
  if (!pubLoc || !srcLoc) return null;
  // A name referenced by a chat message is restricted evidence — it must
  // never have a public copy, so this history cannot be legitimate.
  if (byMessage.has(name)) return null;

  const ext = path.extname(name).toLowerCase();
  const extMime = EXT_TYPES[ext];
  if (!extMime || !isSanitizableImage(extMime)) return null;

  let srcSt;
  try {
    srcSt = fs.statSync(srcLoc.path);
  } catch {
    return null;
  }
  if (!srcSt.isFile()) return null;

  let srcBytes;
  let pubBytes;
  try {
    srcBytes = fs.readFileSync(srcLoc.path);
    pubBytes = fs.readFileSync(pubLoc.path);
  } catch {
    return null;
  }
  if (sniffMime(srcBytes) !== extMime) return null;

  // The preserved original must exist and hold the SAME bytes as the
  // source: that equality is what proves these two copies are one
  // interrupted publish rather than two unrelated files.
  const origName = originalNameOf(name);
  const origPath = path.join(privateDir, origName);
  const origSt = lstatOrNull(origPath);
  if (!origSt || !origSt.isFile()) return null;
  let origBytes;
  try {
    origBytes = fs.readFileSync(origPath);
  } catch {
    return null;
  }
  if (!origBytes.equals(srcBytes)) return null;

  // The public copy must be exactly the sanitised derivative of the source.
  const result = sanitizeImage(srcBytes, extMime);
  if (!result.ok || !result.buffer.equals(pubBytes)) return null;

  // Ownership must be derivable: the row this finish ensures (and the
  // original's row, re-verified at apply) must name the right owner.
  const ownerSet = owners.get(name);
  const ownerId = ownerSet && ownerSet.size === 1 ? [...ownerSet][0] : null;
  if (!ownerId) return null;

  // A row that already exists (interrupted after the row step) must
  // describe the derivative and agree with the classification.
  const row = rowByName.get(name) || null;
  if (row) {
    if (row.visibility !== 'public') return null;
    if ((row.ownerId ?? null) !== ownerId) return null;
    if (row.mimeType !== extMime) return null;
    if (row.sizeBytes !== pubBytes.length) return null;
  }

  // The original's PRIVATE row must be present and correct — apply
  // re-verifies both (verifyOrigFile/verifyOrigRow) before trusting them.
  const origRow = rowByName.get(origName);
  if (!origRow) return null;
  if (origRow.visibility !== 'private') return null;
  if ((origRow.ownerId ?? null) !== ownerId) return null;
  if (origRow.mimeType !== extMime) return null;
  if (origRow.sizeBytes !== origBytes.length) return null;

  return {
    name,
    op: 'finish-publish',
    visibility: 'public',
    ownerId,
    mime: extMime,
    sourcePath: srcLoc.path,
    sourceDir: srcLoc.dir,
    sourceMode: srcSt.mode & 0o777,
    targetPath: path.join(publicDir, name),
    bytes: srcBytes,
    sha256: sha256(srcBytes),
    row,
    rowWillUpdateSize: false, // the pattern requires row.sizeBytes == derivative
    sanitised: result.buffer,
    origName,
    origPath,
    origMode: 'resumable',
    stagedPath: null
  };
}

// ---------------------------------------------------------------------------
// Verification helpers — every claim below is proven by reading the state
// back (bytes from disk, fields from the database) before it is trusted.
// ---------------------------------------------------------------------------
function verifyOrigFile(item) {
  const st = lstatOrNull(item.origPath);
  if (!st || !st.isFile()) throw new Error('original_file_missing');
  if ((st.mode & 0o777) !== 0o600) {
    fs.chmodSync(item.origPath, 0o600);
    if ((fileMode(item.origPath) || 0) !== 0o600) throw new Error('original_permission_fix_failed');
  }
  const kept = fs.readFileSync(item.origPath);
  if (!kept.equals(item.bytes)) throw new Error('original_bytes_mismatch');
}

async function verifyOrigRow(item, db) {
  const r = await db.upload.findUnique({
    where: { storageName: item.origName },
    select: { visibility: true, ownerId: true, mimeType: true, sizeBytes: true }
  });
  if (!r) throw new Error('original_row_missing');
  if (r.visibility !== 'private') throw new Error('original_row_not_private');
  if ((r.ownerId ?? null) !== item.ownerId) throw new Error('original_row_owner_mismatch');
  if (r.mimeType !== item.mime) throw new Error('original_row_mime_mismatch');
  if (r.sizeBytes !== item.bytes.length) throw new Error('original_row_size_mismatch');
}

async function verifyRow(item, db, expectedSize) {
  const r = await db.upload.findUnique({
    where: { storageName: item.name },
    select: { visibility: true, ownerId: true, mimeType: true, sizeBytes: true }
  });
  if (!r) throw new Error('row_missing');
  if (r.visibility !== item.visibility) throw new Error('row_visibility_mismatch');
  if ((r.ownerId ?? null) !== (item.ownerId ?? null)) throw new Error('row_owner_mismatch');
  if (r.mimeType !== item.mime) throw new Error('row_mime_mismatch');
  if (r.sizeBytes !== expectedSize) throw new Error('row_size_mismatch');
}

// ---------------------------------------------------------------------------
// Apply one file: preserve -> stage -> publish -> row -> cleanup, with a
// verified rollback on any failure. Never throws; every outcome is recorded.
// ---------------------------------------------------------------------------
async function applyItem(item, ctx) {
  const { db, hooks, report, log } = ctx;
  const inPlace = item.sourcePath === item.targetPath;
  // Non-inplace ops (moves, publish-dirty) write a target that did not exist
  // at plan time — if it exists now, something concurrent created it.
  // finish-publish is the exception: its target IS the already-published
  // derivative; its bytes are re-verified instead of its absence.
  const freshTarget = !inPlace && item.op !== 'finish-publish';
  const state = {
    rowCreated: false,
    rowSizeOld: undefined,
    targetFresh: false,
    targetReplaced: false,
    sourceMoved: false,
    sourceDeleted: false,
    stagedWritten: false
  };

  try {
    // ---- 0. preconditions (nothing modified yet — both checks are cheap
    //         and turn concurrent races into a clean per-file failure) -----
    let now;
    try {
      now = fs.readFileSync(item.sourcePath);
    } catch (err) {
      throw new Error(`source_unreadable:${err.code || err.message}`);
    }
    if (!now.equals(item.bytes)) throw new Error('source_changed_since_plan');
    if (freshTarget && lstatOrNull(item.targetPath)) {
      throw new Error('target_appeared_concurrently');
    }

    // ---- verify-placed: row re-check + mode fix, no hooks, no writes else
    if (item.op === 'verify-placed') {
      await verifyRow(item, db, item.bytes.length);
      ensureMode(item.targetPath, item.visibility === 'private' ? 0o600 : 0o644);
      report.totals.completed += 1;
      report.details.completed.push({
        name: item.name,
        op: item.op,
        sha256: item.sha256,
        publishedSha256: item.sha256
      });
      return { ok: true };
    }

    // ---- create-row: the bytes are already correctly placed --------------
    if (item.op === 'create-row') {
      await callHook(hooks, 'before-row', item);
      await db.upload.create({
        data: {
          storageName: item.name,
          visibility: item.visibility,
          ownerId: item.ownerId,
          mimeType: item.mime,
          sizeBytes: item.bytes.length
        }
      });
      state.rowCreated = true;
      await callHook(hooks, 'after-row', item);
      await verifyRow(item, db, item.bytes.length);
      ensureMode(item.targetPath, item.visibility === 'private' ? 0o600 : 0o644);
      report.totals.completed += 1;
      report.details.completed.push({
        name: item.name,
        op: item.op,
        sha256: item.sha256,
        publishedSha256: item.sha256
      });
      return { ok: true };
    }

    // ---- finish-publish: the sanitised derivative is already in public/;
    //      only the row (if the kill landed before it) and the redundant
    //      source remain. Every copy is re-verified before either is touched.
    if (item.op === 'finish-publish') {
      const pub = fs.readFileSync(item.targetPath);
      if (!pub.equals(item.sanitised)) throw new Error('public_derivative_mismatch');
      verifyOrigFile(item);
      await verifyOrigRow(item, db);
      ensureMode(item.targetPath, 0o644);

      await callHook(hooks, 'before-row', item);
      if (!item.row) {
        await db.upload.create({
          data: {
            storageName: item.name,
            visibility: 'public',
            ownerId: item.ownerId,
            mimeType: item.mime,
            sizeBytes: item.sanitised.length
          }
        });
        state.rowCreated = true;
      }
      await callHook(hooks, 'after-row', item);
      await verifyRow(item, db, item.sanitised.length);

      // The source is redundant ONLY now: derivative verified, row verified,
      // preserved original re-verified above.
      await callHook(hooks, 'before-cleanup', item);
      if (lstatOrNull(item.sourcePath)) fs.unlinkSync(item.sourcePath);
      state.sourceDeleted = true;
      if (lstatOrNull(item.sourcePath)) throw new Error('source_still_present_after_cleanup');
      await callHook(hooks, 'after-cleanup', item);

      report.totals.completed += 1;
      report.details.completed.push({
        name: item.name,
        op: item.op,
        sha256: item.sha256,
        publishedSha256: sha256(item.sanitised)
      });
      return { ok: true };
    }

    // ---- moves: publish (rename) first, then the row ---------------------
    if (item.op === 'move-private' || item.op === 'publish-clean') {
      await callHook(hooks, 'before-publish', item);
      if (lstatOrNull(item.targetPath)) throw new Error('target_appeared_concurrently');
      fs.renameSync(item.sourcePath, item.targetPath);
      state.sourceMoved = true;
      await callHook(hooks, 'after-publish', item);

      const want = item.visibility === 'private' ? 0o600 : 0o644;
      ensureMode(item.targetPath, want);
      const moved = fs.readFileSync(item.targetPath);
      if (!moved.equals(item.bytes)) throw new Error('moved_bytes_mismatch');
      if (lstatOrNull(item.sourcePath)) throw new Error('source_still_present');

      await callHook(hooks, 'before-row', item);
      if (!item.row) {
        await db.upload.create({
          data: {
            storageName: item.name,
            visibility: item.visibility,
            ownerId: item.ownerId,
            mimeType: item.mime,
            sizeBytes: item.bytes.length
          }
        });
        state.rowCreated = true;
      }
      await callHook(hooks, 'after-row', item);
      await verifyRow(item, db, item.bytes.length);

      report.totals.completed += 1;
      report.details.completed.push({
        name: item.name,
        op: item.op,
        sha256: item.sha256,
        publishedSha256: item.sha256
      });
      return { ok: true };
    }

    // ==== dirty public evidence: preserve -> stage -> publish -> row -> cleanup ====

    // 1. preserve the ORIGINAL evidence before anything public is touched.
    if (item.origMode === 'fresh') {
      await callHook(hooks, 'before-preserve', item);
      try {
        // O_EXCL: never clobber an original that appeared since planning.
        fs.writeFileSync(item.origPath, item.bytes, { mode: 0o600, flag: 'wx' });
      } catch (err) {
        if (err.code === 'EEXIST') throw new Error('original_appeared_concurrently');
        throw err;
      }
      fs.chmodSync(item.origPath, 0o600);
      verifyOrigFile(item);
      await callHook(hooks, 'after-preserve-file', item);

      await callHook(hooks, 'before-preserve-db', item);
      await db.upload.create({
        data: {
          storageName: item.origName,
          visibility: 'private', // owner-only through the existing /files path
          ownerId: item.ownerId,
          mimeType: item.mime,
          sizeBytes: item.bytes.length
        }
      });
      await verifyOrigRow(item, db);
      await callHook(hooks, 'after-preserve-db', item);
    } else if (item.origMode === 'repairRow') {
      // Interrupted earlier run: original bytes verified present and exact
      // during planning, but the DB row never landed. Repair it, then go on.
      await callHook(hooks, 'before-preserve-db', item);
      await db.upload.create({
        data: {
          storageName: item.origName,
          visibility: 'private',
          ownerId: item.ownerId,
          mimeType: item.mime,
          sizeBytes: item.bytes.length
        }
      });
      await verifyOrigRow(item, db);
      verifyOrigFile(item);
      await callHook(hooks, 'after-preserve-db', item);
    } else {
      // Fully preserved by an earlier (interrupted) run — re-verify both the
      // bytes and the row right before we rely on them.
      verifyOrigFile(item);
      await verifyOrigRow(item, db);
    }

    // 2. stage the sanitised derivative, verified BEFORE publication
    //    (never publish bytes that were not read back from disk first).
    await callHook(hooks, 'before-stage', item);
    fs.writeFileSync(item.stagedPath, item.sanitised, { mode: 0o644 });
    state.stagedWritten = true;
    const staged = fs.readFileSync(item.stagedPath);
    if (!staged.equals(item.sanitised)) throw new Error('staged_derivative_verification_failed');
    await callHook(hooks, 'after-stage', item);

    // 3. publish. In-place: re-read the target first (it is the source —
    //    a concurrent write since planning must abort). Fresh target: it
    //    must still not exist, twice (before this hook and right now, since
    //    renameSync would silently overwrite).
    await callHook(hooks, 'before-publish', item);
    if (inPlace) {
      const t = fs.readFileSync(item.targetPath);
      if (!t.equals(item.bytes)) throw new Error('target_changed_since_plan');
    } else if (lstatOrNull(item.targetPath)) {
      throw new Error('target_appeared_concurrently');
    }
    fs.renameSync(item.stagedPath, item.targetPath);
    state.stagedWritten = false;
    if (inPlace) state.targetReplaced = true;
    else state.targetFresh = true;
    await callHook(hooks, 'after-publish', item);

    const published = fs.readFileSync(item.targetPath);
    if (!published.equals(item.sanitised)) throw new Error('published_bytes_mismatch');
    ensureMode(item.targetPath, 0o644);

    // 4. the public row must describe the bytes now on disk.
    await callHook(hooks, 'before-row', item);
    if (!item.row) {
      await db.upload.create({
        data: {
          storageName: item.name,
          visibility: 'public',
          ownerId: item.ownerId,
          mimeType: item.mime,
          sizeBytes: item.sanitised.length
        }
      });
      state.rowCreated = true;
    } else if (item.rowWillUpdateSize) {
      // Recorded BEFORE the update so a mid-flight failure still rolls the
      // size back to what the row actually held.
      state.rowSizeOld = item.row.sizeBytes;
      await db.upload.update({
        where: { storageName: item.name },
        data: { sizeBytes: item.sanitised.length }
      });
    }
    await callHook(hooks, 'after-row', item);
    await verifyRow(item, db, item.sanitised.length);

    // 5. the preserved original must still be intact AFTER publication.
    verifyOrigFile(item);
    await verifyOrigRow(item, db);

    // 6. cleanup the source last — only now, with the derivative published
    //    and the row verified, is the source (identical bytes are already
    //    preserved at private/<name>.orig<ext>) removable.
    if (!inPlace) {
      await callHook(hooks, 'before-cleanup', item);
      if (lstatOrNull(item.sourcePath)) fs.unlinkSync(item.sourcePath);
      state.sourceDeleted = true;
      if (lstatOrNull(item.sourcePath)) throw new Error('source_still_present_after_cleanup');
      await callHook(hooks, 'after-cleanup', item);
    }
    if (lstatOrNull(item.stagedPath)) throw new Error('staged_file_left_behind');

    report.totals.completed += 1;
    report.details.completed.push({
      name: item.name,
      op: item.op,
      sha256: item.sha256,
      publishedSha256: sha256(item.sanitised)
    });
    return { ok: true };
  } catch (err) {
    return handleFailure(err, item, ctx, state);
  }
}

// ---------------------------------------------------------------------------
// Failure handling: nothing modified -> clean per-file failure (resumable);
// something modified -> verified rollback; rollback failed -> CRITICAL with
// every recoverable copy retained and listed. The preserved original is
// never deleted by either path.
// ---------------------------------------------------------------------------
async function handleFailure(err, item, ctx, state) {
  const { db, hooks, report, log } = ctx;
  const inPlace = item.sourcePath === item.targetPath;
  const modified =
    state.rowCreated ||
    state.targetFresh ||
    state.targetReplaced ||
    state.sourceMoved ||
    state.sourceDeleted ||
    state.rowSizeOld !== undefined;

  if (!modified) {
    // The public surface and the source were never touched. Drop only our
    // own staging file; the preserved original (file and/or row) stays for
    // the next run to resume from.
    if (state.stagedWritten) {
      try {
        fs.unlinkSync(item.stagedPath);
      } catch {
        /* not staged / already gone */
      }
    }
    report.totals.failed += 1;
    report.details.failed.push({ name: item.name, op: item.op, reason: err.message });
    return { ok: false };
  }

  // ---- rollback: reverse order, every step verified by reading it back ----
  const rbErrors = [];

  try {
    await callHook(hooks, 'before-rollback', item);
  } catch (hookErr) {
    rbErrors.push(`before-rollback:${hookErr.message}`);
  }

  if (rbErrors.length === 0) {
    // 1. restore the SOURCE location first (evidence back where it was).
    try {
      if (!inPlace && state.sourceDeleted) {
        fs.writeFileSync(item.sourcePath, item.bytes, { mode: item.sourceMode });
        fs.chmodSync(item.sourcePath, item.sourceMode);
        const back = fs.readFileSync(item.sourcePath);
        if (!back.equals(item.bytes)) throw new Error('source_restore_readback_mismatch');
        if ((fileMode(item.sourcePath) || 0) !== item.sourceMode) {
          throw new Error('source_restore_mode_mismatch');
        }
      }
      if (!inPlace && state.sourceMoved) {
        if (!lstatOrNull(item.targetPath)) throw new Error('move_back_target_missing');
        fs.renameSync(item.targetPath, item.sourcePath);
        fs.chmodSync(item.sourcePath, item.sourceMode);
        const back = fs.readFileSync(item.sourcePath);
        if (!back.equals(item.bytes)) throw new Error('move_back_readback_mismatch');
        if ((fileMode(item.sourcePath) || 0) !== item.sourceMode) {
          throw new Error('move_back_mode_mismatch');
        }
        if (lstatOrNull(item.targetPath)) throw new Error('move_back_target_still_present');
      }
    } catch (e) {
      rbErrors.push(`source_restore:${e.message}`);
    }

    // 2. restore / remove the TARGET (only reached when step 1 was clean).
    if (rbErrors.length === 0) {
      try {
        if (inPlace && state.targetReplaced) {
          fs.writeFileSync(item.targetPath, item.bytes, { mode: item.sourceMode });
          fs.chmodSync(item.targetPath, item.sourceMode);
          const back = fs.readFileSync(item.targetPath);
          if (!back.equals(item.bytes)) throw new Error('inplace_restore_readback_mismatch');
          if ((fileMode(item.targetPath) || 0) !== item.sourceMode) {
            throw new Error('inplace_restore_mode_mismatch');
          }
        }
        if (!inPlace && state.targetFresh) {
          if (lstatOrNull(item.targetPath)) fs.unlinkSync(item.targetPath);
          if (lstatOrNull(item.targetPath)) throw new Error('target_unlink_readback_failed');
        }
      } catch (e) {
        rbErrors.push(`target_restore:${e.message}`);
      }
    }

    // 3. staging residue (never evidence — ours, and only if it survived).
    if (rbErrors.length === 0 && state.stagedWritten) {
      try {
        fs.unlinkSync(item.stagedPath);
      } catch (e) {
        rbErrors.push(`staged_cleanup:${e.message}`);
      }
    }

    // 4. rows created or resized BY THIS RUN. The preserved original's row
    //    is KEPT in every path — it is the evidence record.
    if (rbErrors.length === 0) {
      try {
        if (state.rowCreated) {
          await db.upload.delete({ where: { storageName: item.name } });
          const gone = await db.upload.findUnique({
            where: { storageName: item.name },
            select: { id: true }
          });
          if (gone) throw new Error('row_delete_readback_failed');
        } else if (state.rowSizeOld !== undefined) {
          await db.upload.update({
            where: { storageName: item.name },
            data: { sizeBytes: state.rowSizeOld }
          });
          const back = await db.upload.findUnique({
            where: { storageName: item.name },
            select: { sizeBytes: true }
          });
          if (!back || back.sizeBytes !== state.rowSizeOld) {
            throw new Error('row_size_restore_readback_failed');
          }
        }
      } catch (e) {
        rbErrors.push(`row_restore:${e.message}`);
      }
    }
  }

  if (rbErrors.length === 0) {
    // Restore complete and verified — record it BEFORE the observational
    // after-rollback hook runs, and run that hook in isolation: a hook
    // fault can never reclassify a verified rollback as CRITICAL.
    report.totals.rolledBack += 1;
    report.details.rolledBack.push({
      name: item.name,
      op: item.op,
      reason: err.message,
      restoredSha256: item.sha256,
      verified: true
    });
    try {
      await callHook(hooks, 'after-rollback', item);
    } catch (hookErr) {
      const lg = log && log.error ? log : console;
      lg.error(
        `[backfill] after-rollback hook failed for ${item.name}: ${hookErr.message} ` +
          '(the rollback itself was verified — nothing was left half-changed)'
      );
    }
    return { ok: false, rolledBack: true };
  }

  // ---- CRITICAL: the rollback failed. NOTHING is deleted from here on;
  // every recoverable copy is retained and listed for a human. ----
  const retained = [];
  if (lstatOrNull(item.origPath)) retained.push(item.origPath);
  const origRow = item.origName
    ? await db.upload.findUnique({ where: { storageName: item.origName }, select: { id: true } })
    : null;
  if (origRow) retained.push(`row:${item.origName}`);
  if (lstatOrNull(item.targetPath)) retained.push(item.targetPath);
  if (!inPlace && lstatOrNull(item.sourcePath)) retained.push(item.sourcePath);
  if (item.stagedPath && lstatOrNull(item.stagedPath)) retained.push(item.stagedPath);
  const rowNow = await db.upload.findUnique({
    where: { storageName: item.name },
    select: { id: true }
  });
  if (rowNow) retained.push(`row:${item.name}`);

  report.totals.critical += 1;
  report.details.critical.push({
    name: item.name,
    op: item.op,
    reason: `op failed (${err.message}); rollback failed (${rbErrors.join('; ')})`,
    retained,
    origRowExists: !!origRow
  });
  return { ok: false, critical: true };
}

// ---------------------------------------------------------------------------
// Entry point used by tests and by main(): plan (always read-only), then —
// only when apply=true — execute the plan one file at a time.
// ---------------------------------------------------------------------------
async function runClassify({
  db,
  apply = false,
  hooks = {},
  log = console,
  rootDir,
  publicDir,
  privateDir,
  namePrefix = null
} = {}) {
  if (!db || !rootDir || !publicDir || !privateDir) {
    throw new Error('runClassify requires db, rootDir, publicDir and privateDir');
  }
  const report = newReport(apply);
  const ctx = { db, hooks, log, rootDir, publicDir, privateDir, namePrefix, report };

  const toApply = await planPhase(ctx);

  if (apply) {
    for (const item of toApply) {
      const outcome = await applyItem(item, ctx);
      if (outcome.ok) {
        if (log && log.log) log.log(`[backfill] ${item.op} ${item.name}: completed`);
      } else if (outcome.critical) {
        const c = report.details.critical[report.details.critical.length - 1];
        log.error(`[backfill] CRITICAL ${item.name}: ${c.reason}`);
        log.error(`[backfill]   retained copies: ${c.retained.join(', ')}`);
      } else if (outcome.rolledBack) {
        const r = report.details.rolledBack[report.details.rolledBack.length - 1];
        log.error(`[backfill] ROLLED BACK ${item.name}: ${r.reason} (state restored and verified)`);
      } else {
        const f = report.details.failed[report.details.failed.length - 1];
        log.error(`[backfill] FAILED ${item.name}: ${f.reason} (nothing was published)`);
      }
    }
  } else if (log && log.log) {
    for (const item of toApply) log.log(`[backfill] WOULD ${item.op} ${item.name}`);
  }

  return report;
}

function printReport(report, log = console) {
  const t = report.totals;
  const D = report.details;
  const line = (label, value) => log.log(`[backfill]   ${label.padEnd(32)}: ${value}`);
  const plannedSum = Object.values(t.planned).reduce((a, b) => a + b, 0);

  log.log(
    report.mode === 'dry-run'
      ? '[backfill] DRY RUN — no filesystem or database changes were made'
      : '[backfill] APPLY'
  );
  line('referenced files', t.referenced);
  line('  missing files', t.missingFiles);
  line('  duplicates (manual)', t.duplicates);
  line('  manual review', t.manualReview);
  line('invalid references', t.invalidRefs);
  line('orphans (no ref, no row)', t.orphans);
  line('stale staging residue', t.staleStaging);
  line('planned move-private', t.planned.movePrivate);
  line('planned publish-clean', t.planned.publishClean);
  line('planned publish-dirty', t.planned.publishDirty);
  line('planned publish-dirty-inplace', t.planned.publishDirtyInplace);
  line('planned create-row', t.planned.createRow);
  line('planned finish-publish', t.planned.finishPublish);
  line('planned verify-placed', t.planned.verifyPlaced);

  const printList = (label, arr) => {
    if (arr && arr.length) {
      log.log(`[backfill] ${label} (${arr.length}):`);
      for (const entry of arr) log.log(`[backfill]   - ${entry}`);
    }
  };
  printList('manual review', D.manualReview.map((m) => `${m.name} (${m.reason})`));
  printList(
    'missing files',
    D.missingFiles.map((m) => `${m.name} (rowExists=${m.rowExists})`)
  );
  printList('orphans', D.orphans);
  printList('stale staging', D.staleStaging);
  printList('plan', D.plan.map((p) => `${p.op} ${p.name}`));

  if (report.mode === 'apply') {
    line('completed', t.completed);
    line('failed (nothing published)', t.failed);
    line('rolled back (verified restore)', t.rolledBack);
    line('CRITICAL (rollback failed)', t.critical);
    printList('completed', D.completed.map((c) => `${c.op} ${c.name}`));
    printList('failed', D.failed.map((f) => `${f.name} (${f.reason})`));
    printList('rolled back', D.rolledBack.map((r) => `${r.name} (${r.reason})`));
    printList(
      'CRITICAL',
      D.critical.map((c) => `${c.name} (${c.reason}) retained: ${c.retained.join(', ')}`)
    );
  } else if (plannedSum > 0) {
    log.log('[backfill] re-run with --apply --confirm to execute (originals are preserved first).');
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
async function main(argv = process.argv.slice(2)) {
  // --dry-run is the default and is accepted as an explicit no-op; it also
  // overrides --apply if both are given (the safe direction).
  const apply = argv.includes('--apply') && !argv.includes('--dry-run');
  const confirm = argv.includes('--confirm');

  if (apply && !confirm) {
    console.error('[backfill] REFUSED: --apply requires an explicit safety confirmation.');
    console.error('[backfill]   1. run the dry run and REVIEW its report, then');
    console.error('[backfill]   2. re-run with: --apply --confirm');
    process.exitCode = 2;
    return;
  }

  const envCheck = assessEnvironment(process.env);
  if (apply && !envCheck.safe) {
    console.error('[backfill] REFUSED: unsafe environment — nothing was touched.');
    for (const r of envCheck.reasons) console.error(`[backfill]   - ${r}`);
    process.exitCode = 2;
    return;
  }
  if (!apply && !envCheck.safe) {
    // Dry run is strictly read-only, so it may proceed anywhere — but say so.
    console.log('[backfill] environment assessment (dry run is read-only, proceeding):');
    for (const r of envCheck.reasons) console.log(`[backfill]   - ${r}`);
  }

  // Creating directories is a filesystem modification: only under --apply.
  if (apply) ensureUploadDirs();

  // Required lazily so importing this module (tests) never opens a DB handle.
  const prisma = require('../src/config/prisma');
  try {
    const report = await runClassify({
      db: prisma,
      rootDir: UPLOADS_ROOT,
      publicDir: PUBLIC_DIR,
      privateDir: PRIVATE_DIR,
      apply,
      log: console
    });
    printReport(report, console);
    if (
      apply &&
      (report.totals.failed > 0 || report.totals.rolledBack > 0 || report.totals.critical > 0)
    ) {
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[backfill] FAILED:', err);
    process.exitCode = 1;
  });
}

module.exports = {
  runClassify,
  printReport,
  main
};
