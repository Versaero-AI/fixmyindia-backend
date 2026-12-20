// test/phase1.evidence-exif.integration.test.js — final correction 2:
// publicly accessible evidence images must not leak EXIF GPS (or any other
// sensitive metadata), while the ORIGINAL evidence is preserved intact and
// stays behind the existing authenticated permission path.
//
// Spawns the REAL API server (src/server.js) against the ISOLATED PostgreSQL
// test database and exercises the real upload + delivery routes over HTTP.
// Every metadata assertion is made on the ACTUAL RESPONSE BYTES — the test
// parses JPEG segments / PNG chunks / WebP chunks itself and proves the
// pixels survived, rather than trusting a helper's return value.
//
// Fixtures are SYNTHETIC images generated for this repository (a flat 64x48
// canvas carrying a hand-built EXIF block with the known coordinates
// 20.2961 / 85.8245, Make "FixMySyntheticCam", body serial "SERIAL12345").
// No real citizen photograph is ever used as a fixture.
//
//   EXIF-1  a public JPEG with GPS EXIF is sanitised: no APP1/EXIF survives,
//           the scan data is byte-identical, dimensions unchanged.
//   EXIF-2  a public PNG with an eXIf chunk is sanitised: IHDR + IDAT (the
//           pixels) byte-identical, metadata chunks gone.
//   EXIF-3  a public WebP with an EXIF chunk is sanitised: VP8L preserved,
//           EXIF/XMP chunks gone, VP8X feature flags cleared.
//   EXIF-4  the public URL never serves the unprocessed original; the
//           original is owner-only (anonymous and other users get the same
//           404 as a nonexistent file).
//   EXIF-5  the original evidence is retained on disk (0600) and recorded as
//           a PRIVATE Upload row owned by the uploader — no new endpoint.
//   EXIF-6  image-processing failure publishes NOTHING (no public file, no
//           Upload row, no staged file left behind).
//   EXIF-7  a metadata-free image keeps the pre-existing behaviour:
//           byte-identical passthrough, exactly one row, no .orig copy.
//   EXIF-8  private uploads are untouched (restricted evidence keeps its
//           bytes and is never world-readable).
//   EXIF-9  existing records/relationships stay functional: the sanitised
//           public file still attaches to a post and is served from the
//           feed, while the preserved original can never enter the feed.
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
const { needsSanitization } = require('../src/lib/imageSanitizer');

const REPO_ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TEST_PORT_PHASE1_EXIF || 4392);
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

// ---------------------------------------------------------------------------
// SYNTHETIC FIXTURES — known EXIF GPS (20.2961 / 85.8245), known device
// identity (FixMySyntheticCam / SYNTH-TEST-0001 / SERIAL12345). Generated
// once with Pillow from a flat 64x48 canvas and embedded as base64 so the
// suite needs no image tooling at runtime.
// ---------------------------------------------------------------------------
const GPS_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/4QD5RXhpZgAASUkqAAgAAAAFAA8BAgASAAAASgAAABABAgAQAAAAXAAAAAsBAgAMAAAAbAAAADEBAgATAAAAeAAAACWIBAABAAAAiwAAAAAAAABGaXhNeVN5bnRoZXRpY0NhbQBTWU5USC1URVNULTAwMDEAU0VSSUFMMTIzNDUAZml4bXktdGVzdC1maXh0dXJlAAQAAQACAAIAAABOAAAAAgAFAAMAAADBAAAAAwACAAIAAABFAAAABAAFAAMAAADZAAAAAAAAABQAAAABAAAAEQAAAAEAAAD0EQAAZAAAAFUAAAABAAAAMQAAAAEAAAAECwAAZAAAAP/bAEMAAwICAwICAwMDAwQDAwQFCAUFBAQFCgcHBggMCgwMCwoLCw0OEhANDhEOCwsQFhARExQVFRUMDxcYFhQYEhQVFP/bAEMBAwQEBQQFCQUFCRQNCw0UFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFP/AABEIADAAQAMBIgACEQEDEQH/xAAfAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgv/xAC1EAACAQMDAgQDBQUEBAAAAX0BAgMABBEFEiExQQYTUWEHInEUMoGRoQgjQrHBFVLR8CQzYnKCCQoWFxgZGiUmJygpKjQ1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4eLj5OXm5+jp6vHy8/T19vf4+fr/xAAfAQADAQEBAQEBAQEBAAAAAAAAAQIDBAUGBwgJCgv/xAC1EQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/AOaooor+lT8UCiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooA//9k=',
  'base64'
);

