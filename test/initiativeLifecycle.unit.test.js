const test = require('node:test');
const assert = require('node:assert/strict');
const { TRANSITIONS, canTransitionInitiativeStatus } = require('../src/lib/initiativeLifecycle');

test('draft initiatives can be published or cancelled only', () => {
  assert.equal(canTransitionInitiativeStatus('draft', 'published'), true);
  assert.equal(canTransitionInitiativeStatus('draft', 'cancelled'), true);
  assert.equal(canTransitionInitiativeStatus('draft', 'completed'), false);
});

test('published initiatives can pause, complete or cancel', () => {
  for (const next of ['paused', 'completed', 'cancelled']) assert.equal(canTransitionInitiativeStatus('published', next), true);
  assert.equal(canTransitionInitiativeStatus('published', 'draft'), false);
});

test('paused initiatives can resume, complete or cancel', () => {
  for (const next of ['published', 'completed', 'cancelled']) assert.equal(canTransitionInitiativeStatus('paused', next), true);
  assert.equal(canTransitionInitiativeStatus('paused', 'draft'), false);
});

test('completed and cancelled initiatives are terminal', () => {
  for (const status of ['completed', 'cancelled']) {
    for (const next of Object.keys(TRANSITIONS)) assert.equal(canTransitionInitiativeStatus(status, next), false);
  }
});

test('unknown states and invalid transitions are rejected', () => {
  assert.equal(canTransitionInitiativeStatus('unknown', 'published'), false);
  assert.equal(canTransitionInitiativeStatus('draft', 'unknown'), false);
  assert.equal(canTransitionInitiativeStatus(null, 'published'), false);
});
