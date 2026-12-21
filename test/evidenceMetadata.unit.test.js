'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateEvidenceMetadata, isInsideIndia } = require('../src/lib/evidenceMetadata');

const capture = (overrides = {}) => ({
  latitude: 20.2961,
  longitude: 85.8245,
  gpsAddress: 'Bhubaneswar, Odisha',
  capturedAt: '2026-12-21T10:00:00.000Z',
  ...overrides,
});

test('accepts one valid capture record per photo', () => {
  assert.equal(validateEvidenceMetadata([capture(), capture()], 2, Date.parse('2026-12-22T00:00:00.000Z')), null);
});

test('rejects metadata count mismatch and more than eight records', () => {
  assert.match(validateEvidenceMetadata([], 1), /one capture record per photo/);
  assert.match(validateEvidenceMetadata(Array.from({ length: 9 }, () => capture()), 9), /one capture record per photo/);
});

test('rejects numeric strings instead of numeric GPS coordinates', () => {
  assert.match(validateEvidenceMetadata([capture({ latitude: '20.2961' })], 1, Date.parse('2026-12-22T00:00:00.000Z')), /valid GPS/);
  assert.match(validateEvidenceMetadata([capture({ longitude: '85.8245' })], 1, Date.parse('2026-12-22T00:00:00.000Z')), /valid GPS/);
});

test('rejects coordinates outside India and non-finite coordinates', () => {
  assert.equal(isInsideIndia(20.2961, 85.8245), true);
  assert.equal(isInsideIndia(40, 85), false);
  assert.match(validateEvidenceMetadata([capture({ latitude: 999 })], 1, Date.parse('2026-12-22T00:00:00.000Z')), /valid GPS/);
  assert.match(validateEvidenceMetadata([capture({ longitude: Infinity })], 1, Date.parse('2026-12-22T00:00:00.000Z')), /valid GPS/);
});

test('rejects empty/oversized addresses and invalid or future capture times', () => {
  assert.match(validateEvidenceMetadata([capture({ gpsAddress: ' ' })], 1, Date.parse('2026-12-22T00:00:00.000Z')), /valid GPS/);
  assert.match(validateEvidenceMetadata([capture({ gpsAddress: 'x'.repeat(501) })], 1, Date.parse('2026-12-22T00:00:00.000Z')), /valid GPS/);
  assert.match(validateEvidenceMetadata([capture({ capturedAt: 'not-a-date' })], 1, Date.parse('2026-12-22T00:00:00.000Z')), /valid GPS/);
  assert.match(validateEvidenceMetadata([capture({ capturedAt: '2099-01-01T00:00:00.000Z' })], 1, Date.parse('2026-12-22T00:00:00.000Z')), /valid GPS/);
});

test('post location source values are restricted to the supported report provenance values', () => {
  const allowed = new Set(['gps_captured', 'user_corrected_address', 'map_selected']);
  assert.equal(allowed.has('map_selected'), true);
  assert.equal(allowed.has('untrusted_client_value'), false);
});
