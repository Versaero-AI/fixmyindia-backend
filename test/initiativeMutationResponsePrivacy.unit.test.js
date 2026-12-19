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
