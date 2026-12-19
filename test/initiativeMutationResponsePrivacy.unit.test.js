const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/modules/initiatives/initiative.routes.js'), 'utf8');

test('initiative status mutation uses the public initiative allowlist', () => {
  assert.match(source, /return res\.json\(publicInitiativeView\(updated\)\)/);
});

test('volunteer application review and withdrawal return explicit projections', () => {
  const review = source.match(/prisma\.volunteerApplication\.update\(\{ where: \{ id: current\.id \}, data: \{ status: nextStatus[\s\S]*?\}\);/);
  assert.ok(review, 'review update should exist');
  assert.match(review[0], /select:\s*\{\s*id: true, status: true, reviewNote: true, reviewedAt: true, updatedAt: true\s*\}/);
  assert.doesNotMatch(review[0], /reviewedById: true/);

  const withdrawal = source.match(/prisma\.volunteerApplication\.update\(\{ where: \{ id: current\.id \}, data: \{ status: 'withdrawn' \}[\s\S]*?\}\);/);
  assert.ok(withdrawal, 'withdrawal update should exist');
  assert.match(withdrawal[0], /select:\s*\{\s*id: true, status: true, updatedAt: true\s*\}/);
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
