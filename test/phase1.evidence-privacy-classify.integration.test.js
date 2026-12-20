// test/phase1.evidence-privacy-classify.integration.test.js
// §5 of the evidence-privacy remediation: integration suite for
// scripts/backfill-uploads.js — the legacy-file classifier (README §9.12).
//
// Every test drives the script's exported runClassify() against its OWN
// temp directory tree (root/public/private) and the ISOLATED, guarded test
// database, so no real uploads/ file is ever read or written by this suite.
// References (Post.imageUrl / User.avatarPath / Message.mediaUrl) are real
// database rows scoped by the scene's unique name prefix, classification is
// observed through the report, and filesystem outcomes are verified by
// reading the actual bytes back — rollback is never simulated.
//
//   CL-1   dry run reports the whole plan and makes ZERO fs/db changes
//   CL-2   CLI: --apply needs --confirm and refuses unsafe targets (exit 2)
//   CL-3   private evidence is moved (not rewritten) with a PRIVATE row
//   CL-4   a clean public file is published byte-identically (avatar ref)
//   CL-5   a dirty public file: original preserved (0600 + row), derivative
//          sanitised and published, source cleaned up last
//   CL-6   a dirty file already in public/ is replaced in place
//   CL-7   repeated apply is idempotent (second run = verify-placed only)
//   CL-8   fault matrix over all 12 forward hooks (publish-dirty) plus the
//          4 move hooks: every fault -> safe outcome -> resume completes
//   CL-9   fault BEFORE rollback -> CRITICAL, every copy retained + listed
//   CL-10  fault in the observational after-rollback hook -> still a
//          verified ROLLBACK, never a false CRITICAL
//   CL-11  a target created concurrently is never clobbered; the rerun
//          reports duplicate_copies instead of merging
//   CL-12  a public PDF is refused (no row, fail closed) while a private
//          PDF is moved behind authorization
//   CL-13  malformed public image -> manual review, no row, untouched
//   CL-14  content/extension mismatch -> manual review, no row, untouched
//   CL-15  ownership: ambiguous owner on dirty public -> manual; a row that
//          disagrees with the classification -> manual, row untouched
//   CL-16  missing files (with/without rows), duplicates and invalid
//          references are reported, never guessed at
//   CL-17  a publish killed between publication and source cleanup (state
//          constructed byte-exactly as a SIGKILL leaves it) is FINISHED by
//          the next run; unprovable duplicates stay manual; every
//          finish-publish hook fault -> safe outcome -> resume
//
// Database safety: identical guard to the other integration suites.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');
const { jpegApp1Count } = require('./helpers/containers');
const { runClassify, main } = require('../scripts/backfill-uploads');
const { originalNameOf, STAGING_SUFFIX, sha256 } = require('../scripts/sanitize-public-images');
const { sanitizeImage } = require('../src/lib/imageSanitizer');

const REPO_ROOT = path.join(__dirname, '..');

// ---------------------------------------------------------------------------
// Safety guard (runs at load): REFUSE missing/unsafe targets outright.
// ---------------------------------------------------------------------------
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

let testDbInfo;
try {
  testDbInfo = assertSafeTestDatabase({ testUrl: TEST_DATABASE_URL });
} catch (err) {
  throw new Error(
    'Integration test safety guard refused execution — fix the configuration (see README §2.1):\n' +
      err.message
  );
}

function probeDb(testUrl) {
  const script =
    "require('dotenv').config();" +
    "const p=require('./src/config/prisma');" +
    "p.$queryRawUnsafe('SELECT 1').then(()=>process.exit(0)).catch(()=>process.exit(1));";
  const r = spawnSync(process.execPath, ['-e', script], {
    cwd: REPO_ROOT,
    timeout: 20000,
    env: { ...process.env, DATABASE_URL: testUrl }
  });
  return r.status === 0;
}

const plan = prepareIntegrationDatabase({
  testUrl: TEST_DATABASE_URL,
  reachable: probeDb(TEST_DATABASE_URL)
});

const dbOk = plan.run;
if (dbOk) {
  process.env.DATABASE_URL = TEST_DATABASE_URL;
}

const SKIP = dbOk ? false : plan.skipReason;
const prisma = dbOk ? require('../src/config/prisma') : null;

// ---------------------------------------------------------------------------
// SYNTHETIC FIXTURES — byte-exact copies from test/fixtures/ (generated
// programmatically; see that module's header for what each one carries).
const { GPS_JPEG, DIRTY_GIF, CLEAN_GIF, CLEAN_PNG, PDF_BYTES } = require('./fixtures/evidence-privacy-fixtures.js');

// Fixtures MUST be what the tests claim they are.
assert.equal(sanitizeImage(GPS_JPEG, 'image/jpeg').changed, true, 'GPS_JPEG must carry removable EXIF');
assert.equal(sanitizeImage(DIRTY_GIF, 'image/gif').changed, true, 'DIRTY_GIF must carry removable metadata');
assert.equal(sanitizeImage(DIRTY_GIF, 'image/gif').buffer.equals(CLEAN_GIF), true, 'CLEAN_GIF must be the sanitised DIRTY_GIF');
assert.equal(sanitizeImage(CLEAN_PNG, 'image/png').changed, false, 'CLEAN_PNG must be metadata-free');
assert.equal(PDF_BYTES.subarray(0, 5).toString('ascii'), '%PDF-', 'PDF_BYTES must be a PDF');

// ---------------------------------------------------------------------------
// Process-level state
// ---------------------------------------------------------------------------
// Unique name prefix: refreshed per scene so tests never collide on the
// unique Upload.storageName constraint (all prefixes are cleaned up).
let RUN = '';
const runPrefixes = [];
const tempRoots = [];
const created = { users: [], posts: [], messages: [], conversations: [] };

function nextPhone() {
  // Prefix 0 — other suites use 9/7/8/6/5/4/2/3/1.
  return '0' + crypto.randomInt(100000000, 1000000000);
}

async function makeUser(key) {
  const user = await prisma.user.create({
    data: { phone: nextPhone(), displayName: `Phase1CL ${key}` }
  });
  created.users.push(user.id);
  return user;
}

let owner = null;
let other = null;

before(async () => {
  if (!dbOk) return;
  await prisma.user.findFirst({ select: { govtState: true, govtDistrict: true } });
  const rows = await prisma.$queryRawUnsafe('SELECT current_database() AS db');
  const currentDb = rows && rows[0] && String(rows[0].db);
  assert.equal(
    currentDb,
    testDbInfo.database,
    `integration tests must run against test database "${testDbInfo.database}", connected to "${currentDb}"`
  );
  owner = await makeUser('owner');
  other = await makeUser('other');
});

after(async () => {
  if (!dbOk) return;
  await prisma.message.deleteMany({ where: { id: { in: created.messages } } }).catch(() => {});
  await prisma.conversation
    .deleteMany({ where: { id: { in: created.conversations } } })
    .catch(() => {});
  await prisma.post.deleteMany({ where: { id: { in: created.posts } } }).catch(() => {});
  for (const prefix of runPrefixes) {
    await prisma.upload
      .deleteMany({ where: { storageName: { startsWith: prefix } } })
      .catch(() => {});
  }
  await prisma.user.deleteMany({ where: { id: { in: created.users } } }).catch(() => {});
  for (const root of tempRoots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
  }
});

// ---------------------------------------------------------------------------
// Helpers — every test gets its own temp root/public/private tree.
// ---------------------------------------------------------------------------
async function makeScene() {
  RUN = 'cl' + crypto.randomBytes(4).toString('hex');
  runPrefixes.push(RUN);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fmi-cl-'));
  tempRoots.push(root);
  const pub = path.join(root, 'public');
  const priv = path.join(root, 'private');
  fs.mkdirSync(pub, { recursive: true });
  fs.mkdirSync(priv, { recursive: true });
  fs.chmodSync(priv, 0o700);
  return { root, pub, priv };
}

