// test/phase1.evidence-privacy-backfill.integration.test.js
// §5 of the evidence-privacy remediation: fault-injection integration suite
// for scripts/sanitize-public-images.js — the backfill that sanitises
// EXISTING public uploads.
//
// Every test drives the script's exported runBackfill() against its OWN
// temp directories (public/private) and the ISOLATED, guarded test database,
// so no real uploads/ file is ever read or written by this suite. Faults are
// injected through explicit hooks at each stage (preserve → stage → replace →
// verify → rollback); the filesystem itself is REAL, so a "restored" file is
// verified by reading the actual bytes back — rollback is never simulated.
//
//   BF-1   dry run reports the whole scene and makes ZERO fs/db changes
//   BF-2   first apply publishes the correct sanitised derivative (JPEG+GIF)
//   BF-3   the original evidence is preserved intact (bytes + 0600)
//   BF-4   the preserved original gets a correct PRIVATE Upload row
//   BF-5   repeated apply is idempotent (no rewrite, no duplicate rows)
//   BF-6   an existing original with MATCHING bytes is resumed, not clobbered
//   BF-7   an existing original with DIFFERENT bytes aborts (public unchanged)
//   BF-8   a public row without an owner aborts (nothing preserved, nothing changed)
//   BF-9   an ownership mismatch on the existing original aborts
//   BF-10  fault BEFORE preservation writes nothing at all
//   BF-11  fault BEFORE replacement leaves the public file unchanged
//   BF-12  fault DURING replacement restores the original public bytes (verified)
//   BF-13  fault DURING rollback reports CRITICAL and retains every copy
//   BF-14  invalid/malformed images are never published
//   BF-15  unsupported formats (PDF) are reported accurately and never touched
//   BF-16  an interrupted run (original written, row missing) is safely resumed
//   BF-17  assessEnvironment refuses unsafe environments, accepts a local test target
//   BF-18  CLI: --apply needs --confirm and refuses unsafe targets before touching anything
//   BF-19  fault BEFORE the preservation DB write → resumable state (file kept, no row)
//   BF-20  fault AFTER the preservation DB write → resumable state (file + row kept)
//   BF-21  fault BEFORE staging → public untouched, staging absent, resume completes
//   BF-22  fault AFTER staging → staged file cleaned up, resume completes
//   BF-23  fault in the observational after-rollback hook → still a verified
//           ROLLBACK, never a false CRITICAL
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
const { runBackfill, assessEnvironment, originalNameOf } = require('../scripts/sanitize-public-images');
const { sanitizeImage } = require('../src/lib/imageSanitizer');

const REPO_ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'sanitize-public-images.js');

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
const { GPS_JPEG, DIRTY_GIF, CLEAN_GIF, TRUNC_GIF, PDF_BYTES } = require('./fixtures/evidence-privacy-fixtures.js');

// Fixtures MUST be what the tests claim they are.
assert.equal(sanitizeImage(DIRTY_GIF, 'image/gif').buffer.equals(CLEAN_GIF), true, 'CLEAN_GIF must be the sanitised DIRTY_GIF');
assert.equal(sanitizeImage(DIRTY_GIF, 'image/gif').changed, true, 'DIRTY_GIF must carry removable metadata');
assert.equal(sanitizeImage(TRUNC_GIF, 'image/gif').ok, false, 'TRUNC_GIF must be rejected as malformed');
assert.equal(sanitizeImage(GPS_JPEG, 'image/jpeg').changed, true, 'GPS_JPEG must carry removable EXIF');

// ---------------------------------------------------------------------------
// Process-level state
// ---------------------------------------------------------------------------
// Unique storageName prefix: refreshed per scene so tests never collide on
// the unique Upload.storageName constraint (all prefixes are cleaned up).
let RUN = '';
const runPrefixes = [];
const tempRoots = [];
const created = { users: [], uploadNames: [] };

let phoneCounter = 0;
function nextPhone() {
  // Prefix 2 — other suites use 9/7/8/6/5/4.
  phoneCounter += 1;
  return '2' + crypto.randomInt(100000000, 1000000000);
}

