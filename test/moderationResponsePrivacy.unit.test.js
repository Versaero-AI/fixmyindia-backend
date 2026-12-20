const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('moderator ban response selects only the account fields needed to confirm the action', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '../src/modules/moderation/moderation.routes.js'),
    'utf8'
  );
  const match = source.match(/targetUpdated = await tx\.user\.update\(([\s\S]*?)\n        \}\);/);
  assert.ok(match, 'ban action must update the target user');
  const update = match[1];
  assert.match(update, /select:\s*\{/);
  for (const field of ['id', 'username', 'displayName', 'role', 'status', 'createdAt']) {
    assert.match(update, new RegExp(`\\b${field}: true`), `${field} should be selected`);
  }
  for (const field of ['phone', 'email', 'govtState', 'govtDistrict', 'deletedAt', 'disabledAt']) {
    assert.doesNotMatch(update, new RegExp(`\\b${field}: true`), `${field} must not be selected`);
  }
});
