const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(
  path.join(__dirname, '../src/modules/admin/admin.routes.js'),
  'utf8'
);

for (const [name, marker] of [
  ['role change', "data: { role },"],
  ['status change', "data: {\n          status,"]
]) {
  test(`admin ${name} response uses an explicit minimal user projection`, () => {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, `${name} update should exist`);
    const end = source.indexOf('\n      });', start);
    assert.notEqual(end, -1, `${name} update should close`);
    const update = source.slice(start, end);
    assert.match(update, /select:\s*\{/);
    for (const field of ['id', 'username', 'displayName', 'role', 'status']) {
      assert.match(update, new RegExp(`\\b${field}: true`), `${field} should be selected`);
    }
    for (const field of ['phone', 'govtState', 'govtDistrict', 'disabledAt', 'deletedAt', 'kyc']) {
      assert.doesNotMatch(update, new RegExp(`\\b${field}: true`), `${field} must not be selected`);
    }
  });
}