async function makeUser(key) {
  const user = await prisma.user.create({
    data: { phone: nextPhone(), displayName: `Phase1BF ${key}` }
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
// Helpers — every test gets its own temp public/private dirs.
// ---------------------------------------------------------------------------
async function makeScene() {
  RUN = 'bf' + crypto.randomBytes(4).toString('hex');
  runPrefixes.push(RUN);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fmi-bf-'));
  tempRoots.push(root);
  const pub = path.join(root, 'public');
  const priv = path.join(root, 'private');
  fs.mkdirSync(pub, { recursive: true });
  fs.mkdirSync(priv, { recursive: true, mode: 0o700 });
  return { root, pub, priv };
}

// Place a public file + its Upload row (or just the file / just the row).
async function putPublic(scene, label, bytes, { mime, ownerId, withFile = true, withRow = true, sizeBytes } = {}) {
  const name = `${RUN}-${label}`;
  created.uploadNames.push(name);
  if (withFile) fs.writeFileSync(path.join(scene.pub, name), bytes, { mode: 0o644 });
  if (withRow) {
    await prisma.upload.create({
      data: {
        storageName: name,
        visibility: 'public',
        ownerId: ownerId === undefined ? owner.id : ownerId,
        mimeType: mime || 'image/gif',
        sizeBytes: sizeBytes != null ? sizeBytes : bytes.length
      }
    });
  }
  return name;
}

function fileSha(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

// Byte-level state of a scene: every file's sha256 + mode + mtime.
function sceneState(scene) {
  const out = { public: {}, private: {} };
  for (const [label, dir] of [['public', scene.pub], ['private', scene.priv]]) {
    let names = [];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      names = [];
    }
    for (const n of names) {
      const p = path.join(dir, n);
      const st = fs.statSync(p);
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

function run(scene, opts = {}) {
  return runBackfill({
    publicDir: scene.pub,
    privateDir: scene.priv,
    db: prisma,
    // Scope every scan to THIS scene's rows/files: runBackfill's production
    // default scans the whole public surface, which would count the other
    // tests' (still present) rows as "row without file".
    namePrefix: RUN,
    log: { log() {}, error() {} },
    ...opts
  });
}

function origNameOf(name) {
  return originalNameOf(name);
}

function reasonsOf(report) {
  return report.details.manualReview.map((m) => `${m.name}|${m.reason}`);
}

// ===========================================================================
// BF-1 — dry run: full scene reported, ZERO modifications
// ===========================================================================
test('BF-1: dry run reports every category and makes zero filesystem/database modifications', { skip: SKIP }, async () => {
  const scene = await makeScene();

  const dirty = await putPublic(scene, 'req.gif', DIRTY_GIF); // requiring
  await putPublic(scene, 'clean.gif', CLEAN_GIF); // already sanitized
  await putPublic(scene, 'doc.pdf', PDF_BYTES, { mime: 'application/pdf' }); // unsupported
  await putPublic(scene, 'bad.gif', TRUNC_GIF); // invalid/malformed
  await putPublic(scene, 'norow.gif', DIRTY_GIF, { withRow: false }); // missing DB record
  await putPublic(scene, 'ghost.gif', DIRTY_GIF, { withFile: false }); // row without file
  await putPublic(scene, 'stray.orig.gif', DIRTY_GIF, { withRow: false }); // stray original in public/
  fs.writeFileSync(path.join(scene.pub, `${RUN}-orphan.gif.sanitize-tmp`), 'stale', { mode: 0o644 }); // orphan staging
  await putPublic(scene, 'noowner.gif', DIRTY_GIF, { ownerId: null }); // ownership: no owner
  await putPublic(scene, 'sizemismatch.gif', DIRTY_GIF, { sizeBytes: 999999 }); // integrity: size mismatch

  const fsBefore = JSON.stringify(sceneState(scene));
  const dbBefore = JSON.stringify(await dbState());

  const report = await run(scene, { apply: false });

  assert.equal(JSON.stringify(sceneState(scene)), fsBefore, 'dry run must not touch a single byte on disk');
  assert.equal(JSON.stringify(await dbState()), dbBefore, 'dry run must not write a single row');

  const t = report.totals;
  assert.equal(report.mode, 'dry-run');
  assert.equal(t.inspected, 10, 'every public file is inspected exactly once');
  assert.equal(t.supportedImages, 5, 'jpeg/png/webp/gif rows count as supported');
  assert.equal(t.requiringSanitization, 1);
  assert.equal(t.alreadySanitized, 1);
  assert.equal(t.unsupportedFormats, 1);
  assert.equal(t.invalidMalformed, 1);
  assert.equal(t.missingDbRecords, 1);
  assert.equal(t.missingFiles, 1);
  assert.equal(t.ownershipInconsistencies, 1);
  assert.equal(t.integrityInconsistencies, 1);
  assert.equal(t.strayOriginals, 1);
  assert.equal(t.staleStaging, 1);
  assert.equal(t.estimatedChangeFiles, 1);
  assert.equal(t.estimatedChangeBytes, DIRTY_GIF.length - CLEAN_GIF.length);
  // Everything that is not "requiring" or "already clean" needs a human.
  assert.equal(t.manualReview, 8, 'all non-automatic buckets are flagged for manual review');
  assert.equal(report.details.requiringSanitization.length, 1);
  assert.ok(report.details.requiringSanitization[0].startsWith(`${dirty} (`));
  assert.equal(
    t.requiringSanitization + t.alreadySanitized + t.manualReview,
    t.inspected,
    'requiring + already-clean + manual-review partition the inspected set'
  );
  const reasons = reasonsOf(report);
  assert.ok(reasons.includes(`${RUN}-norow.gif|no_upload_row_owner_unknown`));
  assert.ok(reasons.includes(`${RUN}-ghost.gif|row_without_file`));
  assert.ok(reasons.includes(`${RUN}-stray.orig.gif|original_file_in_public_dir`));
  assert.ok(reasons.includes(`${RUN}-orphan.gif.sanitize-tmp|orphaned_staging_file`));
  assert.ok(reasons.includes(`${RUN}-noowner.gif|public_row_has_no_owner`));
  assert.ok(reasons.includes(`${RUN}-sizemismatch.gif|size_mismatch:db=999999,disk=${DIRTY_GIF.length}`));
  assert.ok(reasons.includes(`${RUN}-doc.pdf|unsupported_format:application/pdf`));
  assert.ok(reasons.some((r) => r.startsWith(`${RUN}-bad.gif|invalid_malformed:`)));
});

// ===========================================================================
// BF-2 — first apply publishes the correct derivative
// ===========================================================================
test('BF-2: first apply publishes the correct sanitised derivative for JPEG and GIF', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const jpg = await putPublic(scene, 'photo.jpg', GPS_JPEG, { mime: 'image/jpeg' });
  const gif = await putPublic(scene, 'anim.gif', DIRTY_GIF);

  const report = await run(scene, { apply: true });
  assert.equal(report.totals.remediated, 2, 'both files remediated');
  assert.equal(report.totals.failed + report.totals.critical + report.totals.rolledBack, 0);

  // The test parses the bytes ITSELF — never trusts the script's claims.
  const pubJpg = fs.readFileSync(path.join(scene.pub, jpg));
  const expectedJpg = sanitizeImage(GPS_JPEG, 'image/jpeg').buffer;
  assert.equal(pubJpg.equals(expectedJpg), true, 'JPEG must equal the verified sanitised derivative');
  assert.equal(pubJpg.includes(Buffer.from('FixMySyntheticCam')), false, 'device identity must be unrecoverable');
  assert.equal(pubJpg.includes(Buffer.from('Exif\0\0')), false, 'the EXIF header must be unrecoverable');
  assert.equal(jpegApp1Count(GPS_JPEG), 1, 'fixture really carries one APP1/EXIF segment');
  assert.equal(jpegApp1Count(pubJpg), 0, 'no APP1/EXIF segment may survive');

  const pubGif = fs.readFileSync(path.join(scene.pub, gif));
  assert.equal(pubGif.equals(CLEAN_GIF), true, 'GIF must equal the verified sanitised derivative');
  assert.equal(pubGif.includes(Buffer.from('GPS 20.2961')), false, 'comment metadata must be unrecoverable');
  assert.equal(pubGif.includes(Buffer.from('XMPData')), false, 'Adobe XMP must be unrecoverable');
  assert.equal(pubGif.includes(Buffer.from('NETSCAPE2.0')), true, 'animation loop control must be preserved');
  assert.equal(pubGif[pubGif.length - 1], 0x3b, 'file must end at the GIF trailer');

  // Verification records carry real hashes.
  for (const rec of report.details.remediated) {
    const pubPath = path.join(scene.pub, rec.name);
    assert.equal(fileSha(pubPath), rec.sha256After, 'recorded hash must match the published bytes');
    assert.equal(rec.originalSha256, rec.sha256Before);
    assert.equal(rec.originalRowVerified, true);
  }
});

// ===========================================================================
// BF-3 / BF-4 — original preserved intact + correct PRIVATE row
// ===========================================================================
test('BF-3: the original evidence is preserved byte-intact at 0600 before publication', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);

  await run(scene, { apply: true });

  const origPath = path.join(scene.priv, origNameOf(name));
  assert.equal(fs.existsSync(origPath), true, 'original must exist in private/');
  assert.equal(fs.readFileSync(origPath).equals(DIRTY_GIF), true, 'original bytes must be byte-identical to the pre-remediation public file');
  assert.equal((fs.statSync(origPath).mode & 0o777).toString(8), '600', 'original must be 0600');

  // Nothing else lingers: no staging file, no derivative copy.
  assert.deepEqual(fs.readdirSync(scene.priv), [origNameOf(name)]);
});

test('BF-4: the preserved original gets a correct PRIVATE Upload row (owner, visibility, mime, size)', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const publicRowBefore = await prisma.upload.findUnique({ where: { storageName: name } });

  await run(scene, { apply: true });

  const origRow = await prisma.upload.findUnique({ where: { storageName: origNameOf(name) } });
  assert.ok(origRow, 'original must have its own Upload row');
  assert.equal(origRow.visibility, 'private', 'original row must be PRIVATE');
  assert.equal(origRow.ownerId, owner.id, 'original row must be owned by the public row owner');
  assert.equal(origRow.mimeType, 'image/gif');
  assert.equal(origRow.sizeBytes, DIRTY_GIF.length, 'size must record the original bytes');

  const publicRowAfter = await prisma.upload.findUnique({ where: { storageName: name } });
  assert.equal(publicRowAfter.id, publicRowBefore.id, 'the public row must not be recreated');
  assert.equal(publicRowAfter.visibility, 'public');
});

// ===========================================================================
// BF-5 — idempotency
// ===========================================================================
test('BF-5: repeated apply is idempotent — second run changes nothing', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);

  const first = await run(scene, { apply: true });
  assert.equal(first.totals.remediated, 1);
  const stateAfterFirst = sceneState(scene);
  const rowsAfterFirst = JSON.stringify(await dbState());

  const second = await run(scene, { apply: true });
  assert.equal(second.totals.requiringSanitization, 0, 'nothing left to do');
  assert.equal(second.totals.remediated, 0, 'no file rewritten');
  assert.equal(second.totals.failed + second.totals.critical + second.totals.rolledBack, 0);
  assert.ok(second.totals.alreadySanitized >= 1);

  const stateAfterSecond = sceneState(scene);
  assert.equal(
    stateAfterSecond.public[`${name}`].sha,
    stateAfterFirst.public[`${name}`].sha,
    'public bytes unchanged'
  );
  assert.equal(
    stateAfterSecond.private[origNameOf(name)].mtimeMs,
    stateAfterFirst.private[origNameOf(name)].mtimeMs,
    'the preserved original must not be rewritten (mtime identical)'
  );
  assert.equal(JSON.stringify(await dbState()), rowsAfterFirst, 'no duplicate rows');
});

