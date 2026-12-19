'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { emptyCursor, encodeCursor, decodeCursor, advance, afterPosition } = require('../src/lib/syncCursor');

const NOW = Date.parse('2026-12-19T12:00:00.000Z');

test('sync cursor round-trips independent resource positions', () => {
  const cursor = emptyCursor(NOW);
  cursor.posts = { at: '2026-12-19T11:59:00.000Z', id: 'post-1' };
  const decoded = decodeCursor(encodeCursor(cursor), NOW);
  assert.deepEqual(decoded, cursor);
});

test('sync cursor rejects malformed, unsupported and future positions', () => {
  assert.throws(() => decodeCursor('not-base64-json', NOW), /valid versioned/);
  assert.throws(() => decodeCursor(Buffer.from(JSON.stringify({ v: 2 })).toString('base64url'), NOW), /unsupported/);
  const future = emptyCursor(NOW);
  future.posts.at = new Date(NOW + 120000).toISOString();
  assert.throws(() => decodeCursor(encodeCursor(future), NOW), /invalid resource position/);
});

test('sync cursor advances only through returned rows and reports another page', () => {
  const cursor = emptyCursor(NOW);
  const rows = [
    { id: 'a', updatedAt: new Date(NOW - 1000) },
    { id: 'b', updatedAt: new Date(NOW) },
    { id: 'c', updatedAt: new Date(NOW + 1000) },
  ];
  const result = advance(cursor, 'posts', rows, 2, 'updatedAt');
  assert.equal(result.items.length, 2);
  assert.equal(result.hasMore, true);
  assert.equal(result.cursor.posts.id, 'b');
});

test('sync resource query uses stable timestamp and id ordering', () => {
  const clauses = afterPosition({ at: '2026-12-19T11:00:00.000Z', id: 'n-1' }, 'createdAt');
  assert.equal(clauses.length, 2);
  assert.ok(clauses[0].createdAt.gt instanceof Date);
  assert.equal(clauses[1].id.gt, 'n-1');
});