const GPS_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAA8WVYSWZJSSoACAAAAAUADwECABIAAABKAAAAEAECABAAAABcAAAACwECAAwAAABsAAAAMQECABMAAAB4AAAAJYgEAAEAAACLAAAAAAAAAEZpeE15U3ludGhldGljQ2FtAFNZTlRILVRFU1QtMDAwMQBTRVJJQUwxMjM0NQBmaXhteS10ZXN0LWZpeHR1cmUABAABAAIAAgAAAE4AAAACAAUAAwAAAMEAAAADAAIAAgAAAEUAAAAEAAUAAwAAANkAAAAAAAAAFAAAAAEAAAARAAAAAQAAAPQRAABkAAAAVQAAAAEAAAAxAAAAAQAAAAQLAABkAAAA6J46+wAAAFNJREFUeJztz0ENwCAAwEBAFtbQiZ+J4HFZ0lPQzn3u+LOlA141oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgfZ8DAerpZA4sAAAAAElFTkSuQmCC',
  'base64'
);

const GPS_WEBP = Buffer.from(
  'UklGRjABAABXRUJQVlA4WAoAAAAIAAAAPwAALwAAVlA4TBcAAAAvP8ALAAfQveq0uv8BICH8Xy9G9D/1AwBFWElG8QAAAElJKgAIAAAABQAPAQIAEgAAAEoAAAAQAQIAEAAAAFwAAAALAQIADAAAAGwAAAAxAQIAEwAAAHgAAAAliAQAAQAAAIsAAAAAAAAARml4TXlTeW50aGV0aWNDYW0AU1lOVEgtVEVTVC0wMDAxAFNFUklBTDEyMzQ1AGZpeG15LXRlc3QtZml4dHVyZQAEAAEAAgACAAAATgAAAAIABQADAAAAwQAAAAMAAgACAAAARQAAAAQABQADAAAA2QAAAAAAAAAUAAAAAQAAABEAAAABAAAA9BEAAGQAAABVAAAAAQAAADEAAAABAAAABAsAAGQAAAAA=',
  'base64'
);

// The SAME canvas with no metadata at all — the passthrough control.
const CLEAN_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAAU0lEQVR4nO3PQQ3AIADAQEAW1tCJn4ngcVnSU9DOfe74s6UDXjWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaB9nwMB6ulkDiwAAAAASUVORK5CYII=',
  'base64'
);

// A JPEG that passes magic-byte validation (FF D8 FF...) but whose container
// is truncated — used to prove a processing failure never publishes.
const BROKEN_JPEG = GPS_JPEG.subarray(0, 60);

// ---------------------------------------------------------------------------
// Process-level state
// ---------------------------------------------------------------------------
let apiProc = null;
let apiOut = '';

const created = { users: [], kycs: [], posts: [], uploadNames: [], files: [] };
const U = {};

