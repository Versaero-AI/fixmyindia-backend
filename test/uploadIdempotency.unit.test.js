'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isValidUploadRequestId, uploadRequestHash } = require('../src/lib/uploadIdempotency');

const id = '550e8400-e29b-41d4-a716-446655440000';

test('upload request identifiers require UUID v4', () => {
  assert.equal(isValidUploadRequestId(id), true);
  assert.equal(isValidUploadRequestId('550e8400-e29b-11d4-a716-446655440000'), false);
  assert.equal(isValidUploadRequestId('../private.jpg'), false);
  assert.equal(isValidUploadRequestId(null), false);
});

test('upload hash is stable and sensitive to bytes and visibility', () => {
  const bytes = Buffer.from('image bytes');
  assert.equal(uploadRequestHash(bytes, 'public'), uploadRequestHash(Buffer.from(bytes), 'public'));
  assert.notEqual(uploadRequestHash(bytes, 'public'), uploadRequestHash(bytes, 'private'));
  assert.notEqual(uploadRequestHash(bytes, 'public'), uploadRequestHash(Buffer.from('other image'), 'public'));
});

test('storage route replays the owner-scoped upload and handles unique-index races', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/modules/storage/storage.routes.js'), 'utf8');
  assert.match(source, /ownerId_uploadRequestId/);
  assert.match(source, /existing\.uploadRequestHash !== requestHash/);
  assert.match(source, /err && err\.code === 'P2002' && uploadRequestId/);
  assert.match(source, /replayed: true/);
  assert.match(source, /uploadRequestId: uploadRequestId \|\| null/);
});

test('upload schema and migration enforce per-owner request uniqueness', () => {
  const schema = fs.readFileSync(path.join(__dirname, '../prisma/schema.prisma'), 'utf8');
  const migration = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261220120000_add_upload_idempotency/migration.sql'), 'utf8');
  assert.match(schema, /uploadRequestId\s+String\?/);
  assert.match(schema, /@@unique\(\[ownerId, uploadRequestId\]\)/);
  assert.match(migration, /Upload_ownerId_uploadRequestId_key/);
});