// ===========================================================================
// BF-6 — existing original with MATCHING bytes → resume
// ===========================================================================
test('BF-6: an existing original with matching bytes is resumed, not clobbered', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const origName = origNameOf(name);

  // Simulate a run that stopped between "original written" and "replacement".
  const origPath = path.join(scene.priv, origName);
  fs.writeFileSync(origPath, DIRTY_GIF, { mode: 0o600 });
  const origRow = await prisma.upload.create({
    data: {
      storageName: origName,
      visibility: 'private',
      ownerId: owner.id,
      mimeType: 'image/gif',
      sizeBytes: DIRTY_GIF.length
    }
  });
  created.uploadNames.push(origName);
  const before = sceneState(scene);

  const report = await run(scene, { apply: true });
  assert.equal(report.totals.remediated, 1, 'the interrupted run is completed');
  assert.equal(report.details.remediated[0].name, name);

  const after = sceneState(scene);
  assert.equal(
    after.private[origName].mtimeMs,
    before.private[origName].mtimeMs,
    'the existing original must not be rewritten'
  );
  assert.equal(after.private[origName].sha, before.private[origName].sha, 'original bytes untouched');
  const origRowNow = await prisma.upload.findUnique({ where: { storageName: origName } });
  assert.equal(origRowNow.id, origRow.id, 'no duplicate original row');
  assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(CLEAN_GIF), true);
});

