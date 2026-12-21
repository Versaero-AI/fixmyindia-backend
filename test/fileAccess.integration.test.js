// test/fileAccess.integration.test.js — uploaded-file access control
// security regression INTEGRATION tests (Phase 1 closure, finding 1).
//
// Replaces the trust model that `express.static(uploads/)` used to impose:
// every file in uploads/ was world-readable. These tests prove the new
// explicit policy (README §9.11) on the REAL server:
//   1. public media stays world-readable (compat)
//   2. unauthenticated users cannot read private attachments
//   3. a non-participant cannot read another conversation's attachments
//   4. a participant CAN read authorized attachments
//   5. KYC documents never reach disk, hence never a public URL
//   6. users cannot read another user's private uploads
//   7. traversal / encoded traversal / arbitrary paths are rejected
//   8. missing & malformed names return safe JSON errors
//   9. legacy root files keep working after the classification backfill
//  10. private responses carry no public cache headers
//  11. no alternate static route bypasses authorization
//  12. reference-time validation (posts / avatar / chat mediaUrl)
//
// Database safety: IDENTICAL contract to security.integration.test.js —
// missing/unsafe TEST_DATABASE_URL is a HARD FAILURE at load (never a
// skip); the only skip case is a valid test DB where PostgreSQL is
// unreachable. Cleanup deletes only rows this run created. This file
// spawns its OWN server on port 4330 (the main integration server's
// in-memory sensitive rate-limit budget is already spent) with the KYC
// provider deliberately unconfigured, so no mock OCR is needed.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
require('dotenv').config(); // JWT_SECRET etc. — same as security.integration

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');
const { TEST_DATABASE_URL } = process.env;

// ---------------------------------------------------------------------------
// Safety guard + database probe (IDENTICAL contract to
// security.integration.test.js / ws.integration.test.js)
// ---------------------------------------------------------------------------
try {
  // Throws with a clear explanation when TEST_DATABASE_URL is missing or is
  // not a recognizable dedicated loopback test database distinct from
  // DATABASE_URL (see test/helpers/testDbGuard.js).
  assertSafeTestDatabase({ testUrl: TEST_DATABASE_URL });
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
    cwd: path.resolve(__dirname, '..'),
    timeout: 20000,
    // Explicit target: dotenv must not be able to substitute DATABASE_URL.
    env: { ...process.env, DATABASE_URL: testUrl }
  });
  return r.status === 0;
}

// The only skip case: valid safety checks, PostgreSQL unreachable there.
const plan = prepareIntegrationDatabase({
  testUrl: TEST_DATABASE_URL,
  reachable: probeDb(TEST_DATABASE_URL)
});

const dbOk = plan.run;
const SKIP = dbOk ? false : plan.skipReason;
if (dbOk) {
  // Redirect every DB touch in this process (fixtures, cleanup) and — below —
  // the spawned API server to the isolated test database.
  process.env.DATABASE_URL = TEST_DATABASE_URL;
}
const prisma = dbOk ? require('../src/config/prisma') : null;

const REPO_ROOT = path.resolve(__dirname, '..');
const PORT = 4330;
const BASE = `http://127.0.0.1:${PORT}`;
const JWT_SECRET = process.env.JWT_SECRET;
const UPLOADS_DIR = path.join(REPO_ROOT, 'uploads');
const PUBLIC_DIR = path.join(UPLOADS_DIR, 'public');
const PRIVATE_DIR = path.join(UPLOADS_DIR, 'private');

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
let phoneCounter = 0;
const phoneRunSalt = Date.now() % 900000000;
function nextPhone() {
  // Keep the dedicated 7… test prefix, but make each run unique as well as
  // each fixture. The test database is intentionally persistent between runs.
  phoneCounter += 1;
  return '7' + String(100000000 + phoneRunSalt + phoneCounter).slice(-9);
}

function mintToken(user) {
  return jwt.sign(
    { id: user.id, phone: user.phone, roles: [] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
}

async function api(pathname, { method = 'GET', token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body instanceof FormData) {
    payload = body;
  } else if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + pathname, { method, headers: h, body: payload });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, body: json, headers: res.headers };
}

