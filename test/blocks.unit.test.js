'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { hasBlockBetween, filterBlockedRecipients, filterMutedRecipients } = require('../src/lib/blocks');

test('hasBlockBetween is symmetric and avoids a query for missing/self pairs', async () => {
  let args;
  const client = { block: { findFirst: async (value) => { args = value; return { id: 'block-1' }; } } };
  assert.equal(await hasBlockBetween(client, 'a', 'b'), true);
  assert.deepEqual(args.where.OR, [
    { blockerId: 'a', blockedId: 'b' },
    { blockerId: 'b', blockedId: 'a' },
  ]);
  assert.equal(await hasBlockBetween(client, 'a', 'a'), false);
  assert.equal(await hasBlockBetween(client, null, 'b'), false);
});

test('filterBlockedRecipients removes actor, duplicates and either-direction blocks', async () => {
  let args;
  const client = { block: { findMany: async (value) => {
    args = value;
    return [
      { blockerId: 'actor', blockedId: 'blocked-by-actor' },
      { blockerId: 'blocked-me', blockedId: 'actor' },
    ];
  } } };
  const result = await filterBlockedRecipients(client, 'actor', [
    'actor', 'keep', 'blocked-by-actor', 'blocked-me', 'keep',
  ]);
  assert.deepEqual(result, ['keep']);
  assert.deepEqual(args.where.OR, [
    { blockerId: 'actor', blockedId: { in: ['keep', 'blocked-by-actor', 'blocked-me'] } },
    { blockerId: { in: ['keep', 'blocked-by-actor', 'blocked-me'] }, blockedId: 'actor' },
  ]);
});

test('filterBlockedRecipients handles anonymous actor and empty recipients without querying', async () => {
  const client = { block: { findMany: async () => { throw new Error('must not query'); } } };
  assert.deepEqual(await filterBlockedRecipients(client, null, ['a', 'a', '', 'b']), ['a', 'b']);
  assert.deepEqual(await filterBlockedRecipients(client, 'actor', []), []);
});

test('filterMutedRecipients removes indefinite and active timed mutes only', async () => {
  const now = new Date('2026-12-19T12:00:00.000Z');
  let args;
  const client = { conversationMute: { findMany: async (value) => {
    args = value;
    return [{ userId: 'forever' }, { userId: 'until-later' }];
  } } };
  const result = await filterMutedRecipients(client, 'conversation-1', [
    'forever', 'until-later', 'expired', 'keep', 'keep',
  ], now);
  assert.deepEqual(result, ['expired', 'keep']);
  assert.equal(args.where.conversationId, 'conversation-1');
  assert.deepEqual(args.where.userId.in, ['forever', 'until-later', 'expired', 'keep']);
  assert.equal(args.where.OR[0].mutedUntil, null);
  assert.deepEqual(args.where.OR[1].mutedUntil, { gt: now });
});

test('filterMutedRecipients is a no-op without a conversation or recipients', async () => {
  const client = { conversationMute: { findMany: async () => { throw new Error('must not query'); } } };
  assert.deepEqual(await filterMutedRecipients(client, null, ['a', 'a', 'b']), ['a', 'b']);
  assert.deepEqual(await filterMutedRecipients(client, 'c', []), []);
});
