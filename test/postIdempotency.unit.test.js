'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isValidClientRequestId, postRequestHash } = require('../src/lib/postIdempotency');

test('accepts UUID v4 request identifiers and rejects malformed identifiers', () => {
  assert.equal(isValidClientRequestId('550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(isValidClientRequestId('550e8400-e29b-11d4-a716-446655440000'), false);
  assert.equal(isValidClientRequestId('../not-a-uuid'), false);
  assert.equal(isValidClientRequestId(null), false);
});

test('same report payload produces a stable request hash', () => {
  const payload = {
    imageUrl: '/files/report.jpg', attachments: ['/files/extra.jpg'],
    description: 'Broken road', category: 'Road', lat: 20.2, lng: 85.8,
    state: 'Odisha', district: 'Nayagarh', pincode: null, isAnonymous: true,
  };
  assert.equal(postRequestHash(payload), postRequestHash({ ...payload }));
});

test('request hash changes when report content or evidence changes', () => {
  const payload = {
    imageUrl: '/files/report.jpg', attachments: [], description: 'Broken road',
    category: 'Road', lat: 20.2, lng: 85.8, state: 'Odisha',
    district: 'Nayagarh', isAnonymous: true,
  };
  const hash = postRequestHash(payload);
  assert.notEqual(hash, postRequestHash({ ...payload, description: 'Different issue' }));
  assert.notEqual(hash, postRequestHash({ ...payload, attachments: ['/files/other.jpg'] }));
  assert.notEqual(hash, postRequestHash({ ...payload, isAnonymous: false }));
});

test('request hash binds every evidence and incident-location provenance field', () => {
  const payload = {
    imageUrl: '/files/report.jpg', attachments: ['/files/extra.jpg'],
    description: 'Broken road', category: 'Road', lat: 20.2, lng: 85.8,
    state: 'Odisha', district: 'Nayagarh', isAnonymous: false,
    evidenceMetadata: [{
      latitude: 20.2, longitude: 85.8,
      gpsAddress: 'Bhubaneswar, Odisha',
      capturedAt: '2026-12-21T10:00:00.000Z',
    }],
    incidentAddress: 'Near the bus stand',
    locationSource: 'map_selected',
  };
  const hash = postRequestHash(payload);
  assert.notEqual(hash, postRequestHash({
    ...payload,
    evidenceMetadata: [{ ...payload.evidenceMetadata[0], latitude: 20.3 }],
  }));
  assert.notEqual(hash, postRequestHash({ ...payload, incidentAddress: 'Different address' }));
  assert.notEqual(hash, postRequestHash({ ...payload, locationSource: 'gps_captured' }));
});

test('attachment ordering is part of the idempotency identity', () => {
  const payload = {
    imageUrl: '/files/primary.jpg',
    attachments: ['/files/second.jpg', '/files/third.jpg'],
    description: 'Broken road', category: 'Road', lat: 20.2, lng: 85.8,
  };
  assert.notEqual(postRequestHash(payload), postRequestHash({
    ...payload,
    attachments: ['/files/third.jpg', '/files/second.jpg'],
  }));
});

test('post creation checks existing idempotency records and handles unique-index races', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/modules/posts/post.routes.js'), 'utf8');
  assert.match(source, /where: \{ userId_clientRequestId: \{ userId, clientRequestId \} \}/);
  assert.match(source, /existing\.clientRequestHash !== clientRequestHash/);
  assert.match(source, /winner\.clientRequestHash !== clientRequestHash/);
  assert.match(source, /router\.get\('\/submissions\/:clientRequestId', authRequired/);
  assert.match(source, /if \(!post\) return res\.json\(\{ found: false \}\)/);
  assert.match(source, /found: true, post: publicPostView\(post\)/);
  assert.match(source, /clientRequestId: clientRequestId \|\| null/);
  assert.ok(
    source.indexOf('if (existing)') < source.indexOf('prisma.voiceSubmission.findFirst'),
    'an already-committed retry must be returned before the voice transcript is considered consumed',
  );
  assert.match(source, /concurrent retry may have committed the same request/);
});

test('post schema and migration enforce per-user request uniqueness', () => {
  const schema = fs.readFileSync(path.join(__dirname, '../prisma/schema.prisma'), 'utf8');
  const migration = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261220110000_add_post_idempotency/migration.sql'), 'utf8');
  assert.match(schema, /clientRequestId\s+String\?/);
  assert.match(schema, /@@unique\(\[userId, clientRequestId\]\)/);
  assert.match(migration, /CREATE UNIQUE INDEX "Post_userId_clientRequestId_key"/);
});
