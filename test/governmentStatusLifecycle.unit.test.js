const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canTransitionGovernmentStatus,
} = require('../src/lib/governmentCaseLifecycle');

const event = eventType => ({ eventType });

test('government summary cannot skip acknowledgement evidence', () => {
  assert.equal(
    canTransitionGovernmentStatus('none', 'acknowledged', []).ok,
    false,
  );
  assert.equal(
    canTransitionGovernmentStatus('none', 'acknowledged', [
      event('delivery_recorded'),
      event('acknowledged'),
    ]).ok,
    true,
  );
});

test('government summary cannot mark work in progress before assignment and action', () => {
  assert.equal(
    canTransitionGovernmentStatus('acknowledged', 'in_progress', [
      event('acknowledged'),
    ]).ok,
    false,
  );
  assert.equal(
    canTransitionGovernmentStatus('acknowledged', 'in_progress', [
      event('assigned'),
      event('action_reported'),
    ]).ok,
    true,
  );
});

test('government summary requires independent verification before resolved', () => {
  assert.equal(
    canTransitionGovernmentStatus('in_progress', 'pending_verification', []).ok,
    false,
  );
  assert.equal(
    canTransitionGovernmentStatus('in_progress', 'pending_verification', [event('resolution_reported')]).ok,
    true,
  );
  assert.equal(
    canTransitionGovernmentStatus('pending_verification', 'resolved', [event('resolution_reported')]).ok,
    false,
  );
  assert.equal(
    canTransitionGovernmentStatus('pending_verification', 'resolved', [
      event('resolution_reported'),
      event('verified_resolved'),
    ]).ok,
    true,
  );
});

test('government rejection requires a reason', () => {
  assert.equal(
    canTransitionGovernmentStatus('none', 'rejected', [], '  ').ok,
    false,
  );
  assert.equal(
    canTransitionGovernmentStatus('none', 'rejected', [], 'Outside jurisdiction').ok,
    true,
  );
});

test('government statuses cannot move backwards or reopen terminal cases', () => {
  assert.equal(
    canTransitionGovernmentStatus('in_progress', 'acknowledged', []).ok,
    false,
  );
  assert.equal(
    canTransitionGovernmentStatus('resolved', 'in_progress', []).ok,
    false,
  );
  assert.equal(
    canTransitionGovernmentStatus('rejected', 'acknowledged', []).ok,
    false,
  );
});

test('government status helper rejects unknown states and accepts no-op detection', () => {
  assert.equal(
    canTransitionGovernmentStatus('unknown', 'resolved', []).ok,
    false,
  );
  assert.deepEqual(
    canTransitionGovernmentStatus('acknowledged', 'acknowledged', []),
    { ok: true, unchanged: true },
  );
});