// Write a legacy file at dir ('root' | 'public' | 'private') with an exact mode.
function putFile(scene, dir, name, bytes, mode = 0o644) {
  const base = { root: scene.root, public: scene.pub, private: scene.priv }[dir];
  assert.ok(base, `unknown dir ${dir}`);
  const p = path.join(base, name);
  fs.writeFileSync(p, bytes, { mode });
  fs.chmodSync(p, mode); // exact mode regardless of umask
  return name;
}

async function refPost(name, user) {
  const post = await prisma.post.create({
    data: {
      userId: user.id,
      imageUrl: `/files/${name}`,
      description: 'classify fixture',
      category: 'road',
      lat: 20.2961,
      lng: 85.8245,
      state: 'Odisha',
      district: 'Bhubaneswar'
    }
  });
  created.posts.push(post.id);
  return post;
}

async function refMessage(name, sender) {
  const conv = await prisma.conversation.create({ data: {} });
  created.conversations.push(conv.id);
  const msg = await prisma.message.create({
    data: {
      conversationId: conv.id,
      senderId: sender.id,
      ciphertext: 'x'.repeat(32),
      type: 'image',
      mediaUrl: `/files/${name}`
    }
  });
  created.messages.push(msg.id);
  return msg;
}

async function refAvatar(name, user) {
  await prisma.user.update({ where: { id: user.id }, data: { avatarPath: `/files/${name}` } });
}

function run(scene, opts = {}) {
  return runClassify({
    db: prisma,
    rootDir: scene.root,
    publicDir: scene.pub,
    privateDir: scene.priv,
    // Scope every scan to THIS scene: production defaults scan the whole
    // uploads tree, which would count other tests' files as candidates.
    namePrefix: RUN,
    log: { log() {}, error() {} },
    ...opts
  });
}

function origNameOf(name) {
  return originalNameOf(name);
}

function modeOf(p) {
  return (fs.statSync(p).mode & 0o777).toString(8);
}

function fileSha(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

// Byte-level state of a scene: every FILE's sha256 + mode + mtime in all
// three directories (subdirectories are skipped, files only).
function sceneState(scene) {
  const out = {};
  for (const [label, dir] of [['root', scene.root], ['public', scene.pub], ['private', scene.priv]]) {
    out[label] = {};
    let names = [];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      names = [];
    }
    for (const n of names) {
      const p = path.join(dir, n);
      const st = fs.statSync(p);
      if (!st.isFile()) continue;
      out[label][n] = {
        sha: crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'),
        mode: (st.mode & 0o777).toString(8),
        mtimeMs: st.mtimeMs
      };
    }
  }
  return out;
}

async function dbState() {
  const rows = await prisma.upload.findMany({
    where: { storageName: { startsWith: RUN } },
    orderBy: { storageName: 'asc' }
  });
  return rows.map((r) => ({
    storageName: r.storageName,
    visibility: r.visibility,
    ownerId: r.ownerId,
    mimeType: r.mimeType,
    sizeBytes: r.sizeBytes
  }));
}

async function rowOf(name) {
  return prisma.upload.findUnique({ where: { storageName: name } });
}

function reasonsOf(report) {
  return report.details.manualReview.map((m) => `${m.name}|${m.reason}`);
}

function plannedSum(t) {
  return Object.values(t.planned).reduce((a, b) => a + b, 0);
}

// ===========================================================================
// CL-1 — dry run: the whole plan reported, ZERO modifications
// ===========================================================================
test('CL-1: dry run reports the full plan and makes zero filesystem/database modifications', { skip: SKIP }, async () => {
  const scene = await makeScene();

  const privName = putFile(scene, 'root', `${RUN}-priv.jpg`, GPS_JPEG); // -> move-private
  await refMessage(privName, owner);
  const cleanName = putFile(scene, 'root', `${RUN}-clean.png`, CLEAN_PNG); // -> publish-clean
  await refPost(cleanName, owner);
  const dirtyName = putFile(scene, 'root', `${RUN}-dirty.jpg`, GPS_JPEG); // -> publish-dirty
  await refPost(dirtyName, owner);
  const inplaceName = putFile(scene, 'public', `${RUN}-inplace.gif`, DIRTY_GIF); // -> publish-dirty-inplace
  await refPost(inplaceName, owner);
  const placedName = putFile(scene, 'private', `${RUN}-placed.png`, CLEAN_PNG, 0o600); // -> verify-placed
  await prisma.upload.create({
    data: {
      storageName: placedName,
      visibility: 'private',
      ownerId: owner.id,
      mimeType: 'image/png',
      sizeBytes: CLEAN_PNG.length
    }
  });
  await refMessage(placedName, owner);
  const norowName = putFile(scene, 'private', `${RUN}-norow.png`, CLEAN_PNG, 0o600); // -> create-row
  await refMessage(norowName, owner);
  await refPost(`${RUN}-ghost.jpg`, owner); // referenced, no file -> missing
  putFile(scene, 'root', `${RUN}-stray.txt`, Buffer.from('nobody references me')); // orphan
  await refPost(`${RUN}..bad`, owner); // invalid reference

  const fsBefore = JSON.stringify(sceneState(scene));
  const dbBefore = JSON.stringify(await dbState());

  const report = await run(scene, { apply: false });

  assert.equal(JSON.stringify(sceneState(scene)), fsBefore, 'dry run must not touch a single byte on disk');
  assert.equal(JSON.stringify(await dbState()), dbBefore, 'dry run must not write a single row');

  const t = report.totals;
  assert.equal(report.mode, 'dry-run');
  assert.equal(t.referenced, 7, 'six placed/plannable names plus the ghost');
  assert.deepEqual(
    t.planned,
    {
      movePrivate: 1,
      publishClean: 1,
      publishDirty: 1,
      publishDirtyInplace: 1,
      createRow: 1,
      finishPublish: 0,
      verifyPlaced: 1
    },
    'every op bucket is planned exactly once'
  );
  assert.equal(t.missingFiles, 1);
  assert.equal(t.duplicates, 0);
  assert.equal(t.manualReview, 0, 'the happy-path scene needs no manual review');
  assert.equal(t.invalidRefs, 1, 'the ".." reference is reported, never guessed at');
  assert.equal(t.orphans, 1);
  assert.equal(t.completed + t.failed + t.rolledBack + t.critical, 0, 'dry run reports no apply outcomes');

  assert.equal(
    t.referenced,
    t.missingFiles + t.manualReview + plannedSum(t),
    'the buckets partition the referenced set'
  );

  assert.deepEqual(report.details.missingFiles, [
    { name: `${RUN}-ghost.jpg`, rowExists: false }
  ]);
  assert.deepEqual(report.details.orphans, [`root/${RUN}-stray.txt`]);
  assert.equal(report.details.plan.length, 6);
  assert.deepEqual(
    report.details.plan.map((p) => p.op).sort(),
    ['create-row', 'move-private', 'publish-clean', 'publish-dirty', 'publish-dirty-inplace', 'verify-placed']
  );
});

// ===========================================================================
// CL-2 — CLI gates (refusals only; a successful CLI --apply is never run)
// ===========================================================================
test('CL-2: the CLI refuses --apply without --confirm and refuses an unsafe target with exit 2', { skip: SKIP }, async () => {
  const savedExit = process.exitCode;
  try {
    // Gate 1: --apply without --confirm — refused before anything is touched.
    process.exitCode = 0;
    await main(['--apply']);
    assert.equal(process.exitCode, 2, '--apply without --confirm must exit 2');

    // Gate 2: --apply --confirm against an unknown database target — the
    // environment check refuses before ensureUploadDirs() or any DB handle.
    const savedUrl = process.env.DATABASE_URL;
    try {
      delete process.env.DATABASE_URL;
      process.exitCode = 0;
      await main(['--apply', '--confirm']);
      assert.equal(process.exitCode, 2, 'an unset DATABASE_URL must exit 2');
    } finally {
      process.env.DATABASE_URL = savedUrl;
    }
  } finally {
    process.exitCode = savedExit;
  }
});

