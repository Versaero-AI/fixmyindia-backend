'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isValidCommentRequestId, commentRequestHash } = require('../src/lib/commentIdempotency');

const validId = '550e8400-e29b-41d4-a716-446655440000';

test('comment request IDs accept UUID v4 and reject malformed values', () => {
  assert.equal(isValidCommentRequestId(validId), true);
  assert.equal(isValidCommentRequestId('550e8400-e29b-11d4-a716-446655440000'), false);
  assert.equal(isValidCommentRequestId('../bad'), false);
  assert.equal(isValidCommentRequestId(null), false);
});

test('comment request hash is stable and binds the post and exact text', () => {
  const payload = { postId: 'post-1', text: 'Please repair this road.' };
  const hash = commentRequestHash(payload);
  assert.equal(commentRequestHash({ ...payload }), hash);
  assert.notEqual(commentRequestHash({ ...payload, postId: 'post-2' }), hash);
  assert.notEqual(commentRequestHash({ ...payload, text: 'Different comment.' }), hash);
  assert.equal(commentRequestHash({ ...payload, parentId: null, attachments: [] }), hash, 'plain comment hashes remain compatible with older app versions');
});

test('comment request hash binds replies and ordered media attachments', () => {
  const payload = { postId: 'post-1', text: 'See this damage', parentId: 'comment-1', attachments: ['/files/a.jpg', '/files/b.gif'] };
  const hash = commentRequestHash(payload);
  assert.equal(commentRequestHash({ ...payload }), hash);
  assert.notEqual(commentRequestHash({ ...payload, attachments: ['/files/a.jpg'] }), hash);
  assert.notEqual(commentRequestHash({ ...payload, attachments: ['/files/b.gif', '/files/a.jpg'] }), hash);
  assert.notEqual(commentRequestHash({ ...payload, parentId: null }), hash);
});

test('comment route reconciles existing keys before notification and handles unique races', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/modules/comments/comment.routes.js'), 'utf8');
  assert.match(source, /where: \{ userId_clientRequestId: \{ userId, clientRequestId \} \}/);
  assert.match(source, /existing\.clientRequestHash !== requestHash/);
  assert.match(source, /winner\.clientRequestHash !== requestHash/);
  assert.match(source, /clientRequestId: clientRequestId \|\| null/);
  assert.match(source, /public upload owned by you/);
  assert.match(source, /attachments: media\(comment\.attachments\)/);
  assert.ok(source.indexOf('if (existing)') < source.indexOf('await createAndPushNotifications')); 
});

test('comment submission status lookup is authenticated and owner-scoped', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/modules/comments/comment.routes.js'), 'utf8');
  assert.match(source, /router\.get\('\/submissions\/:clientRequestId', authRequired/);
  assert.match(source, /userId: req\.user\.id,[\s\S]*clientRequestId,/);
  assert.match(source, /committed: Boolean\(comment\)/);
});

test('comment schema and migration enforce per-user request uniqueness', () => {
  const schema = fs.readFileSync(path.join(__dirname, '../prisma/schema.prisma'), 'utf8');
  const migration = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261220130000_add_comment_idempotency/migration.sql'), 'utf8');
  assert.match(schema, /clientRequestId\s+String\?/);
  assert.match(schema, /@@unique\(\[userId, clientRequestId\]\)/);
  assert.match(schema, /model CommentAttachment/);
  assert.match(schema, /commentAttachments\s+CommentAttachment\[\]/);
  assert.match(migration, /CREATE UNIQUE INDEX "Comment_userId_clientRequestId_key"/);
});