// ===========================================================================
// BF-7 — existing original with DIFFERENT bytes → abort
// ===========================================================================
test('BF-7: an existing original with different bytes aborts safely — public file untouched', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const origName = origNameOf(name);

  // An original exists but does NOT match the bytes we would replace.
  const foreign = Buffer.from('some other retained bytes entirely');
  fs.writeFileSync(path.join(scene.priv, origName), foreign, { mode: 0o600 });

  const before = sceneState(scene);
  const report = await run(scene, { apply: true });

  assert.equal(report.totals.remediated, 0, 'nothing remediated');
  assert.equal(report.totals.manualReview, 1, 'file goes to manual review');
  assert.ok(reasonsOf(report).includes(`${name}|original_bytes_differ`));
  const after = sceneState(scene);
  assert.deepEqual(after.public, before.public, 'public file byte-identical');
  assert.equal(
    fs.readFileSync(path.join(scene.priv, origName)).equals(foreign),
    true,
    'the foreign original must not be overwritten'
  );
  const origRow = await prisma.upload.findUnique({ where: { storageName: origName } });
  assert.equal(origRow, null, 'no original row invented for an ambiguous pair');
});

// ===========================================================================
// BF-8 / BF-9 — ownership aborts
// ===========================================================================
test('BF-8: a public row without an owner aborts — nothing preserved, nothing changed', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF, { ownerId: null });

  const before = sceneState(scene);
  const report = await run(scene, { apply: true });

  assert.equal(report.totals.remediated, 0);
  assert.ok(reasonsOf(report).includes(`${name}|public_row_has_no_owner`));
  assert.deepEqual(sceneState(scene), before, 'no file written anywhere');
  const origRow = await prisma.upload.findUnique({ where: { storageName: origNameOf(name) } });
  assert.equal(origRow, null, 'no original row with an unknown owner');
});

test('BF-9: an ownership mismatch on the existing original aborts — nothing changed', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const origName = origNameOf(name);

  fs.writeFileSync(path.join(scene.priv, origName), DIRTY_GIF, { mode: 0o600 });
  const foreignRow = await prisma.upload.create({
    data: {
      storageName: origName,
      visibility: 'private',
      ownerId: other.id, // belongs to somebody else
      mimeType: 'image/gif',
      sizeBytes: DIRTY_GIF.length
    }
  });
  created.uploadNames.push(origName);

  const before = sceneState(scene);
  const report = await run(scene, { apply: true });

  assert.equal(report.totals.remediated, 0);
  assert.ok(reasonsOf(report).includes(`${name}|original_owner_mismatch`));
  assert.deepEqual(sceneState(scene), before, 'public and original both untouched');
  const rowNow = await prisma.upload.findUnique({ where: { storageName: origName } });
  assert.equal(rowNow.id, foreignRow.id, 'the foreign row is not rewritten');
  assert.equal(rowNow.ownerId, other.id, 'ownership not silently transferred');
});

// ===========================================================================
// BF-10 — fault before preservation
// ===========================================================================
test('BF-10: a fault before preservation writes nothing at all', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const before = sceneState(scene);

  const report = await run(scene, {
    apply: true,
    hooks: {
      'before-preserve': async () => {
        throw new Error('injected: fs failure before preserve');
      }
    }
  });

  assert.equal(report.totals.remediated, 0);
  assert.equal(report.totals.failed, 1);
  assert.equal(report.details.failed[0].publicChanged, false);
  assert.ok(report.details.failed[0].reason.includes('injected'));
  assert.deepEqual(sceneState(scene), before, 'public file AND private dir completely unchanged');
  const origRow = await prisma.upload.findUnique({ where: { storageName: origNameOf(name) } });
  assert.equal(origRow, null, 'no original row');
});