// ===========================================================================
// CL-3 — private evidence: moved, never rewritten, PRIVATE row
// ===========================================================================
test('CL-3: private evidence is moved into private/ byte-intact at 0600 with a PRIVATE row', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = putFile(scene, 'root', `${RUN}-chat.jpg`, GPS_JPEG);
  await refMessage(name, owner);

  const report = await run(scene, { apply: true });

  assert.equal(report.totals.planned.movePrivate, 1);
  assert.equal(report.totals.completed, 1, JSON.stringify(report.details.failed));
  assert.equal(report.details.completed[0].op, 'move-private');
  assert.equal(report.totals.failed + report.totals.rolledBack + report.totals.critical, 0);

  assert.equal(fs.existsSync(path.join(scene.root, name)), false, 'the legacy root copy is moved away');
  const privPath = path.join(scene.priv, name);
  assert.equal(fs.readFileSync(privPath).equals(GPS_JPEG), true, 'restricted evidence is never sanitised/rewritten');
  assert.equal(modeOf(privPath), '600', 'private files are 0600');

  const row = await rowOf(name);
  assert.ok(row, 'the file gets the row that authorizes reads');
  assert.equal(row.visibility, 'private');
  assert.equal(row.ownerId, owner.id, 'owner = the message sender');
  assert.equal(row.mimeType, 'image/jpeg');
  assert.equal(row.sizeBytes, GPS_JPEG.length);

  // Moving restricted evidence needs no preserved original.
  assert.equal(fs.existsSync(path.join(scene.priv, origNameOf(name))), false, 'no .orig copy for a plain move');
  assert.equal(await rowOf(origNameOf(name)), null, 'no .orig row for a plain move');
});

// ===========================================================================
// CL-4 — clean public file: byte-identical publication (avatar reference)
// ===========================================================================
test('CL-4: a metadata-free public file is published byte-identically with a PUBLIC row (avatar ref)', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = putFile(scene, 'root', `${RUN}-avatar.png`, CLEAN_PNG);
  await refAvatar(name, owner);

  const report = await run(scene, { apply: true });

  assert.equal(report.totals.planned.publishClean, 1);
  assert.equal(report.totals.completed, 1, JSON.stringify(report.details.failed));
  assert.equal(report.details.completed[0].op, 'publish-clean');
  assert.equal(report.totals.failed + report.totals.rolledBack + report.totals.critical, 0);

  assert.equal(fs.existsSync(path.join(scene.root, name)), false, 'the legacy root copy is moved away');
  const pubPath = path.join(scene.pub, name);
  assert.equal(fs.readFileSync(pubPath).equals(CLEAN_PNG), true, 'clean bytes pass through unchanged');
  assert.equal(modeOf(pubPath), '644', 'public files are 0644');

  const row = await rowOf(name);
  assert.ok(row);
  assert.equal(row.visibility, 'public');
  assert.equal(row.ownerId, owner.id, 'owner = the avatar owner');
  assert.equal(row.mimeType, 'image/png');
  assert.equal(row.sizeBytes, CLEAN_PNG.length);

  assert.equal(fs.existsSync(path.join(scene.priv, origNameOf(name))), false, 'no original needed for clean bytes');
});

// ===========================================================================
// CL-5 — dirty public file: preserve -> sanitise -> publish -> clean up
// ===========================================================================
test('CL-5: a dirty public file preserves the original (0600 + PRIVATE row), publishes sanitised bytes, then cleans the source', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = putFile(scene, 'root', `${RUN}-photo.jpg`, GPS_JPEG);
  await refPost(name, owner);

  const expected = sanitizeImage(GPS_JPEG, 'image/jpeg').buffer;
  const report = await run(scene, { apply: true });

  assert.equal(report.totals.planned.publishDirty, 1);
  assert.equal(report.totals.completed, 1, JSON.stringify(report.details.failed));
  assert.equal(report.details.completed[0].op, 'publish-dirty');
  assert.equal(report.totals.failed + report.totals.rolledBack + report.totals.critical, 0);

  // 1. the published derivative is the sanitised bytes — no EXIF survives.
  const pubPath = path.join(scene.pub, name);
  const published = fs.readFileSync(pubPath);
  assert.equal(published.equals(expected), true, 'the derivative is exactly what the sanitizer produced');
  assert.equal(jpegApp1Count(published), 0, 'no APP1 (EXIF) segment reaches the public file');
  assert.equal(modeOf(pubPath), '644');

  // 2. the ORIGINAL evidence is preserved byte-intact, owner-only, with its row.
  const origPath = path.join(scene.priv, origNameOf(name));
  assert.equal(fs.readFileSync(origPath).equals(GPS_JPEG), true, 'original evidence byte-intact');
  assert.equal(modeOf(origPath), '600', 'the preserved original is 0600');
  const origRow = await rowOf(origNameOf(name));
  assert.ok(origRow, 'the original gets a PRIVATE row');
  assert.equal(origRow.visibility, 'private');
  assert.equal(origRow.ownerId, owner.id);
  assert.equal(origRow.mimeType, 'image/jpeg');
  assert.equal(origRow.sizeBytes, GPS_JPEG.length);

  // 3. the source is cleaned up only after publication, no staging residue.
  assert.equal(fs.existsSync(path.join(scene.root, name)), false, 'the source is removed after the row is verified');
  assert.equal(fs.existsSync(path.join(scene.priv, name + STAGING_SUFFIX)), false, 'no staged file left behind');

  // 4. the public row describes the bytes actually on disk.
  const pubRow = await rowOf(name);
  assert.ok(pubRow);
  assert.equal(pubRow.visibility, 'public');
  assert.equal(pubRow.ownerId, owner.id);
  assert.equal(pubRow.mimeType, 'image/jpeg');
  assert.equal(pubRow.sizeBytes, expected.length, 'row size matches the published derivative');
});

// ===========================================================================
// CL-6 — dirty file already in public/: replaced in place
// ===========================================================================
test('CL-6: a dirty file already in public/ is replaced in place with the original preserved', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = putFile(scene, 'public', `${RUN}-anim.gif`, DIRTY_GIF);
  await refPost(name, owner);

  const report = await run(scene, { apply: true });

  assert.equal(report.totals.planned.publishDirtyInplace, 1);
  assert.equal(report.totals.completed, 1, JSON.stringify(report.details.failed));
  assert.equal(report.details.completed[0].op, 'publish-dirty-inplace');
  assert.equal(report.totals.failed + report.totals.rolledBack + report.totals.critical, 0);

  // The public file now holds the sanitised bytes (byte-equal to CLEAN_GIF).
  const pubPath = path.join(scene.pub, name);
  const published = fs.readFileSync(pubPath);
  assert.equal(published.equals(CLEAN_GIF), true, 'the in-place replacement is the sanitised derivative');
  assert.equal(published.includes(Buffer.from('XMPData')), false, 'Adobe XMP is unrecoverable from the public copy');
  assert.equal(modeOf(pubPath), '644');

  // Original preserved + PRIVATE row; source was the target, so nothing else to clean.
  const origPath = path.join(scene.priv, origNameOf(name));
  assert.equal(fs.readFileSync(origPath).equals(DIRTY_GIF), true, 'original evidence byte-intact');
  assert.equal(modeOf(origPath), '600');
  const origRow = await rowOf(origNameOf(name));
  assert.ok(origRow);
  assert.equal(origRow.visibility, 'private');
  assert.equal(origRow.ownerId, owner.id);
  assert.equal(origRow.sizeBytes, DIRTY_GIF.length);

  const pubRow = await rowOf(name);
  assert.ok(pubRow, 'the public row is created for the previously rowless file');
  assert.equal(pubRow.visibility, 'public');
  assert.equal(pubRow.sizeBytes, CLEAN_GIF.length);
  assert.equal(fs.existsSync(path.join(scene.priv, name + STAGING_SUFFIX)), false, 'no staged file left behind');
});

