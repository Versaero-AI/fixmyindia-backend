// test/pagination.test.js — limit/offset parsing regression tests.
// Guards the list endpoints against Number() coercion bugs: "?limit=abc"
// used to become NaN (query-engine error → 500) and "?limit=1e9" an
// effectively unbounded page; both must now be refused with a validation
// error before any query runs.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { parsePagination, DEFAULT_MAX_LIMIT } = require('../src/lib/pagination');

describe('parsePagination', () => {
  test('uses defaults when limit/offset are omitted', () => {
    const r = parsePagination({}, { defaultLimit: 20 });
    assert.deepEqual(r, { ok: true, limit: 20, offset: 0 });
  });

  test('accepts valid integer values', () => {
    const r = parsePagination({ limit: '10', offset: '20' });
    assert.deepEqual(r, { ok: true, limit: 10, offset: 20 });
  });

  test('trims surrounding whitespace', () => {
    const r = parsePagination({ limit: ' 25 ', offset: '\t5' });
    assert.deepEqual(r, { ok: true, limit: 25, offset: 5 });
  });

  test('rejects a non-numeric limit (the old NaN path)', () => {
    const r = parsePagination({ limit: 'abc' });
    assert.equal(r.ok, false);
    assert.match(r.error, /limit/);
  });

  test('rejects a negative limit and a negative offset', () => {
    assert.equal(parsePagination({ limit: '-5' }).ok, false);
    assert.equal(parsePagination({ offset: '-1' }).ok, false);
  });

  test('rejects fractional values', () => {
    assert.equal(parsePagination({ limit: '1.5' }).ok, false);
    assert.equal(parsePagination({ offset: '2.0' }).ok, false);
  });

  test('rejects an empty string value (?limit=)', () => {
    assert.equal(parsePagination({ limit: '' }).ok, false);
    assert.equal(parsePagination({ offset: '' }).ok, false);
  });

  test('rejects repeated parameters (array values)', () => {
    assert.equal(parsePagination({ limit: ['10', '20'] }).ok, false);
    assert.equal(parsePagination({ offset: ['0', '5'] }).ok, false);
  });

  test('rejects values beyond the safe-integer range', () => {
    assert.equal(parsePagination({ limit: '9007199254740993' }).ok, false);
  });

  test('caps limit at DEFAULT_MAX_LIMIT', () => {
    const r = parsePagination({ limit: String(DEFAULT_MAX_LIMIT + 1) });
    assert.equal(r.ok, false);
    assert.ok(r.error.includes(String(DEFAULT_MAX_LIMIT)), `error should mention the cap: ${r.error}`);
    assert.equal(parsePagination({ limit: String(DEFAULT_MAX_LIMIT) }).ok, true);
  });

  test('honours a custom maxLimit', () => {
    const r = parsePagination({ limit: '60' }, { maxLimit: 50 });
    assert.equal(r.ok, false);
    assert.match(r.error, /at most 50/);
  });

  test('accepts limit=0 and offset=0 (explicit zeros are valid)', () => {
    const r = parsePagination({ limit: '0', offset: '0' });
    assert.deepEqual(r, { ok: true, limit: 0, offset: 0 });
  });

  test('exposes a sane DEFAULT_MAX_LIMIT', () => {
    assert.ok(Number.isInteger(DEFAULT_MAX_LIMIT) && DEFAULT_MAX_LIMIT > 0);
  });
});
