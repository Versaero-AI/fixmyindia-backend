const test = require('node:test');
const assert = require('node:assert/strict');
const { publicInitiativeView } = require('../src/lib/initiativeView');

test('publicInitiativeView excludes the internal creator identifier and preserves public summaries', () => {
  const source = {
    id: 'initiative-1', organizationId: 'org-1', createdById: 'private-user-1',
    title: 'Clean streets', slug: 'clean-streets', summary: 'A public summary',
    description: 'A public description', state: 'Odisha', district: 'Nayagarh',
    status: 'published', startDate: null, targetDate: null,
    createdAt: new Date(0), updatedAt: new Date(0),
    organization: { id: 'org-1', name: 'Community Group', slug: 'community-group' },
    _count: { issues: 3, privateRelation: 99 },
  };
  const view = publicInitiativeView(source);
  assert.equal(view.id, 'initiative-1');
  assert.equal(view.organization.name, 'Community Group');
  assert.deepEqual(view._count, { issues: 3 });
  assert.equal(Object.hasOwn(view, 'createdById'), false);
  assert.equal(Object.hasOwn(view._count, 'privateRelation'), false);
  assert.equal(source.createdById, 'private-user-1');
});

test('publicInitiativeView handles null and only copies present fields', () => {
  assert.equal(publicInitiativeView(null), null);
  assert.deepEqual(publicInitiativeView({ id: 'i-1', createdById: 'hidden' }), { id: 'i-1' });
});