// ===========================================================================
// CL-7 — idempotency: the second run is verify-placed only, state frozen
// ===========================================================================
test('CL-7: repeated apply is idempotent — the second run only verifies placement and changes nothing', { skip: SKIP }, async () => {
  const scene = await makeScene();

  const p1 = putFile(scene, 'root', `${RUN}-p1.jpg`, GPS_JPEG);
  await refMessage(p1, owner); // move-private
  const p2 = putFile(scene, 'root', `${RUN}-p2.png`, CLEAN_PNG);
  await refPost(p2, owner); // publish-clean
  const p3 = putFile(scene, 'root', `${RUN}-p3.jpg`, GPS_JPEG);
  await refPost(p3, owner); // publish-dirty
  const p4 = putFile(scene, 'public', `${RUN}-p4.gif`, DIRTY_GIF);
  await refPost(p4, owner); // publish-dirty-inplace
  const p5 = putFile(scene, 'private', `${RUN}-p5.png`, CLEAN_PNG, 0o600);
  await refMessage(p5, owner); // create-row

  const first = await run(scene, { apply: true });
  assert.equal(first.totals.completed, 5, JSON.stringify(first.details.failed));
  assert.equal(first.totals.failed + first.totals.rolledBack + first.totals.critical, 0);

  const fsAfterFirst = JSON.stringify(sceneState(scene));
  const dbAfterFirst = JSON.stringify(await dbState());

  const second = await run(scene, { apply: true });
  assert.equal(second.totals.planned.verifyPlaced, 5, 'everything is already placed and consistent');
  assert.equal(plannedSum(second.totals), 5);
  assert.equal(second.totals.completed, 5, JSON.stringify(second.details));
  assert.equal(second.totals.failed + second.totals.rolledBack + second.totals.critical, 0);

  assert.equal(JSON.stringify(sceneState(scene)), fsAfterFirst, 'the second run changes no byte on disk');
  assert.equal(JSON.stringify(await dbState()), dbAfterFirst, 'the second run changes no row');
});

// ===========================================================================
// CL-8 — fault matrix over every forward hook point
// ===========================================================================
test('CL-8: every forward hook fault yields a safe outcome and the run resumes to completion', { skip: SKIP }, async () => {
  const FAULTS = [
    'before-preserve',
    'after-preserve-file',
    'before-preserve-db',
    'after-preserve-db',
    'before-stage',
    'after-stage',
    'before-publish',
    'after-publish',
    'before-row',
    'after-row',
    'before-cleanup',
    'after-cleanup'
  ];
  // Faults before the rename leave NOTHING modified -> clean per-file failure.
  const EARLY = new Set([
    'before-preserve',
    'after-preserve-file',
    'before-preserve-db',
    'after-preserve-db',
    'before-stage',
    'after-stage',
    'before-publish'
  ]);
  // The original's file exists from after-preserve-file onwards; its row
  // exists from after-preserve-db onwards.
  const NO_ORIG_FILE = new Set(['before-preserve']);
  const NO_ORIG_ROW = new Set(['before-preserve', 'after-preserve-file', 'before-preserve-db']);
  const expectedDerivative = sanitizeImage(GPS_JPEG, 'image/jpeg').buffer;

  for (const point of FAULTS) {
    const scene = await makeScene();
    const name = putFile(scene, 'root', `${RUN}-f-${point}.jpg`, GPS_JPEG);
    await refPost(name, owner);

    let fired = false;
    const report = await run(scene, {
      apply: true,
      hooks: {
        [point]: async () => {
          fired = true;
          throw new Error(`injected:${point}`);
        }
      }
    });

    assert.equal(fired, true, `hook ${point}: the hook point must exist and fire`);
    assert.ok(
      report.details.failed.some((f) => f.reason.includes(`injected:${point}`)) ||
        report.details.rolledBack.some((r) => r.reason.includes(`injected:${point}`)),
      `hook ${point}: the injected fault must be the recorded reason (${JSON.stringify(report.details)})`
    );
    if (EARLY.has(point)) {
      assert.equal(report.totals.failed, 1, `hook ${point}: expected a clean failure`);
      assert.equal(report.totals.rolledBack, 0, `hook ${point}: nothing was modified, nothing to roll back`);
    } else {
      assert.equal(report.totals.rolledBack, 1, `hook ${point}: expected a verified rollback`);
      assert.equal(report.totals.failed, 0, `hook ${point}: a modified op must not be a plain failure`);
    }
    assert.equal(report.totals.critical, 0, `hook ${point}: rollback must succeed`);
    assert.equal(report.totals.completed, 0, `hook ${point}: the op must not be reported completed`);

    // --- safety: the public surface never gains anything ---
    assert.equal(fs.existsSync(path.join(scene.pub, name)), false, `hook ${point}: no public file`);
    assert.equal(await rowOf(name), null, `hook ${point}: no public Upload row`);

    // --- the source (the referenced evidence) is exactly as it was ---
    const src = path.join(scene.root, name);
    assert.equal(fs.readFileSync(src).equals(GPS_JPEG), true, `hook ${point}: source bytes intact`);
    assert.equal(modeOf(src), '644', `hook ${point}: source mode intact`);

    // --- no staging residue ---
    assert.equal(
      fs.existsSync(path.join(scene.priv, name + STAGING_SUFFIX)),
      false,
      `hook ${point}: staged file cleaned up`
    );

    // --- the preserved original, when present, is intact and row-consistent ---
    const origPath = path.join(scene.priv, origNameOf(name));
    if (NO_ORIG_FILE.has(point)) {
      assert.equal(fs.existsSync(origPath), false, `hook ${point}: no original was written yet`);
    } else {
      assert.equal(fs.readFileSync(origPath).equals(GPS_JPEG), true, `hook ${point}: original bytes intact`);
      assert.equal(modeOf(origPath), '600', `hook ${point}: original stays 0600`);
      const origRow = await rowOf(origNameOf(name));
      if (NO_ORIG_ROW.has(point)) {
        assert.equal(origRow, null, `hook ${point}: no original row was written yet`);
      } else {
        assert.ok(origRow, `hook ${point}: the original row is retained for resume`);
        assert.equal(origRow.visibility, 'private', `hook ${point}: original row stays private`);
        assert.equal(origRow.sizeBytes, GPS_JPEG.length, `hook ${point}: original row size`);
      }
    }

    // --- resume: the very next run completes the job ---
    const rerun = await run(scene, { apply: true });
    assert.equal(rerun.totals.completed, 1, `hook ${point}: resume completes (${JSON.stringify(rerun.details)})`);
    assert.equal(
      rerun.totals.failed + rerun.totals.rolledBack + rerun.totals.critical,
      0,
      `hook ${point}: resume is clean`
    );
    assert.equal(
      fs.readFileSync(path.join(scene.pub, name)).equals(expectedDerivative),
      true,
      `hook ${point}: the resumed run publishes the correct derivative`
    );
    assert.equal(fs.readFileSync(origPath).equals(GPS_JPEG), true, `hook ${point}: original still intact after resume`);
  }

  // In-place replacement rollback (targetReplaced + rowSizeOld flavors):
  // the file sits IN public/ with an already-consistent public row, so the
  // run replaces bytes in place and advances the row's size.
  const INPLACE_FAULTS = ['after-publish', 'after-row'];
  for (const point of INPLACE_FAULTS) {
    const scene = await makeScene();
    const name = putFile(scene, 'public', `${RUN}-ip-${point}.gif`, DIRTY_GIF);
    await refPost(name, owner);
    await prisma.upload.create({
      data: {
        storageName: name,
        visibility: 'public',
        ownerId: owner.id,
        mimeType: 'image/gif',
        sizeBytes: DIRTY_GIF.length
      }
    });

    let fired = false;
    const report = await run(scene, {
      apply: true,
      hooks: {
        [point]: async () => {
          fired = true;
          throw new Error(`injected:${point}`);
        }
      }
    });

    assert.equal(fired, true, `inplace hook ${point}: the hook point must exist and fire`);
    assert.equal(report.totals.rolledBack, 1, `inplace hook ${point}: verified rollback`);
    assert.equal(report.totals.failed, 0, `inplace hook ${point}: bytes were replaced, so not a plain failure`);
    assert.equal(report.totals.critical, 0, `inplace hook ${point}: rollback must succeed`);

    // The in-place target is restored to the exact pre-op bytes and mode.
    const pubPath = path.join(scene.pub, name);
    assert.equal(fs.readFileSync(pubPath).equals(DIRTY_GIF), true, `inplace hook ${point}: original bytes restored in place`);
    assert.equal(modeOf(pubPath), '644', `inplace hook ${point}: mode restored`);
    // The row's size (advanced by the run at after-row) is back to the old value.
    const rowNow = await rowOf(name);
    assert.ok(rowNow, `inplace hook ${point}: the pre-existing row is kept`);
    assert.equal(rowNow.sizeBytes, DIRTY_GIF.length, `inplace hook ${point}: row size restored`);
    assert.equal(rowNow.visibility, 'public');
    // The preserved original (file + row) is retained for resume.
    const origPath = path.join(scene.priv, origNameOf(name));
    assert.equal(fs.readFileSync(origPath).equals(DIRTY_GIF), true, `inplace hook ${point}: original retained`);
    assert.ok(await rowOf(origNameOf(name)), `inplace hook ${point}: original row retained`);
    assert.equal(fs.existsSync(path.join(scene.priv, name + STAGING_SUFFIX)), false, `inplace hook ${point}: no staged file`);

    const rerun = await run(scene, { apply: true });
    assert.equal(rerun.totals.completed, 1, `inplace hook ${point}: resume completes`);
    assert.equal(
      rerun.totals.failed + rerun.totals.rolledBack + rerun.totals.critical,
      0,
      `inplace hook ${point}: resume is clean`
    );
    assert.equal(
      fs.readFileSync(pubPath).equals(CLEAN_GIF),
      true,
      `inplace hook ${point}: the resumed run publishes the sanitised derivative`
    );
    assert.equal((await rowOf(name)).sizeBytes, CLEAN_GIF.length, `inplace hook ${point}: row size advanced`);
  }

  // The 4 hook points that fire for MOVES (rename back on failure).
  const MOVE_FAULTS = ['before-publish', 'after-publish', 'before-row', 'after-row'];
  for (const point of MOVE_FAULTS) {
    const scene = await makeScene();
    const name = putFile(scene, 'root', `${RUN}-m-${point}.jpg`, GPS_JPEG);
    await refMessage(name, owner); // -> move-private

    let fired = false;
    const report = await run(scene, {
      apply: true,
      hooks: {
        [point]: async () => {
          fired = true;
          throw new Error(`injected:${point}`);
        }
      }
    });

    assert.equal(fired, true, `move hook ${point}: the hook point must exist and fire`);
    if (point === 'before-publish') {
      // The rename never happened -> nothing modified -> clean failure.
      assert.equal(report.totals.failed, 1, `move hook ${point}: expected a clean failure`);
      assert.equal(report.totals.rolledBack, 0, `move hook ${point}: nothing to roll back`);
    } else {
      assert.equal(report.totals.rolledBack, 1, `move hook ${point}: rename rolled back (moved back)`);
      assert.equal(report.totals.failed, 0, `move hook ${point}: not a plain failure once renamed`);
    }
    assert.equal(report.totals.critical, 0, `move hook ${point}: rollback must succeed`);

    // Source back where it was, byte- and mode-identical; target gone; no row.
    const src = path.join(scene.root, name);
    assert.equal(fs.readFileSync(src).equals(GPS_JPEG), true, `move hook ${point}: source bytes restored`);
    assert.equal(modeOf(src), '644', `move hook ${point}: source mode restored`);
    assert.equal(fs.existsSync(path.join(scene.priv, name)), false, `move hook ${point}: no private file`);
    assert.equal(await rowOf(name), null, `move hook ${point}: no Upload row`);

    const rerun = await run(scene, { apply: true });
    assert.equal(rerun.totals.completed, 1, `move hook ${point}: resume completes`);
    assert.equal(
      rerun.totals.failed + rerun.totals.rolledBack + rerun.totals.critical,
      0,
      `move hook ${point}: resume is clean`
    );
    assert.equal(modeOf(path.join(scene.priv, name)), '600', `move hook ${point}: final private mode`);
    assert.equal((await rowOf(name)).visibility, 'private', `move hook ${point}: final row`);
  }
});

