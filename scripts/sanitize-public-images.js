#!/usr/bin/env node
// scripts/sanitize-public-images.js — remediation for EXISTING public uploads
// that may still carry sensitive metadata inside the file itself:
//   image/jpeg  EXIF (GPS, Make/Model, serials, embedded thumbnail)
//   image/png   eXIf / tEXt / zTXt / iTXt chunks
//   image/webp  EXIF / XMP RIFF chunks
//   image/gif   comment extensions, Adobe XMP application extensions,
//               plain-text extensions, trailing bytes after the trailer
// (The API layer cannot help: the data lives inside the photograph, not in a
// database column — see src/lib/locationPrivacy.js.)
//
// WHY THIS EXISTS
// ---------------
// The upload route (src/modules/storage/storage.routes.js) sanitises every
// public image BEFORE it reaches uploads/public/. That protects new uploads
// only. Files uploaded BEFORE that change are still world-readable at
// GET /files/<name> with whatever metadata they were uploaded with.
//
// SAFETY RULES (why this is careful, not a migration)
// ----------------------------------------------------
// 1. DRY RUN IS THE DEFAULT and is READ-ONLY: only readdir / lstat / readFile
//    and database SELECTs. Zero filesystem or database modifications without
//    --apply. Safe to run against any database at any time.
// 2. `--apply` REQUIRES TWO GATES, both checked BEFORE anything is touched:
//      a. explicit acknowledgement: `--apply --confirm` — "--confirm" means
//         "I have reviewed the dry-run report"; --apply alone refuses;
//      b. an environment safety check (assessEnvironment) that does NOT
//         trust a single label: DATABASE_URL must be set and parse, its host
//         must be local (localhost / 127.0.0.1 / ::1), its database name
//         must not look like production, and NODE_ENV — when set — must not
//         be "production". ANY unsafe signal refuses the run (exit 2)
//         before a single byte or row is written.
// 3. ORIGINALS ARE PRESERVED BEFORE THE PUBLIC FILE IS TOUCHED, in this
//    order, each step verified before the next begins:
//      a. original bytes -> uploads/private/<name>.orig<ext> (0600, created
//         with O_EXCL so an existing original can never be clobbered);
//      b. PRIVATE Upload row for that original — owner = the public row's
//         owner, visibility private, mime and size recorded;
//      c. read-back verification: file bytes == expected original, mode
//         0600, row exists with the right owner / visibility / mime / size.
// 4. REPLACEMENT IS VERIFIED AND ROLLABLE:
//      a. the sanitised derivative is staged in private/ and read back
//         before publication (never publish unverified bytes);
//      b. an in-memory snapshot of the original public bytes is kept;
//      c. the staged file is renamed over the public file (atomic, same fs);
//      d. the published bytes are re-read and hash-compared against the
//         expected derivative, permissions re-checked, the original and
//         both Upload rows re-verified;
//      e. on ANY failure after (c) the original public bytes are restored
//         from the snapshot and the restore is verified by READING THE
//         BYTES BACK — rollback success is never claimed without that
//         read-back matching the snapshot;
//      f. if the restore itself fails: a CRITICAL error is reported, NOTHING
//         is deleted, and every recoverable copy is retained and listed
//         (the private original file + its row, the public file as it
//         stands, and a private copy of the derivative).
// 5. NOTHING IS EVER DELETED during ordinary remediation — no original, no
//    Upload row, no public file. A failed file is left in place (still
//    visible if it was visible) and reported; the run is re-runnable.
// 6. IDEMPOTENT / INTERRUPTED-RUN SAFE: a run that stopped after preserving
//    the original is resumed by the next run. An existing original is only
//    reused after byte-for-byte comparison against the public bytes AND
//    full verification of its DB record (owner, visibility, mime, size);
//    anything ambiguous (different bytes, owner mismatch, row without file)
//    aborts THAT file and sends it to manual review — nothing is guessed.
// 7. HANDLED-NEVER-AS-SET (manual review, never modified):
//      - public files with no Upload row (owner unknowable);
//      - rows whose owner is missing (ownerId null) or whose preserved
//        original has a different owner;
//      - size / content disagreement between row and disk;
//      - malformed containers the sanitizer refuses to walk;
//      - unsupported formats — PDF publication is RESTRICTED
//        (storage.routes.js returns 415 pdf_publication_restricted; public
//        PDFs are reported here for an operator decision, never rewritten);
//      - stray .orig files in uploads/public/, stale .sanitize-tmp files
//        with no corresponding public file.
//
// REPORT CATEGORIES (printed by the dry run; every file falls in exactly one
// bucket, so the buckets sum to `public files inspected`):
//   public files inspected | supported images | requiring sanitization |
//   already sanitized | unsupported formats | invalid/malformed |
//   missing DB records | missing files | ownership inconsistencies |
//   integrity inconsistencies | estimated changes | files needing manual review
//
// ORDERING (documented plan, NOT executed by this repository's tests):
//   1. node scripts/backfill-uploads.js        — classify legacy root files
//                                                into uploads/{public,private}
//                                                and give referenced files an
//                                                Upload row (the row is what
//                                                authorises reads);
//   2. node scripts/sanitize-public-images.js  — dry-run first, review the
//                                                report, then --apply --confirm.
//   Running them in the other order would leave files that the backfill later
//   moves into public/ unsanitised — hence: backfill first, sanitise second.
//
// Usage:
//   DATABASE_URL=postgresql://… node scripts/sanitize-public-images.js                    # DRY RUN (read-only)
//   DATABASE_URL=postgresql://… node scripts/sanitize-public-images.js --apply --confirm # execute
//
// Exit codes: 0 = ok (dry run always, or apply with no failures);
//             1 = apply finished but some files failed / went critical;
//             2 = --apply refused (missing --confirm or unsafe environment).
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { PUBLIC_DIR, PRIVATE_DIR, ensureUploadDirs } = require('../src/modules/storage/paths');
const { isSanitizableImage, sanitizeImage } = require('../src/lib/imageSanitizer');
const { sniffMime } = require('../src/lib/fileType');

