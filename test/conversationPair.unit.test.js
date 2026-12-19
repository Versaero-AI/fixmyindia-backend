const test = require('node:test');
const assert = require('node:assert/strict');
const { canonicalConversationPair } = require('../src/lib/conversationPair');
const fs = require('node:fs');
const path = require('node:path');

test('canonical pair key is order-independent', () => {
  assert.equal(canonicalConversationPair('user-a', 'user-b'), 'user-a:user-b');
  assert.equal(canonicalConversationPair('user-b', 'user-a'), 'user-a:user-b');
});

test('canonical pair key trims identifiers and rejects invalid/self pairs', () => {
  assert.equal(canonicalConversationPair(' user-a ', 'user-b'), 'user-a:user-b');
  assert.equal(canonicalConversationPair('user-a', 'user-a'), null);
  assert.equal(canonicalConversationPair('', 'user-b'), null);
  assert.equal(canonicalConversationPair(null, 'user-b'), null);
});

test('conversation pair migration backfills one canonical direct thread and preserves group threads', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261219235900_add_conversation_pair_key/migration.sql'), 'utf8');
  assert.match(sql, /COUNT\(DISTINCT \"userId\"\)/);
  assert.match(sql, /ROW_NUMBER\(\) OVER/);
  assert.match(sql, /participant_count = 2/);
  assert.match(sql, /COLLATE \"C\"/);
  assert.match(sql, /pair_rank = 1/);
  assert.match(sql, /CREATE UNIQUE INDEX \"Conversation_pairKey_key\"/);
});
