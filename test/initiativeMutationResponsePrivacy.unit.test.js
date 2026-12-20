const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/modules/initiatives/initiative.routes.js'), 'utf8');

test('initiative status mutation uses the public initiative allowlist', () => {
  assert.match(source, /return res\.json\(publicInitiativeView\(updated\)\)/);
});

test('volunteer application review and withdrawal return explicit projections', () => {
  const reviewStart = source.indexOf("router.patch('/:id/volunteer-applications/:applicationId'");
  const withdrawStart = source.indexOf("router.patch('/:id/volunteer-applications/:applicationId/withdraw'");
  const milestonesStart = source.indexOf("router.get('/:id/milestones'");
  const review = source.slice(reviewStart, withdrawStart);
  const withdrawal = source.slice(withdrawStart, milestonesStart);
  assert.match(review, /select:\s*\{\s*id: true, status: true, reviewNote: true, reviewedAt: true, updatedAt: true\s*\}/);
  assert.doesNotMatch(review, /reviewedById: true/);
  assert.match(withdrawal, /select:\s*\{\s*id: true, status: true, updatedAt: true\s*\}/);
});

test('initiative status transition is atomically guarded by the previously read status', () => {
  const start = source.indexOf("router.patch('/:id/status'");
  const end = source.indexOf("router.post('/:id/issues/:postId'", start);
  const block = source.slice(start, end);
  assert.match(block, /updateMany\(\{\s*where:\s*\{\s*id:\s*current\.id,\s*status:\s*current\.status\s*\}/);
  assert.match(block, /if \(claimed\.count !== 1\) return res\.status\(409\)/);
  assert.match(block, /findUnique\(\{\s*where:\s*\{ id: current\.id \}/);
  assert.doesNotMatch(block, /prisma\.initiative\.update\(/);
});


test('volunteer review and withdrawal atomically guard the prior application status', () => {
  const reviewStart = source.indexOf("router.patch('/:id/volunteer-applications/:applicationId'");
  const withdrawStart = source.indexOf("router.patch('/:id/volunteer-applications/:applicationId/withdraw'");
  const milestonesStart = source.indexOf("router.get('/:id/milestones'");
  const review = source.slice(reviewStart, withdrawStart);
  const withdrawal = source.slice(withdrawStart, milestonesStart);
  assert.match(review, /updateMany\(\{\s*where:\s*\{\s*id: current\.id, status: current\.status\s*\}/);
  assert.match(review, /claimed\.count !== 1/);
  assert.match(withdrawal, /updateMany\(\{\s*where:\s*\{\s*id: current\.id, applicantId: req\.user\.id, status: current\.status\s*\}/);
  assert.match(withdrawal, /claimed\.count !== 1/);
});


test('milestone edits atomically guard the prior status and return a minimal projection', () => {
  const start = source.indexOf("router.patch('/:id/milestones/:milestoneId'");
  const end = source.indexOf("router.post('/:id/milestones/:milestoneId/evidence'", start);
  const block = source.slice(start, end);
  assert.match(block, /updateMany\(\{\s*where:\s*\{\s*id: current\.id, status: current\.status\s*\}/);
  assert.match(block, /claimed\.count !== 1/);
  assert.match(block, /select:\s*\{[^}]*id: true, initiativeId: true, title: true, description: true, status: true, targetDate: true, completedAt: true, createdAt: true, updatedAt: true/s);
  assert.doesNotMatch(block, /prisma\.initiativeMilestone\.update\(/);
});


test('contribution evidence attachment is transactional and cannot race a partner response', () => {
  const start = source.indexOf("router.post('/:id/contributions/:contributionId/evidence'");
  const end = source.indexOf("router.get('/:id/contributions/:contributionId/evidence'", start);
  const block = source.slice(start, end);
  assert.match(block, /prisma\.\$transaction\(async tx =>/);
  assert.match(block, /tx\.initiativeContribution\.updateMany\(/);
  assert.match(block, /status: 'claimed'/);
  assert.match(block, /initiative: \{ is: \{ status: \{ notIn: \['completed', 'cancelled'\] \} \} \}/);
  assert.match(block, /if \(claimed\.count !== 1\) return \{ conflict: true \}/);
  assert.match(block, /tx\.initiativeContributionEvidence\.create\(/);
});

test('private evidence URLs are returned only from authorised evidence and reviewer endpoints', () => {
  const milestoneStart = source.indexOf("router.post('/:id/milestones/:milestoneId/evidence'");
  const verificationStart = source.indexOf("router.post('/:id/milestones/:milestoneId/verification'");
  const queueStart = source.indexOf("router.get('/verification/queue'");
  const contributionStart = source.indexOf("router.post('/:id/contributions/:contributionId/evidence'");
  const contributionListStart = source.indexOf("router.get('/:id/contributions/:contributionId/evidence'");
  const responseStart = source.indexOf("router.patch('/:id/contributions/:contributionId/response'");
  const milestoneEvidence = source.slice(milestoneStart, verificationStart);
  const queue = source.slice(queueStart, contributionStart);
  const contributionEvidence = source.slice(contributionStart, responseStart);
  assert.match(milestoneEvidence, /storageName: true/);
  assert.match(milestoneEvidence, /rows\.map\(privateEvidenceView\)/);
  assert.match(queue, /storageName: true/);
  assert.match(queue, /evidence\.map\(privateEvidenceView\)/);
  assert.match(contributionEvidence, /storageName: true/);
  assert.match(contributionEvidence, /rows\.map\(privateEvidenceView\)/);
  assert.match(source, /path: '\/files\/' \+ upload\.storageName/);
});

test('milestone evidence is transactionally locked after independent verification begins', () => {
  const start = source.indexOf("router.post('/:id/milestones/:milestoneId/evidence'");
  const end = source.indexOf("router.get('/:id/milestones/:milestoneId/evidence'", start);
  const block = source.slice(start, end);
  assert.match(block, /prisma\.\$transaction\(async tx =>/);
  assert.match(block, /tx\.initiativeMilestone\.updateMany\(/);
  assert.match(block, /outcomeVerifications: \{ none: \{ status: \{ in: \['pending', 'verified'\] \} \} \}/);
  assert.match(block, /initiative: \{ is: \{ status: \{ notIn: \['completed', 'cancelled'\] \} \} \}/);
  assert.match(block, /tx\.initiativeMilestoneEvidence\.create\(/);
  assert.match(block, /if \(result\.conflict\) return res\.status\(409\)/);
});

test('initiative creation uses the same public response allowlist as discovery', () => {
  const start = source.indexOf("router.post('/', authRequired");
  const end = source.indexOf("router.get('/', async", start);
  assert.match(source.slice(start, end), /publicInitiativeView\(row\)/);
});

test('outcome verification request serializes with evidence attachment on the milestone row', () => {
  const start = source.indexOf("router.post('/:id/milestones/:milestoneId/verification'");
  const end = source.indexOf("router.get('/:id/milestones/:milestoneId/verification'", start);
  const block = source.slice(start, end);
  assert.match(block, /prisma\.\$transaction\(async tx =>/);
  assert.match(block, /tx\.initiativeMilestone\.updateMany\(/);
  assert.match(block, /status: 'completed'/);
  assert.match(block, /tx\.initiativeMilestoneEvidence\.count\(/);
  assert.match(block, /tx\.initiativeOutcomeVerification\.create\(/);
});

test('contribution creation rechecks initiative lifecycle inside the write transaction', () => {
  const start = source.indexOf("router.post('/:id/contributions'");
  const end = source.indexOf("router.post('/:id/contributions/:contributionId/evidence'", start);
  const block = source.slice(start, end);
  assert.match(block, /prisma\.\$transaction\(async tx =>/);
  assert.match(block, /tx\.initiative\.updateMany\(/);
  assert.match(block, /status: \{ in: \['draft', 'published', 'paused'\] \}/);
  assert.match(block, /tx\.initiativeContribution\.create\(/);
  assert.match(block, /if \(!result\) return res\.status\(409\)/);
});

test('issue linking and unlinking are serialized against initiative completion', () => {
  const start = source.indexOf("router.post('/:id/issues/:postId'");
  const end = source.indexOf("module.exports = router", start);
  const block = source.slice(start, end);
  assert.equal((block.match(/prisma\.\$transaction\(async tx =>/g) || []).length, 2);
  assert.equal((block.match(/tx\.initiative\.updateMany\(/g) || []).length, 2);
  assert.match(block, /tx\.initiativeIssue\.create\(/);
  assert.match(block, /tx\.initiativeIssue\.deleteMany\(/);
  assert.match(block, /Completed or cancelled initiatives are read-only/);
});
