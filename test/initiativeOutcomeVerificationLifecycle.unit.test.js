const test = require('node:test');
const assert = require('node:assert/strict');
const { canReviewOutcomeVerification, isOutcomeVerified } = require('../src/lib/initiativeOutcomeVerificationLifecycle');

test('pending outcome requests accept independent review decisions', () => {
  for (const status of ['verified', 'rejected', 'needs_more_evidence']) assert.equal(canReviewOutcomeVerification('pending', status), true);
});
test('reviewed outcome requests cannot be changed again', () => {
  for (const current of ['verified', 'rejected', 'needs_more_evidence']) assert.equal(canReviewOutcomeVerification(current, 'verified'), false);
});
test('only the independent verified decision counts as verified', () => {
  assert.equal(isOutcomeVerified('verified'), true);
  for (const status of ['pending', 'rejected', 'needs_more_evidence', 'completed']) assert.equal(isOutcomeVerified(status), false);
});
