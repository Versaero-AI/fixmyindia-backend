'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { APPEAL_STATUSES, canRequestKycAppeal, resolveKycAppeal } = require('../src/lib/kycAppealLifecycle');

test('KYC appeals can only be opened for rejected KYC without another pending appeal', () => {
  assert.deepEqual(APPEAL_STATUSES, ['pending', 'approved', 'rejected']);
  assert.equal(canRequestKycAppeal('rejected', false), true);
  assert.equal(canRequestKycAppeal('verified', false), false);
  assert.equal(canRequestKycAppeal('pending', false), false);
  assert.equal(canRequestKycAppeal('rejected', true), false);
});

test('approval restores verified access and clears rejection state', () => {
  const now = new Date('2026-12-19T10:00:00.000Z');
  assert.deepEqual(resolveKycAppeal('approve', now), {
    appealStatus: 'approved',
    kycStatus: 'verified',
    verifiedAt: now,
    rejectionReason: null,
  });
});

test('rejection keeps KYC rejected and records a stable reason', () => {
  assert.deepEqual(resolveKycAppeal('reject'), {
    appealStatus: 'rejected',
    kycStatus: 'rejected',
    verifiedAt: null,
    rejectionReason: 'manual_review_rejected',
  });
});

test('unknown decisions are rejected', () => {
  assert.equal(resolveKycAppeal('pending'), null);
  assert.equal(resolveKycAppeal('verified'), null);
  assert.equal(resolveKycAppeal(null), null);
});
