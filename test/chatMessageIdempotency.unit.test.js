'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isValidChatMessageRequestId, chatMessageRequestHash } = require('../src/lib/chatMessageIdempotency');

const validId = '550e8400-e29b-41d4-a716-446655440000';

test('chat message request IDs accept UUID v4 and reject malformed values', () => {
  assert.equal(isValidChatMessageRequestId(validId), true);
  assert.equal(isValidChatMessageRequestId('550e8400-e29b-11d4-a716-446655440000'), false);
  assert.equal(isValidChatMessageRequestId('not-a-uuid'), false);
  assert.equal(isValidChatMessageRequestId(null), false);
});

test('chat request hash binds conversation and encrypted payload metadata', () => {
  const payload = { conversationId: 'c1', type: 'text', ciphertext: 'opaque', mediaUrl: null };
  const hash = chatMessageRequestHash(payload);
  assert.equal(chatMessageRequestHash({ ...payload }), hash);
  assert.notEqual(chatMessageRequestHash({ ...payload, conversationId: 'c2' }), hash);
  assert.notEqual(chatMessageRequestHash({ ...payload, ciphertext: 'different' }), hash);
  assert.notEqual(chatMessageRequestHash({ ...payload, type: 'file' }), hash);
});

test('chat route reconciles retries before commit side effects and handles unique races', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/modules/chat/chat.routes.js'), 'utf8');
  assert.match(source, /where: \{ senderId_clientRequestId: \{ senderId: meId, clientRequestId \} \}/);
  assert.match(source, /existing\.clientRequestHash !== requestHash/);
  assert.match(source, /winner\.clientRequestHash !== requestHash/);
  assert.match(source, /clientRequestId: clientRequestId \|\| null/);
  const sendRoute = source.slice(source.indexOf("router.post('/conversations/:id/messages'"));
  assert.ok(sendRoute.indexOf('if (existing)') < sendRoute.indexOf('notifyRecipients(otherIds, message)'), 'idempotent retries return before notification side effects');
});

test('chat submission status lookup is participant and sender scoped', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/modules/chat/chat.routes.js'), 'utf8');
  assert.match(source, /router\.get\('\/conversations\/:id\/messages\/submissions\/:clientRequestId', authRequired/);
  assert.match(source, /ensureParticipant\(conversationId, meId\)/);
  assert.match(source, /senderId_clientRequestId:[\s\S]*senderId: meId,[\s\S]*clientRequestId,/);
  assert.match(source, /committed, messageId: committed \? message\.id : null/);
});

test('message schema and migration enforce per-sender request uniqueness', () => {
  const schema = fs.readFileSync(path.join(__dirname, '../prisma/schema.prisma'), 'utf8');
  const migration = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261220140000_add_chat_message_idempotency/migration.sql'), 'utf8');
  assert.match(schema, /@@unique\(\[senderId, clientRequestId\]\)/);
  assert.match(migration, /CREATE UNIQUE INDEX "Message_senderId_clientRequestId_key"/);
});