// ===========================================================================
// BF-11 — fault before replacement
// ===========================================================================
test('BF-11: a fault before replacement leaves the public file unchanged', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const before = sceneState(scene);

  const report = await run(scene, {
    apply: true,
    hooks: {
      'before-replace': async () => {
        throw new Error('injected: fs failure before rename');
      }
    }
  });

  assert.equal(report.totals.remediated, 0);
  assert.equal(report.totals.failed, 1);
  assert.equal(report.details.failed[0].publicChanged, false);
  const after = sceneState(scene);
  assert.deepEqual(after.public, before.public, 'public bytes identical');
  // The original was already preserved (that is the design: preserve first)…
  const origPath = path.join(scene.priv, origNameOf(name));
  assert.equal(fs.readFileSync(origPath).equals(DIRTY_GIF), true, 'original preserved');
  const origRow = await prisma.upload.findUnique({ where: { storageName: origNameOf(name) } });
  assert.ok(origRow, 'original row preserved');
  // …and the staging file is cleaned up (it is ours, not evidence).
  assert.equal(fs.existsSync(path.join(scene.priv, name + '.sanitize-tmp')), false, 'staging removed');
  // The next run resumes from exactly this state.
  const rerun = await run(scene, { apply: true });
  assert.equal(rerun.totals.remediated, 1, 'resume completes the remediation');
  assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(CLEAN_GIF), true);
});

// ===========================================================================
// BF-12 — fault during replacement → verified rollback
// ===========================================================================
test('BF-12: a fault during replacement restores the original public bytes — verified by read-back', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const before = sceneState(scene);

  const report = await run(scene, {
    apply: true,
    hooks: {
      'after-replace': async () => {
        throw new Error('injected: crash right after the rename');
      }
    }
  });

  assert.equal(report.totals.remediated, 0, 'no success claimed');
  assert.equal(report.totals.rolledBack, 1, 'exactly one verified rollback');
  assert.equal(report.totals.critical, 0);
  const rb = report.details.rolledBack[0];
  assert.equal(rb.name, name);
  assert.equal(rb.verifiedAgainstSnapshot, true, 'rollback only reported after read-back verification');
  assert.equal(rb.restoredSha256, crypto.createHash('sha256').update(DIRTY_GIF).digest('hex'));

  const after = sceneState(scene);
  assert.equal(after.public[name].sha, before.public[name].sha, 'public file restored byte-for-byte');
  assert.equal(after.public[name].mode, '644', 'public permissions restored');
  // Recoverable state for the retry: original file + row kept, staging gone.
  const origPath = path.join(scene.priv, origNameOf(name));
  assert.equal(fs.readFileSync(origPath).equals(DIRTY_GIF), true, 'original retained');
  assert.ok(await prisma.upload.findUnique({ where: { storageName: origNameOf(name) } }), 'original row retained');
  assert.equal(fs.existsSync(path.join(scene.priv, name + '.sanitize-tmp')), false, 'staging cleaned');
});

// ===========================================================================
// BF-12b — fault AFTER the row update → rollback restores bytes AND record
// ===========================================================================
test('BF-12b: a fault after the public-row update rolls back both the bytes and the size record', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const before = sceneState(scene);

  const report = await run(scene, {
    apply: true,
    hooks: {
      'after-verify': async () => {
        throw new Error('injected: crash after verification');
      }
    }
  });

  assert.equal(report.totals.rolledBack, 1, 'verified rollback');
  assert.equal(report.totals.remediated, 0);
  const after = sceneState(scene);
  assert.equal(after.public[name].sha, before.public[name].sha, 'public bytes restored');
  const row = await prisma.upload.findUnique({ where: { storageName: name } });
  assert.equal(row.sizeBytes, DIRTY_GIF.length, 'public row size restored to match the restored bytes');
  assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(DIRTY_GIF), true);
});

// ===========================================================================
// BF-13 — fault during rollback → CRITICAL + retained copies
// ===========================================================================
test('BF-13: a fault during rollback reports CRITICAL and retains every recoverable copy', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const origName = origNameOf(name);

  const report = await run(scene, {
    apply: true,
    hooks: {
      'after-replace': async () => {
        throw new Error('injected: corruption detected after rename');
      },
      'before-rollback': async () => {
        throw new Error('injected: fs failure during restore');
      }
    }
  });

  assert.equal(report.totals.critical, 1, 'critical reported');
  assert.equal(report.totals.remediated, 0, 'no success claimed');
  assert.equal(report.totals.rolledBack, 0, 'no rollback success claimed');
  const crit = report.details.critical[0];
  assert.equal(crit.name, name);
  assert.ok(crit.reason.includes('injected: corruption detected after rename'));
  assert.ok(crit.reason.includes('injected: fs failure during restore'));

  // NOTHING is deleted: every recoverable copy exists and is listed.
  const origPath = path.join(scene.priv, origName);
  assert.equal(fs.existsSync(origPath), true, 'private original retained');
  assert.equal(fs.readFileSync(origPath).equals(DIRTY_GIF), true, 'private original bytes intact');
  assert.equal((fs.statSync(origPath).mode & 0o777).toString(8), '600');
  assert.ok(await prisma.upload.findUnique({ where: { storageName: origName } }), 'original row retained');

  const failedPath = path.join(scene.priv, `${RUN}-anim.sanitize-failed.gif`);
  assert.equal(fs.existsSync(failedPath), true, 'the verified derivative is retained as a copy');
  assert.equal(fs.readFileSync(failedPath).equals(CLEAN_GIF), true);

  const pubPath = path.join(scene.pub, name);
  assert.equal(fs.existsSync(pubPath), true, 'the public file is never deleted');

  // The retained paths in the report must all exist.
  for (const p of crit.retained) {
    assert.equal(fs.existsSync(p), true, `retained path must exist: ${p}`);
  }
  assert.equal(crit.retained.length, 3, 'original + derivative copy + public file');
});

