const test = require('node:test');
const assert = require('node:assert/strict');
const { matchesIfPresent, intInRange, LIMITS } = require('../src/lib/validators');

test('chat attachment metadata accepts absent and valid MIME types', () => {
  assert.equal(matchesIfPresent(undefined, LIMITS.mediaMimeType, 'mediaMimeType'), null);
  assert.equal(matchesIfPresent('image/png', LIMITS.mediaMimeType, 'mediaMimeType'), null);
  assert.equal(matchesIfPresent('application/pdf', LIMITS.mediaMimeType, 'mediaMimeType'), null);
  assert.match(matchesIfPresent('not-a-mime', LIMITS.mediaMimeType, 'mediaMimeType'), /invalid format/);
  assert.match(matchesIfPresent({ mime: 'image/png' }, LIMITS.mediaMimeType, 'mediaMimeType'), /invalid format/);
});

test('chat attachment metadata enforces a non-negative 10 MB integer size', () => {
  assert.equal(intInRange(undefined, { min: 0, max: LIMITS.mediaSizeMax, name: 'mediaSizeBytes' }), null);
  assert.equal(intInRange(0, { min: 0, max: LIMITS.mediaSizeMax, name: 'mediaSizeBytes' }), null);
  assert.equal(intInRange(LIMITS.mediaSizeMax, { min: 0, max: LIMITS.mediaSizeMax, name: 'mediaSizeBytes' }), null);
  assert.match(intInRange(-1, { min: 0, max: LIMITS.mediaSizeMax, name: 'mediaSizeBytes' }), /between/);
  assert.match(intInRange(LIMITS.mediaSizeMax + 1, { min: 0, max: LIMITS.mediaSizeMax, name: 'mediaSizeBytes' }), /between/);
  assert.match(intInRange(1.5, { min: 0, max: LIMITS.mediaSizeMax, name: 'mediaSizeBytes' }), /between/);
});