// ===========================================================================
// CL-9 — fault BEFORE the rollback: CRITICAL, everything retained
// ===========================================================================
test('CL-9: a fault before the rollback reports CRITICAL and retains every recoverable copy', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = putFile(scene, 'root', `${RUN}-crit.jpg`, GPS_JPEG);
  await refPost(name, owner);

  const report = await run(scene, {
    apply: true,
    hooks: {
      'after-publish': async () => {
        throw new Error('injected:after-publish');
      },
      'before-rollback': async () => {
        throw new Error('injected:before-rollback');
      }
    }
  });

  assert.equal(report.totals.critical, 1, 'the failed rollback must be CRITICAL');
  assert.equal(report.totals.rolledBack, 0);
  assert.equal(report.totals.failed, 0);
  assert.equal(report.totals.completed, 0);

  const c = report.details.critical[0];
  assert.equal(c.name, name);
  assert.equal(c.op, 'publish-dirty');
  assert.ok(c.reason.includes('op failed (injected:after-publish)'), c.reason);
  assert.ok(c.reason.includes('rollback failed (before-rollback:injected:before-rollback)'), c.reason);
  assert.equal(c.origRowExists, true, 'the preserved original row is reported as retained');

  const origPath = path.join(scene.priv, origNameOf(name));
  const targetPath = path.join(scene.pub, name);
  assert.ok(c.retained.includes(origPath), `original file retained: ${c.retained.join(', ')}`);
  assert.ok(c.retained.includes(`row:${origNameOf(name)}`), 'original row retained');
  assert.ok(c.retained.includes(targetPath), 'the published target is retained, not deleted');
  assert.ok(c.retained.includes(path.join(scene.root, name)), 'the source is retained, not deleted');

  // Nothing was deleted: every retained copy really is still there.
  assert.equal(fs.readFileSync(path.join(scene.root, name)).equals(GPS_JPEG), true, 'source intact');
  assert.equal(fs.existsSync(targetPath), true, 'target still present for a human to inspect');
  assert.equal(fs.readFileSync(origPath).equals(GPS_JPEG), true, 'original evidence intact');
  assert.equal(modeOf(origPath), '600');
  const origRow = await rowOf(origNameOf(name));
  assert.ok(origRow, 'the original row survives');
  assert.equal(origRow.visibility, 'private');
  assert.equal(await rowOf(name), null, 'the public row was never created');
});