// ===========================================================================
// BF-14 — invalid/malformed never published
// ===========================================================================
test('BF-14: invalid/malformed images are reported and never published or modified', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'bad.gif', TRUNC_GIF);

  const dry = await run(scene, { apply: false });
  assert.equal(dry.totals.invalidMalformed, 1);
  assert.ok(reasonsOf(dry).some((r) => r.startsWith(`${name}|invalid_malformed:`)));

  const before = sceneState(scene);
  const applied = await run(scene, { apply: true });
  assert.equal(applied.totals.remediated, 0, 'nothing remediated');
  assert.equal(applied.totals.invalidMalformed, 1, 'still reported');
  assert.deepEqual(sceneState(scene), before, 'malformed bytes left exactly as they were');
  const origRow = await prisma.upload.findUnique({ where: { storageName: origNameOf(name) } });
  assert.equal(origRow, null, 'no original invented for an unremovable file');
});

// ===========================================================================
// BF-15 — unsupported formats (PDF)
// ===========================================================================
test('BF-15: unsupported formats (PDF) are reported accurately and never touched', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'doc.pdf', PDF_BYTES, { mime: 'application/pdf' });

  const dry = await run(scene, { apply: false });
  assert.equal(dry.totals.unsupportedFormats, 1);
  assert.equal(dry.totals.supportedImages, 0, 'PDF is not a supported image');
  assert.ok(reasonsOf(dry).includes(`${name}|unsupported_format:application/pdf`));

  const before = sceneState(scene);
  const applied = await run(scene, { apply: true });
  assert.equal(applied.totals.remediated, 0);
  assert.equal(applied.totals.unsupportedFormats, 1);
  assert.deepEqual(sceneState(scene), before, 'PDF bytes untouched');
  assert.deepEqual(fs.readdirSync(scene.priv), [], 'no derivative, no original — PDFs are never rewritten here');
});

// ===========================================================================
// BF-16 — interrupted run resumed (original written, DB row never landed)
// ===========================================================================
test('BF-16: an interrupted run (original written, row missing) is safely resumed by the next run', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const origName = origNameOf(name);

  // First run dies right after the original file was written.
  const first = await run(scene, {
    apply: true,
    hooks: {
      'after-preserve-file': async () => {
        throw new Error('injected: process killed before the DB write');
      }
    }
  });
  assert.equal(first.totals.failed, 1);
  assert.equal(first.totals.remediated, 0);
  const origPath = path.join(scene.priv, origName);
  assert.equal(fs.readFileSync(origPath).equals(DIRTY_GIF), true, 'original survived the crash');
  assert.equal(await prisma.upload.findUnique({ where: { storageName: origName } }), null, 'row never landed');
  assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(DIRTY_GIF), true, 'public file untouched');

  // Second run: repairs the missing row (bytes verified first) and finishes.
  const second = await run(scene, { apply: true });
  assert.equal(second.totals.remediated, 1, 'resume completes');
  const origRow = await prisma.upload.findUnique({ where: { storageName: origName } });
  assert.ok(origRow, 'the missing original row is repaired');
  assert.equal(origRow.visibility, 'private');
  assert.equal(origRow.ownerId, owner.id);
  assert.equal(origRow.sizeBytes, DIRTY_GIF.length);
  assert.equal(fs.readFileSync(origPath).equals(DIRTY_GIF), true, 'original still byte-intact');
  assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(CLEAN_GIF), true, 'public file now clean');
});

// ===========================================================================
// BF-17 — environment safety check
// ===========================================================================
test('BF-17: assessEnvironment refuses unsafe environments and accepts a local test target', { skip: SKIP }, async () => {
  const remote = assessEnvironment({ DATABASE_URL: 'postgresql://fixmy:fixmy@db.example.com:5432/fixmyindia' });
  assert.equal(remote.safe, false, 'remote host must be refused');
  assert.ok(remote.reasons.some((r) => r.includes('not local')));

  const prodName = assessEnvironment({ DATABASE_URL: 'postgresql://fixmy:fixmy@localhost:5432/fixmyindia_production' });
  assert.equal(prodName.safe, false, 'production-looking database name must be refused');
  assert.ok(prodName.reasons.some((r) => r.includes('production')));

  const prodEnv = assessEnvironment({ DATABASE_URL: 'postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test', NODE_ENV: 'production' });
  assert.equal(prodEnv.safe, false, 'NODE_ENV=production must be refused');

  const missing = assessEnvironment({});
  assert.equal(missing.safe, false, 'no target at all must be refused');

  const localTest = assessEnvironment({ DATABASE_URL: 'postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test', NODE_ENV: 'test' });
  assert.equal(localTest.safe, true, 'a local test database is the expected target');
  assert.deepEqual(localTest.reasons, []);
});

