const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(
  path.join(__dirname, '../src/modules/admin/admin.routes.js'),
  'utf8'
);

test('admin organisation verification response uses a minimal projection', () => {
  const marker = "data: { verificationStatus: status, verificationNote:";
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, 'verification update should exist');
  const end = source.indexOf('\n      });', start);
  assert.notEqual(end, -1, 'verification update should close');
  const update = source.slice(start, end);
  assert.match(update, /select:\s*\{/);
  for (const field of ['id', 'name', 'slug', 'verificationStatus', 'ownerId']) {
    assert.match(update, new RegExp(`\\b${field}: true`), `${field} should be selected`);
  }
  for (const field of ['verificationNote', 'verifiedById', 'verifiedAt', 'registrationNumber', 'contactPhone']) {
    assert.doesNotMatch(update, new RegExp(`\\b${field}: true`), `${field} must not be selected`);
  }
});