// ===========================================================================
// CL-10 — fault in the observational after-rollback hook
// ===========================================================================
test('CL-10: a fault in the after-rollback hook never misreports a verified rollback as CRITICAL', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = putFile(scene, 'root', `${RUN}-observer.jpg`, GPS_JPEG);
  await refPost(name, owner);

  let hookCalled = false;
  const report = await run(scene, {
    apply: true,
    hooks: {
      'after-publish': async () => {
        throw new Error('injected:after-publish');
      },
      'after-rollback': async () => {
        hookCalled = true;
        throw new Error('injected:observer fault after the restore');
      }
    }
  });

  assert.equal(hookCalled, true, 'the after-rollback hook point must exist and fire');
  assert.equal(report.totals.rolledBack, 1, 'the rollback itself was performed and verified');
  assert.equal(report.totals.critical, 0, 'a post-restore hook fault must never be CRITICAL');
  assert.equal(report.totals.failed, 0);
  assert.equal(report.totals.completed, 0);

  const rb = report.details.rolledBack[0];
  assert.equal(rb.name, name);
  assert.equal(rb.verified, true, 'success is only claimed after the read-backs matched');
  assert.equal(rb.restoredSha256, sha256(GPS_JPEG));

  // Bytes really are back, verified by the test's own read.
  const src = path.join(scene.root, name);
  assert.equal(fs.readFileSync(src).equals(GPS_JPEG), true, 'source restored byte-for-byte');
  assert.equal(modeOf(src), '644', 'source mode restored');
  assert.equal(fs.existsSync(path.join(scene.pub, name)), false, 'the published derivative was unlinked');
  assert.equal(await rowOf(name), null, 'no public row');
  assert.equal(fs.existsSync(path.join(scene.priv, name + STAGING_SUFFIX)), false, 'no staged file');

  // No CRITICAL residue: the preserved original and its row are retained.
  const origPath = path.join(scene.priv, origNameOf(name));
  assert.equal(fs.readFileSync(origPath).equals(GPS_JPEG), true, 'original retained');
  assert.ok(await rowOf(origNameOf(name)), 'original row retained');
});

// ===========================================================================
// CL-11 — concurrent target: never clobbered; rerun reports duplicate
// ===========================================================================
test('CL-11: a target created concurrently is never clobbered and the rerun reports duplicate_copies', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = putFile(scene, 'root', `${RUN}-clobber.jpg`, GPS_JPEG);
  await refPost(name, owner);

  const marker = Buffer.from('concurrent target — must never be clobbered');
  const report = await run(scene, {
    apply: true,
    hooks: {
      'before-publish': async () => {
        fs.writeFileSync(path.join(scene.pub, name), marker, { mode: 0o644 });
      }
    }
  });

  assert.equal(report.totals.failed, 1, 'the op must fail, not proceed');
  assert.ok(
    report.details.failed[0].reason.includes('target_appeared_concurrently'),
    report.details.failed[0].reason
  );
  assert.equal(report.totals.rolledBack, 0);
  assert.equal(report.totals.critical, 0);
  assert.equal(report.totals.completed, 0);

  // The rename NEVER happened: the concurrently-created target is intact.
  assert.equal(
    fs.readFileSync(path.join(scene.pub, name)).equals(marker),
    true,
    'renameSync must never overwrite a target that appeared after planning'
  );
  assert.equal(fs.readFileSync(path.join(scene.root, name)).equals(GPS_JPEG), true, 'source untouched');
  assert.equal(modeOf(path.join(scene.root, name)), '644', 'source mode untouched');
  assert.equal(fs.existsSync(path.join(scene.priv, name + STAGING_SUFFIX)), false, 'staging cleaned up');
  assert.equal(await rowOf(name), null, 'no public row');

  // The preservation already happened and is kept for a resume attempt.
  const origPath = path.join(scene.priv, origNameOf(name));
  assert.equal(fs.readFileSync(origPath).equals(GPS_JPEG), true, 'preserved original kept');
  assert.ok(await rowOf(origNameOf(name)), 'original row kept');

  // Rerun: the name now exists in TWO directories -> manual review, no changes.
  const before = JSON.stringify(sceneState(scene));
  const rerun = await run(scene, { apply: true });
  assert.equal(rerun.totals.completed, 0, 'a duplicate is never auto-merged');
  assert.equal(rerun.totals.duplicates, 1);
  assert.equal(rerun.totals.manualReview, 1);
  assert.equal(rerun.details.manualReview[0].name, name);
  assert.ok(
    rerun.details.manualReview[0].reason.startsWith('duplicate_copies:'),
    rerun.details.manualReview[0].reason
  );
  assert.ok(rerun.details.manualReview[0].reason.includes('root'), 'the source location is named');
  assert.ok(rerun.details.manualReview[0].reason.includes('public'), 'the target location is named');
  assert.equal(JSON.stringify(sceneState(scene)), before, 'the rerun changes nothing');
});

// ===========================================================================
// CL-12 — PDFs: public refused (fail closed), private moved
// ===========================================================================
test('CL-12: a public PDF is refused without a row while a private PDF is moved behind authorization', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const docName = putFile(scene, 'root', `${RUN}-doc.pdf`, PDF_BYTES);
  await refPost(docName, owner); // public classification
  const chatName = putFile(scene, 'root', `${RUN}-chat.pdf`, PDF_BYTES);
  await refMessage(chatName, owner); // private classification

  const report = await run(scene, { apply: true });

  // Public PDF: manual review, NO row (no row -> 404, fail closed), untouched.
  assert.equal(report.totals.manualReview, 1);
  assert.ok(reasonsOf(report).includes(`${docName}|public_unsupported_format:application/pdf`));
  assert.equal(await rowOf(docName), null, 'no row is invented for a restricted format');
  assert.equal(fs.readFileSync(path.join(scene.root, docName)).equals(PDF_BYTES), true, 'refused file untouched');
  assert.equal(fs.existsSync(path.join(scene.pub, docName)), false, 'nothing published');

  // Private PDF: moved into private/ with a PRIVATE row (bytes unchanged).
  assert.equal(report.totals.completed, 1, JSON.stringify(report.details.failed));
  assert.equal(report.details.completed[0].op, 'move-private');
  assert.equal(report.details.completed[0].name, chatName);
  assert.equal(fs.existsSync(path.join(scene.root, chatName)), false);
  const privPath = path.join(scene.priv, chatName);
  assert.equal(fs.readFileSync(privPath).equals(PDF_BYTES), true, 'restricted bytes unchanged');
  assert.equal(modeOf(privPath), '600');
  const chatRow = await rowOf(chatName);
  assert.ok(chatRow);
  assert.equal(chatRow.visibility, 'private');
  assert.equal(chatRow.ownerId, owner.id);
  assert.equal(chatRow.mimeType, 'application/pdf');
  assert.equal(report.totals.failed + report.totals.rolledBack + report.totals.critical, 0);
});

// ===========================================================================
// CL-13 — malformed public image: manual review, no row, untouched
// ===========================================================================
test('CL-13: a malformed public image fails closed — manual review, no row, bytes untouched', { skip: SKIP }, async () => {
  const scene = await makeScene();
  // Sniffs as image/jpeg (FF D8 FF…) but the container cannot be walked.
  const badBytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
  const name = putFile(scene, 'root', `${RUN}-bad.jpg`, badBytes);
  await refPost(name, owner);

  const report = await run(scene, { apply: true });

  assert.equal(report.totals.manualReview, 1);
  assert.ok(
    reasonsOf(report).some((r) => r.startsWith(`${name}|public_invalid_malformed:`)),
    JSON.stringify(report.details.manualReview)
  );
  assert.equal(await rowOf(name), null, 'no row — an unclassified file is never served');
  assert.equal(fs.readFileSync(path.join(scene.root, name)).equals(badBytes), true, 'bytes untouched');
  assert.equal(fs.existsSync(path.join(scene.pub, name)), false, 'nothing published');
  assert.equal(
    report.totals.completed + report.totals.failed + report.totals.rolledBack + report.totals.critical,
    0
  );
});

// ===========================================================================
// CL-14 — content/extension mismatch: manual review, no row
// ===========================================================================
test('CL-14: content that does not match the extension is reported and never moved', { skip: SKIP }, async () => {
  const scene = await makeScene();
  // PNG bytes behind a .jpg name — extension-only checks would have moved it.
  const name = putFile(scene, 'root', `${RUN}-liar.jpg`, CLEAN_PNG);
  await refPost(name, owner);

  const report = await run(scene, { apply: true });

  assert.equal(report.totals.manualReview, 1);
  assert.ok(reasonsOf(report).includes(`${name}|content_mime_mismatch:image/png`));
  assert.equal(await rowOf(name), null, 'no row for unverified content');
  assert.equal(fs.readFileSync(path.join(scene.root, name)).equals(CLEAN_PNG), true, 'bytes untouched');
  assert.equal(fs.existsSync(path.join(scene.pub, name)), false, 'nothing published');
  assert.equal(
    report.totals.completed + report.totals.failed + report.totals.rolledBack + report.totals.critical,
    0
  );
});