// ===========================================================================
// BF-18 — CLI gates refuse before touching anything
// ===========================================================================
test('BF-18: CLI --apply requires --confirm and refuses unsafe targets before touching anything', { skip: SKIP }, async () => {
  const listingBefore = (() => {
    try {
      return fs.readdirSync(path.join(REPO_ROOT, 'uploads', 'public')).sort().join(',');
    } catch {
      return '';
    }
  })();

  // (a) --apply alone: refused for lack of explicit confirmation.
  const noConfirm = spawnSync(process.execPath, [SCRIPT, '--apply'], {
    cwd: REPO_ROOT,
    timeout: 30000,
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL, NODE_ENV: 'test' }
  });
  assert.equal(noConfirm.status, 2, 'missing --confirm must exit 2');
  assert.match(noConfirm.stderr.toString(), /REFUSED.*--confirm/s);

  // (b) --apply --confirm but the target host is not local: refused.
  const remote = spawnSync(process.execPath, [SCRIPT, '--apply', '--confirm'], {
    cwd: REPO_ROOT,
    timeout: 30000,
    env: { ...process.env, DATABASE_URL: 'postgresql://fixmy:fixmy@db.example.com:5432/fixmyindia', NODE_ENV: 'test' }
  });
  assert.equal(remote.status, 2, 'remote database must exit 2');
  assert.match(remote.stderr.toString(), /REFUSED/);
  assert.match(remote.stderr.toString(), /not local/);

  // (c) --apply --confirm with NODE_ENV=production: refused.
  const prod = spawnSync(process.execPath, [SCRIPT, '--apply', '--confirm'], {
    cwd: REPO_ROOT,
    timeout: 30000,
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL, NODE_ENV: 'production' }
  });
  assert.equal(prod.status, 2, 'NODE_ENV=production must exit 2');
  assert.match(prod.stderr.toString(), /NODE_ENV/);

  // Refusal happens before ensureUploadDirs()/any scan: uploads/ untouched.
  const listingAfter = (() => {
    try {
      return fs.readdirSync(path.join(REPO_ROOT, 'uploads', 'public')).sort().join(',');
    } catch {
      return '';
    }
  })();
  assert.equal(listingAfter, listingBefore, 'a refused --apply must not touch uploads/public');
});

// ===========================================================================
// BF-19 — fault before the preservation DB write
// ===========================================================================
test('BF-19: a fault before the preservation DB write leaves a resumable state — file kept, no row, public untouched', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const before = sceneState(scene);

  let hookCalled = false;
  const report = await run(scene, {
    apply: true,
    hooks: {
      'before-preserve-db': async () => {
        hookCalled = true;
        throw new Error('injected: db failure before the original row');
      }
    }
  });

  assert.equal(hookCalled, true, 'the before-preserve-db hook point must exist and fire');
  assert.equal(report.totals.remediated, 0);
  assert.equal(report.totals.failed, 1);
  assert.equal(report.details.failed[0].publicChanged, false);
  assert.ok(report.details.failed[0].reason.includes('injected'));

  const after = sceneState(scene);
  assert.deepEqual(after.public, before.public, 'public file byte-identical');
  // The original FILE is written first (preserve-then-publish) and survives…
  const origPath = path.join(scene.priv, origNameOf(name));
  assert.equal(fs.readFileSync(origPath).equals(DIRTY_GIF), true, 'original file retained for resume');
  assert.equal((fs.statSync(origPath).mode & 0o777).toString(8), '600', 'retained original stays 0600');
  // …but no row was invented for it.
  assert.equal(
    await prisma.upload.findUnique({ where: { storageName: origNameOf(name) } }),
    null,
    'no original row without the DB write'
  );

  // Resume: the next run repairs the missing row and finishes the job.
  const rerun = await run(scene, { apply: true });
  assert.equal(rerun.totals.remediated, 1, 'resume completes');
  const origRow = await prisma.upload.findUnique({ where: { storageName: origNameOf(name) } });
  assert.ok(origRow, 'the missing row is repaired on resume');
  assert.equal(origRow.visibility, 'private');
  assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(CLEAN_GIF), true);
});

// ===========================================================================
// BF-20 — fault after the preservation DB write
// ===========================================================================
test('BF-20: a fault after the preservation DB write keeps file AND row — public untouched, resume completes', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const before = sceneState(scene);

  let hookCalled = false;
  const report = await run(scene, {
    apply: true,
    hooks: {
      'after-preserve-db': async () => {
        hookCalled = true;
        throw new Error('injected: crash after the original row landed');
      }
    }
  });

  assert.equal(hookCalled, true, 'the after-preserve-db hook point must exist and fire');
  assert.equal(report.totals.remediated, 0);
  assert.equal(report.totals.failed, 1);
  assert.equal(report.details.failed[0].publicChanged, false);
  assert.ok(report.details.failed[0].reason.includes('injected'));

  const after = sceneState(scene);
  assert.deepEqual(after.public, before.public, 'public file byte-identical');
  const origPath = path.join(scene.priv, origNameOf(name));
  assert.equal(fs.readFileSync(origPath).equals(DIRTY_GIF), true, 'original retained');
  const origRow = await prisma.upload.findUnique({ where: { storageName: origNameOf(name) } });
  assert.ok(origRow, 'the original row is already in place');
  assert.equal(origRow.visibility, 'private');
  assert.equal(origRow.ownerId, owner.id);
  assert.equal(origRow.sizeBytes, DIRTY_GIF.length);

  // Resume from the fully-preserved state.
  const rerun = await run(scene, { apply: true });
  assert.equal(rerun.totals.remediated, 1, 'resume completes');
  assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(CLEAN_GIF), true);
});

