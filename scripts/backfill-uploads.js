#!/usr/bin/env node
// scripts/backfill-uploads.js — one-time migration for EXISTING installs
// (Phase 1 closure, README §9.12 "Upgrade procedure").
//
// Before this remediation every upload was written to uploads/ and served
// anonymously by express.static, so the database had no idea which files were
// public post images and which were private chat attachments. This script
// gives every REFERENCED legacy file an Upload row — the row that authorizes
// all future reads:
//
//   referenced by ≥1 Message.mediaUrl   -> visibility "private"
//   referenced only by Post.imageUrl /
//                 User.avatarPath      -> visibility "public"
//   ownerId = the single unique owner among (post authors, avatar owners,
//             message senders); ambiguous or missing -> null
//
// The file is moved from uploads/ into uploads/public|private/ to match its
// classification. Files on disk that NOTHING references (orphans) are only
// listed: they get no row and are therefore never served (404) until a human
// reviews them — access permissions are never invented from missing metadata.
//
// Idempotent: names that already have a row are skipped (unless their bytes
// still sit in the root, in which case the file is moved into place).
//
// Usage:
//   DATABASE_URL=postgresql://… node scripts/backfill-uploads.js [--dry-run]
//
// Run it BEFORE deploying the new image (or immediately after — public and
// private media keep working either way only once this has run; until then
// legacy files are deliberately not served).
require('dotenv').config();

const fs = require('fs');
const path = require('path');

const prisma = require('../src/config/prisma');
const {
  UPLOADS_ROOT,
  PUBLIC_DIR,
  PRIVATE_DIR,
  EXT_TYPES
} = require('../src/modules/storage/paths');

const DRY_RUN = process.argv.includes('--dry-run');
const FILES_PREFIX = '/files/';

function storageNameOf(url) {
  if (typeof url !== 'string' || !url.startsWith(FILES_PREFIX)) return null;
  const name = url.slice(FILES_PREFIX.length);
  // Same rule as the delivery route: generated names only.
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/.test(name) && !name.includes('..')
    ? name
    : null;
}

function locate(name) {
  for (const dir of [PUBLIC_DIR, PRIVATE_DIR, UPLOADS_ROOT]) {
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* not here */ }
  }
  return null;
}

async function main() {
  const summary = {
    rowsCreated: 0,
    rowsExisting: 0,
    moved: 0,
    missingFile: [],
    skippedInvalidRef: 0,
    orphans: []
  };

  // ---- Collect every referenced legacy name -------------------------------
  // name -> { posts:Set, avatars:Set, messages:Set, senders:Set }
  const refs = new Map();
  const add = (name, kind, id) => {
    if (!name) {
      summary.skippedInvalidRef += 1;
      return;
    }
    if (!refs.has(name)) refs.set(name, { posts: new Set(), avatars: new Set(), messages: new Set(), senders: new Set() });
    refs.get(name)[kind].add(id);
  };

  const posts = await prisma.post.findMany({
    where: { imageUrl: { startsWith: FILES_PREFIX } },
    select: { imageUrl: true, userId: true }
  });
  for (const p of posts) add(storageNameOf(p.imageUrl), 'posts', p.userId);

  const users = await prisma.user.findMany({
    where: { avatarPath: { startsWith: FILES_PREFIX } },
    select: { id: true, avatarPath: true }
  });
  for (const u of users) add(storageNameOf(u.avatarPath), 'avatars', u.id);

  const messages = await prisma.message.findMany({
    where: { mediaUrl: { startsWith: FILES_PREFIX } },
    select: { id: true, mediaUrl: true, senderId: true }
  });
  for (const m of messages) {
    const name = storageNameOf(m.mediaUrl);
    add(name, 'messages', m.id);
    if (name) refs.get(name).senders.add(m.senderId);
  }

  // ---- Create rows / move files ------------------------------------------
  for (const [name, r] of refs) {
    const visibility = r.messages.size > 0 ? 'private' : 'public';

    const owners = new Set([...r.posts, ...r.avatars, ...r.senders]);
    const ownerId = owners.size === 1 ? [...owners][0] : null;

    const existing = await prisma.upload.findUnique({ where: { storageName: name } });
    const fileAt = locate(name);
    const targetDir = visibility === 'public' ? PUBLIC_DIR : PRIVATE_DIR;
    const targetPath = path.join(targetDir, name);

    if (existing) {
      summary.rowsExisting += 1;
      if (fileAt && fileAt !== targetPath) {
        if (!DRY_RUN) {
          fs.renameSync(fileAt, targetPath);
          fs.chmodSync(targetPath, visibility === 'public' ? 0o644 : 0o600);
        }
        summary.moved += 1;
      }
      continue;
    }

    if (!fileAt) {
      // Referenced but the bytes are gone — record it for the operator; no
      // row is created (delivery would 404 either way, but a row without a
      // file would just be noise).
      summary.missingFile.push(name);
      continue;
    }

    const ext = path.extname(name).toLowerCase();
    const sizeBytes = fs.statSync(fileAt).size;

    if (!DRY_RUN) {
      if (fileAt !== targetPath) {
        fs.renameSync(fileAt, targetPath);
        fs.chmodSync(targetPath, visibility === 'public' ? 0o644 : 0o600);
        summary.moved += 1;
      }
      await prisma.upload.create({
        data: {
          storageName: name,
          visibility,
          ownerId,
          mimeType: EXT_TYPES[ext] || 'application/octet-stream',
          sizeBytes
        }
      });
    } else if (fileAt !== targetPath) {
      summary.moved += 1; // would move
    }
    summary.rowsCreated += 1;
  }

  // ---- Orphans: on disk, referenced by nothing ---------------------------
  for (const dir of [UPLOADS_ROOT]) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!refs.has(entry.name)) summary.orphans.push(entry.name);
    }
  }

  console.log(`[backfill] ${DRY_RUN ? 'DRY RUN — no changes written' : 'done'}`);
  console.log(`[backfill] Upload rows created : ${summary.rowsCreated}`);
  console.log(`[backfill] Upload rows existed  : ${summary.rowsExisting}`);
  console.log(`[backfill] files moved          : ${summary.moved}`);
  console.log(`[backfill] referenced but missing on disk: ${summary.missingFile.length}${summary.missingFile.length ? ' → ' + summary.missingFile.join(', ') : ''}`);
  console.log(`[backfill] orphan files (no references — NOT served, review manually): ${summary.orphans.length}${summary.orphans.length ? ' → ' + summary.orphans.join(', ') : ''}`);
  if (summary.skippedInvalidRef) {
    console.log(`[backfill] malformed references skipped: ${summary.skippedInvalidRef}`);
  }
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (err) => {
    console.error('[backfill] FAILED:', err);
    await prisma.$disconnect().catch(() => {});
    process.exit(1);
  });