// ===========================================================================
// CL-15 — ownership: ambiguous owner and disagreeing row
// ===========================================================================
test('CL-15: an unownable dirty public file and a row that disagrees with the classification are both manual', { skip: SKIP }, async () => {
  const scene = await makeScene();

  // Two different authors reference the same dirty file -> owner ambiguous.
  const noOwner = putFile(scene, 'root', `${RUN}-noowner.jpg`, GPS_JPEG);
  await refPost(noOwner, owner);
  await refPost(noOwner, other);

  // A file whose EXISTING row says private while the references say public.
  const conflict = putFile(scene, 'public', `${RUN}-conflict.png`, CLEAN_PNG);
  await refPost(conflict, owner);
  await prisma.upload.create({
    data: {
      storageName: conflict,
      visibility: 'private',
      ownerId: owner.id,
      mimeType: 'image/png',
      sizeBytes: CLEAN_PNG.length
    }
  });

  const fsBefore = JSON.stringify(sceneState(scene));
  const dbBefore = JSON.stringify(await dbState());

  const report = await run(scene, { apply: true });

  assert.equal(report.totals.manualReview, 2, JSON.stringify(report.details.manualReview));
  const reasons = reasonsOf(report);
  assert.ok(reasons.includes(`${noOwner}|public_row_has_no_owner`), JSON.stringify(reasons));
  assert.ok(
    reasons.includes(`${conflict}|row_conflict:visibility=private`),
    `row conflicts must be reported verbatim: ${JSON.stringify(reasons)}`
  );
  assert.equal(
    report.totals.completed + report.totals.failed + report.totals.rolledBack + report.totals.critical,
    0,
    'manual files are never touched'
  );

  // Nothing changed: files byte-identical, the conflicting row untouched.
  assert.equal(JSON.stringify(sceneState(scene)), fsBefore, 'no filesystem modification');
  assert.equal(JSON.stringify(await dbState()), dbBefore, 'no database modification');
  const conflictRow = await rowOf(conflict);
  assert.equal(conflictRow.visibility, 'private', 'the disagreeing row keeps its state for the operator');
  assert.equal(await rowOf(noOwner), null, 'no row without an owner');
});

// ===========================================================================
// CL-16 — missing files, duplicates and invalid references are reported
// ===========================================================================
test('CL-16: missing files (with and without rows), duplicates and invalid references are reported, never guessed at', { skip: SKIP }, async () => {
  const scene = await makeScene();

  await refPost(`${RUN}-ghost.jpg`, owner); // referenced, no file, no row
  const ghostRowName = `${RUN}-ghostrow.png`;
  await prisma.upload.create({
    data: {
      storageName: ghostRowName,
      visibility: 'public',
      ownerId: owner.id,
      mimeType: 'image/png',
      sizeBytes: 123
    }
  });
  await refPost(ghostRowName, owner); // referenced, no file, row exists
  const dupName = `${RUN}-dup.gif`;
  putFile(scene, 'root', dupName, CLEAN_GIF); // same name in two directories
  putFile(scene, 'public', dupName, CLEAN_GIF);
  await refPost(dupName, owner);
  await refPost(`${RUN}..bad`, owner); // invalid reference

  const fsBefore = JSON.stringify(sceneState(scene));
  const dbBefore = JSON.stringify(await dbState());

  const report = await run(scene, { apply: true });

  const t = report.totals;
  assert.equal(t.referenced, 3, 'dup + two ghosts (the invalid ref produces no name)');
  assert.equal(t.missingFiles, 2);
  assert.deepEqual(
    report.details.missingFiles,
    [
      { name: `${RUN}-ghost.jpg`, rowExists: false },
      { name: `${RUN}-ghostrow.png`, rowExists: true }
    ],
    'missing files are listed with whether a row already claims them'
  );
  assert.equal(t.duplicates, 1);
  assert.equal(t.manualReview, 1, 'the duplicate is its own manual bucket');
  assert.equal(report.details.manualReview[0].name, dupName);
  assert.equal(
    report.details.manualReview[0].reason,
    'duplicate_copies:root+public',
    'both locations are named, in scan order'
  );
  assert.equal(t.invalidRefs, 1, 'the ".." reference is counted, never parsed into a name');
  assert.equal(plannedSum(t), 0, 'nothing is planned for any of these');
  assert.equal(t.completed + t.failed + t.rolledBack + t.critical, 0);
  assert.equal(
    t.referenced,
    t.missingFiles + t.manualReview + plannedSum(t),
    'the buckets partition the referenced set'
  );

  // Nothing was modified: both duplicate copies stay, the ghost row stays.
  assert.equal(JSON.stringify(sceneState(scene)), fsBefore, 'no filesystem modification');
  assert.equal(JSON.stringify(await dbState()), dbBefore, 'no database modification');
  assert.equal(fs.readFileSync(path.join(scene.root, dupName)).equals(CLEAN_GIF), true);
  assert.equal(fs.readFileSync(path.join(scene.pub, dupName)).equals(CLEAN_GIF), true);
  assert.equal(fs.existsSync(path.join(scene.priv, dupName)), false, 'a duplicate is never merged');
  assert.equal((await rowOf(ghostRowName)).sizeBytes, 123, 'the pre-existing ghost row is untouched');
});

