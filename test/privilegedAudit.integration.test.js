'use strict';

// End-to-end coverage for structured privileged audit writes and admin reads.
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
const PORT = Number(process.env.TEST_PRIVILEGED_AUDIT_PORT || 4312);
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
let admin;
let support;
let moderator;
let govt;
let citizen;
let targetUser;
let ticket;
let post;
let reviewPost;
let govtEvidenceUpload;
let resolutionEvidenceUpload;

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
  throw new Error(`Privileged audit API did not become healthy:\n${apiOutput.slice(-4000)}`);
}

before(async () => {
  if (SKIP) return;
  const dbRows = await prisma.$queryRawUnsafe('SELECT current_database() AS db');
  assert.equal(String(dbRows[0].db), safeDb.database);

  const suffix = String(Date.now() % 100000000).padStart(8, '0');
  admin = await prisma.user.create({ data: { phone: '9' + suffix + '1', displayName: 'Audit Admin', role: 'admin' } });
  support = await prisma.user.create({ data: { phone: '9' + suffix + '2', displayName: 'Audit Support', role: 'support' } });
  moderator = await prisma.user.create({ data: { phone: '9' + suffix + '6', displayName: 'Audit Moderator', role: 'moderator' } });
  govt = await prisma.user.create({ data: { phone: '9' + suffix + '3', displayName: 'Audit Govt', role: 'govt' } });
  citizen = await prisma.user.create({ data: { phone: '9' + suffix + '4', displayName: 'Audit Citizen' } });
  targetUser = await prisma.user.create({ data: { phone: '9' + suffix + '5', displayName: 'Audit Target' } });

  ticket = await prisma.supportTicket.create({
    data: { userId: citizen.id, subject: 'Audit integration support ticket', category: 'account' }
  });
  post = await prisma.post.create({
    data: {
      userId: citizen.id,
      imageUrl: 'https://example.com/audit-fixture.jpg',
      description: 'Audit integration issue fixture',
      category: 'Infrastructure',
      lat: 20.128,
      lng: 85.832,
      state: 'Odisha',
      district: 'Nayagarh',
      status: 'active',
    }
  });
  reviewPost = await prisma.post.create({
    data: {
      userId: citizen.id,
      imageUrl: 'https://example.com/resolution-review-fixture.jpg',
      description: 'Pending resolution verification fixture',
      category: 'Infrastructure',
      lat: 20.128,
      lng: 85.832,
      state: 'Odisha',
      district: 'Nayagarh',
      status: 'active',
      govtStatus: 'pending_verification',
    }
  });
  resolutionEvidenceUpload = await prisma.upload.create({
    data: {
      storageName: 'audit-resolution-evidence-' + String(Date.now()),
      visibility: 'private',
      ownerId: govt.id,
      mimeType: 'image/jpeg',
      sizeBytes: 1024
    }
  });
  await prisma.governmentCaseEvent.create({
    data: {
      postId: reviewPost.id,
      actorId: govt.id,
      eventType: 'resolution_reported',
      authorityName: 'Nayagarh Municipality',
      note: 'Repair work completed',
      uploadId: resolutionEvidenceUpload.id,
    }
  });

  apiProc = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL, PORT: String(PORT), OTP_STORE: 'memory' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  apiProc.stdout.on('data', (chunk) => { apiOutput += chunk.toString(); });
  apiProc.stderr.on('data', (chunk) => { apiOutput += chunk.toString(); });
  await waitForApi();
});

