const test = require('node:test');
const assert = require('node:assert/strict');
const { TRANSITIONS, canTransitionMilestoneStatus } = require('../src/lib/initiativeMilestoneLifecycle');

test('planned milestones can start or be marked completed', () => {
  assert.equal(canTransitionMilestoneStatus('planned', 'in_progress'), true);
  assert.equal(canTransitionMilestoneStatus('planned', 'completed'), true);
});
test('in-progress milestones can be completed but not moved backwards', () => {
  assert.equal(canTransitionMilestoneStatus('in_progress', 'completed'), true);
  assert.equal(canTransitionMilestoneStatus('in_progress', 'planned'), false);
});
test('completed milestones are terminal', () => {
  for (const next of Object.keys(TRANSITIONS)) assert.equal(canTransitionMilestoneStatus('completed', next), false);
});
test('unknown states are rejected', () => {
  assert.equal(canTransitionMilestoneStatus('unknown', 'completed'), false);
  assert.equal(canTransitionMilestoneStatus('planned', 'unknown'), false);
});
