'use strict';

// End-to-end organisation and community initiative workflow coverage.
// Every fixture and server connection is restricted to the dedicated test DB.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const { assertSafeTestDatabase, prepareIntegrationDatabase } = require('./helpers/testDbGuard');
const ROOT = path.join(__dirname, '..');
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const JWT_SECRET = process.env.JWT_SECRET;
const PORT = Number(process.env.TEST_INITIATIVES_PORT || 4384);
const BASE = `http://127.0.0.1:${PORT}`;
const safeDb = assertSafeTestDatabase({ testUrl: TEST_DATABASE_URL });
const probe = spawnSync(process.execPath, ['-e',
  "require('dotenv').config({quiet:true}); const p=require('./src/config/prisma'); p.$queryRawUnsafe('SELECT 1').then(()=>process.exit(0)).catch(()=>process.exit(1));"
], { cwd: ROOT, timeout: 20000, env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL } });
const plan = prepareIntegrationDatabase({ testUrl: TEST_DATABASE_URL, reachable: probe.status === 0 });
const SKIP = plan.run ? false : plan.skipReason;
if (plan.run) process.env.DATABASE_URL = TEST_DATABASE_URL;
const prisma = plan.run ? require('../src/config/prisma') : null;

let apiProc;
let apiOutput = '';
const users = {};
const organizations = [];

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
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (apiOutput.includes(`FixMyIndia API running on port ${PORT}`)) return;
    try {
      const response = await fetch(`${BASE}/healthz`);
      if (response.ok && apiOutput.includes(`FixMyIndia API running on port ${PORT}`)) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Initiatives API did not start:\n${apiOutput.slice(-4000)}`);
}

async function makeUser(key, role = 'user') {
  const phone = '7' + String(crypto.randomInt(100000000, 1000000000));
  const user = await prisma.user.create({ data: { phone, displayName: `Initiatives ${key}`, role } });
  users[key] = user;
  await prisma.userKyc.create({
    data: {
      userId: user.id,
      docType: 'pan',
      docHash: `hmac-sha256:initiatives-${key}-${crypto.randomUUID()}`,
      fullName: `Initiatives ${key}`,
      nameOnDoc: `Initiatives ${key}`,
      maskedDocNumber: 'XXXXXX1234',
      status: 'verified',
      verifiedAt: new Date(),
    },
  });
  return user;
}

const organizationBody = (registrationNumber) => ({
  name: 'Nayagarh Community Action Group',
  organizationType: 'community',
  description: 'A registered community organisation supporting local civic improvement and public welfare projects.',
  registrationNumber,
  website: 'https://example.org',
  contactEmail: 'contact@example.org',
  state: 'Odisha',
  district: 'Nayagarh',
  focusAreas: ['Civic issues', 'Public welfare'],
});

before(async () => {
  if (SKIP) return;
  const rows = await prisma.$queryRawUnsafe('SELECT current_database() AS db');
  assert.equal(String(rows[0].db), safeDb.database);
  await makeUser('owner');
  await makeUser('admin', 'admin');
  await makeUser('volunteer');
  await makeUser('outsider');
  await makeUser('partner');
  await makeUser('reapplicant');

  apiProc = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL, PORT: String(PORT), NODE_ENV: 'development' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  apiProc.stdout.on('data', chunk => { apiOutput += chunk.toString(); });
  apiProc.stderr.on('data', chunk => { apiOutput += chunk.toString(); });
  await waitForApi();
});

after(async () => {
  if (!SKIP) {
    try {
      const ids = Object.values(users).map(user => user.id);
      await prisma.notificationOutbox.deleteMany({ where: { notification: { userId: { in: ids } } } });
      await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
      await prisma.moderationAction.deleteMany({ where: { moderatorId: { in: ids } } });
      if (organizations.length) {
        await prisma.initiative.deleteMany({ where: { organizationId: { in: organizations } } });
        await prisma.organization.deleteMany({ where: { id: { in: organizations } } });
      }
      await prisma.userKyc.deleteMany({ where: { userId: { in: ids } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    } finally {
      if (apiProc) {
        apiProc.kill('SIGTERM');
        const deadline = Date.now() + 12000;
        while (apiProc.exitCode === null && apiProc.signalCode === null && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (apiProc.exitCode === null && apiProc.signalCode === null) apiProc.kill('SIGKILL');
      }
      await prisma.$disconnect();
    }
  }
});

test('organisation registration is independent of personal KYC and concurrent duplicates converge to one owner record', { skip: SKIP }, async () => {
  const unverified = await prisma.user.create({
    data: { phone: '6' + String(crypto.randomInt(100000000, 1000000000)), displayName: 'No KYC' },
  });
  users.unverified = unverified;
  const denied = await api('/initiatives/organizations', { method: 'POST', as: unverified, body: organizationBody('NG-CIVIC-TEST-001') });
  assert.equal(denied.status, 201);
  assert.equal(denied.body.verificationStatus, 'pending');
  assert.equal(denied.body.organizationType, 'community');
  const noKycOrganizationId = denied.body.id;

  const [first, second] = await Promise.all([
    api('/initiatives/organizations', { method: 'POST', as: users.owner, body: organizationBody('NG-CIVIC-TEST-002') }),
    api('/initiatives/organizations', { method: 'POST', as: users.owner, body: organizationBody('NG-CIVIC-TEST-003') }),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [201, 409]);
  const created = first.status === 201 ? first : second;
  const rejected = first.status === 409 ? first : second;
  assert.equal(created.body.verificationStatus, 'pending');
  assert.match(rejected.body.error, /already own an organisation/i);
  organizations.push(created.body.id, noKycOrganizationId);

  const mine = await api('/initiatives/organizations/me', { as: users.owner });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.length, 1);
  assert.equal(mine.body[0].id, created.body.id);
});

test('admin verification unlocks initiative publication, discovery and volunteer review', { skip: SKIP }, async () => {
  const pending = await api('/admin/organizations?verificationStatus=pending', { as: users.admin });
  assert.equal(pending.status, 200);
  assert.ok(pending.body.some(row => organizations.includes(row.id)));

  const orgId = organizations[0];
  const verified = await api(`/admin/organizations/${orgId}/verification`, {
    method: 'POST', as: users.admin, body: { status: 'verified', note: 'Registration reviewed.' },
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.body.verificationStatus, 'verified');

  // Rejected applications may be replaced, but the old record cannot later
  // be verified while a newer pending/verified organisation exists.
  const oldApplication = await api('/initiatives/organizations', {
    method: 'POST', as: users.reapplicant,
    body: organizationBody('NG-CIVIC-TEST-OLD'),
  });
  assert.equal(oldApplication.status, 201);
  organizations.push(oldApplication.body.id);
  const rejected = await api(`/admin/organizations/${oldApplication.body.id}/verification`, {
    method: 'POST', as: users.admin, body: { status: 'rejected', note: 'Please resubmit updated registration details.' },
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.verificationStatus, 'rejected');
  const replacement = await api('/initiatives/organizations', {
    method: 'POST', as: users.reapplicant,
    body: organizationBody('NG-CIVIC-TEST-NEW'),
  });
  assert.equal(replacement.status, 201);
  organizations.push(replacement.body.id);
  const staleApproval = await api(`/admin/organizations/${oldApplication.body.id}/verification`, {
    method: 'POST', as: users.admin, body: { status: 'verified' },
  });
  assert.equal(staleApproval.status, 409);
  const replacementApproval = await api(`/admin/organizations/${replacement.body.id}/verification`, {
    method: 'POST', as: users.admin, body: { status: 'verified' },
  });
  assert.equal(replacementApproval.status, 200);

  const initiative = await api('/initiatives', {
    method: 'POST', as: users.owner,
    body: {
      organizationId: orgId,
      title: 'Nayagarh Safe Drinking Water Project',
      summary: 'Improve access to safe drinking water in underserved communities.',
      description: 'Community volunteers will map water access gaps, coordinate with local authorities, and publish progress updates.',
      state: 'Odisha', district: 'Nayagarh',
    },
  });
  assert.equal(initiative.status, 201);
  assert.equal(initiative.body.status, 'draft');

  const managed = await api('/initiatives/managed?limit=50&offset=0', { as: users.owner });
  assert.equal(managed.status, 200);
  assert.ok(managed.body.some(row => row.id === initiative.body.id), 'owner workspace includes its draft');
  assert.equal(managed.body.find(row => row.id === initiative.body.id)._count.milestones, 0);
  const management = await api(`/initiatives/${initiative.body.id}/management`, { as: users.owner });
  assert.equal(management.status, 200);
  assert.equal(management.body.initiative.id, initiative.body.id);
  assert.deepEqual(management.body.milestones, []);
  assert.deepEqual(management.body.volunteerApplications, []);
  assert.deepEqual(management.body.contributions, []);
  const outsiderManagement = await api(`/initiatives/${initiative.body.id}/management`, { as: users.outsider });
  assert.equal(outsiderManagement.status, 403);
  const outsiderWorkspace = await api('/initiatives/managed', { as: users.outsider });
  assert.equal(outsiderWorkspace.status, 200);
  assert.equal(outsiderWorkspace.body.length, 0, 'unrelated users cannot see managed initiatives');


  const hidden = await api(`/initiatives/${initiative.body.id}`);
  assert.equal(hidden.status, 404, 'draft initiatives must not be publicly discoverable');

  const published = await api(`/initiatives/${initiative.body.id}/status`, {
    method: 'PATCH', as: users.owner, body: { status: 'published' },
  });
  assert.equal(published.status, 200);
  assert.equal(published.body.status, 'published');
  const discovered = await api('/initiatives?state=Odisha&district=Nayagarh');
  assert.equal(discovered.status, 200);
  assert.ok(discovered.body.some(row => row.id === initiative.body.id));

  const milestone = await api(`/initiatives/${initiative.body.id}/milestones`, {
    method: 'POST', as: users.owner,
    body: { title: 'Map community water points', description: 'Survey and record the water points.' },
  });
  assert.equal(milestone.status, 201);
  const startedMilestone = await api(`/initiatives/${initiative.body.id}/milestones/${milestone.body.id}`, {
    method: 'PATCH', as: users.owner, body: { status: 'in_progress' },
  });
  assert.equal(startedMilestone.status, 200);
  const completedMilestone = await api(`/initiatives/${initiative.body.id}/milestones/${milestone.body.id}`, {
    method: 'PATCH', as: users.owner, body: { status: 'completed' },
  });
  assert.equal(completedMilestone.status, 200);
  const managementAfterMilestone = await api(`/initiatives/${initiative.body.id}/management`, { as: users.owner });
  assert.equal(managementAfterMilestone.status, 200);
  assert.equal(managementAfterMilestone.body.milestones[0].status, 'completed');
  assert.equal(managementAfterMilestone.body.milestones[0].evidenceCount, 0);
  const reviewWithoutEvidence = await api(`/initiatives/${initiative.body.id}/milestones/${milestone.body.id}/verification`, {
    method: 'POST', as: users.owner, body: { note: 'Attempt without evidence.' },
  });
  assert.equal(reviewWithoutEvidence.status, 409);

  const applied = await api(`/initiatives/${initiative.body.id}/volunteer-applications`, {
    method: 'POST', as: users.volunteer, body: { message: 'I can help coordinate local water access surveys.' },
  });
  assert.equal(applied.status, 201);
  const duplicate = await api(`/initiatives/${initiative.body.id}/volunteer-applications`, {
    method: 'POST', as: users.volunteer, body: { message: 'Duplicate application.' },
  });
  assert.equal(duplicate.status, 409);

  const forbidden = await api(`/initiatives/${initiative.body.id}/volunteer-applications/${applied.body.id}`, {
    method: 'PATCH', as: users.outsider, body: { status: 'approved' },
  });
  assert.equal(forbidden.status, 403);
  const approved = await api(`/initiatives/${initiative.body.id}/volunteer-applications/${applied.body.id}`, {
    method: 'PATCH', as: users.owner, body: { status: 'approved', note: 'Welcome to the project.' },
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, 'approved');
  const myApplications = await api('/initiatives/volunteer-applications/me', { as: users.volunteer });
  assert.equal(myApplications.status, 200);
  assert.ok(myApplications.body.some(row => row.id === applied.body.id && row.status === 'approved'));

  const partnerApplication = await api('/initiatives/organizations', {
    method: 'POST', as: users.partner,
    body: organizationBody('NG-CIVIC-PARTNER-001'),
  });
  assert.equal(partnerApplication.status, 201);
  organizations.push(partnerApplication.body.id);
  const partnerVerified = await api(`/admin/organizations/${partnerApplication.body.id}/verification`, {
    method: 'POST', as: users.admin, body: { status: 'verified', note: 'Partner organisation reviewed.' },
  });
  assert.equal(partnerVerified.status, 200);
  const directory = await api('/initiatives/organizations/directory?search=community%20action&state=Odisha&district=Nayagarh', { as: users.owner });
  assert.equal(directory.status, 200);
  assert.ok(directory.body.some(row => row.id === partnerApplication.body.id));
  assert.equal(directory.body[0].verificationStatus, undefined, 'directory returns only safe public fields');
  const contributionClaim = await api(`/initiatives/${initiative.body.id}/contributions`, {
    method: 'POST', as: users.owner,
    body: {
      contributorName: partnerApplication.body.name,
      contributorType: 'organization',
      contributorOrganizationId: partnerApplication.body.id,
      role: 'funded_by',
      description: 'Provided funding for the community water survey.',
    },
  });
  assert.equal(contributionClaim.status, 201);
  const incomingClaims = await api('/initiatives/contributions/incoming', { as: users.partner });
  assert.equal(incomingClaims.status, 200);
  assert.ok(incomingClaims.body.some(row => row.id === contributionClaim.body.id));
  const partnerNotifications = await prisma.notification.findMany({
    where: { userId: users.partner.id, type: 'initiative_contribution_claim' },
    orderBy: { createdAt: 'desc' },
    take: 10,
    select: { data: true, message: true },
  });
  assert.ok(partnerNotifications.some(row =>
    row.data && row.data.contributionId === contributionClaim.body.id
  ), 'partner manager receives a durable notification for the incoming claim');
  const outsiderIncoming = await api('/initiatives/contributions/incoming', { as: users.outsider });
  assert.equal(outsiderIncoming.status, 200);
  assert.equal(outsiderIncoming.body.length, 0);
  const unrelatedCannotConfirm = await api(`/initiatives/${initiative.body.id}/contributions/${contributionClaim.body.id}/response`, {
    method: 'PATCH', as: users.outsider, body: { status: 'confirmed', note: 'Not authorised.' },
  });
  assert.equal(unrelatedCannotConfirm.status, 403);
  const partnerConfirmed = await api(`/initiatives/${initiative.body.id}/contributions/${contributionClaim.body.id}/response`, {
    method: 'PATCH', as: users.partner, body: { status: 'confirmed', note: 'Funding contribution verified.' },
  });
  assert.equal(partnerConfirmed.status, 200);
  assert.equal(partnerConfirmed.body.status, 'confirmed');
  const ownerNotifications = await prisma.notification.findMany({
    where: { userId: users.owner.id, type: 'initiative_contribution_response' },
    orderBy: { createdAt: 'desc' },
    take: 10,
    select: { data: true, message: true },
  });
  assert.ok(ownerNotifications.some(row =>
    row.data && row.data.contributionId === contributionClaim.body.id && row.data.status === 'confirmed'
  ), 'initiative owner manager receives the partner response notification');
  const duplicateResponse = await api(`/initiatives/${initiative.body.id}/contributions/${contributionClaim.body.id}/response`, {
    method: 'PATCH', as: users.partner, body: { status: 'disputed' },
  });
  assert.equal(duplicateResponse.status, 409);
  const refreshedIncoming = await api('/initiatives/contributions/incoming', { as: users.partner });
  assert.equal(refreshedIncoming.status, 200);
  assert.equal(refreshedIncoming.body.some(row => row.id === contributionClaim.body.id), false);

});

test('active organisation owner uniqueness is enforced by PostgreSQL, not only a preflight query', { skip: SKIP }, async () => {
  const duplicates = await prisma.$queryRawUnsafe(
    'SELECT count(*)::int AS count FROM "Organization" WHERE "ownerId" = $1 AND "verificationStatus" IN (\'pending\', \'verified\')',
    users.owner.id,
  );
  assert.equal(duplicates[0].count, 1);
  const indexes = await prisma.$queryRawUnsafe(
    "SELECT indexdef FROM pg_indexes WHERE tablename = 'Organization' AND indexname = 'Organization_one_active_per_owner_key'",
  );
  assert.equal(indexes.length, 1);
  assert.match(indexes[0].indexdef, /UNIQUE INDEX/);
  assert.match(indexes[0].indexdef, /pending.*verified/);
});
