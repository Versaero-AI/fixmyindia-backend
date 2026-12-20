const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../src/modules/moderation/moderation.routes.js'), 'utf8');
test('report creation and idempotent retry return only reporter-facing fields', () => {
  const createStart = source.indexOf('const report = await prisma.report.create');
  const createEnd = source.indexOf('res.json(report);', createStart);
  const retryStart = source.indexOf('const existing = await prisma.report.findFirst');
  const retryEnd = source.indexOf('if (existing)', retryStart);
  assert.notEqual(createStart, -1); assert.notEqual(createEnd, -1);
  assert.notEqual(retryStart, -1); assert.notEqual(retryEnd, -1);
  for (const block of [source.slice(createStart, createEnd), source.slice(retryStart, retryEnd)]) {
    assert.match(block, /select:\s*\{/);
    for (const field of ['id', 'targetType', 'targetId', 'reasonCode', 'reasonText', 'status', 'createdAt']) assert.match(block, new RegExp(`${field}: true`));
    assert.doesNotMatch(block, /reporterId: true|handledById: true|handledAt: true|actionTaken: true/);
  }
});