// ===========================================================================
// BF-21 — fault before staging
// ===========================================================================
test('BF-21: a fault before staging leaves no staged file, public untouched, and the run resumes', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const before = sceneState(scene);

  let hookCalled = false;
  const report = await run(scene, {
    apply: true,
    hooks: {
      'before-stage': async () => {
        hookCalled = true;
        throw new Error('injected: fs failure before staging');
      }
    }
  });

  assert.equal(hookCalled, true, 'the before-stage hook point must exist and fire');
  assert.equal(report.totals.remediated, 0);
  assert.equal(report.totals.failed, 1);
  assert.equal(report.details.failed[0].publicChanged, false);

  const after = sceneState(scene);
  assert.deepEqual(after.public, before.public, 'public file byte-identical');
  assert.deepEqual(fs.readdirSync(scene.priv), [origNameOf(name)], 'only the preserved original — no staged file was ever written');
  const origRow = await prisma.upload.findUnique({ where: { storageName: origNameOf(name) } });
  assert.ok(origRow, 'preservation completed before the staging point');

  const rerun = await run(scene, { apply: true });
  assert.equal(rerun.totals.remediated, 1, 'resume completes');
  assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(CLEAN_GIF), true);
});

// ===========================================================================
// BF-22 — fault after staging (staged file must be cleaned up)
// ===========================================================================
test('BF-22: a fault after staging is cleaned up completely — no staged file left, public untouched, resume completes', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const before = sceneState(scene);
  const stagedPath = path.join(scene.priv, name + '.sanitize-tmp');

  let hookCalled = false;
  let stagedDuringHook = false;
  const report = await run(scene, {
    apply: true,
    hooks: {
      'after-stage': async () => {
        hookCalled = true;
        stagedDuringHook = fs.existsSync(stagedPath); // the derivative IS on disk at this point
        throw new Error('injected: crash after staging');
      }
    }
  });

  assert.equal(hookCalled, true, 'the after-stage hook point must exist and fire');
  assert.equal(stagedDuringHook, true, 'the staged derivative exists when the hook fires');
  assert.equal(report.totals.remediated, 0);
  assert.equal(report.totals.failed, 1);
  assert.equal(report.details.failed[0].publicChanged, false);

  const after = sceneState(scene);
  assert.deepEqual(after.public, before.public, 'public file byte-identical');
  assert.equal(fs.existsSync(stagedPath), false, 'our staging file is removed (it is not evidence)');
  assert.deepEqual(fs.readdirSync(scene.priv), [origNameOf(name)], 'only the preserved original remains');

  const rerun = await run(scene, { apply: true });
  assert.equal(rerun.totals.remediated, 1, 'resume completes');
  assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(CLEAN_GIF), true);
});

// ===========================================================================
// BF-23 — fault in the observational after-rollback hook
// ===========================================================================
test('BF-23: a fault in the after-rollback hook never misreports a verified rollback as CRITICAL', { skip: SKIP }, async () => {
  const scene = await makeScene();
  const name = await putPublic(scene, 'anim.gif', DIRTY_GIF);
  const before = sceneState(scene);

  let hookCalled = false;
  const report = await run(scene, {
    apply: true,
    hooks: {
      'after-replace': async () => {
        throw new Error('injected: crash right after the rename');
      },
      'after-rollback': async () => {
        hookCalled = true;
        throw new Error('injected: observer fault after the restore');
      }
    }
  });

  assert.equal(hookCalled, true, 'the after-rollback hook point must exist and fire');
  // The rollback itself was performed and verified — that is the outcome,
  // regardless of what the observational hook did afterwards.
  assert.equal(report.totals.rolledBack, 1, 'verified rollback reported');
  assert.equal(report.totals.critical, 0, 'a post-restore hook fault must never be CRITICAL');
  assert.equal(report.totals.remediated, 0);
  assert.equal(report.totals.failed, 0);
  const rb = report.details.rolledBack[0];
  assert.equal(rb.name, name);
  assert.equal(rb.verifiedAgainstSnapshot, true);
  assert.equal(rb.restoredSha256, crypto.createHash('sha256').update(DIRTY_GIF).digest('hex'));

  // Bytes really are back, verified by the test's own read.
  const after = sceneState(scene);
  assert.equal(after.public[name].sha, before.public[name].sha, 'public file restored byte-for-byte');
  assert.equal(fs.readFileSync(path.join(scene.pub, name)).equals(DIRTY_GIF), true);

  // No CRITICAL residue: nothing was deleted, and no retained-derivative
  // copy was written (that only happens on a REAL failed rollback).
  assert.deepEqual(fs.readdirSync(scene.priv), [origNameOf(name)], 'only the preserved original — no .sanitize-failed copy');
  const origRow = await prisma.upload.findUnique({ where: { storageName: origNameOf(name) } });
  assert.ok(origRow, 'the preserved original and its row are retained for a retry');
  assert.equal(fs.existsSync(path.join(scene.priv, name + '.sanitize-tmp')), false, 'no staged file');
});