// "<name>.orig<ext>" — the preserved original of a public file.
const ORIGINAL_RE = /\.orig\.[^.]+$/;
// "<name>.sanitize-tmp" — staging name for a derivative not yet published.
const STAGING_SUFFIX = '.sanitize-tmp';
// "<name>.sanitize-failed<ext>" — retained derivative after a CRITICAL run.
const FAILED_SUFFIX = '.sanitize-failed';

function originalNameOf(name) {
  const ext = path.extname(name);
  return name.slice(0, name.length - ext.length) + '.orig' + ext;
}

function failedNameOf(name) {
  const ext = path.extname(name);
  return name.slice(0, name.length - ext.length) + FAILED_SUFFIX + ext;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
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

// ---------------------------------------------------------------------------
// Environment safety check for --apply.
//
// Deliberately production-independent: it does not trust NODE_ENV alone (a
// production host can mislabel it) and it does not trust a config file (which
// may be absent or stale). It inspects the ACTUAL target — the database URL
// really in the environment — plus every other signal available, and refuses
// if ANY of them looks unsafe. Returns { safe, reasons }.
// ---------------------------------------------------------------------------
function assessEnvironment(env = process.env) {
  const reasons = [];
  const raw = env.DATABASE_URL;
  if (!raw) {
    reasons.push('DATABASE_URL is not set — target unknown');
  } else {
    let u = null;
    try {
      u = new URL(raw);
    } catch {
      reasons.push('DATABASE_URL is not a valid URL — target unknown');
    }
    if (u) {
      const host = String(u.hostname || '').toLowerCase();
      if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
        reasons.push(
          `database host "${host}" is not local — refusing to modify a possibly-production database`
        );
      }
      const dbName = String(u.pathname || '').replace(/^\//, '');
      if (!dbName) {
        reasons.push('DATABASE_URL names no database — target unknown');
      } else if (/prod/i.test(dbName)) {
        reasons.push(`database name "${dbName}" looks like production`);
      }
    }
  }
  if (String(env.NODE_ENV || '').toLowerCase() === 'production') {
    reasons.push('NODE_ENV is "production"');
  }
  return { safe: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------
function newReport(apply) {
  return {
    mode: apply ? 'apply' : 'dry-run',
    totals: {
      inspected: 0,
      publicRows: 0,
      publicFilesOnDisk: 0,
      supportedImages: 0,
      requiringSanitization: 0,
      alreadySanitized: 0,
      unsupportedFormats: 0,
      invalidMalformed: 0,
      missingDbRecords: 0,
      missingFiles: 0,
      ownershipInconsistencies: 0,
      integrityInconsistencies: 0,
      staleStaging: 0,
      strayOriginals: 0,
      estimatedChangeFiles: 0,
      estimatedChangeBytes: 0,
      manualReview: 0,
      // apply-mode results
      remediated: 0,
      failed: 0,
      rolledBack: 0,
      critical: 0
    },
    details: {
      requiringSanitization: [],
      alreadySanitized: [],
      unsupportedFormats: [],
      invalidMalformed: [],
      missingDbRecords: [],
      missingFiles: [],
      ownershipInconsistencies: [],
      integrityInconsistencies: [],
      staleStaging: [],
      strayOriginals: [],
      manualReview: [], // { name, reason }
      remediated: [], // full verification records
      failed: [], // { name, reason, publicChanged }
      rolledBack: [], // { name, reason, restoredSha256 }
      critical: [] // { name, reason, retained: [paths] }
    }
  };
}

function noteManual(report, name, reason) {
  report.totals.manualReview += 1;
  report.details.manualReview.push({ name, reason });
}

async function callHook(hooks, point, item) {
  const fn = hooks[point];
  if (typeof fn === 'function') await fn(point, item);
}

// ---------------------------------------------------------------------------
// Classification (READ-ONLY — used by both dry run and apply).
//
// Every public file ends up in exactly one bucket; the buckets sum to
// `inspected`. Only `requiringSanitization` files are ever written, and only
// after every preservation precondition has been verified.
// ---------------------------------------------------------------------------
async function classifyFile(name, ctx) {
  const { publicDir, privateDir, rowByName, db, report } = ctx;
  report.totals.inspected += 1;

  // --- residue / strays: never touched -----------------------------------
  if (ORIGINAL_RE.test(name)) {
    report.totals.strayOriginals += 1;
    report.details.strayOriginals.push(name);
    noteManual(report, name, 'original_file_in_public_dir');
    return null;
  }
  if (name.endsWith(STAGING_SUFFIX)) {
    report.totals.staleStaging += 1;
    report.details.staleStaging.push(name);
    const target = name.slice(0, name.length - STAGING_SUFFIX.length);
    const targetExists = lstatOrNull(path.join(publicDir, target)) !== null;
    if (!targetExists) {
      // Orphaned staging file: its public counterpart is gone, so no run will
      // ever overwrite it. Keep it (never delete) and ask a human.
      noteManual(report, name, 'orphaned_staging_file');
    }
    // With a live counterpart it is simply overwritten by the next --apply.
    return null;
  }

  const row = rowByName.get(name);
  if (!row) {
    report.totals.missingDbRecords += 1;
    report.details.missingDbRecords.push(name);
    noteManual(report, name, 'no_upload_row_owner_unknown');
    return null;
  }

  const publicPath = path.join(publicDir, name);
  const st = lstatOrNull(publicPath);
  if (!st) {
    report.totals.missingFiles += 1;
    report.details.missingFiles.push(name);
    noteManual(report, name, 'row_without_file');
    return null;
  }
  if (!st.isFile()) {
    report.totals.integrityInconsistencies += 1;
    report.details.integrityInconsistencies.push(`${name} (not_a_regular_file)`);
    noteManual(report, name, 'not_a_regular_file');
    return null;
  }

  let bytes;
  try {
    bytes = fs.readFileSync(publicPath);
  } catch (err) {
    report.totals.integrityInconsistencies += 1;
    report.details.integrityInconsistencies.push(`${name} (unreadable:${err.code})`);
    noteManual(report, name, `unreadable:${err.code}`);
    return null;
  }

  const mime = String(row.mimeType || '').toLowerCase();
  if (!isSanitizableImage(mime)) {
    report.totals.unsupportedFormats += 1;
    report.details.unsupportedFormats.push(`${name} (${mime || 'no-mime'})`);
    noteManual(report, name, `unsupported_format:${mime || 'no-mime'}`);
    return null;
  }
  report.totals.supportedImages += 1;

  const sniffed = sniffMime(bytes);
  if (sniffed !== mime) {
    report.totals.integrityInconsistencies += 1;
    report.details.integrityInconsistencies.push(
      `${name} (content_mime_mismatch:row=${mime},disk=${sniffed})`
    );
    noteManual(report, name, `content_mime_mismatch:${sniffed}`);
    return null;
  }
  if (row.sizeBytes != null && row.sizeBytes !== bytes.length) {
    report.totals.integrityInconsistencies += 1;
    report.details.integrityInconsistencies.push(
      `${name} (size_mismatch:db=${row.sizeBytes},disk=${bytes.length})`
    );
    noteManual(report, name, `size_mismatch:db=${row.sizeBytes},disk=${bytes.length}`);
    return null;
  }
  if (!row.ownerId) {
    // Without an owner the preserved original could not be given a correct
    // PRIVATE row — preservation would produce unreadable or wrongly-owned
    // evidence. Abort this file, change nothing.
    report.totals.ownershipInconsistencies += 1;
    report.details.ownershipInconsistencies.push(`${name} (public_row_has_no_owner)`);
    noteManual(report, name, 'public_row_has_no_owner');
    return null;
  }

  const result = sanitizeImage(bytes, mime);
  if (!result.ok) {
    report.totals.invalidMalformed += 1;
    report.details.invalidMalformed.push(`${name} (${result.reason})`);
    noteManual(report, name, `invalid_malformed:${result.reason}`);
    return null;
  }
  if (!result.changed) {
    report.totals.alreadySanitized += 1;
    report.details.alreadySanitized.push(name);
    return null;
  }

  // --- requires sanitization: verify every preservation precondition ------
  const origName = originalNameOf(name);
  const origPath = path.join(privateDir, origName);
  const origRow = await db.upload.findUnique({
    where: { storageName: origName },
    select: {
      id: true,
      storageName: true,
      visibility: true,
      ownerId: true,
      mimeType: true,
      sizeBytes: true
    }
  });
  const origSt = lstatOrNull(origPath);

  let mode = 'fresh'; // fresh | resumable | repairRow
  if (origSt || origRow) {
    if (origSt && !origSt.isFile()) {
      report.totals.integrityInconsistencies += 1;
      report.details.integrityInconsistencies.push(`${origName} (not_a_regular_file)`);
      noteManual(report, name, 'original_not_a_regular_file');
      return null;
    }
    if (origRow && !origSt) {
      // A row claiming bytes that are not on disk: integrity uncertain.
      report.totals.integrityInconsistencies += 1;
      report.details.integrityInconsistencies.push(`${origName} (row_without_file)`);
      noteManual(report, name, 'original_row_without_file');
      return null;
    }
    if (origRow) {
      if (origRow.ownerId !== row.ownerId) {
        report.totals.ownershipInconsistencies += 1;
        report.details.ownershipInconsistencies.push(
          `${origName} (owner_mismatch:original=${origRow.ownerId},public=${row.ownerId})`
        );
        noteManual(report, name, 'original_owner_mismatch');
        return null;
      }
      if (origRow.visibility !== 'private') {
        report.totals.ownershipInconsistencies += 1;
        report.details.ownershipInconsistencies.push(
          `${origName} (visibility=${origRow.visibility})`
        );
        noteManual(report, name, 'original_row_not_private');
        return null;
      }
      if (origRow.mimeType !== mime) {
        report.totals.integrityInconsistencies += 1;
        report.details.integrityInconsistencies.push(
          `${origName} (mime_mismatch:row=${origRow.mimeType},expected=${mime})`
        );
        noteManual(report, name, 'original_mime_mismatch');
        return null;
      }
      if (origRow.sizeBytes != null && origRow.sizeBytes !== bytes.length) {
        report.totals.integrityInconsistencies += 1;
        report.details.integrityInconsistencies.push(
          `${origName} (size_mismatch:row=${origRow.sizeBytes},public=${bytes.length})`
        );
        noteManual(report, name, 'original_size_mismatch');
        return null;
      }
    }
    if (origSt) {
      let kept;
      try {
        kept = fs.readFileSync(origPath);
      } catch (err) {
        report.totals.integrityInconsistencies += 1;
        report.details.integrityInconsistencies.push(`${origName} (unreadable:${err.code})`);
        noteManual(report, name, `original_unreadable:${err.code}`);
        return null;
      }
      if (!kept.equals(bytes)) {
        // The existing original does not match the bytes we are about to
        // replace — the pair is ambiguous (interrupted run? manual copy?).
        // Abort safely; a human decides.
        report.totals.integrityInconsistencies += 1;
        report.details.integrityInconsistencies.push(`${origName} (original_bytes_differ)`);
        noteManual(report, name, 'original_bytes_differ');
        return null;
      }
      mode = origRow ? 'resumable' : 'repairRow';
    }
  }

  report.totals.requiringSanitization += 1;
  report.totals.estimatedChangeFiles += 1;
  report.totals.estimatedChangeBytes += bytes.length - result.buffer.length;
  report.details.requiringSanitization.push(
    `${name} (${bytes.length}B -> ${result.buffer.length}B, ${mode})`
  );

  return {
    name,
    publicPath,
    origName,
    origPath,
    mode,
    row,
    bytes,
    sanitised: result.buffer,
    shaBefore: sha256(bytes),
    shaAfter: sha256(result.buffer)
  };
}

// ---------------------------------------------------------------------------
// Apply one file: preserve → stage → replace → verify (→ rollback on error).
// Never throws; every outcome is recorded in the report.
// ---------------------------------------------------------------------------
async function applyFile(item, ctx) {
  const { db, hooks, report, privateDir, log } = ctx;
  const { name, publicPath, origName, origPath, row, bytes, sanitised } = item;
  const stagedPath = path.join(privateDir, name + STAGING_SUFFIX);
  let replaced = false;
  let publicRowTouched = false;

  const verifyOriginalFile = () => {
    const st = lstatOrNull(origPath);
    if (!st || !st.isFile()) throw new Error('original_file_missing');
    if ((st.mode & 0o777) !== 0o600) {
      fs.chmodSync(origPath, 0o600);
      if ((fileMode(origPath) || 0) !== 0o600) throw new Error('original_permission_fix_failed');
    }
    const kept = fs.readFileSync(origPath);
    if (!kept.equals(bytes)) throw new Error('original_bytes_mismatch');
  };

  const verifyOrigRow = async () => {
    const r = await db.upload.findUnique({
      where: { storageName: origName },
      select: {
        id: true,
        storageName: true,
        visibility: true,
        ownerId: true,
        mimeType: true,
        sizeBytes: true
      }
    });
    if (!r) throw new Error('original_row_missing');
    if (r.visibility !== 'private') throw new Error('original_row_not_private');
    if (r.ownerId !== row.ownerId) throw new Error('original_row_owner_mismatch');
    if (r.mimeType !== String(row.mimeType || '').toLowerCase()) {
      throw new Error('original_row_mime_mismatch');
    }
    if (r.sizeBytes != null && r.sizeBytes !== bytes.length) {
      throw new Error('original_row_size_mismatch');
    }
    return r;
  };

  try {
    // ---- 1. preserve the original BEFORE touching the public file --------
    if (item.mode === 'fresh') {
      await callHook(hooks, 'before-preserve', item);
      try {
        // O_EXCL: never clobber an original that appeared since classification.
        fs.writeFileSync(origPath, bytes, { mode: 0o600, flag: 'wx' });
      } catch (err) {
        if (err.code === 'EEXIST') throw new Error('original_appeared_concurrently');
        throw err;
      }
      fs.chmodSync(origPath, 0o600);
      verifyOriginalFile();
      await callHook(hooks, 'after-preserve-file', item);

      await callHook(hooks, 'before-preserve-db', item);
      await db.upload.create({
        data: {
          storageName: origName,
          visibility: 'private', // owner-only through the existing /files path
          ownerId: row.ownerId, // correct owner: the public row's owner
          mimeType: String(row.mimeType || '').toLowerCase(),
          sizeBytes: bytes.length
        }
      });
      await verifyOrigRow();
      await callHook(hooks, 'after-preserve-db', item);
    } else if (item.mode === 'repairRow') {
      // Interrupted earlier run: original bytes verified present and exact,
      // but the DB row never landed. Repair it, then continue.
      await callHook(hooks, 'before-preserve-db', item);
      await db.upload.create({
        data: {
          storageName: origName,
          visibility: 'private',
          ownerId: row.ownerId,
          mimeType: String(row.mimeType || '').toLowerCase(),
          sizeBytes: bytes.length
        }
      });
      await verifyOrigRow();
      verifyOriginalFile();
      await callHook(hooks, 'after-preserve-db', item);
    } else {
      // Fully preserved by an earlier (interrupted) run — re-verify both the
      // bytes and the row right before we rely on them.
      verifyOriginalFile();
      await verifyOrigRow();
    }

    // ---- 2. stage the sanitised derivative, verified BEFORE publication ---
    await callHook(hooks, 'before-stage', item);
    fs.writeFileSync(stagedPath, sanitised, { mode: 0o644 });
    fs.chmodSync(stagedPath, 0o644);
    const stagedBytes = fs.readFileSync(stagedPath);
    if (!stagedBytes.equals(sanitised)) throw new Error('staged_derivative_verification_failed');
    await callHook(hooks, 'after-stage', item);

    // ---- 3. replace the public file (atomic rename, same filesystem) ------
    await callHook(hooks, 'before-replace', item);
    fs.renameSync(stagedPath, publicPath);
    replaced = true;
    await callHook(hooks, 'after-replace', item);

    // ---- 4. verify the publication ---------------------------------------
    const published = fs.readFileSync(publicPath);
    if (!published.equals(sanitised)) throw new Error('published_bytes_mismatch');
    if ((fileMode(publicPath) || 0) !== 0o644) {
      fs.chmodSync(publicPath, 0o644);
      if ((fileMode(publicPath) || 0) !== 0o644) throw new Error('public_permission_fix_failed');
    }
    verifyOriginalFile();
    const origRowNow = await verifyOrigRow();

    // The public row must describe the bytes that are now on disk: after a
    // replacement the file is SHORTER than the record claims. A stale
    // sizeBytes would make every later run flag this file as an integrity
    // mismatch instead of "already sanitised" (breaking idempotency) and
    // would leave the record disagreeing with the served file.
    if (row.sizeBytes !== sanitised.length) {
      await db.upload.update({
        where: { id: row.id },
        data: { sizeBytes: sanitised.length }
      });
      publicRowTouched = true;
    }
    const publicRowNow = await db.upload.findUnique({
      where: { storageName: name },
      select: { id: true, visibility: true, ownerId: true, mimeType: true, sizeBytes: true }
    });
    if (!publicRowNow) throw new Error('public_row_missing');
    if (publicRowNow.sizeBytes !== sanitised.length) throw new Error('public_row_size_not_updated');
    if (publicRowNow.visibility !== 'public') throw new Error('public_row_visibility_changed');
    if (publicRowNow.ownerId !== row.ownerId) throw new Error('public_row_owner_changed');
    await callHook(hooks, 'after-verify', item);

    report.totals.remediated += 1;
    report.details.remediated.push({
      name,
      bytesBefore: bytes.length,
      bytesAfter: sanitised.length,
      sha256Before: sha256(bytes),
      sha256After: sha256(sanitised),
      originalPath: origPath,
      originalSha256: sha256(bytes),
      originalMode: '0600',
      publicMode: '0644',
      originalRowId: origRowNow.id,
      originalRowVerified: true,
      publicRowSize: publicRowNow.sizeBytes,
      publicRowSizeMatchesPublishedBytes: publicRowNow.sizeBytes === sanitised.length
    });
    return { ok: true };
  } catch (err) {
    // ---- failure handling -------------------------------------------------
    if (!replaced) {
      // The public file was never touched — it still holds exactly what it
      // held before. Drop only our own staging file (never an original).
      try {
        fs.unlinkSync(stagedPath);
      } catch {
        /* not staged */
      }
      report.totals.failed += 1;
      report.details.failed.push({ name, reason: err.message, publicChanged: false });
      return { ok: false };
    }

    // The public file WAS replaced: restore the original bytes from the
    // snapshot and verify the restore by reading it back. Success is only
    // reported when the read-back matches byte-for-byte.
    try {
      await callHook(hooks, 'before-rollback', item);
      fs.writeFileSync(publicPath, bytes, { mode: 0o644 });
      fs.chmodSync(publicPath, 0o644);
      const restored = fs.readFileSync(publicPath);
      if (!restored.equals(bytes)) throw new Error('rollback_readback_mismatch');
      if ((fileMode(publicPath) || 0) !== 0o644) throw new Error('rollback_mode_mismatch');
      if (publicRowTouched) {
        // The public row's size was already advanced — put it back so the
        // record matches the restored bytes (verified by re-read).
        await db.upload.update({ where: { id: row.id }, data: { sizeBytes: bytes.length } });
        const back = await db.upload.findUnique({
          where: { storageName: name },
          select: { sizeBytes: true }
        });
        if (!back || back.sizeBytes !== bytes.length) throw new Error('public_row_size_restore_failed');
      }
      // The restore is DONE and verified. Record it BEFORE the observational
      // after-rollback hook runs, and run that hook in isolation: a hook
      // fault cannot un-restore bytes that are already back on disk, and it
      // must never reclassify a successful rollback as CRITICAL (which would
      // claim the original was lost when it was not).
      report.totals.rolledBack += 1;
      report.details.rolledBack.push({
        name,
        reason: err.message,
        restoredSha256: sha256(restored),
        verifiedAgainstSnapshot: true
      });
      try {
        await callHook(hooks, 'after-rollback', item);
      } catch (hookErr) {
        const lg = log && log.error ? log : console;
        lg.error(
          `[sanitize] after-rollback hook failed for ${name}: ${hookErr.message} ` +
          '(the rollback itself was verified — public bytes restored)'
        );
      }
      return { ok: false, rolledBack: true };
    } catch (rbErr) {
      // CRITICAL: the public file could not be restored. Delete NOTHING.
      // Retain and list every recoverable copy so a human can finish the job.
      const retained = [];
      if (lstatOrNull(origPath)) retained.push(origPath); // private original
      const failedPath = path.join(privateDir, failedNameOf(name));
      try {
        // Keep the derivative too, so no verified work is lost.
        fs.writeFileSync(failedPath, sanitised, { mode: 0o600 });
        fs.chmodSync(failedPath, 0o600);
        retained.push(failedPath);
      } catch {
        /* best effort — the in-memory derivative is re-derivable anyway */
      }
      if (lstatOrNull(publicPath)) retained.push(publicPath); // as it stands
      report.totals.critical += 1;
      report.details.critical.push({
        name,
        reason: `replacement failed (${err.message}); rollback failed (${rbErr.message})`,
        retained
      });
      return { ok: false, critical: true };
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point. Inject everything (dirs, db, hooks) so tests can drive it
// against temp directories and a guarded test database with fault injection.
// ---------------------------------------------------------------------------
async function runBackfill({ publicDir, privateDir, db, apply = false, hooks = {}, log = console, namePrefix = null } = {}) {
  if (!publicDir || !privateDir || !db) {
    throw new Error('runBackfill requires publicDir, privateDir and db');
  }
  const report = newReport(apply);

  // Optional scope limiter (e.g. "only the files of batch X"): applied to
  // BOTH the row query and the directory listing. Unset = the whole public
  // surface, which is what production runs use.
  const rowWhere = { visibility: 'public' };
  if (namePrefix) rowWhere.storageName = { startsWith: namePrefix };
  const rows = await db.upload.findMany({
    where: rowWhere,
    select: {
      id: true,
      storageName: true,
      visibility: true,
      ownerId: true,
      mimeType: true,
      sizeBytes: true,
      createdAt: true
    },
    orderBy: { createdAt: 'asc' }
  });
  report.totals.publicRows = rows.length;
  const rowByName = new Map(rows.map((r) => [r.storageName, r]));

  let diskNames = [];
  try {
    diskNames = fs.readdirSync(publicDir);
  } catch {
    diskNames = []; // no public dir yet -> nothing to inspect (and none created)
  }
  if (namePrefix) diskNames = diskNames.filter((n) => n.startsWith(namePrefix));
  report.totals.publicFilesOnDisk = diskNames.length;

  const names = [...new Set([...diskNames, ...rowByName.keys()])].sort();
  const ctx = { publicDir, privateDir, rowByName, db, report, hooks, log };

  const toApply = [];
  for (const name of names) {
    const item = await classifyFile(name, ctx);
    if (item) toApply.push(item);
  }

  if (apply) {
    for (const item of toApply) {
      const outcome = await applyFile(item, ctx);
      if (outcome.ok) {
        log.log(`[sanitize] remediated ${item.name}: ${item.bytes.length}B -> ${item.shaAfter.slice(0, 12)}… ` +
          `(original preserved at ${path.basename(item.origPath)}, 0600, private row verified)`);
      } else if (outcome.critical) {
        const c = report.details.critical[report.details.critical.length - 1];
        log.error(`[sanitize] CRITICAL ${item.name}: ${c.reason}`);
        log.error(`[sanitize]   retained copies: ${c.retained.join(', ')}`);
      } else if (outcome.rolledBack) {
        const r = report.details.rolledBack[report.details.rolledBack.length - 1];
        log.error(`[sanitize] ROLLED BACK ${item.name}: ${r.reason} (public bytes restored and verified)`);
      } else {
        const f = report.details.failed[report.details.failed.length - 1];
        log.error(`[sanitize] FAILED ${item.name}: ${f.reason} (public file unchanged)`);
      }
    }
  } else if (toApply.length > 0 && log && log.log) {
    for (const item of toApply) {
      log.log(
        `[sanitize] WOULD remediate ${item.name}: ${item.bytes.length}B -> ${item.sanitised.length}B ` +
          `(${item.mode}; original would be preserved at ${path.basename(item.origPath)})`
      );
    }
  }

  return report;
}

function printReport(report, log = console) {
  const t = report.totals;
  const D = report.details;
  const line = (label, value) => log.log(`[sanitize]   ${label.padEnd(34)}: ${value}`);

  log.log(
    report.mode === 'dry-run'
      ? '[sanitize] DRY RUN — no filesystem or database changes were made'
      : '[sanitize] APPLY'
  );
  line('public files inspected', t.inspected);
  line('  public Upload rows', t.publicRows);
  line('  files on disk', t.publicFilesOnDisk);
  line('supported images', t.supportedImages);
  line('requiring sanitization', t.requiringSanitization);
  line('already sanitized', t.alreadySanitized);
  line('unsupported formats', t.unsupportedFormats);
  line('invalid / malformed', t.invalidMalformed);
  line('missing DB records', t.missingDbRecords);
  line('missing files (row w/o disk)', t.missingFiles);
  line('ownership inconsistencies', t.ownershipInconsistencies);
  line('integrity inconsistencies', t.integrityInconsistencies);
  line('stale staging files', t.staleStaging);
  line('stray .orig files in public/', t.strayOriginals);
  line('estimated changes (files)', t.estimatedChangeFiles);
  line('estimated changes (bytes)', t.estimatedChangeBytes);
  line('files needing manual review', t.manualReview);

  const printList = (label, arr) => {
    if (arr && arr.length) {
      log.log(`[sanitize] ${label} (${arr.length}):`);
      for (const entry of arr) log.log(`[sanitize]   - ${entry}`);
    }
  };
  printList('unsupported formats', D.unsupportedFormats);
  printList('invalid / malformed', D.invalidMalformed);
  printList('missing DB records', D.missingDbRecords);
  printList('missing files', D.missingFiles);
  printList('ownership inconsistencies', D.ownershipInconsistencies);
  printList('integrity inconsistencies', D.integrityInconsistencies);
  printList('stale staging files', D.staleStaging);
  printList('stray .orig files', D.strayOriginals);
  printList('manual review', D.manualReview.map((m) => `${m.name} (${m.reason})`));

  if (report.mode === 'apply') {
    line('remediated', t.remediated);
    line('rolled back (verified restore)', t.rolledBack);
    line('failed (public unchanged)', t.failed);
    line('CRITICAL (rollback failed)', t.critical);
    printList('remediated', D.remediated.map(
      (r) => `${r.name} ${r.sha256Before.slice(0, 12)}… -> ${r.sha256After.slice(0, 12)}… ` +
        `(orig ${r.originalMode}, row #${r.originalRowId} verified)`
    ));
    printList('rolled back', D.rolledBack.map((r) => `${r.name} (${r.reason})`));
    printList('failed', D.failed.map((f) => `${f.name} (${f.reason})`));
    printList('CRITICAL', D.critical.map((c) => `${c.name} (${c.reason}) retained: ${c.retained.join(', ')}`));
  } else if (t.requiringSanitization > 0) {
    log.log('[sanitize] re-run with --apply --confirm to execute (originals are preserved first).');
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
async function main(argv = process.argv.slice(2)) {
  const apply = argv.includes('--apply');
  const confirm = argv.includes('--confirm');

  if (apply && !confirm) {
    console.error('[sanitize] REFUSED: --apply requires an explicit safety confirmation.');
    console.error('[sanitize]   1. run the dry run and REVIEW its report, then');
    console.error('[sanitize]   2. re-run with: --apply --confirm');
    process.exitCode = 2;
    return;
  }

  const envCheck = assessEnvironment(process.env);
  if (apply && !envCheck.safe) {
    console.error('[sanitize] REFUSED: unsafe environment — nothing was touched.');
    for (const r of envCheck.reasons) console.error(`[sanitize]   - ${r}`);
    process.exitCode = 2;
    return;
  }
  if (!apply && !envCheck.safe) {
    // Dry run is strictly read-only, so it may proceed anywhere — but say so.
    console.log('[sanitize] environment assessment (dry run is read-only, proceeding):');
    for (const r of envCheck.reasons) console.log(`[sanitize]   - ${r}`);
  }

  // Creating directories is a filesystem modification: only under --apply.
  if (apply) ensureUploadDirs();

  // Required lazily so importing this module (tests) never opens a DB handle.
  const prisma = require('../src/config/prisma');
  try {
    const report = await runBackfill({
      publicDir: PUBLIC_DIR,
      privateDir: PRIVATE_DIR,
      db: prisma,
      apply,
      log: console
    });
    printReport(report, console);
    if (apply && (report.totals.failed > 0 || report.totals.critical > 0)) {
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[sanitize] FAILED:', err);
    process.exitCode = 1;
  });
}

module.exports = {
  runBackfill,
  assessEnvironment,
  originalNameOf,
  failedNameOf,
  sha256,
  STAGING_SUFFIX,
  printReport,
  main
};
