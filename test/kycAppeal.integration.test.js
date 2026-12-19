'use strict';

// End-to-end coverage for the KYC appeal workflow. Uses only the dedicated
// loopback test database and starts an isolated API process on its own port.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');
const ROOT = path.join(__dirname, '..');
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const JWT_SECRET = process.env.JWT_SECRET;
const PORT = Number(process.env.TEST_KYC_APPEAL_PORT || 4311);
const BASE = `http://127.0.0.1:${PORT}`;

const safeDb = assertSafeTestDatabase({ testUrl: TEST_DATABASE_URL });
const probe = spawnSync(process.execPath, ['-e',
  "require('dotenv').config(); const p=require('./src/config/prisma'); p.$queryRawUnsafe('SELECT 1').then(()=>process.exit(0)).catch(()=>process.exit(1));"
], {
  cwd: ROOT,
  timeout: 20000,
  env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL }
});
const plan = prepareIntegrationDatabase({ testUrl: TEST_DATABASE_URL, reachable: probe.status === 0 });
const SKIP = plan.run ? false : plan.skipReason;

if (plan.run) process.env.DATABASE_URL = TEST_DATABASE_URL;
const prisma = plan.run ? require('../src/config/prisma') : null;

let apiProc = null;
let apiOutput = '';
let applicant;
let admin;
let kyc;

function token(user) {
  return jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: '1h' });
}

async function api(pathname, { method = 'GET', as, body } = {}) {
  const headers = {};
  if (as) headers.Authorization = `Bearer ${token(as)}`;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const response = await fetch(BASE + pathname, { method, headers, body: payload });
  let data = null;
  try { data = await response.json(); } catch {}
  return { status: response.status, body: data };
}

