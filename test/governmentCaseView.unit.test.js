const test = require('node:test');
const assert = require('node:assert/strict');
const { publicGovernmentCaseEventView } = require('../src/lib/governmentCaseView');

test('public government timeline retains lifecycle milestones but excludes operational details', () => {
  const event = {
    id: 'event-1', eventType: 'delivery_recorded', createdAt: new Date(0), reviewedAt: null,
    authorityName: 'Officer name', channel: 'private portal', reference: 'CONFIDENTIAL-REF',
    note: 'Private delivery details', actorId: 'gov-user', reviewerId: 'reviewer', uploadId: 'private-upload'
  };
  assert.deepEqual(publicGovernmentCaseEventView(event), {
    id: 'event-1', eventType: 'delivery_recorded', createdAt: event.createdAt, reviewedAt: null
  });
  assert.equal(event.reference, 'CONFIDENTIAL-REF');
});

test('public government event view handles null and sparse records', () => {
  assert.equal(publicGovernmentCaseEventView(null), null);
  assert.deepEqual(publicGovernmentCaseEventView({ id: 'e', note: 'private' }), { id: 'e' });
});
