// test/phase1.evidence-privacy-publication.integration.test.js
// §2/§3/§4 of the evidence-privacy remediation — the PUBLICATION POLICY
// matrix over the real HTTP API:
//
//   * every sanitisable format (JPEG, PNG, WebP, GIF) follows ONE policy:
//     a PUBLIC upload is published only as its verified sanitised
//     derivative, the original is preserved privately (0600 + PRIVATE
//     Upload row) behind the existing authorisation path;
//   * PDF publication is RESTRICTED (415 pdf_publication_restricted) —
//     no safe byte-level PDF sanitizer exists without a maintained PDF
//     library, so nothing PDF is ever published; private PDFs still work;
//   * unsupported / malformed / empty / oversized uploads all FAIL CLOSED:
//     an error status, no file published, no Upload row, no staged
//     leftovers — a processing failure can never expose the original;
//   * private uploads keep their ORIGINAL bytes (never sanitised) and stay
//     behind the existing owner/participant authorisation.
//
// Every byte-level assertion parses the actual response bytes with the
// independent helpers in test/helpers/containers.js.
//
//   EP-1   public JPEG with GPS EXIF -> sanitised; original private + owner-only
//   EP-2   public clean PNG  -> byte-identical passthrough, no original created
//   EP-3   public clean WebP -> byte-identical passthrough, no original created
//   EP-4   public dirty GIF  -> sanitised (structure verified); comment/XMP
//                               gone, animation preserved; original intact
//                               and owner-only (404 anon / 404 intruder)
//   EP-5   public clean GIF  -> byte-identical passthrough, no original created
//   EP-6   public PDF        -> 415 pdf_publication_restricted, nothing persisted
//   EP-7   private PDF       -> 200, owner-only (404 anon / 404 intruder)
//   EP-8   unsupported declared type -> 415, nothing persisted
//   EP-9   malformed JPEG    -> 415 image_sanitization_failed, nothing persisted
//   EP-10  malformed GIF     -> 415 image_sanitization_failed, nothing persisted
//   EP-11  empty file        -> 415, nothing persisted
//   EP-12  oversized file    -> 413, nothing persisted
//   EP-13  private dirty JPEG -> 200 with the ORIGINAL bytes (EXIF intact),
//                                retrievable only through authorisation
//
// Database safety: identical guard to the other integration suites.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');
const { jpegApp1Count, gifStructure } = require('./helpers/containers');
const {
  GPS_JPEG,
  DIRTY_GIF,
  CLEAN_GIF,
  TRUNC_GIF,
  CLEAN_PNG,
  CLEAN_WEBP,
  BROKEN_JPEG,
  PDF_BYTES
} = require('./fixtures/evidence-privacy-fixtures.js');

const REPO_ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TEST_PORT_PHASE1_EPUB || 4394);
const BASE = `http://127.0.0.1:${PORT}`;
const JWT_SECRET = process.env.JWT_SECRET;

const UPLOADS_DIR = path.join(REPO_ROOT, 'uploads');
const PUBLIC_DIR = path.join(UPLOADS_DIR, 'public');
const PRIVATE_DIR = path.join(UPLOADS_DIR, 'private');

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

// Fixture proofs — the suite's claims about its own bytes.
assert.equal(sanitizeChanged(GPS_JPEG, 'image/jpeg'), true, 'GPS_JPEG must carry removable EXIF');
assert.equal(sanitizeChanged(DIRTY_GIF, 'image/gif'), true, 'DIRTY_GIF must carry removable metadata');
assert.equal(gifStructure(DIRTY_GIF).ext.comment >= 1, true, 'DIRTY_GIF carries comment extensions');
assert.equal(gifStructure(DIRTY_GIF).ext.application.includes('XMPData'), true, 'DIRTY_GIF carries Adobe XMP');
let truncParses = true;
try {
  gifStructure(TRUNC_GIF);
} catch {
  truncParses = false;
}
assert.equal(truncParses, false, 'TRUNC_GIF must not parse structurally');

function sanitizeChanged(buf, mime) {
  // Deferred require so the fixture proofs above run after modules load.
  return require('../src/lib/imageSanitizer').sanitizeImage(buf, mime).changed;
}

// ---------------------------------------------------------------------------
// Process-level state
// ---------------------------------------------------------------------------
let apiProc = null;
let apiOut = '';

const created = { users: [], uploadNames: [] };
const U = {};

function mintToken(user) {
  return jwt.sign({ id: user.id, phone: user.phone, roles: [] }, JWT_SECRET, { expiresIn: '1h' });
}

