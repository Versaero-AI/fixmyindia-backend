// test/phase1.evidence-privacy-faults.unit.test.js
// §4 of the evidence-privacy remediation — FAILURE INJECTION against the
// real upload handler (src/modules/storage/storage.routes.js), driven
// directly through routeHandler() with mock req/res objects. No HTTP server;
// the filesystem is REAL (the real uploads/{public,private} directories) and
// the database is the GUARDED TEST database, so "no rows were created" is a
// real query — not a mock's claim.
//
//   FT-0  positive control: with no fault the sanitised upload succeeds
//         end-to-end (proves this harness reproduces production behaviour,
//         so every fault test below fails closed for the RIGHT reason)
//   FT-1  sanitizer EXCEPTION   -> 415 image_sanitization_failed:exception,
//         staged file discarded, nothing published, no Upload rows
//   FT-2  database failure ($transaction throws) -> 500, written files
//         discarded, nothing published, no Upload rows
//   FT-3  storage failure (uploads/public made read-only) -> 500, staged and
//         original discarded, public directory byte-for-byte unchanged, no
//         Upload rows (mode restored in `finally`; skipped when running as
//         root, whose permission bits are not enforced)
//
// The imageSanitizer module is stubbed in require.cache BEFORE the route
// loads; only its `sanitizeImage` behaviour is switched per test (real vs.
// throwing), so the exception path — unreachable with well-formed input —
// can be exercised without weakening any production code path.
//
// Database safety: identical guard to the other integration suites.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');
const { routeHandler, mockReq, mockRes, stubModule } = require('./helpers/routeHandler');
const { GPS_JPEG } = require('./fixtures/evidence-privacy-fixtures.js');

const REPO_ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'uploads', 'public');
const PRIVATE_DIR = path.join(REPO_ROOT, 'uploads', 'private');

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
// Sanitizer stub — installed BEFORE storage.routes is required.
// `real` keeps the production module (control + storage-failure tests);
// `throw` exercises the exception path that the route must fail closed on.
// ---------------------------------------------------------------------------
const realSanitizer = require('../src/lib/imageSanitizer');
const sanitizerStub = {
  mode: 'real',
  isSanitizableImage: (mime) => realSanitizer.isSanitizableImage(mime),
  sanitizeImage: (buf, mime) => {
    if (sanitizerStub.mode === 'throw') {
      throw new Error('simulated sanitiser crash');
    }
    return realSanitizer.sanitizeImage(buf, mime);
  },
  needsSanitization: (buf, mime) => realSanitizer.needsSanitization(buf, mime)
};
stubModule(require.resolve('../src/lib/imageSanitizer'), sanitizerStub);

// MUST come after the stub above — the route destructures the sanitizer at load.
const storageRoutes = require('../src/modules/storage/storage.routes');

// ---------------------------------------------------------------------------
// Process-level state
// ---------------------------------------------------------------------------
let user = null;
const touched = { rowNames: [], files: [] };

function uniqueName(ext) {
  return `${Date.now()}-${crypto.randomInt(100000000, 1000000000)}${ext}`;
}

// Mirrors the route's own original-name derivation: "<base>.orig<ext>".
function origNameOf(name) {
  const ext = path.extname(name);
  return name.slice(0, name.length - ext.length) + '.orig' + ext;
}