after(async () => {
  if (!SKIP) {
    try {
      await prisma.platformSetting.deleteMany({ where: { key: { in: ['imagekit_private_key', 'imagekit_public_key', 'imagekit_url_endpoint'] } } });
      const actorIds = [admin.id, support.id, moderator.id, govt.id];
      await prisma.moderationAction.deleteMany({ where: { moderatorId: { in: actorIds } } });
      await prisma.notification.deleteMany({ where: { userId: { in: [admin.id, support.id, moderator.id, govt.id, citizen.id, targetUser.id] } } });
      await prisma.supportTicket.deleteMany({ where: { id: ticket.id } });
      await prisma.post.deleteMany({ where: { id: { in: [post.id, reviewPost.id] } } });
      if (resolutionEvidenceUpload) await prisma.upload.deleteMany({ where: { id: resolutionEvidenceUpload.id } });
      if (govtEvidenceUpload) await prisma.upload.deleteMany({ where: { id: govtEvidenceUpload.id } });
      await prisma.user.deleteMany({ where: { id: { in: [admin.id, support.id, moderator.id, govt.id, citizen.id, targetUser.id] } } });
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

test('admin, support and government mutations create structured before/after audit records', { skip: SKIP }, async () => {
  const role = await api(`/admin/users/${targetUser.id}/role`, {
    method: 'POST', as: admin, body: { role: 'support' }
  });
  assert.equal(role.status, 200);

  const status = await api(`/admin/users/${targetUser.id}/status`, {
    method: 'POST', as: admin, body: { status: 'suspended' }
  });
  assert.equal(status.status, 200);

  const jurisdiction = await api(`/admin/users/${govt.id}/jurisdiction`, {
    method: 'POST', as: admin, body: { govtState: 'Odisha', govtDistrict: 'Nayagarh' }
  });
  assert.equal(jurisdiction.status, 200);

  const assigned = await api(`/support/tickets/${ticket.id}/assign`, {
    method: 'POST', as: support, body: { assignedToId: support.id }
  });
  assert.equal(assigned.status, 200);

  const ticketStatus = await api(`/support/tickets/${ticket.id}/status`, {
    method: 'POST', as: support, body: { status: 'escalated' }
  });
  assert.equal(ticketStatus.status, 200);

  govtEvidenceUpload = await prisma.upload.create({
    data: {
      storageName: 'audit-govt-evidence-' + String(Date.now()),
      visibility: 'private',
      ownerId: govt.id,
      mimeType: 'image/jpeg',
      sizeBytes: 1024
    }
  });
  const delivery = await api('/govt/posts/' + post.id + '/events', {
    method: 'POST', as: govt,
    body: {
      eventType: 'delivery_recorded',
      authorityName: 'Nayagarh Municipality',
      channel: 'registered_post',
      reference: 'AUDIT-DELIVERY',
      uploadId: govtEvidenceUpload.id
    }
  });
  assert.equal(delivery.status, 201, JSON.stringify(delivery.body));

  const citizenEvidence = await api(
    `/govt/posts/${post.id}/events/${delivery.body.id}/evidence`,
    { as: citizen }
  );
  assert.equal(citizenEvidence.status, 403);
  const reviewerEvidence = await api(
    `/govt/posts/${post.id}/events/${delivery.body.id}/evidence`,
    { as: admin }
  );
  assert.equal(reviewerEvidence.status, 200, JSON.stringify(reviewerEvidence.body));
  assert.equal(reviewerEvidence.body.visibility, 'private');
  assert.match(reviewerEvidence.body.path, /^\/files\//);

  const acknowledgement = await api('/govt/posts/' + post.id + '/events', {
    method: 'POST', as: govt,
    body: { eventType: 'acknowledged', authorityName: 'Nayagarh Municipality', note: 'Received' }
  });
  assert.equal(acknowledgement.status, 201, JSON.stringify(acknowledgement.body));

  const govtStatus = await api(`/govt/posts/${post.id}/status`, {
    method: 'POST', as: govt, body: { govtStatus: 'acknowledged', govtNote: 'Received and assigned.' }
  });
  assert.equal(govtStatus.status, 200);

  const rows = await prisma.moderationAction.findMany({
    where: { targetId: { in: [targetUser.id, govt.id, ticket.id, post.id] } },
    orderBy: { createdAt: 'asc' },
  });
  assert.equal(rows.length, 6);
  const byAction = Object.fromEntries(rows.map((row) => [row.action, row]));
  assert.deepEqual(byAction.admin_role_change.before, { role: 'user' });
  assert.deepEqual(byAction.admin_role_change.after, { role: 'support' });
  assert.deepEqual(byAction.admin_status_change.before, { status: 'active' });
  assert.deepEqual(byAction.admin_status_change.after, { status: 'suspended' });
  assert.deepEqual(byAction.admin_jurisdiction_change.after, { govtState: 'Odisha', govtDistrict: 'Nayagarh' });
  assert.deepEqual(byAction.support_ticket_assignment.after, { assignedToId: support.id, status: 'in_progress' });
  assert.deepEqual(byAction.support_ticket_status_change.after, { status: 'escalated' });
  assert.deepEqual(byAction.govt_status_change.after, { govtStatus: 'acknowledged', notePresent: true });

  for (const row of rows) {
    assert.ok(row.requestId);
    assert.ok(row.actorRole);
    assert.ok(row.sourceModule);
    assert.equal(row.moderatorId, row.sourceModule === 'admin' ? admin.id : row.sourceModule === 'support' ? support.id : govt.id);
  }

  const citizenQueue = await api('/govt/review/pending', { as: citizen });
  assert.equal(citizenQueue.status, 403);
  const govtQueue = await api('/govt/review/pending', { as: govt });
  assert.equal(govtQueue.status, 403);
  const reviewerQueue = await api('/govt/review/pending?limit=20&offset=0', { as: moderator });
  assert.equal(reviewerQueue.status, 200, JSON.stringify(reviewerQueue.body));
  const reviewItem = reviewerQueue.body.items.find(item => item.post.id === reviewPost.id);
  assert.ok(reviewItem);
  assert.equal(reviewItem.resolutionEvent.hasPrivateEvidence, true);
  assert.equal('uploadId' in reviewItem.resolutionEvent, false);

  const resolutionReviewerEvidence = await api(`/govt/posts/${reviewPost.id}/events/${reviewItem.resolutionEvent.id}/evidence`, { as: moderator });
  assert.equal(resolutionReviewerEvidence.status, 200);
  assert.equal(resolutionReviewerEvidence.body.visibility, 'private');

  const verified = await api(`/govt/posts/${reviewPost.id}/events/verify-resolution`, {
    method: 'POST', as: moderator, body: { note: 'Evidence independently confirms the completed repair.' }
  });
  assert.equal(verified.status, 201, JSON.stringify(verified.body));
  const reviewStatus = await prisma.post.findUnique({ where: { id: reviewPost.id }, select: { govtStatus: true } });
  assert.equal(reviewStatus.govtStatus, 'resolved');
  const repeatVerification = await api(`/govt/posts/${reviewPost.id}/events/verify-resolution`, {
    method: 'POST', as: admin, body: { note: 'Attempted duplicate verification.' }
  });
  assert.equal(repeatVerification.status, 409);
});

test('admin audit log is paginated, filterable and inaccessible to ordinary users', { skip: SKIP }, async () => {
  const denied = await api('/admin/audit-log', { as: citizen });
  assert.equal(denied.status, 403);

  const all = await api('/admin/audit-log?limit=50&offset=0', { as: admin });
  assert.equal(all.status, 200);
  assert.ok(all.body.pagination.total >= 6);
  const expectedTargets = new Set([targetUser.id, govt.id, ticket.id, post.id]);
  const returnedTargets = new Set(all.body.items.map((item) => item.targetId));
  for (const targetId of expectedTargets) assert.ok(returnedTargets.has(targetId));

  const supportOnly = await api(`/admin/audit-log?sourceModule=support&actorId=${support.id}`, { as: admin });
  assert.equal(supportOnly.status, 200);
  assert.equal(supportOnly.body.pagination.total, 2);
  assert.ok(supportOnly.body.items.every((row) => row.sourceModule === 'support'));

  const postOnly = await api(`/admin/audit-log?targetType=post&targetId=${post.id}`, { as: admin });
  assert.equal(postOnly.status, 200);
  assert.equal(postOnly.body.pagination.total, 1);
  assert.equal(postOnly.body.items[0].action, 'govt_status_change');

  const invalid = await api('/admin/audit-log?sourceModule=' + 'x'.repeat(129), { as: admin });
  assert.equal(invalid.status, 400);
});


test('workspace configuration is admin-only, validated, public and audited', { skip: SKIP }, async () => {
  const deniedRead = await api('/admin/platform-settings', { as: citizen });
  assert.equal(deniedRead.status, 403);
  const deniedWrite = await api('/admin/platform-settings', {
    method: 'PATCH', as: citizen,
    body: { workspaceConfig: { citizen: [], moderator: [], admin: [], govt: [], support: [] } },
  });
  assert.equal(deniedWrite.status, 403);

  const before = await api('/platform/config');
  assert.equal(before.status, 200);
  assert.ok(Array.isArray(before.body.workspaces.citizen));

  const workspaceConfig = {
    citizen: ['feed', 'support'],
    moderator: ['feed', 'moderation'],
    admin: ['feed', 'admin', 'support_staff'],
    govt: ['feed', 'government'],
    support: ['feed', 'support_staff'],
  };
  const updated = await api('/admin/platform-settings', {
    method: 'PATCH', as: admin, body: { workspaceConfig },
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.settings.workspaces, workspaceConfig);

  const publicAfter = await api('/platform/config');
  assert.equal(publicAfter.status, 200);
  assert.deepEqual(publicAfter.body.workspaces, workspaceConfig);

  const invalid = await api('/admin/platform-settings', {
    method: 'PATCH', as: admin,
    body: { workspaceConfig: { ...workspaceConfig, citizen: ['unknown_module'] } },
  });
  assert.equal(invalid.status, 400);

  const audit = await api('/admin/audit-log?targetType=platform_setting&targetId=workspace_config&action=platform_setting_updated', { as: admin });
  assert.equal(audit.status, 200);
  assert.ok(audit.body.pagination.total >= 1);
  assert.deepEqual(audit.body.items[0].after.value, workspaceConfig);

  // Restore the canonical defaults for the next test run.
  const defaults = {
    citizen: ['feed', 'map', 'voice_report', 'initiatives', 'support'],
    moderator: ['feed', 'map', 'moderation', 'government_review', 'initiative_review', 'support_staff'],
    admin: ['feed', 'map', 'admin', 'government', 'support_staff', 'moderation', 'government_review', 'initiative_review'],
    govt: ['feed', 'map', 'government'],
    support: ['feed', 'map', 'support_staff'],
  };
  const restored = await api('/admin/platform-settings', { method: 'PATCH', as: admin, body: { workspaceConfig: defaults } });
  assert.equal(restored.status, 200);
});


test('ImageKit credentials can be configured by admin, stay encrypted and are never returned', { skip: SKIP }, async () => {
  const privateKey = 'private_test_key_for_integration_only';
  const publicKey = 'public_1234567890abcdef';
  const endpoint = 'https://ik.imagekit.io/fmi_test_account';
  const denied = await api('/admin/platform-settings', {
    method: 'PATCH', as: citizen,
    body: { imageKitPrivateKey: privateKey, imageKitPublicKey: publicKey, imageKitUrlEndpoint: endpoint },
  });
  assert.equal(denied.status, 403);

  const saved = await api('/admin/platform-settings', {
    method: 'PATCH', as: admin,
    body: { imageKitPrivateKey: privateKey, imageKitPublicKey: publicKey, imageKitUrlEndpoint: endpoint },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.settings.imagekit.configured, true);
  assert.equal(saved.body.settings.imagekit.publicKey, publicKey);
  assert.equal(saved.body.settings.imagekit.urlEndpoint, endpoint);
  assert.equal(saved.body.settings.imagekit.privateKeyConfigured, true);
  assert.equal(JSON.stringify(saved.body).includes(privateKey), false);

  const auth = await api('/storage/imagekit-auth', { as: admin });
  assert.equal(auth.status, 200, JSON.stringify(auth.body));
  assert.equal(auth.body.publicKey, publicKey);
  assert.equal(auth.body.urlEndpoint, endpoint);
  assert.ok(auth.body.signature);
  assert.equal(JSON.stringify(auth.body).includes(privateKey), false);

  const row = await prisma.platformSetting.findUnique({ where: { key: 'imagekit_private_key' } });
  assert.notEqual(JSON.stringify(row.value), privateKey);
  assert.equal(require('../src/lib/platformConfig').decryptSecret(row.value), privateKey);
});
