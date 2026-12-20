const test = require('node:test');
const assert = require('node:assert/strict');
const { ROLES, TYPES, RESPONSES, canRespondToContribution } = require('../src/lib/initiativeContributionLifecycle');
test('contribution attribution uses the documented role and contributor types', () => {
  assert.deepEqual(ROLES, ['initiated_by', 'funded_by', 'facilitated_by', 'executed_by', 'supported_by']);
  assert.deepEqual(TYPES, ['organization', 'business', 'government']);
});
test('only a linked contributor organisation can confirm or dispute a pending claim', () => {
  assert.equal(canRespondToContribution('claimed', 'confirmed', true), true);
  assert.equal(canRespondToContribution('claimed', 'disputed', true), true);
  assert.equal(canRespondToContribution('claimed', 'confirmed', false), false);
  assert.equal(canRespondToContribution('confirmed', 'disputed', true), false);
  assert.equal(canRespondToContribution('disputed', 'confirmed', true), false);
  assert.equal(canRespondToContribution('claimed', 'pending', true), false);
});
