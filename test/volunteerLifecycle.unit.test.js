const test = require('node:test');
const assert = require('node:assert/strict');
const { TRANSITIONS, canTransitionVolunteerStatus } = require('../src/lib/volunteerLifecycle');

test('new applications can be approved, rejected or withdrawn', () => {
  for (const next of ['approved', 'rejected', 'withdrawn']) assert.equal(canTransitionVolunteerStatus('applied', next), true);
  assert.equal(canTransitionVolunteerStatus('applied', 'completed'), false);
});
test('approved applications can be completed or withdrawn', () => {
  assert.equal(canTransitionVolunteerStatus('approved', 'completed'), true);
  assert.equal(canTransitionVolunteerStatus('approved', 'withdrawn'), true);
  assert.equal(canTransitionVolunteerStatus('approved', 'rejected'), false);
});
test('rejected, withdrawn and completed are terminal', () => {
  for (const status of ['rejected', 'withdrawn', 'completed']) for (const next of Object.keys(TRANSITIONS)) assert.equal(canTransitionVolunteerStatus(status, next), false);
});
test('unknown states are rejected', () => {
  assert.equal(canTransitionVolunteerStatus('unknown', 'approved'), false);
  assert.equal(canTransitionVolunteerStatus('applied', 'unknown'), false);
});
