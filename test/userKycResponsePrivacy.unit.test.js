const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../src/modules/users/user.routes.js'), 'utf8');
test('GET /users/kyc fetches only fields used by its sanitized response', () => {
  const start = source.indexOf("router.get('/kyc'");
  const end = source.indexOf("//", source.indexOf('res.json({', start));
  const block = source.slice(start, end > start ? end : start + 1800);
  assert.match(block, /select:\s*\{/);
  assert.doesNotMatch(block, /include:\s*\{/);
  for (const field of ['id', 'status', 'docType', 'fullName', 'method', 'provider', 'verifiedAt', 'rejectionReason', 'aadhaarLast4', 'nameOnDoc', 'dob', 'addressSummary', 'maskedDocNumber', 'createdAt']) {
    assert.match(block, new RegExp(`\\b${field}: true`), `${field} must be explicitly selected`);
  }
  for (const field of ['docHash', 'providerVerificationId', 'docMeta', 'reviewedById']) {
    assert.doesNotMatch(block, new RegExp(`\\b${field}: true`), `${field} must not be fetched`);
  }
  assert.match(block, /appeals:\s*\{[\s\S]*?select:\s*\{/);
});