// Raw HTTP request for request lines fetch() will not send unchanged
// (dot-segments, encoded separators, absolute paths, duplicate slashes).
function rawGet(urlPath, { token } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path: urlPath,
        method: 'GET',
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.status ?? res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks)
          })
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function upload(token, { name, type = 'image/png', bytes = PNG_BYTES, visibility } = {}) {
  const fd = new FormData();
  fd.append('file', new Blob([bytes], { type }), name);
  const qs = visibility ? `?visibility=${visibility}` : '';
  return api('/storage/upload' + qs, { method: 'POST', token, body: fd });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const created = {
  users: [],
  conversations: [],
  messages: [],
  posts: [],
  blocks: [],
  uploads: [],
  files: []
};

const U = {};

async function makeUser(key, extra = {}) {
  const user = await prisma.user.create({
    data: { phone: nextPhone(), displayName: `file-${key}`, ...extra }
  });
  created.users.push(user.id);
  U[key] = user;
  U[key + 'Token'] = mintToken(user);
  return user;
}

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

// A conversation fixture with a private attachment owned by the sender.
async function makeConversationWithAttachment(senderKey, peerKey) {
  const conv = await prisma.conversation.create({
    data: {
      participants: {
        create: [
          { userId: U[senderKey].id },
          { userId: U[peerKey].id }
        ]
      }
    }
  });
  created.conversations.push(conv.id);

  const up = await upload(U[senderKey + 'Token'], {
    name: `chat-${senderKey}.png`,
    visibility: 'private'
  });
  assert.equal(up.status, 200, 'fixture upload must succeed');

  const msg = await prisma.message.create({
    data: {
      conversationId: conv.id,
      senderId: U[senderKey].id,
      ciphertext: 'x'.repeat(32),
      type: 'image',
      mediaUrl: up.body.path,
      mediaMimeType: 'image/png',
      mediaSizeBytes: PNG_BYTES.length
    }
  });
  created.messages.push(msg.id);
  created.uploads.push(up.body.path.split('/').pop());
  created.files.push(up.body.path.split('/').pop());

  return { conv, up, msg };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
let apiProc = null;
let apiOut = '';
let serverStarted = false;

async function waitReady(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  return false;
}

before(async () => {
  if (!dbOk) return;

  // Connected to the configured test database, with this branch's migration
  // applied (the Upload table must exist)?
  await prisma.upload.findFirst({ select: { id: true } });

  apiProc = spawn(process.execPath, ['src/server.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      PORT: String(PORT),
      // KYC provider deliberately unconfigured: the KYC test asserts the
      // document never reaches disk, which must hold BEFORE any provider
      // round-trip (500 'KYC provider not configured').
      CASHFREE_CLIENT_ID: '',
      CASHFREE_CLIENT_SECRET: ''
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  apiProc.stdout.on('data', (d) => { apiOut += d.toString(); });
  apiProc.stderr.on('data', (d) => { apiOut += d.toString(); });

  serverStarted = await waitReady();
  if (!serverStarted) {
    throw new Error('fileAccess test server failed to start:\n' + apiOut);
  }

  await makeUser('owner');
  await makeUser('peer');
  await makeUser('outsider');
});

after(async () => {
  if (!dbOk) return;
  try {
    // Only rows this run created. Order matters: RESTRICT foreign keys must
    // be cleared before their parents are deleted (same contract as
    // security.integration.test.js cleanup).
    await prisma.notification.deleteMany({ where: { userId: { in: created.users } } });
    await prisma.userKyc.deleteMany({ where: { userId: { in: created.users } } });
    if (created.messages.length) {
      await prisma.messageDelivery.deleteMany({ where: { messageId: { in: created.messages } } });
      await prisma.message.deleteMany({ where: { id: { in: created.messages } } });
    }
    if (created.conversations.length) {
      await prisma.conversationParticipant.deleteMany({
        where: { conversationId: { in: created.conversations } }
      });
      await prisma.conversation.deleteMany({ where: { id: { in: created.conversations } } });
    }
    if (created.blocks.length) {
      await prisma.block.deleteMany({ where: { id: { in: created.blocks } } });
    }
    if (created.posts.length) {
      await prisma.post.deleteMany({ where: { id: { in: created.posts } } });
    }
    if (created.uploads.length) {
      await prisma.upload.deleteMany({ where: { storageName: { in: created.uploads } } });
    }
    if (created.users.length) {
      await prisma.user.deleteMany({ where: { id: { in: created.users } } });
    }
  } catch (err) {
    console.error('fileAccess cleanup error:', err);
  }
  for (const name of created.files) {
    for (const dir of [UPLOADS_DIR, PUBLIC_DIR, PRIVATE_DIR]) {
      try { fs.unlinkSync(path.join(dir, name)); } catch { /* already gone */ }
    }
  }
  if (apiProc) {
    try {
      apiProc.kill('SIGTERM');
      const deadline = Date.now() + 8000;
      while (apiProc.exitCode === null && apiProc.signalCode === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (apiProc.exitCode === null && apiProc.signalCode === null) apiProc.kill('SIGKILL');
    } catch { /* already dead */ }
  }
  await prisma.$disconnect();
});

// ===========================================================================
// 1 — public media remains accessible (success path)
// ===========================================================================
test('public media stays world-readable with correct headers', { skip: SKIP }, async () => {
  const r = await upload(U.ownerToken, { name: 'open.png', visibility: 'public' });
  assert.equal(r.status, 200);
  assert.equal(r.body.visibility, 'public');
  const name = path.basename(r.body.path);
  created.uploads.push(name);
  created.files.push(name);

  const res = await fetch(BASE + r.body.path);
  assert.equal(res.status, 200, 'public file must be readable without auth');
  const buf = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(buf, PNG_BYTES, 'bytes must be served intact');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('cache-control') || '', /public/);
  assert.match(res.headers.get('content-type') || '', /^image\//);
  assert.match(res.headers.get('content-disposition') || '', /^inline;/);
});

// ===========================================================================
// 2 + 10 — private upload denied anonymously, never publicly cached
// ===========================================================================
test('private upload: anonymous denied 404, owner allowed, no public cache', { skip: SKIP }, async () => {
  const r = await upload(U.ownerToken, { name: 'quiet.png' }); // default = private
  assert.equal(r.status, 200);
  assert.equal(r.body.visibility, 'private', 'visibility must default to private');
  const name = path.basename(r.body.path);
  created.uploads.push(name);
  created.files.push(name);

  // Anonymous denial — a plain JSON 404, no cacheable body.
  const anon = await fetch(BASE + r.body.path);
  assert.equal(anon.status, 404, 'anonymous must not read a private upload');
  assert.deepEqual(await anon.json(), { error: 'Not found' });
  assert.match(anon.headers.get('cache-control') || '', /no-store/);
  assert.doesNotMatch(anon.headers.get('cache-control') || '', /public/);

  // Owner success with restricted cache headers.
  const own = await fetch(BASE + r.body.path, {
    headers: { Authorization: `Bearer ${U.ownerToken}` }
  });
  assert.equal(own.status, 200, 'owner must read their own private upload');
  assert.equal(own.headers.get('x-content-type-options'), 'nosniff');
  assert.match(own.headers.get('cache-control') || '', /private/);
  assert.match(own.headers.get('cache-control') || '', /no-store/);
  assert.doesNotMatch(own.headers.get('cache-control') || '', /\bpublic\b/);
  assert.match(own.headers.get('vary') || '', /Authorization/i);
});

// ===========================================================================
// 4 + 3 — chat attachment: participant allowed, non-participant denied
// ===========================================================================
test('chat attachment: participant allowed, non-participant denied', { skip: SKIP }, async () => {
  const { up } = await makeConversationWithAttachment('owner', 'peer');
  const url = up.body.path;

  // Sender (participant) reads it.
  const sender = await fetch(BASE + url, {
    headers: { Authorization: `Bearer ${U.ownerToken}` }
  });
  assert.equal(sender.status, 200, 'sender must read their own attachment');

  // The other participant reads it.
  const peer = await fetch(BASE + url, {
    headers: { Authorization: `Bearer ${U.peerToken}` }
  });
  assert.equal(peer.status, 200, 'participant must read the attachment');

  // A user who is not in the conversation gets the uniform 404.
  const outsider = await fetch(BASE + url, {
    headers: { Authorization: `Bearer ${U.outsiderToken}` }
  });
  assert.equal(outsider.status, 404, 'non-participant must be denied');
  assert.deepEqual(await outsider.json(), { error: 'Not found' });

  // …and so does the same request without any credentials.
  const anon = await fetch(BASE + url);
  assert.equal(anon.status, 404, 'anonymous must be denied');
});

// ===========================================================================
// 5 — a block between participants denies access (and revoking it restores it)
// ===========================================================================
test('private attachment access respects blocks', { skip: SKIP }, async () => {
  // peer OWNS the attachment; owner is only a participant — blocks gate
  // participant access (the owner's own file is never revoked by a block).
  const { up } = await makeConversationWithAttachment('peer', 'owner');

  const block = await prisma.block.create({
    data: { blockerId: U.peer.id, blockedId: U.owner.id }
  });
  created.blocks.push(block.id);

  const blocked = await fetch(BASE + up.body.path, {
    headers: { Authorization: `Bearer ${U.ownerToken}` }
  });
  assert.equal(blocked.status, 404, 'a blocked participant must be denied');

  await prisma.block.delete({ where: { id: block.id } });
  created.blocks.pop();

  const after = await fetch(BASE + up.body.path, {
    headers: { Authorization: `Bearer ${U.ownerToken}` }
  });
  assert.equal(after.status, 200, 'access returns once the block is gone');
});

// ===========================================================================
// 6 + 8 — cross-user private denial + malformed credentials are
// file-independent (no existence oracle)
// ===========================================================================
test('cross-user private access denied; malformed auth is file-independent', { skip: SKIP }, async () => {
  const mine = await upload(U.ownerToken, { name: 'mine.png' });
  assert.equal(mine.status, 200);
  const mineName = path.basename(mine.body.path);
  created.uploads.push(mineName);
  created.files.push(mineName);

  // Another user's private upload → uniform 404.
  const theirs = await fetch(BASE + mine.body.path, {
    headers: { Authorization: `Bearer ${U.outsiderToken}` }
  });
  assert.equal(theirs.status, 404);
  assert.deepEqual(await theirs.json(), { error: 'Not found' });

  // A file that does not exist at all → byte-identical denial.
  const ghost = await fetch(BASE + '/files/9999999999999-000000000.png', {
    headers: { Authorization: `Bearer ${U.outsiderToken}` }
  });
  assert.equal(ghost.status, 404);
  assert.deepEqual(await ghost.json(), { error: 'Not found' });

  // Malformed credentials are rejected BEFORE any file lookup: the status is
  // 401 for a public file, a private file and a nonexistent name alike —
  // a bad token can never be used to probe which files exist.
  const probePaths = [mine.body.path, '/files/9999999999999-000000000.png'];
  const statuses = [];
  for (const p of probePaths) {
    const res = await fetch(BASE + p, { headers: { Authorization: 'Bearer garbage' } });
    statuses.push(res.status);
    assert.equal(res.status, 401, `malformed token must 401 for ${p}`);
    assert.deepEqual(await res.json(), { error: 'Unauthorized' });
  }
  const publicProbe = await upload(U.ownerToken, { name: 'probe.png', visibility: 'public' });
  assert.equal(publicProbe.status, 200);
  created.uploads.push(path.basename(publicProbe.body.path));
  created.files.push(path.basename(publicProbe.body.path));
  const pubRes = await fetch(BASE + publicProbe.body.path, {
    headers: { Authorization: 'Bearer garbage' }
  });
  assert.equal(pubRes.status, 401, 'even a PUBLIC file 401s on bad credentials');
  assert.deepEqual(statuses, [401, 401]);
});

// ===========================================================================
// 7 + 8 — traversal, encoded traversal, arbitrary filesystem paths
// ===========================================================================
test('traversal and encoded traversal attempts are rejected', { skip: SKIP }, async () => {
  const attempts = [
    '/files/../package.json',
    '/files/..%2fpackage.json',
    '/files/%2e%2e%2fpackage.json',
    '/files/%2e%2e/%2e%2e/etc/passwd',
    '/files/..%5c..%5cwindows%5csystem32',
    '/files/....//package.json',
    '/files/.%2e/package.json',
    '/files/a..b.png',
    '/files/..',
    '/files/%00',
    '/files/%0a',
    '/files/x%00.png',
    '/files/.env',
    '/files/%2e%2e'
  ];
  for (const p of attempts) {
    const res = await rawGet(p);
    assert.ok(
      res.status === 400 || res.status === 404,
      `traversal attempt ${JSON.stringify(p)} must be refused, got ${res.status}`
    );
    assert.ok(!res.body.includes('module.exports'), `${p} leaked file content`);
  }
});

test('arbitrary filesystem paths and malformed names return safe errors', { skip: SKIP }, async () => {
  const attempts = [
    '/files//etc/passwd',
    '/files/etc/passwd',
    '/files/public/open.png', // directory must never be addressable
    '/files/private',
    '/files/',
    '/files',
    '/files/%20',
    '/files/..%00.png'
  ];
  for (const p of attempts) {
    const res = await rawGet(p);
    assert.ok(
      res.status === 400 || res.status === 404,
      `arbitrary path ${JSON.stringify(p)} must be refused, got ${res.status}`
    );
    const text = res.body.toString('utf8');
    assert.ok(!text.includes('root:'), `${p} leaked /etc/passwd`);
    assert.ok(!text.includes('/home/'), `${p} leaked a filesystem path`);
    // Errors are JSON, never an HTML stack or a directory listing.
    if (res.status === 404 || res.status === 400) {
      assert.match(
        String(res.headers['content-type'] || ''),
        /application\/json/,
        `${p} must answer with JSON`
      );
      assert.ok(!text.includes('<html'), `${p} returned HTML`);
    }
  }
});

// ===========================================================================
// 9 — reference-time validation (defense in depth)
// ===========================================================================
test('reference-time validation refuses private/foreign uploads', { skip: SKIP }, async () => {
  const priv = await upload(U.ownerToken, { name: 'ref-private.png' });
  assert.equal(priv.status, 200);
  const privName = path.basename(priv.body.path);
  created.uploads.push(privName);
  created.files.push(privName);

  const pub = await upload(U.ownerToken, { name: 'ref-public.png', visibility: 'public' });
  assert.equal(pub.status, 200);
  const pubName = path.basename(pub.body.path);
  created.uploads.push(pubName);
  created.files.push(pubName);

  // Avatar: only a PUBLIC upload may be attached; null clears.
  const badAvatar = await api('/users/me', {
    method: 'PATCH',
    token: U.ownerToken,
    body: { avatarPath: priv.body.path }
  });
  assert.equal(badAvatar.status, 400, 'private upload must not become an avatar');

  const ghostAvatar = await api('/users/me', {
    method: 'PATCH',
    token: U.ownerToken,
    body: { avatarPath: '/files/9999999999999-000000000.png' }
  });
  assert.equal(ghostAvatar.status, 400, 'unclassified upload must not become an avatar');

  const foreignAvatar = await api('/users/me', {
    method: 'PATCH',
    token: U.outsiderToken,
    body: { avatarPath: priv.body.path }
  });
  assert.equal(foreignAvatar.status, 400, 'another user\'s private upload must not become an avatar');

  const okAvatar = await api('/users/me', {
    method: 'PATCH',
    token: U.ownerToken,
    body: { avatarPath: pub.body.path }
  });
  assert.equal(okAvatar.status, 200, 'public upload must be accepted as an avatar');
  await api('/users/me', {
    method: 'PATCH',
    token: U.ownerToken,
    body: { avatarPath: null }
  });

  // Chat mediaUrl: only the SENDER'S OWN upload may be attached.
  const conv = await prisma.conversation.create({
    data: {
      participants: { create: [{ userId: U.outsider.id }, { userId: U.owner.id }] }
    }
  });
  created.conversations.push(conv.id);

  const foreignMedia = await api(`/chat/conversations/${conv.id}/messages`, {
    method: 'POST',
    token: U.outsiderToken,
    body: { ciphertext: 'x'.repeat(32), type: 'image', mediaUrl: priv.body.path }
  });
  assert.equal(foreignMedia.status, 400, 'a message may not reference someone else\'s upload');

  // The sender must own the referenced upload: owner + public file → accepted.
  const okMedia = await api(`/chat/conversations/${conv.id}/messages`, {
    method: 'POST',
    token: U.ownerToken,
    body: { ciphertext: 'x'.repeat(32), type: 'image', mediaUrl: pub.body.path }
  });
  assert.equal(okMedia.status, 200, 'a message may reference an upload the sender owns');
  created.messages.push(okMedia.body.id);

  // Post imageUrl: only PUBLIC uploads may enter the (world-readable) feed.
  await prisma.userKyc.create({
    data: {
      userId: U.owner.id,
      docType: 'pan',
      docHash: `ref-hash-${U.owner.id}`,
      fullName: 'File Access',
      status: 'verified',
      verifiedAt: new Date()
    }
  });
  const badPost = await api('/posts', {
    method: 'POST',
    token: U.ownerToken,
    body: {
      imageUrl: priv.body.path,
      description: 'x',
      category: 'other',
      lat: 28.6,
      lng: 77.2,
      state: 'Delhi',
      district: 'New Delhi'
    }
  });
  assert.equal(badPost.status, 400, 'private upload must not enter the public feed');

  const ghostPost = await api('/posts', {
    method: 'POST',
    token: U.ownerToken,
    body: {
      imageUrl: '/files/9999999999999-000000000.png',
      description: 'x',
      category: 'other',
      lat: 28.6,
      lng: 77.2,
      state: 'Delhi',
      district: 'New Delhi'
    }
  });
  assert.equal(ghostPost.status, 400, 'unclassified upload must not enter the public feed');

  const okPost = await api('/posts', {
    method: 'POST',
    token: U.ownerToken,
    body: {
      imageUrl: pub.body.path,
      description: 'file-access-test post',
      category: 'other',
      lat: 28.6,
      lng: 77.2,
      state: 'Delhi',
      district: 'New Delhi'
    }
  });
  assert.equal(okPost.status, 200, 'public upload must be accepted in a post');
  if (okPost.body?.id) created.posts.push(okPost.body.id);
});

// ===========================================================================
// 5 — KYC documents never reach disk (hence can never have a public URL)
// ===========================================================================
test('KYC documents never land in uploads/ and get no file URL', { skip: SKIP }, async () => {
  const before = dirListing();

  const fd = new FormData();
  fd.append('file', new Blob([PNG_BYTES], { type: 'image/png' }), 'aadhaar.png');
  fd.append('docType', 'aadhaar');
  fd.append('docNumber', '2345 6789 0123'); // valid shape: 12 digits, leading 2-9
  fd.append('fullName', 'File Access');
  const r = await api('/users/kyc', { method: 'POST', token: U.outsiderToken, body: fd });

  // Provider is unconfigured or disabled on this server: the request can
  // only fail — and regardless of the status, NOTHING may be written to uploads/.
  assert.equal(r.status, 503);
  assert.equal(r.body.error, 'KYC provider is currently unavailable');
  assert.ok(!r.body.path, 'KYC must never return a /files/ URL');

  const after = dirListing();
  assert.deepEqual(after, before, 'KYC must not write any file into uploads/');
});

// ===========================================================================
// 9 (legacy) — backfill classifies legacy root files and keeps them working
// ===========================================================================
test('legacy root files: backfill classifies them and public media keeps working', { skip: SKIP }, async () => {
  const legacyName = `legacy-${Date.now()}-123456789.png`;
  const orphanName = `orphan-${Date.now()}-123456789.png`;
  fs.writeFileSync(path.join(UPLOADS_DIR, legacyName), PNG_BYTES);
  fs.writeFileSync(path.join(UPLOADS_DIR, orphanName), PNG_BYTES);
  created.files.push(legacyName, orphanName);

  // Before the backfill: the bytes exist but there is no Upload row → never served.
  const pre = await fetch(BASE + `/files/${legacyName}`);
  assert.equal(pre.status, 404, 'unclassified legacy file must not be served');

  // A legacy post references it (created directly — the old API had no check).
  const post = await prisma.post.create({
    data: {
      userId: U.owner.id,
      imageUrl: `/files/${legacyName}`,
      description: 'legacy fixture',
      category: 'other',
      lat: 28.6,
      lng: 77.2,
      state: 'Delhi',
      district: 'New Delhi'
    }
  });
  created.posts.push(post.id);

  // Dry run is the default; executing the classification needs both gates
  // (--apply --confirm) plus the script's own environment safety check.
  const run = spawnSync(process.execPath, ['scripts/backfill-uploads.js', '--apply', '--confirm'], {
    cwd: REPO_ROOT,
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
    encoding: 'utf8'
  });
  assert.equal(run.status, 0, 'backfill must succeed:\n' + run.stdout + run.stderr);
  assert.match(
    run.stdout,
    /planned publish-clean\s+: [1-9]\d*/,
    'the clean legacy PNG is planned for byte-identical publication:\n' + run.stdout
  );
  assert.match(run.stdout, /completed\s+: [1-9]\d*/, 'the apply reports the completed publication');

  // Referenced → classified public → moved into uploads/public/ → served.
  const row = await prisma.upload.findUnique({ where: { storageName: legacyName } });
  assert.ok(row, 'backfill must create the Upload row');
  assert.equal(row.visibility, 'public', 'post-only reference classifies as public');
  assert.equal(row.ownerId, U.owner.id, 'owner derived from the referencing post');
  created.uploads.push(legacyName);
  assert.ok(
    fs.existsSync(path.join(PUBLIC_DIR, legacyName)),
    'file must be moved into uploads/public/'
  );
  assert.ok(!fs.existsSync(path.join(UPLOADS_DIR, legacyName)), 'file must leave the root');

  const served = await fetch(BASE + `/files/${legacyName}`);
  assert.equal(served.status, 200, 'legacy public media must keep working');
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG_BYTES);

  // The orphan (referenced by nothing) gets NO row → still not served.
  const orphanRow = await prisma.upload.findUnique({ where: { storageName: orphanName } });
  assert.equal(orphanRow, null, 'orphans must not be classified');
  const orphanRes = await fetch(BASE + `/files/${orphanName}`);
  assert.equal(orphanRes.status, 404, 'orphan files are never served');
});

// ===========================================================================
// 11 — no alternate static route bypasses authorization
// ===========================================================================
test('no alternate static route bypasses file authorization', { skip: SKIP }, async () => {
  const probes = [
    '/uploads/open.png',
    '/static/open.png',
    '/media/open.png',
    '/public/open.png',
    '/.well-known/open.png',
    '/files/../uploads/open.png',
    '/api/files/open.png',
    '/files'
  ];
  for (const p of probes) {
    const res = await rawGet(p);
    assert.ok(
      res.status === 404 || res.status === 400,
      `bypass probe ${p} must not serve content, got ${res.status}`
    );
    const text = res.body.toString('utf8');
    assert.ok(!text.includes('iVBORw0KGgo'), `${p} served image bytes without auth`);
    assert.ok(!text.includes('module.exports'), `${p} served repo content`);
  }
});

// ===========================================================================
// 12 — upload validation still enforced (rejections cleaned up)
// ===========================================================================
test('rejected uploads are cleaned up and visibility is validated', { skip: SKIP }, async () => {
  const before = dirListing();

  // Disallowed MIME — refused by the multer gate before anything is written.
  const badType = await upload(U.ownerToken, {
    name: 'notes.txt',
    type: 'text/plain',
    bytes: Buffer.from('hello world, this is definitely not a document')
  });
  assert.equal(badType.status, 415, 'disallowed MIME must still be refused');

  // Allowed MIME but lying content — written, validated, then DELETED.
  const lie = await upload(U.ownerToken, {
    name: 'lie.png',
    type: 'image/png',
    bytes: Buffer.from('hello world, this is definitely not a document')
  });
  assert.equal(lie.status, 415, 'content validation must still be enforced');
  assert.equal(lie.body.reason, 'unrecognized_content');

  const badVis = await upload(U.ownerToken, {
    name: 'sneaky.png',
    visibility: 'everyone'
  });
  assert.equal(badVis.status, 400, 'unknown visibility must be refused');
  assert.match(badVis.body.error, /visibility/);

  const after = dirListing();
  assert.deepEqual(after, before, 'rejected uploads must leave no files behind');
});