let phoneCounter = 0;
function nextPhone() {
  // Prefix 3 — other suites use 9/7/8/6/5/4/2/1.
  phoneCounter += 1;
  return '3' + crypto.randomInt(100000000, 1000000000);
}

async function makeUser(key) {
  const user = await prisma.user.create({
    data: { phone: nextPhone(), displayName: `Phase1EPub ${key}` }
  });
  created.users.push(user.id);
  U[key] = user;
  return user;
}

async function upload(token, { name, type, bytes, visibility = 'public' } = {}) {
  const fd = new FormData();
  fd.append('file', new Blob([bytes], { type }), name);
  const res = await fetch(`${BASE}/storage/upload?visibility=${visibility}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON */
  }
  return { status: res.status, body: json };
}

async function getFile(pathname, token) {
  const res = await fetch(BASE + pathname, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
  const buf = res.ok ? Buffer.from(await res.arrayBuffer()) : null;
  let json = null;
  if (!buf) {
    try {
      json = await res.json();
    } catch {
      /* non-JSON */
    }
  }
  return { status: res.status, buf, body: json };
}

function dirListing() {
  const out = {};
  for (const [label, dir] of [
    ['root', UPLOADS_DIR],
    ['public', PUBLIC_DIR],
    ['private', PRIVATE_DIR]
  ]) {
    try {
      out[label] = fs.readdirSync(dir).sort();
    } catch {
      out[label] = [];
    }
  }
  return out;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Track every Upload row + file this suite creates, for exact cleanup.
function rememberUpload(res) {
  if (res.body && res.body.path) created.uploadNames.push(path.basename(res.body.path));
  if (res.body && res.body.originalPath) created.uploadNames.push(path.basename(res.body.originalPath));
}

async function rowOf(storageName) {
  return prisma.upload.findUnique({ where: { storageName } });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ===========================================================================
// Server lifecycle
// ===========================================================================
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

  await makeUser('owner');
  await makeUser('intruder');
  U.ownerToken = mintToken(U.owner);
  U.intruderToken = mintToken(U.intruder);

  apiProc = spawn(process.execPath, ['src/server.js'], {
    cwd: REPO_ROOT,
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  apiProc.stdout.on('data', (d) => {
    apiOut += d.toString();
  });
  apiProc.stderr.on('data', (d) => {
    apiOut += d.toString();
  });

  const deadline = Date.now() + 30000;
  let healthy = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) {
        healthy = true;
        break;
      }
    } catch {
      /* not up yet */
    }
    await sleep(150);
  }
  if (!healthy) throw new Error(`API server did not become healthy on ${BASE}\n${apiOut}`);
});

after(async () => {
  if (apiProc) {
    try {
      apiProc.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }
  if (!dbOk) return;
  await prisma.upload
    .deleteMany({ where: { storageName: { in: created.uploadNames } } })
    .catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: created.users } } }).catch(() => {});
  // Only files this suite created are ever removed (by exact name).
  for (const name of created.uploadNames) {
    for (const dir of [PUBLIC_DIR, PRIVATE_DIR]) {
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {
        /* already gone */
      }
    }
  }
});

// ===========================================================================
// EP-1 — public JPEG with GPS EXIF
// ===========================================================================
test('EP-1: a public JPEG with GPS EXIF is published sanitised; the original stays private and owner-only', { skip: SKIP }, async () => {
  const r = await upload(U.ownerToken, { name: 'citizen.jpg', type: 'image/jpeg', bytes: GPS_JPEG });
  assert.equal(r.status, 200);
  assert.equal(r.body.sanitized, true, 'a dirty JPEG must be flagged as sanitised');
  assert.ok(r.body.originalPath, 'the original must be referenced for its owner');
  rememberUpload(r);

  // Published bytes — parsed independently.
  const pub = await getFile(r.body.path, U.intruderToken);
  assert.equal(pub.status, 200, 'the sanitised derivative is readable by any authenticated user');
  assert.equal(jpegApp1Count(pub.buf), 0, 'no APP1/EXIF segment may survive');
  assert.equal(pub.buf.includes(Buffer.from('FixMySyntheticCam')), false, 'device identity unrecoverable');
  assert.equal(pub.buf.includes(Buffer.from('Exif\0\0')), false, 'EXIF header unrecoverable');
  assert.equal(jpegApp1Count(GPS_JPEG), 1, 'the fixture really carried EXIF');

  // Original: owner sees byte-identical evidence; nobody else does.
  const orig = await getFile(r.body.originalPath, U.ownerToken);
  assert.equal(orig.status, 200);
  assert.equal(sha256(orig.buf), sha256(GPS_JPEG), 'original bytes byte-identical');
  assert.equal(jpegApp1Count(orig.buf), 1, 'the original keeps its EXIF (it is private evidence)');
  assert.equal((await getFile(r.body.originalPath, U.intruderToken)).status, 404, 'intruder cannot read the original');
  // Anonymous requests present NO credentials (401 is only for presented-but
  // invalid tokens, so the status never depends on file existence). Every
  // private/unclassified denial is the SAME 404 — probing reveals nothing.
  assert.equal((await getFile(r.body.originalPath)).status, 404, 'anonymous cannot read the original');
  assert.equal((await getFile('/files/no-such-file-xyz.jpg')).status, 404, 'identical 404: no existence oracle');

  // Rows: public derivative + PRIVATE original with the right owner.
  const pubRow = await rowOf(path.basename(r.body.path));
  assert.equal(pubRow.visibility, 'public');
  assert.equal(pubRow.sizeBytes, pub.buf.length, 'public row records the published size');
  const origRow = await rowOf(path.basename(r.body.originalPath));
  assert.equal(origRow.visibility, 'private');
  assert.equal(origRow.ownerId, U.owner.id);
  assert.equal(origRow.sizeBytes, GPS_JPEG.length);
});

// ===========================================================================
// EP-2 / EP-3 / EP-5 — clean formats: byte-identical passthrough
// ===========================================================================
test('EP-2: a metadata-free PNG is passed through byte-identically with no original created', { skip: SKIP }, async () => {
  const before = dirListing();
  const r = await upload(U.ownerToken, { name: 'clean.png', type: 'image/png', bytes: CLEAN_PNG });
  assert.equal(r.status, 200);
  assert.equal(r.body.sanitized, undefined, 'nothing to sanitise — no sanitised flag');
  assert.equal(r.body.originalPath, undefined, 'no original copy for a clean file');
  rememberUpload(r);

  const pub = await getFile(r.body.path, U.intruderToken);
  assert.equal(pub.status, 200);
  assert.equal(sha256(pub.buf), sha256(CLEAN_PNG), 'published bytes identical to the upload');
  const after = dirListing();
  assert.deepEqual(after.public, [...before.public, path.basename(r.body.path)].sort(), 'exactly one new public file');
  assert.deepEqual(after.private, before.private, 'no private original for a clean file');
});

test('EP-3: a metadata-free WebP is passed through byte-identically with no original created', { skip: SKIP }, async () => {
  const before = dirListing();
  const r = await upload(U.ownerToken, { name: 'clean.webp', type: 'image/webp', bytes: CLEAN_WEBP });
  assert.equal(r.status, 200);
  assert.equal(r.body.sanitized, undefined);
  assert.equal(r.body.originalPath, undefined);
  rememberUpload(r);

  const pub = await getFile(r.body.path, U.intruderToken);
  assert.equal(pub.status, 200);
  assert.equal(sha256(pub.buf), sha256(CLEAN_WEBP), 'published bytes identical to the upload');
  const after = dirListing();
  assert.deepEqual(after.private, before.private, 'no private original for a clean file');
});

test('EP-5: a metadata-free GIF is passed through byte-identically with no original created', { skip: SKIP }, async () => {
  const before = dirListing();
  const r = await upload(U.ownerToken, { name: 'clean.gif', type: 'image/gif', bytes: CLEAN_GIF });
  assert.equal(r.body.sanitized, undefined, 'a clean GIF is not rewritten');
  rememberUpload(r);

  const pub = await getFile(r.body.path, U.intruderToken);
  assert.equal(sha256(pub.buf), sha256(CLEAN_GIF), 'published bytes identical to the upload');
  const st = gifStructure(pub.buf);
  assert.equal(st.frames, 2, 'both animation frames survive');
  assert.equal(st.ext.application.includes('NETSCAPE'), true, 'loop control preserved');
  const after = dirListing();
  assert.deepEqual(after.private, before.private, 'no private original for a clean file');
});

// ===========================================================================
// EP-4 — public dirty GIF
// ===========================================================================
test('EP-4: a public GIF carrying comments and Adobe XMP is sanitised; the original is intact and owner-only', { skip: SKIP }, async () => {
  const r = await upload(U.ownerToken, { name: 'incident.gif', type: 'image/gif', bytes: DIRTY_GIF });
  assert.equal(r.status, 200);
  assert.equal(r.body.sanitized, true, 'a dirty GIF must be flagged as sanitised');
  assert.ok(r.body.originalPath);
  rememberUpload(r);

  // Published bytes — structure parsed by the test itself.
  const pub = await getFile(r.body.path, U.intruderToken);
  assert.equal(pub.status, 200);
  assert.equal(sha256(pub.buf), sha256(CLEAN_GIF), 'published GIF equals the independently-built clean fixture');
  const st = gifStructure(pub.buf);
  assert.equal(st.ext.comment, 0, 'every comment extension removed');
  assert.equal(st.ext.plainText, 0, 'no plain-text extension present');
  assert.deepEqual(st.ext.application, ['NETSCAPE'], 'only the animation loop-control application extension remains');
  assert.deepEqual(st.ext.other, [], 'no unknown extensions');
  assert.equal(st.frames, 2, 'both animation frames preserved');
  assert.equal(st.trailingBytes, 0, 'no trailing bytes after the trailer');
  assert.equal(st.endsAtTrailer, true, 'file ends exactly at the trailer');
  assert.equal(pub.buf.includes(Buffer.from('GPS 20.2961')), false, 'comment metadata unrecoverable');
  assert.equal(pub.buf.includes(Buffer.from('SERIAL12345')), false, 'device serial unrecoverable');
  assert.equal(pub.buf.includes(Buffer.from('XMPData')), false, 'Adobe XMP unrecoverable');
  assert.equal(pub.buf.includes(Buffer.from('NETSCAPE2.0')), true, 'animation preserved');

  // The fixture itself is dirty (proof the test is meaningful).
  const inSt = gifStructure(DIRTY_GIF);
  assert.equal(inSt.ext.comment >= 1, true);
  assert.equal(inSt.ext.application.includes('XMPData'), true);

  // Original: byte-identical, owner-only.
  const orig = await getFile(r.body.originalPath, U.ownerToken);
  assert.equal(orig.status, 200);
  assert.equal(sha256(orig.buf), sha256(DIRTY_GIF), 'original keeps its comments/XMP (private evidence)');
  assert.equal(orig.buf.includes(Buffer.from('GPS 20.2961')), true, 'the original really still carries the metadata');
  assert.equal((await getFile(r.body.originalPath, U.intruderToken)).status, 404);
  assert.equal((await getFile(r.body.originalPath)).status, 404); // anonymous: no creds presented -> identical 404

  const origRow = await rowOf(path.basename(r.body.originalPath));
  assert.equal(origRow.visibility, 'private');
  assert.equal(origRow.ownerId, U.owner.id);
  assert.equal(origRow.sizeBytes, DIRTY_GIF.length);
});

// ===========================================================================
// EP-6 / EP-7 — PDF policy
// ===========================================================================
test('EP-6: a PUBLIC PDF upload is refused (415 pdf_publication_restricted) and nothing is persisted', { skip: SKIP }, async () => {
  const before = dirListing();
  const rowsBefore = await prisma.upload.count();

  const r = await upload(U.ownerToken, { name: 'report.pdf', type: 'application/pdf', bytes: PDF_BYTES });
  assert.equal(r.status, 415, 'public PDF publication is restricted');
  assert.equal(r.body.reason, 'pdf_publication_restricted');

  const after = dirListing();
  assert.deepEqual(after, before, 'no file written anywhere (staged file discarded)');
  assert.equal(await prisma.upload.count(), rowsBefore, 'no Upload row created');
});

test('EP-7: a PRIVATE PDF upload still works and stays behind authorisation', { skip: SKIP }, async () => {
  const r = await upload(U.ownerToken, { name: 'private-report.pdf', type: 'application/pdf', bytes: PDF_BYTES, visibility: 'private' });
  assert.equal(r.status, 200, 'private PDFs remain available as evidence');
  rememberUpload(r);
  assert.equal(r.body.visibility, 'private');

  const own = await getFile(r.body.path, U.ownerToken);
  assert.equal(own.status, 200);
  assert.equal(sha256(own.buf), sha256(PDF_BYTES), 'private PDF keeps its original bytes');
  assert.equal((await getFile(r.body.path, U.intruderToken)).status, 404, 'intruder denied');
  assert.equal((await getFile(r.body.path)).status, 404, 'anonymous denied (identical 404, no oracle)');
});

// ===========================================================================
// EP-8 .. EP-12 — failure matrix: everything fails closed
// ===========================================================================
test('EP-8: an unsupported declared type is rejected with 415 and nothing is persisted', { skip: SKIP }, async () => {
  const before = dirListing();
  const rowsBefore = await prisma.upload.count();
  const r = await upload(U.ownerToken, { name: 'notes.txt', type: 'text/plain', bytes: Buffer.from('just some text') });
  assert.equal(r.status, 415, 'non-allow-listed MIME rejected at the first gate');
  assert.deepEqual(dirListing(), before, 'nothing written');
  assert.equal(await prisma.upload.count(), rowsBefore, 'no row');
});

test('EP-9: a malformed JPEG fails closed (415 image_sanitization_failed) and is never published', { skip: SKIP }, async () => {
  const before = dirListing();
  const rowsBefore = await prisma.upload.count();
  const r = await upload(U.ownerToken, { name: 'broken.jpg', type: 'image/jpeg', bytes: BROKEN_JPEG });
  assert.equal(r.status, 415);
  assert.match(r.body.reason, /^image_sanitization_failed:/, 'the sanitiser refused the container');
  assert.deepEqual(dirListing(), before, 'no public file, no staged file, no original');
  assert.equal(await prisma.upload.count(), rowsBefore, 'no row');
});

test('EP-10: a malformed GIF fails closed (415 image_sanitization_failed) and is never published', { skip: SKIP }, async () => {
  const before = dirListing();
  const rowsBefore = await prisma.upload.count();
  const r = await upload(U.ownerToken, { name: 'broken.gif', type: 'image/gif', bytes: TRUNC_GIF });
  assert.equal(r.status, 415);
  assert.match(r.body.reason, /^image_sanitization_failed:/, 'the GIF walk refused the container');
  assert.deepEqual(dirListing(), before, 'nothing written');
  assert.equal(await prisma.upload.count(), rowsBefore, 'no row');
});

test('EP-11: an empty file fails closed (415) and is never published', { skip: SKIP }, async () => {
  const before = dirListing();
  const rowsBefore = await prisma.upload.count();
  const r = await upload(U.ownerToken, { name: 'empty.jpg', type: 'image/jpeg', bytes: Buffer.alloc(0) });
  assert.equal(r.status, 415, 'no bytes can never validate');
  assert.deepEqual(dirListing(), before, 'nothing written');
  assert.equal(await prisma.upload.count(), rowsBefore, 'no row');
});

test('EP-12: an oversized upload fails closed (413) and never leaves a partial file', { skip: SKIP }, async () => {
  const before = dirListing();
  const rowsBefore = await prisma.upload.count();
  const big = Buffer.alloc(10 * 1024 * 1024 + 4096, 0x41);
  big[0] = 0xff;
  big[1] = 0xd8;
  big[2] = 0xff; // looks like a JPEG to the magic-byte sniffer — the limit comes first
  const r = await upload(U.ownerToken, { name: 'huge.jpg', type: 'image/jpeg', bytes: big });
  assert.equal(r.status, 413, 'size limit maps to 413');
  assert.equal(r.body.error, 'PAYLOAD_TOO_LARGE');
  assert.deepEqual(dirListing(), before, 'multer removes its own partial file — no leftovers');
  assert.equal(await prisma.upload.count(), rowsBefore, 'no row');
});

// ===========================================================================
// EP-13 — private uploads keep their original bytes
// ===========================================================================
test('EP-13: a private upload keeps its ORIGINAL bytes (EXIF intact) behind the existing authorisation', { skip: SKIP }, async () => {
  const r = await upload(U.ownerToken, { name: 'private-evidence.jpg', type: 'image/jpeg', bytes: GPS_JPEG, visibility: 'private' });
  assert.equal(r.status, 200);
  assert.equal(r.body.sanitized, undefined, 'private uploads are never sanitised');
  assert.equal(r.body.originalPath, undefined, 'no derivative/original split for private storage');
  rememberUpload(r);

  const own = await getFile(r.body.path, U.ownerToken);
  assert.equal(own.status, 200);
  assert.equal(sha256(own.buf), sha256(GPS_JPEG), 'byte-identical original evidence');
  assert.equal(jpegApp1Count(own.buf), 1, 'EXIF kept — the file is private and never world-readable');
  assert.equal((await getFile(r.body.path, U.intruderToken)).status, 404, 'intruder denied');
  assert.equal((await getFile(r.body.path)).status, 404, 'anonymous denied (identical 404, no oracle)');

  const row = await rowOf(path.basename(r.body.path));
  assert.equal(row.visibility, 'private');
  assert.equal(row.sizeBytes, GPS_JPEG.length);
});
