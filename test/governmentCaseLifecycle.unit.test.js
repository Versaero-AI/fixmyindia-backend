const test = require('node:test');
const assert = require('node:assert/strict');
const { canCreateGovernmentCaseEvent, canIndependentlyVerifyResolution, DAY_MS } = require('../src/lib/governmentCaseLifecycle');
const ev = (eventType, createdAt = new Date(0), actorId = 'officer') => ({ eventType, createdAt, actorId });
test('government events require the preceding lifecycle evidence', () => {
  assert.equal(canCreateGovernmentCaseEvent('acknowledged', []), false);
  assert.equal(canCreateGovernmentCaseEvent('assigned', [ev('delivery_recorded')]), false);
  assert.equal(canCreateGovernmentCaseEvent('assigned', [ev('acknowledged')]), true);
  assert.equal(canCreateGovernmentCaseEvent('action_reported', [ev('assigned')]), true);
  assert.equal(canCreateGovernmentCaseEvent('resolution_reported', [ev('action_reported')]), true);
  assert.equal(canCreateGovernmentCaseEvent('delivery_recorded', [ev('delivery_recorded')]), false);
});
test('no-response requires evidence-backed delivery, seven elapsed days and no acknowledgement', () => {
  const now = new Date(10 * DAY_MS);
  assert.equal(canCreateGovernmentCaseEvent('no_response_recorded', [], now), false);
  assert.equal(canCreateGovernmentCaseEvent('no_response_recorded', [ev('delivery_recorded', new Date(4 * DAY_MS))], now), false);
  assert.equal(canCreateGovernmentCaseEvent('no_response_recorded', [ev('delivery_recorded', new Date(2 * DAY_MS))], now), true);
  assert.equal(canCreateGovernmentCaseEvent('no_response_recorded', [ev('delivery_recorded', new Date(0)), ev('acknowledged')], now), false);
  assert.equal(canCreateGovernmentCaseEvent('no_response_recorded', [ev('delivery_recorded', new Date(0)), ev('no_response_recorded')], now), false);
});
test('resolution verification is independent and cannot be repeated', () => {
  const report = ev('resolution_reported', new Date(), 'officer');
  assert.equal(canIndependentlyVerifyResolution(report, 'moderator', false), true);
  assert.equal(canIndependentlyVerifyResolution(report, 'officer', false), false);
  assert.equal(canIndependentlyVerifyResolution(report, 'moderator', true), false);
  assert.equal(canIndependentlyVerifyResolution(ev('action_reported'), 'moderator', false), false);
});
test('acknowledgement is single-use and mutually exclusive with no-response', () => {
  const delivery = ev('delivery_recorded', new Date(0));
  assert.equal(canCreateGovernmentCaseEvent('acknowledged', [delivery]), true);
  assert.equal(canCreateGovernmentCaseEvent('acknowledged', [delivery, ev('acknowledged')]), false);
  assert.equal(canCreateGovernmentCaseEvent('acknowledged', [delivery, ev('no_response_recorded')]), false);
});