function listing(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function remember(name) {
  touched.rowNames.push(name, origNameOf(name));
  touched.files.push(
    path.join(PUBLIC_DIR, name),
    path.join(PRIVATE_DIR, name),
    path.join(PRIVATE_DIR, origNameOf(name))
  );
}

// Stage a real file exactly where multer would put it, then drive the route's
// terminal handler with a hand-built req.file (authRequired and multer are
// earlier layers in the stack and are not under test here).
async function invoke({ name, bytes, mimetype = 'image/jpeg', originalname = 'citizen-evidence.jpg', visibility = 'public' }) {
  remember(name);
  const stagedPath = path.join(PRIVATE_DIR, name);
  await fs.promises.writeFile(stagedPath, bytes, { mode: 0o600 });
  const req = mockReq({
    method: 'POST',
    query: { visibility },
    user: { id: user ? user.id : 'no-user' },
    body: {}
  });
  req.file = {
    path: stagedPath,
    filename: name,
    mimetype,
    originalname,
    size: bytes.length
  };
  const res = mockRes();
  const handler = routeHandler(storageRoutes, 'post', '/upload');
  await handler(req, res);
  return res;
}

async function rowsFor(...names) {
  if (!dbOk) return [];
  return prisma.upload.findMany({ where: { storageName: { in: names } } });
}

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
  user = await prisma.user.create({
    data: { phone: '1' + crypto.randomInt(100000000, 1000000000), displayName: 'Phase1Faults User' }
  });
});

after(async () => {
  // Belt and braces: never leave the public directory non-writable, even if a
  // test died before its own `finally` could restore the mode.
  try {
    const st = await fs.promises.stat(PUBLIC_DIR);
    if ((st.mode & 0o777) !== 0o755) await fs.promises.chmod(PUBLIC_DIR, 0o755);
  } catch {
    /* dir absent — nothing to restore */
  }
  if (dbOk) {
    await prisma.upload
      .deleteMany({ where: { storageName: { in: [...new Set(touched.rowNames)] } } })
      .catch(() => {});
    if (user) await prisma.user.deleteMany({ where: { id: user.id } }).catch(() => {});
  }
  for (const f of touched.files) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      /* already gone */
    }
  }
  // Close Prisma's pool so this standalone unit/integration harness exits cleanly.
  if (dbOk) await prisma.$disconnect().catch(() => {});
});