function mintToken(user) {
  return jwt.sign(
    { id: user.id, phone: user.phone, roles: [] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
}

async function api(pathname, { method = 'GET', token, body } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + pathname, { method, headers: h, body: payload });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json, raw: null };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

let phoneCounter = 0;
function nextPhone() {
  // Prefix 5 — every other suite uses 6/7/8/9.
  phoneCounter += 1;
  return '5' + crypto.randomInt(100000000, 1000000000);
}

async function makeUser(key, data) {
  const user = await prisma.user.create({
    data: { phone: nextPhone(), displayName: `Phase1Exif ${key}`, ...data }
  });
  created.users.push(user.id);
  U[key] = user;
  return user;
}

// requireKycVerified gates POST /posts (the relationship test), so the
// uploader needs a verified KYC row (the KYC pipeline itself is NOT under
// test here).
async function makeVerifiedKyc(userId, fullName) {
  const kyc = await prisma.userKyc.create({
    data: {
      userId,
      docType: 'pan',
      docHash: crypto.createHash('sha256').update(`phase1exif-${userId}`).digest('hex'),
      fullName: fullName || 'Phase1Exif Uploader',
      status: 'verified'
    }
  });
  created.kycs.push(kyc.id);
  return kyc;
}

// ---------------------------------------------------------------------------
// Real multipart upload through POST /storage/upload.
// ---------------------------------------------------------------------------
async function upload(token, { name, type, bytes, visibility = 'public' } = {}) {
  const fd = new FormData();
  fd.append('file', new Blob([bytes], { type }), name);
  const res = await fetch(`${BASE}/storage/upload?visibility=${visibility}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json };
}

async function getFile(pathname, token) {
  const res = await fetch(BASE + pathname, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
  const buf = res.ok ? Buffer.from(await res.arrayBuffer()) : null;
  let json = null;
  if (!buf) { try { json = await res.json(); } catch { /* non-JSON */ } }
  return { status: res.status, buf, headers: res.headers, body: json };
}

// Snapshot of the three uploads directories — used to prove rejected uploads
// leave nothing behind (same invariant style as test/fileAccess).
function dirListing() {
  const out = {};
  for (const [label, dir] of [['root', UPLOADS_DIR], ['public', PUBLIC_DIR], ['private', PRIVATE_DIR]]) {
    try {
      out[label] = fs.readdirSync(dir).sort();
    } catch {
      out[label] = [];
    }
  }
  return out;
}

function fileMode(p) {
  return fs.statSync(p).mode & 0o777;
}

// ---------------------------------------------------------------------------
// Container parsers — the test reads the bytes ITSELF so a wrong claim in
// the sanitizer cannot pass these assertions.
// ---------------------------------------------------------------------------
function jpegSegments(buf) {
  assert.equal(buf[0], 0xff, 'JPEG starts with SOI');
  assert.equal(buf[1], 0xd8, 'JPEG starts with SOI');
  const segs = [];
  let i = 2;
  while (i + 3 < buf.length) {
    assert.equal(buf[i], 0xff, 'segment marker must be at a marker boundary');
    let j = i;
    while (j < buf.length && buf[j] === 0xff) j += 1;
    const marker = buf[j];
    if (marker === 0xd8) { i = j + 1; continue; }
    if (marker === 0xd9) { segs.push({ marker, start: i, end: j + 1 }); break; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      segs.push({ marker, start: i, end: j + 1 });
      i = j + 1;
      continue;
    }
    const len = buf.readUInt16BE(j + 1);
    const end = j + 1 + len;
    assert.ok(end <= buf.length, 'segment must fit inside the file');
    segs.push({ marker, start: i, end, len });
    i = end;
    if (marker === 0xda) break; // entropy-coded scan follows
  }
  return segs;
}

function jpegSize(buf) {
  const sof = jpegSegments(buf).find(
    (s) => s.marker >= 0xc0 && s.marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(s.marker)
  );
  assert.ok(sof, 'SOF marker present');
  return { height: buf.readUInt16BE(sof.start + 5), width: buf.readUInt16BE(sof.start + 7) };
}

function pngChunks(buf) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.subarray(0, 8).equals(sig), 'PNG signature present');
  const chunks = [];
  let i = 8;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    chunks.push({ type, start: i, len, dataStart: i + 8, dataEnd: i + 8 + len, end: i + 12 + len });
    i += 12 + len;
    if (type === 'IEND') break;
  }
  return chunks;
}

function pngData(buf, chunks, type) {
  return Buffer.concat(chunks.filter((c) => c.type === type).map((c) => buf.subarray(c.dataStart, c.dataEnd)));
}

function webpChunks(buf) {
  assert.equal(buf.toString('latin1', 0, 4), 'RIFF', 'RIFF header');
  assert.equal(buf.toString('latin1', 8, 12), 'WEBP', 'WEBP fourcc');
  const total = 8 + buf.readUInt32LE(4);
  const chunks = [];
  let i = 12;
  while (i + 8 <= total) {
    const type = buf.toString('latin1', i, i + 4);
    const len = buf.readUInt32LE(i + 4);
    chunks.push({ type, start: i, len, dataStart: i + 8, dataEnd: i + 8 + len });
    i += 8 + len + (len & 1);
  }
  return chunks;
}

function webpData(buf, chunks, type) {
  return Buffer.concat(chunks.filter((c) => c.type === type).map((c) => buf.subarray(c.dataStart, c.dataEnd)));
}

function baseNameOf(fileUrl) {
  return path.basename(fileUrl);
}

// ===========================================================================
// Server lifecycle
// ===========================================================================
before(async () => {
  if (!dbOk) return;

  // Loud failure if the branch's migrations have not been applied.
  await prisma.user.findFirst({ select: { govtState: true, govtDistrict: true } });

  const rows = await prisma.$queryRawUnsafe('SELECT current_database() AS db');
  const currentDb = rows && rows[0] && String(rows[0].db);
  assert.equal(
    currentDb,
    testDbInfo.database,
    `integration tests must run against test database "${testDbInfo.database}", connected to "${currentDb}"`
  );

  await makeUser('owner', { defaultAnonymous: false });
  await makeUser('intruder', { defaultAnonymous: false });
  await makeVerifiedKyc(U.owner.id, 'Phase1Exif Owner');
  U.ownerToken = mintToken(U.owner);

  apiProc = spawn(process.execPath, ['src/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      PORT: String(PORT)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  apiProc.stdout.on('data', (d) => { apiOut += d.toString(); });
  apiProc.stderr.on('data', (d) => { apiOut += d.toString(); });

  const deadline = Date.now() + 30000;
  let healthy = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) { healthy = true; break; }
    } catch { /* not up yet */ }
    await sleep(150);
  }
  if (!healthy) {
    throw new Error(`API server did not become healthy on ${BASE}\n${apiOut}`);
  }
});

after(async () => {
  if (apiProc) {
    try { apiProc.kill('SIGTERM'); } catch { /* already gone */ }
  }
  if (!dbOk) return;

  const del = async (model, ids) => {
    for (const id of ids) {
      await prisma[model].deleteMany({ where: { id } }).catch(() => {});
    }
  };
  await prisma.notification
    .deleteMany({ where: { userId: { in: created.users } } })
    .catch(() => {});
  await del('post', created.posts);
  await del('userKyc', created.kycs);
  await prisma.upload
    .deleteMany({ where: { storageName: { in: created.uploadNames } } })
    .catch(() => {});
  await del('user', created.users);

  // Files this run wrote — only files we created are ever removed.
  for (const p of created.files) {
    try { fs.rmSync(p, { force: true }); } catch { /* already gone */ }
  }
});

// ===========================================================================
// EXIF-1 — public JPEG with GPS
// ===========================================================================
test('EXIF-1: a public JPEG carrying GPS EXIF is sanitised — no metadata survives and the pixels are byte-identical', { skip: SKIP }, async () => {
  // Fixture proof: the bytes we are about to upload REALLY carry GPS.
  assert.equal(needsSanitization(GPS_JPEG, 'image/jpeg'), true, 'fixture must carry removable metadata');
  const inSegs = jpegSegments(GPS_JPEG);
  const inApp1 = inSegs.find((s) => s.marker === 0xe1);
  assert.ok(inApp1, 'fixture carries an APP1 (EXIF) segment');
  assert.equal(
    GPS_JPEG.subarray(inApp1.start + 4, inApp1.start + 10).toString('latin1').startsWith('Exif'),
    true,
    'the APP1 segment is an EXIF block'
  );

  const up = await upload(U.ownerToken, {
    name: 'evidence-gps.jpg',
    type: 'image/jpeg',
    bytes: GPS_JPEG,
    visibility: 'public'
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.sanitized, true, 'the upload reports sanitisation');
  assert.equal(up.body.visibility, 'public');
  assert.equal(up.body.mimeType, 'image/jpeg');
  const publicName = baseNameOf(up.body.path);
  const originalName = baseNameOf(up.body.originalPath);
  created.uploadNames.push(publicName, originalName);
  created.files.push(path.join(PUBLIC_DIR, publicName), path.join(PRIVATE_DIR, originalName));
  assert.notEqual(up.body.originalPath, up.body.path, 'the original is a different file');

  // The PUBLIC URL serves the derivative to anyone (no auth).
  const served = await getFile(up.body.path);
  assert.equal(served.status, 200, 'public evidence is readable without auth');
  const out = served.buf;

  // (a) metadata gone — verified on the real bytes.
  assert.equal(needsSanitization(out, 'image/jpeg'), false, 'served bytes carry no removable metadata');
  const outSegs = jpegSegments(out);
  assert.deepEqual(
    outSegs.filter((s) => [0xe1, 0xed, 0xfe].includes(s.marker)),
    [],
    'no APP1 (EXIF/XMP), APP13 (IPTC) or COM segments survive'
  );
  const mpf = outSegs.find(
    (s) => s.marker === 0xe2 && out.toString('latin1', s.start + 4, s.start + 7) === 'MPF'
  );
  assert.equal(mpf, undefined, 'no Multi-Picture-Format (embedded thumbnail) segment');
  assert.ok(out.length < GPS_JPEG.length, 'the served file is smaller — metadata was dropped');

  // (b) pixels preserved — everything except the APP1 segment is untouched.
  const expected = Buffer.concat([GPS_JPEG.subarray(0, inApp1.start), GPS_JPEG.subarray(inApp1.end)]);
  assert.deepEqual(out, expected, 'the ONLY change is the removal of the EXIF segment');
  assert.deepEqual(jpegSize(out), { width: 64, height: 48 }, 'dimensions unchanged (visual content intact)');
  assert.equal(out[0], 0xff, 'SOI preserved');
  assert.equal(out[out.length - 1], 0xd9, 'EOI preserved');

  // The response `size` reports the bytes actually stored at `path`.
  assert.equal(up.body.size, out.length, 'size reflects the sanitised file');
});

// ===========================================================================
// EXIF-2 — public PNG with eXIf
// ===========================================================================
test('EXIF-2: a public PNG carrying an eXIf chunk is sanitised while IHDR and IDAT (the pixels) stay byte-identical', { skip: SKIP }, async () => {
  assert.equal(needsSanitization(GPS_PNG, 'image/png'), true, 'fixture must carry removable metadata');
  const inChunks = pngChunks(GPS_PNG);
  const inExif = inChunks.find((c) => c.type === 'eXIf');
  assert.ok(inExif, 'fixture carries an eXIf chunk');
  // The EXIF payload itself holds the device identity this fix must remove.
  assert.ok(
    GPS_PNG.subarray(inExif.dataStart, inExif.dataEnd).includes('SERIAL12345'),
    'the eXIf chunk embeds the device serial (sensitive metadata)'
  );

  const up = await upload(U.ownerToken, {
    name: 'evidence-gps.png',
    type: 'image/png',
    bytes: GPS_PNG,
    visibility: 'public'
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.sanitized, true, 'the upload reports sanitisation');
  const publicName = baseNameOf(up.body.path);
  const originalName = baseNameOf(up.body.originalPath);
  created.uploadNames.push(publicName, originalName);
  created.files.push(path.join(PUBLIC_DIR, publicName), path.join(PRIVATE_DIR, originalName));

  const served = await getFile(up.body.path);
  assert.equal(served.status, 200);
  const out = served.buf;

  assert.equal(needsSanitization(out, 'image/png'), false, 'served bytes carry no removable metadata');
  const outChunks = pngChunks(out);
  assert.deepEqual(
    outChunks.map((c) => c.type),
    ['IHDR', 'IDAT', 'IEND'],
    'only rendering chunks remain — eXIf/tEXt/zTXt/iTXt are gone'
  );

  // Pixel-for-pixel identity: IHDR (dimensions/colour) and the concatenated
  // IDAT stream (compressed pixels) must be byte-identical to the input.
  assert.deepEqual(
    pngData(out, outChunks, 'IHDR'),
    pngData(GPS_PNG, inChunks, 'IHDR'),
    'IHDR untouched'
  );
  assert.deepEqual(
    pngData(out, outChunks, 'IDAT'),
    pngData(GPS_PNG, inChunks, 'IDAT'),
    'IDAT (the actual image data) byte-identical'
  );
  assert.ok(out.length < GPS_PNG.length, 'the served file is smaller — metadata was dropped');
});

// ===========================================================================
// EXIF-3 — public WebP with EXIF chunk
// ===========================================================================
test('EXIF-3: a public WebP carrying an EXIF chunk is sanitised — image chunk preserved, feature flags cleared', { skip: SKIP }, async () => {
  assert.equal(needsSanitization(GPS_WEBP, 'image/webp'), true, 'fixture must carry removable metadata');
  const inChunks = webpChunks(GPS_WEBP);
  assert.ok(inChunks.some((c) => c.type === 'EXIF'), 'fixture carries an EXIF chunk');
  const inVp8x = inChunks.find((c) => c.type === 'VP8X');
  assert.ok(inVp8x && (GPS_WEBP[inVp8x.dataStart] & 0x08) !== 0, 'the EXIF feature flag is set');

  const up = await upload(U.ownerToken, {
    name: 'evidence-gps.webp',
    type: 'image/webp',
    bytes: GPS_WEBP,
    visibility: 'public'
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.sanitized, true, 'the upload reports sanitisation');
  const publicName = baseNameOf(up.body.path);
  const originalName = baseNameOf(up.body.originalPath);
  created.uploadNames.push(publicName, originalName);
  created.files.push(path.join(PUBLIC_DIR, publicName), path.join(PRIVATE_DIR, originalName));

  const served = await getFile(up.body.path);
  assert.equal(served.status, 200);
  const out = served.buf;

  assert.equal(needsSanitization(out, 'image/webp'), false, 'served bytes carry no removable metadata');
  const outChunks = webpChunks(out);
  assert.deepEqual(
    outChunks.filter((c) => ['EXIF', 'XMP '].includes(c.type)),
    [],
    'EXIF and XMP chunks are gone'
  );
  const outVp8x = outChunks.find((c) => c.type === 'VP8X');
  assert.ok(outVp8x, 'the extended header survives (canvas size etc.)');
  assert.equal(out[outVp8x.dataStart] & 0x0c, 0, 'EXIF/XMP feature flags cleared');

  // The image data itself is untouched.
  assert.deepEqual(
    webpData(out, outChunks, 'VP8L'),
    webpData(GPS_WEBP, inChunks, 'VP8L'),
    'VP8L (the compressed pixels) byte-identical'
  );
  assert.ok(out.length < GPS_WEBP.length, 'the served file is smaller — metadata was dropped');
});

// ===========================================================================
// EXIF-4 — the public URL cannot retrieve the original
// ===========================================================================
test('EXIF-4: the public URL never serves the unprocessed original and the original is owner-only', { skip: SKIP }, async () => {
  // Re-upload a fresh GPS JPEG so this test owns its own artefacts.
  const up = await upload(U.ownerToken, {
    name: 'evidence-private.jpg',
    type: 'image/jpeg',
    bytes: GPS_JPEG,
    visibility: 'public'
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.sanitized, true);
  const publicName = baseNameOf(up.body.path);
  const originalName = baseNameOf(up.body.originalPath);
  created.uploadNames.push(publicName, originalName);
  created.files.push(path.join(PUBLIC_DIR, publicName), path.join(PRIVATE_DIR, originalName));

  // (a) The public URL returns the SANITISED derivative — never the original.
  const publicAnon = await getFile(up.body.path);
  assert.equal(publicAnon.status, 200, 'public evidence readable without auth');
  assert.equal(
    publicAnon.buf.equals(GPS_JPEG),
    false,
    'CONTROL: the public URL must not return the original bytes'
  );
  assert.equal(needsSanitization(publicAnon.buf, 'image/jpeg'), false, 'the public bytes carry no GPS');
  assert.match(publicAnon.headers.get('cache-control') || '', /public/, 'public caching policy unchanged');

  // (b) The original is reachable ONLY by its owner.
  const origAnon = await getFile(up.body.originalPath);
  assert.equal(origAnon.status, 404, 'anonymous callers get the same 404 as a nonexistent file');

  const origIntruder = await getFile(up.body.originalPath, mintToken(U.intruder));
  assert.equal(origIntruder.status, 404, 'another authenticated user gets the identical 404');

  const origOwner = await getFile(up.body.originalPath, mintToken(U.owner));
  assert.equal(origOwner.status, 200, 'the uploader keeps access to their own evidence');
  assert.deepEqual(origOwner.buf, GPS_JPEG, 'the original bytes are intact, byte-for-byte');
  assert.match(origOwner.headers.get('cache-control') || '', /private/, 'never publicly cached');
  assert.match(origOwner.headers.get('cache-control') || '', /no-store/, 'never stored by shared caches');
  assert.equal(origOwner.headers.get('x-content-type-options'), 'nosniff');

  // (c) Even the owner, asking for the PUBLIC name, gets the derivative.
  const publicOwner = await getFile(up.body.path, mintToken(U.owner));
  assert.equal(publicOwner.status, 200);
  assert.deepEqual(publicOwner.buf, publicAnon.buf, 'the public name always resolves to the sanitised bytes');

  // (d) Probing alternate names is indistinguishable from "does not exist".
  const guess = await getFile(`/files/${originalName}.nope`, mintToken(U.owner));
  assert.equal(guess.status, 404, 'a wrong name answers exactly like a denied one');
});

// ===========================================================================
// EXIF-5 — original evidence retained, least privilege, private row
// ===========================================================================
test('EXIF-5: the original evidence is retained on disk (0600) and recorded as a PRIVATE Upload row owned by the uploader', { skip: SKIP }, async () => {
  const up = await upload(U.ownerToken, {
    name: 'evidence-retained.png',
    type: 'image/png',
    bytes: GPS_PNG,
    visibility: 'public'
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.sanitized, true);
  const publicName = baseNameOf(up.body.path);
  const originalName = baseNameOf(up.body.originalPath);
  created.uploadNames.push(publicName, originalName);
  created.files.push(path.join(PUBLIC_DIR, publicName), path.join(PRIVATE_DIR, originalName));

  // Physical evidence: the original lives in the restricted directory with
  // least-privilege permissions and is byte-identical to what was uploaded.
  const originalPath = path.join(PRIVATE_DIR, originalName);
  assert.ok(fs.existsSync(originalPath), 'the original file exists in uploads/private/');
  assert.deepEqual(fs.readFileSync(originalPath), GPS_PNG, 'the retained original is byte-identical');
  assert.equal(fileMode(originalPath), 0o600, 'the original is owner-readable only (0600)');

  const publicPath = path.join(PUBLIC_DIR, publicName);
  assert.ok(fs.existsSync(publicPath), 'the sanitised derivative exists in uploads/public/');
  assert.equal(fileMode(publicPath), 0o644, 'the derivative keeps the public mode');
  const publicBytes = await getFile(up.body.path);
  assert.deepEqual(fs.readFileSync(publicPath), publicBytes.buf, 'disk and HTTP serve the same bytes');

  // Database: two rows — public derivative + private original — same owner.
  const publicRow = await prisma.upload.findUnique({ where: { storageName: publicName } });
  assert.ok(publicRow, 'public row exists');
  assert.equal(publicRow.visibility, 'public');
  assert.equal(publicRow.ownerId, U.owner.id);
  assert.equal(publicRow.mimeType, 'image/png');
  assert.equal(publicRow.sizeBytes, fs.statSync(publicPath).size, 'public row describes the derivative');

  const originalRow = await prisma.upload.findUnique({ where: { storageName: originalName } });
  assert.ok(originalRow, 'the preserved original has its own row');
  assert.equal(originalRow.visibility, 'private', 'the original is NOT publicly classified');
  assert.equal(originalRow.ownerId, U.owner.id, 'same owner as the derivative');
  assert.equal(originalRow.mimeType, 'image/png');
  assert.equal(originalRow.sizeBytes, GPS_PNG.length, 'original row describes the original bytes');

  // No third row was invented for this upload.
  const rowsForName = await prisma.upload.count({
    where: { storageName: { in: [publicName, originalName] } }
  });
  assert.equal(rowsForName, 2, 'exactly two rows: derivative + original');
});

// ===========================================================================
// EXIF-6 — processing failure publishes nothing
// ===========================================================================
test('EXIF-6: image-processing failure publishes nothing — no public file, no Upload row, no staged file left behind', { skip: SKIP }, async () => {
  const before = dirListing();
  const rowsBefore = await prisma.upload.count();

  // Passes magic-byte validation (FF D8 FF...) but the container is truncated,
  // so the sanitizer must refuse it rather than publish unverified bytes.
  const up = await upload(U.ownerToken, {
    name: 'evidence-broken.jpg',
    type: 'image/jpeg',
    bytes: BROKEN_JPEG,
    visibility: 'public'
  });
  assert.equal(up.status, 415, `refused: ${JSON.stringify(up.body)}`);
  assert.match(up.body.reason || '', /^image_sanitization_failed:/, 'the refusal names the processing failure');
  assert.equal(up.body.path, undefined, 'no file path is handed out');
  assert.equal(up.body.originalPath, undefined, 'no original path either');

  const afterListing = dirListing();
  assert.deepEqual(afterListing, before, 'no file was added anywhere in uploads/');
  const rowsAfter = await prisma.upload.count();
  assert.equal(rowsAfter, rowsBefore, 'no Upload row was created — nothing can be addressed');
  assert.deepEqual(afterListing.public, before.public, 'uploads/public/ unchanged');
  assert.deepEqual(afterListing.private, before.private, 'uploads/private/ unchanged');
});

// ===========================================================================
// EXIF-7 — metadata-free input keeps the ORIGINAL behaviour
// ===========================================================================
test('EXIF-7: a metadata-free image passes through byte-identically with a single row and no .orig copy', { skip: SKIP }, async () => {
  assert.equal(needsSanitization(CLEAN_PNG, 'image/png'), false, 'control fixture carries no metadata');
  const rowsBefore = await prisma.upload.count();

  const up = await upload(U.ownerToken, {
    name: 'evidence-clean.png',
    type: 'image/png',
    bytes: CLEAN_PNG,
    visibility: 'public'
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.sanitized, undefined, 'nothing to sanitise — the response shape is unchanged');
  assert.equal(up.body.originalPath, undefined, 'no .orig companion for a clean file');
  const publicName = baseNameOf(up.body.path);
  created.uploadNames.push(publicName);
  created.files.push(path.join(PUBLIC_DIR, publicName));

  const served = await getFile(up.body.path);
  assert.equal(served.status, 200);
  assert.deepEqual(served.buf, CLEAN_PNG, 'existing behaviour: public media is served intact');

  const rowsAfter = await prisma.upload.count();
  assert.equal(rowsAfter, rowsBefore + 1, 'exactly one row — no private companion row');
  assert.equal(fs.existsSync(path.join(PRIVATE_DIR, publicName)), false, 'no original copy was staged');
});

// ===========================================================================
// EXIF-8 — private uploads are untouched
// ===========================================================================
test('EXIF-8: a PRIVATE upload keeps its bytes (restricted evidence is not published) and is never world-readable', { skip: SKIP }, async () => {
  const rowsBefore = await prisma.upload.count();
  const publicBefore = dirListing().public;

  const up = await upload(U.ownerToken, {
    name: 'evidence-restricted.jpg',
    type: 'image/jpeg',
    bytes: GPS_JPEG,
    visibility: 'private'
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.visibility, 'private');
  assert.equal(up.body.sanitized, undefined, 'private uploads are not rewritten (never world-readable)');
  assert.equal(up.body.originalPath, undefined, 'no .orig companion for a private upload');
  const name = baseNameOf(up.body.path);
  created.uploadNames.push(name);
  created.files.push(path.join(PRIVATE_DIR, name));

  // Only the owner can read it, and what they get is exactly what they sent.
  const ownerRead = await getFile(up.body.path, mintToken(U.owner));
  assert.equal(ownerRead.status, 200);
  assert.deepEqual(ownerRead.buf, GPS_JPEG, 'restricted evidence keeps its original bytes');
  assert.equal(needsSanitization(ownerRead.buf, 'image/jpeg'), true, 'the private copy really is unmodified');

  const anonRead = await getFile(up.body.path);
  assert.equal(anonRead.status, 404, 'never world-readable');
  const intruderRead = await getFile(up.body.path, mintToken(U.intruder));
  assert.equal(intruderRead.status, 404, 'never readable by another user');

  assert.deepEqual(dirListing().public, publicBefore, 'nothing was placed in uploads/public/');
  const rowsAfter = await prisma.upload.count();
  assert.equal(rowsAfter, rowsBefore + 1, 'exactly one row for a private upload');
});

// ===========================================================================
// EXIF-9 — records and relationships stay functional
// ===========================================================================
test('EXIF-9: existing relationships stay functional — the sanitised file attaches to a post and serves from the feed, the original never can', { skip: SKIP }, async () => {
  const up = await upload(U.ownerToken, {
    name: 'evidence-post.jpg',
    type: 'image/jpeg',
    bytes: GPS_JPEG,
    visibility: 'public'
  });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.sanitized, true);
  const publicName = baseNameOf(up.body.path);
  const originalName = baseNameOf(up.body.originalPath);
  created.uploadNames.push(publicName, originalName);
  created.files.push(path.join(PUBLIC_DIR, publicName), path.join(PRIVATE_DIR, originalName));

  // (a) The public derivative is a first-class citizen of the post API.
  const post = await api('/posts', {
    method: 'POST',
    token: mintToken(U.owner),
    body: {
      imageUrl: up.body.path,
      description: 'Phase 1 EXIF relationship fixture',
      category: 'road',
      lat: 20.3,
      lng: 85.82,
      state: 'Odisha',
      district: 'Bhubaneswar',
      isAnonymous: false
    }
  });
  assert.equal(post.status, 200, JSON.stringify(post.body));
  created.posts.push(post.body.id);
  assert.equal(post.body.imageUrl, up.body.path, 'the post stores the public path');

  const detail = await api(`/posts/${post.body.id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.imageUrl, up.body.path, 'the feed serves the same path');

  const served = await getFile(detail.body.imageUrl);
  assert.equal(served.status, 200, 'the evidence image is fetchable through the post relationship');
  assert.equal(needsSanitization(served.buf, 'image/jpeg'), false, 'the feed image carries no GPS');
  assert.equal(served.buf.equals(GPS_JPEG), false, 'the feed never hands out the original bytes');

  // (b) The preserved original can NEVER enter the world-readable feed: it
  //     is a private row, and POST /posts refuses non-public uploads.
  const attachOriginal = await api('/posts', {
    method: 'POST',
    token: mintToken(U.owner),
    body: {
      imageUrl: up.body.originalPath,
      description: 'Phase 1 EXIF original-attach fixture',
      category: 'road',
      lat: 20.31,
      lng: 85.83,
      state: 'Odisha',
      district: 'Bhubaneswar',
      isAnonymous: false
    }
  });
  assert.equal(attachOriginal.status, 400, 'the original is refused as a post image');
  assert.match(attachOriginal.body.error, /PUBLIC upload/, 'only public uploads can be attached');

  // (c) The row the post references still resolves exactly as before (no
  //     broken relationship introduced by the second row).
  const referenced = await prisma.upload.findUnique({
    where: { storageName: up.body.path.slice(7) }
  });
  assert.ok(referenced, 'the referenced Upload row exists');
  assert.equal(referenced.visibility, 'public');
  assert.equal(referenced.ownerId, U.owner.id);
});