// ===========================================================================
// CL-17 — the kill-window: a publish interrupted between the rename into
// public/ and the cleanup of its redundant source. The state is constructed
// byte-exactly as a SIGKILL would leave it; the next run must FINISH it —
// and only when every copy proves the history.
// ===========================================================================
test('CL-17: a publish killed between publication and source cleanup is finished by the next run; unprovable duplicates stay manual', { skip: SKIP }, async () => {
  const expected = sanitizeImage(GPS_JPEG, 'image/jpeg').buffer;
  assert.equal(expected.includes(Buffer.from('Exif')), false, 'the derivative must be EXIF-free');

  const preserveOriginal = async (scene, name) => {
    const origName = origNameOf(name);
    putFile(scene, 'private', origName, GPS_JPEG, 0o600);
    await prisma.upload.create({
      data: {
        storageName: origName,
        visibility: 'private',
        ownerId: owner.id,
        mimeType: 'image/jpeg',
        sizeBytes: GPS_JPEG.length
      }
    });
    return origName;
  };

  // --- (a) kill AFTER the rename, BEFORE the row step ---------------------
  {
    const scene = await makeScene();
    const name = putFile(scene, 'root', `${RUN}-kill-a.jpg`, GPS_JPEG);
    await refPost(name, owner);
    const origName = await preserveOriginal(scene, name);
    putFile(scene, 'public', name, expected, 0o644); // derivative published
    // no public row — the kill landed before the row step

    const dry = await run(scene, { apply: false });
    assert.equal(dry.totals.planned.finishPublish, 1, JSON.stringify(dry.details));
    assert.equal(dry.totals.duplicates, 0, 'the provable history is not a duplicate');
    assert.equal(dry.totals.manualReview, 0);

    const report = await run(scene, { apply: true });
    assert.equal(report.totals.completed, 1, JSON.stringify(report.details));
    assert.equal(report.details.completed[0].op, 'finish-publish');
    assert.equal(report.totals.failed + report.totals.rolledBack + report.totals.critical, 0);

    const row = await rowOf(name);
    assert.ok(row, 'the missing public row is created');
    assert.equal(row.visibility, 'public');
    assert.equal(row.ownerId, owner.id);
    assert.equal(row.mimeType, 'image/jpeg');
    assert.equal(row.sizeBytes, expected.length, 'the row describes the derivative');
    assert.equal(fs.existsSync(path.join(scene.root, name)), false, 'the redundant source is dropped');
    assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(expected), true, 'the derivative is untouched');
    assert.equal(fs.readFileSync(path.join(scene.priv, origName)).equals(GPS_JPEG), true, 'the preserved original stays');
    assert.equal(modeOf(path.join(scene.priv, origName)), '600');
    assert.ok(await rowOf(origName), 'the original PRIVATE row stays');
    assert.equal(fs.existsSync(path.join(scene.priv, name + STAGING_SUFFIX)), false, 'no staging residue');

    // Idempotent: the next run is verify-placed only, state frozen.
    const fsAfter = JSON.stringify(sceneState(scene));
    const dbAfter = JSON.stringify(await dbState());
    const second = await run(scene, { apply: true });
    assert.equal(second.totals.planned.verifyPlaced, 1, JSON.stringify(second.details));
    assert.equal(second.totals.completed, 1);
    assert.equal(JSON.stringify(sceneState(scene)), fsAfter, 'no byte on disk changes');
    assert.equal(JSON.stringify(await dbState()), dbAfter, 'no row changes');
  }

  // --- (b) kill AFTER the row step, BEFORE the source cleanup -------------
  {
    const scene = await makeScene();
    const name = putFile(scene, 'root', `${RUN}-kill-b.jpg`, GPS_JPEG);
    await refPost(name, owner);
    const origName = await preserveOriginal(scene, name);
    putFile(scene, 'public', name, expected, 0o644);
    await prisma.upload.create({
      data: {
        storageName: name,
        visibility: 'public',
        ownerId: owner.id,
        mimeType: 'image/jpeg',
        sizeBytes: expected.length
      }
    });
    const rowBefore = await rowOf(name);

    const report = await run(scene, { apply: true });
    assert.equal(report.totals.completed, 1, JSON.stringify(report.details));
    assert.equal(report.details.completed[0].op, 'finish-publish');
    assert.equal(report.totals.failed + report.totals.rolledBack + report.totals.critical, 0);

    const row = await rowOf(name);
    assert.equal(row.id, rowBefore.id, 'the existing row is kept, not recreated');
    assert.equal(row.sizeBytes, expected.length);
    assert.equal(fs.existsSync(path.join(scene.root, name)), false, 'the redundant source is dropped');
    assert.equal(fs.readFileSync(path.join(scene.priv, origName)).equals(GPS_JPEG), true, 'original stays');
    assert.ok(await rowOf(origName));
  }

  // --- (c) the same history with the source in private/ -------------------
  {
    const scene = await makeScene();
    const name = putFile(scene, 'private', `${RUN}-kill-c.jpg`, GPS_JPEG, 0o600);
    await refPost(name, owner);
    const origName = await preserveOriginal(scene, name);
    putFile(scene, 'public', name, expected, 0o644);

    const report = await run(scene, { apply: true });
    assert.equal(report.totals.completed, 1, JSON.stringify(report.details));
    assert.equal(report.details.completed[0].op, 'finish-publish');
    assert.equal(fs.existsSync(path.join(scene.priv, name)), false, 'the redundant private source is dropped');
    assert.equal(fs.existsSync(path.join(scene.priv, origName)), true, 'the preserved original stays');
    const row = await rowOf(name);
    assert.ok(row);
    assert.equal(row.visibility, 'public');
    assert.equal(row.sizeBytes, expected.length);
    assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(expected), true);
  }

  // --- (d) a duplicate that does NOT prove the history stays manual -------
  //         (the "original" holds different bytes than the source)
  {
    const scene = await makeScene();
    const name = putFile(scene, 'root', `${RUN}-kill-d.jpg`, GPS_JPEG);
    await refPost(name, owner);
    const origName = origNameOf(name);
    putFile(scene, 'private', origName, CLEAN_PNG, 0o600); // NOT the source bytes
    await prisma.upload.create({
      data: {
        storageName: origName,
        visibility: 'private',
        ownerId: owner.id,
        mimeType: 'image/png',
        sizeBytes: CLEAN_PNG.length
      }
    });
    putFile(scene, 'public', name, expected, 0o644);

    const fsBefore = JSON.stringify(sceneState(scene));
    const dbBefore = JSON.stringify(await dbState());
    const report = await run(scene, { apply: true });

    assert.equal(report.totals.duplicates, 1, 'a mismatching original proves nothing');
    assert.equal(report.totals.manualReview, 1);
    assert.ok(
      report.details.manualReview[0].reason.startsWith('duplicate_copies:'),
      report.details.manualReview[0].reason
    );
    assert.equal(plannedSum(report.totals), 0, 'nothing is planned');
    assert.equal(report.totals.completed + report.totals.failed + report.totals.rolledBack + report.totals.critical, 0);
    assert.equal(JSON.stringify(sceneState(scene)), fsBefore, 'no filesystem modification');
    assert.equal(JSON.stringify(await dbState()), dbBefore, 'no database modification');
  }

  // --- (e) every finish-publish hook fault -> safe outcome -> resume ------
  const FIN_FAULTS = ['before-row', 'after-row', 'before-cleanup', 'after-cleanup'];
  for (const point of FIN_FAULTS) {
    const scene = await makeScene();
    const name = putFile(scene, 'root', `${RUN}-fin-${point}.jpg`, GPS_JPEG);
    await refPost(name, owner);
    await preserveOriginal(scene, name);
    putFile(scene, 'public', name, expected, 0o644);

    let fired = false;
    const report = await run(scene, {
      apply: true,
      hooks: {
        [point]: async () => {
          fired = true;
          throw new Error(`injected:${point}`);
        }
      }
    });

    assert.equal(fired, true, `finish hook ${point}: the hook point must exist and fire`);
    if (point === 'before-row') {
      // Nothing has been modified yet — a clean per-file failure.
      assert.equal(report.totals.failed, 1, `finish hook ${point}: expected a clean failure`);
      assert.equal(report.totals.rolledBack, 0, `finish hook ${point}: nothing to roll back`);
    } else {
      assert.equal(report.totals.rolledBack, 1, `finish hook ${point}: expected a verified rollback`);
      assert.equal(report.totals.failed, 0, `finish hook ${point}: a modified op must not be a plain failure`);
    }
    assert.equal(report.totals.critical, 0, `finish hook ${point}: rollback must succeed`);
    assert.equal(report.totals.completed, 0, `finish hook ${point}: not completed`);

    // Back to exactly the constructed kill state.
    assert.equal(fs.readFileSync(path.join(scene.root, name)).equals(GPS_JPEG), true, `finish hook ${point}: source bytes intact`);
    assert.equal(modeOf(path.join(scene.root, name)), '644', `finish hook ${point}: source mode intact`);
    assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(expected), true, `finish hook ${point}: derivative intact`);
    assert.equal(await rowOf(name), null, `finish hook ${point}: no public row survives`);
    assert.equal(fs.existsSync(path.join(scene.priv, name + STAGING_SUFFIX)), false, `finish hook ${point}: no staging`);

    // Resume completes the job.
    const rerun = await run(scene, { apply: true });
    assert.equal(rerun.totals.completed, 1, `finish hook ${point}: resume completes (${JSON.stringify(rerun.details)})`);
    assert.equal(rerun.totals.failed + rerun.totals.rolledBack + rerun.totals.critical, 0, `finish hook ${point}: resume is clean`);
    assert.equal(fs.existsSync(path.join(scene.root, name)), false, `finish hook ${point}: source dropped after resume`);
    assert.equal((await rowOf(name)).sizeBytes, expected.length, `finish hook ${point}: row in place after resume`);
    assert.equal(fs.existsSync(path.join(scene.priv, origNameOf(name))), true, `finish hook ${point}: original retained`);
  }
});