async function waitForApi() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/healthz`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`KYC appeal API did not become healthy:\n${apiOutput.slice(-4000)}`);
}

before(async () => {
  if (SKIP) return;

  const dbRows = await prisma.$queryRawUnsafe('SELECT current_database() AS db');
  assert.equal(String(dbRows[0].db), safeDb.database);

  const suffix = String(Date.now() % 100000000).padStart(8, '0');
  applicant = await prisma.user.create({
    data: { phone: '9' + suffix + '1', displayName: 'KYC Appeal Applicant' }
  });
  admin = await prisma.user.create({
    data: { phone: '9' + suffix + '2', displayName: 'KYC Appeal Admin', role: 'admin' }
  });
  kyc = await prisma.userKyc.create({
    data: {
      userId: applicant.id,
      docType: 'pan',
      docHash: 'hmac-sha256:kyc-appeal-integration-fixture',
      fullName: 'Test Applicant',
      nameOnDoc: 'Test Applicant',
      maskedDocNumber: 'XXXXXX1234',
      status: 'rejected',
      rejectionReason: 'missing_ocr_fields'
    }
  });

  apiProc = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: TEST_DATABASE_URL,
      PORT: String(PORT),
      OTP_STORE: 'memory'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  apiProc.stdout.on('data', (chunk) => { apiOutput += chunk.toString(); });
  apiProc.stderr.on('data', (chunk) => { apiOutput += chunk.toString(); });
  await waitForApi();
});

after(async () => {
  if (!SKIP) {
    try {
      await prisma.moderationAction.deleteMany({ where: { moderatorId: admin.id } });
      await prisma.notification.deleteMany({ where: { userId: { in: [applicant.id, admin.id] } } });
      await prisma.userKyc.deleteMany({ where: { userId: applicant.id } });
      await prisma.user.deleteMany({ where: { id: { in: [applicant.id, admin.id] } } });
    } finally {
      if (apiProc) {
        apiProc.kill('SIGTERM');
        const deadline = Date.now() + 12000;
        while (apiProc.exitCode === null && apiProc.signalCode === null && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (apiProc.exitCode === null && apiProc.signalCode === null) apiProc.kill('SIGKILL');
      }
      await prisma.$disconnect();
    }
  }
});

test('KYC appeal is restricted to the applicant and admin review queue', { skip: SKIP }, async () => {
  const denied = await api('/admin/kyc/appeals', { as: applicant });
  assert.equal(denied.status, 403);

  const beforeReview = await api('/posts', { method: 'POST', as: applicant, body: {} });
  assert.equal(beforeReview.status, 403, 'rejected KYC must remain blocked from KYC-gated actions');

  const submitted = await api('/users/kyc/appeal', {
    method: 'POST',
    as: applicant,
    body: { reason: 'The OCR did not capture the full document details. Please review it manually.' }
  });
  assert.equal(submitted.status, 201);
  assert.equal(submitted.body.appeal.status, 'pending');

  const userStatus = await api('/users/kyc', { as: applicant });
  assert.equal(userStatus.status, 200);
  assert.equal(userStatus.body.appeal.status, 'pending');

  const blockedOcr = await api('/users/kyc', { method: 'POST', as: applicant, body: {} });
  assert.equal(blockedOcr.status, 409, 'new OCR submissions must wait for the pending appeal');

  const duplicate = await api('/users/kyc/appeal', {
    method: 'POST',
    as: applicant,
    body: { reason: 'Please review the same rejection again.' }
  });
  assert.equal(duplicate.status, 409);

  const queue = await api('/admin/kyc/appeals?status=pending', { as: admin });
  assert.equal(queue.status, 200);
  const row = queue.body.find((item) => item.id === submitted.body.appeal.id);
  assert.ok(row);
  assert.equal(row.kyc.status, 'rejected');
  assert.equal(Object.hasOwn(row.kyc, 'docHash'), false);
  assert.equal(Object.hasOwn(row.kyc, 'docMeta'), false);
});

test('KYC appeal decisions are single-shot, auditable and can restore verified access', { skip: SKIP }, async () => {
  const pending = await prisma.kycAppeal.findFirst({
    where: { kycId: kyc.id, status: 'pending' }
  });
  assert.ok(pending);

  const invalid = await api(`/admin/kyc/appeals/${pending.id}/review`, {
    method: 'POST', as: admin, body: { decision: 'verify' }
  });
  assert.equal(invalid.status, 400);

  const rejected = await api(`/admin/kyc/appeals/${pending.id}/review`, {
    method: 'POST', as: admin,
    body: { decision: 'reject', note: 'The submitted evidence did not resolve the mismatch.' }
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, 'rejected');
  assert.equal(rejected.body.kyc.status, 'rejected');
  const afterRejection = await api('/users/kyc', { as: applicant });
  assert.equal(afterRejection.body.appeal.status, 'rejected');
  assert.equal(afterRejection.body.appeal.reviewNote, 'The submitted evidence did not resolve the mismatch.');

  const replay = await api(`/admin/kyc/appeals/${pending.id}/review`, {
    method: 'POST', as: admin, body: { decision: 'approve' }
  });
  assert.equal(replay.status, 409);

  const second = await api('/users/kyc/appeal', {
    method: 'POST', as: applicant,
    body: { reason: 'I have provided additional context and request another independent review.' }
  });
  assert.equal(second.status, 201, 'a reviewed rejection can be appealed again');

  const approved = await api(`/admin/kyc/appeals/${second.body.appeal.id}/review`, {
    method: 'POST', as: admin,
    body: { decision: 'approve', note: 'Manual review confirmed the submitted identity.' }
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.kyc.status, 'verified');
  assert.equal(approved.body.kyc.rejectionReason, null);
  const afterApproval = await api('/users/kyc', { as: applicant });
  assert.equal(afterApproval.body.status, 'verified');
  assert.equal(afterApproval.body.appeal.status, 'approved');

  const stored = await prisma.userKyc.findUnique({ where: { id: kyc.id } });
  assert.equal(stored.status, 'verified');
  assert.equal(stored.reviewedById, admin.id);
  assert.ok(stored.reviewedAt);

  const afterReview = await api('/posts', { method: 'POST', as: applicant, body: {} });
  assert.equal(afterReview.status, 400, 'approved KYC passes the KYC gate and reaches normal validation');

  const history = await prisma.kycAppeal.findMany({
    where: { kycId: kyc.id },
    orderBy: { createdAt: 'asc' }
  });
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((item) => item.status), ['rejected', 'approved']);

  const auditRows = await prisma.moderationAction.findMany({
    where: { targetType: 'kyc', targetId: kyc.id },
    orderBy: { createdAt: 'asc' },
  });
  assert.equal(auditRows.length, 2);
  assert.deepEqual(auditRows.map((item) => item.action), ['kyc_appeal_reject', 'kyc_appeal_approve']);
  assert.ok(auditRows.every((item) => item.sourceModule === 'admin' && item.actorRole.split(',').includes('ADMIN')));
});
