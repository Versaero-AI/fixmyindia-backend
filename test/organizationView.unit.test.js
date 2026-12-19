const test = require('node:test');
const assert = require('node:assert/strict');
const { safeOrganizationView } = require('../src/lib/organizationView');

test('safeOrganizationView excludes staff-only verification fields', () => {
  const organization = {
    id: 'org-1', name: 'Community Group', slug: 'community-group',
    description: 'A community organisation', registrationNumber: 'REG-123',
    contactEmail: 'contact@example.org', contactPhone: '+911234567890',
    verificationStatus: 'pending', ownerId: 'owner-1',
    verificationNote: 'Internal review concern', verifiedById: 'reviewer-1',
    verifiedAt: new Date(), members: [{ role: 'owner' }], _count: { initiatives: 2 }
  };
  const view = safeOrganizationView(organization);
  assert.equal(view.id, 'org-1');
  assert.equal(view.registrationNumber, 'REG-123');
  assert.deepEqual(view.members, [{ role: 'owner' }]);
  assert.deepEqual(view._count, { initiatives: 2 });
  assert.equal(Object.hasOwn(view, 'verificationNote'), false);
  assert.equal(Object.hasOwn(view, 'verifiedById'), false);
  assert.equal(Object.hasOwn(view, 'verifiedAt'), false);
});

test('safeOrganizationView handles null and leaves its input unchanged', () => {
  assert.equal(safeOrganizationView(null), null);
  const organization = { id: 'org-1', verificationNote: 'private' };
  assert.deepEqual(safeOrganizationView(organization), { id: 'org-1' });
  assert.equal(organization.verificationNote, 'private');
});