// ===========================================================================
// FT-0 — positive control
// ===========================================================================
test('FT-0: control — with no fault the public sanitised upload succeeds end-to-end', { skip: SKIP }, async () => {
  const name = uniqueName('.jpg');
  const origName = origNameOf(name);

  const res = await invoke({ name, bytes: GPS_JPEG });
  assert.equal(res.statusCode, 200, `expected success, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
  assert.equal(res.body.sanitized, true, 'the dirty JPEG is flagged as sanitised');
  assert.ok(res.body.originalPath, 'the original is referenced for its owner');

  // Public bytes = the verified sanitised derivative (parsed here, not trusted).
  const pub = await fs.promises.readFile(path.join(PUBLIC_DIR, name));
  const expected = realSanitizer.sanitizeImage(GPS_JPEG, 'image/jpeg').buffer;
  assert.equal(pub.equals(expected), true, 'published bytes are the sanitised derivative');
  assert.equal(pub.includes(Buffer.from('FixMySyntheticCam')), false, 'no device identity published');

  // Original preserved byte-intact, 0600, in private/.
  const origPath = path.join(PRIVATE_DIR, origName);
  const orig = await fs.promises.readFile(origPath);
  assert.equal(orig.equals(GPS_JPEG), true, 'original evidence byte-identical');
  assert.equal((await fs.promises.stat(origPath)).mode & 0o777, 0o600, 'original is 0600');

  // Both rows exist and tell the truth.
  const rows = await rowsFor(name, origName);
  assert.equal(rows.length, 2, 'public derivative row + private original row');
  const pubRow = rows.find((r) => r.storageName === name);
  const origRow = rows.find((r) => r.storageName === origName);
  assert.equal(pubRow.visibility, 'public');
  assert.equal(pubRow.sizeBytes, pub.length, 'public row records the published size');
  assert.equal(pubRow.ownerId, user.id);
  assert.equal(origRow.visibility, 'private');
  assert.equal(origRow.ownerId, user.id);
  assert.equal(origRow.sizeBytes, GPS_JPEG.length, 'original row records the original size');
});

// ===========================================================================
// FT-1 — sanitizer exception
// ===========================================================================
test('FT-1: a sanitizer EXCEPTION fails closed — 415, staged file discarded, nothing published, no rows', { skip: SKIP }, async () => {
  sanitizerStub.mode = 'throw';
  try {
    const name = uniqueName('.jpg');
    const pubBefore = listing(PUBLIC_DIR);
    const privBefore = listing(PRIVATE_DIR);

    const res = await invoke({ name, bytes: GPS_JPEG });

    assert.equal(res.statusCode, 415, 'an exception behaves exactly like a refusal');
    assert.equal(res.body.reason, 'image_sanitization_failed:exception');
    assert.deepEqual(listing(PUBLIC_DIR), pubBefore, 'the unsanitised bytes never reach public/');
    assert.deepEqual(listing(PRIVATE_DIR), privBefore, 'the staged file was discarded; nothing else written');
    assert.equal((await rowsFor(name, origNameOf(name))).length, 0, 'no Upload rows recorded');
    assert.equal(fs.existsSync(path.join(PUBLIC_DIR, name)), false);
    assert.equal(fs.existsSync(path.join(PRIVATE_DIR, origNameOf(name))), false, 'no original invented for a rejected upload');
  } finally {
    sanitizerStub.mode = 'real';
  }
});

// ===========================================================================
// FT-2 — database failure
// ===========================================================================
test('FT-2: a database failure fails closed — 500, written files discarded, nothing published, no rows', { skip: SKIP }, async () => {
  const hadOwn = Object.prototype.hasOwnProperty.call(prisma, '$transaction');
  const ownTx = prisma.$transaction;
  prisma.$transaction = async () => {
    throw new Error('simulated database failure');
  };
  try {
    const name = uniqueName('.jpg');
    const pubBefore = listing(PUBLIC_DIR);
    const privBefore = listing(PRIVATE_DIR);

    const res = await invoke({ name, bytes: GPS_JPEG });

    assert.equal(res.statusCode, 500, 'a DB failure is an error, never a success');
    assert.deepEqual(listing(PUBLIC_DIR), pubBefore, 'the written derivative was removed — nothing published');
    assert.deepEqual(listing(PRIVATE_DIR), privBefore, 'staged file and preserved original both discarded');
    assert.equal(fs.existsSync(path.join(PUBLIC_DIR, name)), false, 'no addressable public file');
    assert.equal(fs.existsSync(path.join(PRIVATE_DIR, origNameOf(name))), false, 'no orphan original');
    assert.equal((await rowsFor(name, origNameOf(name))).length, 0, 'no Upload rows recorded');
  } finally {
    if (hadOwn) prisma.$transaction = ownTx;
    else delete prisma.$transaction;
  }
});

// ===========================================================================
// FT-3 — storage failure (public directory read-only)
// ===========================================================================
test('FT-3: a storage failure fails closed — 500, nothing published, public dir unchanged', {
  skip:
    SKIP ||
    (typeof process.getuid === 'function' && process.getuid() === 0
      ? 'running as root — permission bits are not enforced, the fault cannot be injected'
      : false)
}, async () => {
  const beforeMode = (await fs.promises.stat(PUBLIC_DIR)).mode & 0o777;
  await fs.promises.chmod(PUBLIC_DIR, 0o555);
  try {
    const name = uniqueName('.jpg');
    const pubBefore = listing(PUBLIC_DIR);
    const privBefore = listing(PRIVATE_DIR);

    const res = await invoke({ name, bytes: GPS_JPEG });

    assert.equal(res.statusCode, 500, 'an unwritable public directory is an error, never a success');
    assert.deepEqual(listing(PUBLIC_DIR), pubBefore, 'public directory byte-for-byte unchanged');
    assert.equal(fs.existsSync(path.join(PUBLIC_DIR, name)), false, 'nothing published');
    assert.deepEqual(listing(PRIVATE_DIR), privBefore, 'staged file and preserved original both discarded');
    assert.equal(fs.existsSync(path.join(PRIVATE_DIR, origNameOf(name))), false, 'no orphan original');
    assert.equal((await rowsFor(name, origNameOf(name))).length, 0, 'no Upload rows recorded');
  } finally {
    await fs.promises.chmod(PUBLIC_DIR, beforeMode).catch(() => {});
  }
});
