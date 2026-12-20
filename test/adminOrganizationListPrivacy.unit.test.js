const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('admin organisation queue selects review fields without verifier identity', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/modules/admin/admin.routes.js'), 'utf8');
  const start = source.indexOf("router.get('/organizations'");
  const end = source.indexOf("router.post('/organizations/:id/verification'", start);
  const block = source.slice(start, end);
  assert.match(block, /select:\s*\{/);
  for (const field of ['id', 'name', 'slug', 'description', 'registrationNumber', 'website', 'contactEmail', 'contactPhone', 'state', 'district', 'focusAreas', 'verificationStatus', 'verificationNote', 'ownerId', 'verifiedAt', 'createdAt', 'updatedAt']) {
    assert.match(block, new RegExp(`${field}: true`));
  }
  assert.match(block, /owner:\s*\{\s*select:\s*\{\s*id: true, username: true, displayName: true\s*\}/);
  assert.doesNotMatch(block, /include:\s*\{|verifiedById: true/);
});
