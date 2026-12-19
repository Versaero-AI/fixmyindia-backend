const test = require('node:test');
const assert = require('node:assert/strict');
const { safeUserView } = require('../src/lib/userView');

test('safeUserView preserves documented account fields and allowlisted nested views', () => {
  const user = {
    id: 'u1', phone: '+911234567890', username: 'citizen', displayName: 'Citizen',
    role: 'user', status: 'active', profileVisibility: 'public', defaultAnonymous: false,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-02T00:00:00Z'),
    govtState: 'Odisha', govtDistrict: 'Nayagarh', deletedAt: new Date(), disabledAt: new Date(),
    passwordHash: 'never-return', providerSecret: 'never-return',
    kyc: { id: 'k1', status: 'verified' }, _count: { posts: 2 }
  };
  assert.deepEqual(safeUserView(user), {
    id: 'u1', phone: '+911234567890', username: 'citizen', displayName: 'Citizen',
    role: 'user', status: 'active', profileVisibility: 'public', defaultAnonymous: false,
    createdAt: user.createdAt, updatedAt: user.updatedAt,
    kyc: { id: 'k1', status: 'verified' }, _count: { posts: 2 }
  });
});

test('safeUserView handles null and does not mutate its input', () => {
  assert.equal(safeUserView(null), null);
  const user = { id: 'u1', phone: '123', govtState: 'Odisha' };
  assert.deepEqual(safeUserView(user), { id: 'u1', phone: '123' });
  assert.equal(user.govtState, 'Odisha');
});
