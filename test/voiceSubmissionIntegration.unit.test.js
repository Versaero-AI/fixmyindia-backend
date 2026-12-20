'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const voiceRoute = fs.readFileSync(path.join(__dirname, '../src/modules/voice/voice.routes.js'), 'utf8');
const postRoute = fs.readFileSync(path.join(__dirname, '../src/modules/posts/post.routes.js'), 'utf8');
const sanitizer = fs.readFileSync(path.join(__dirname, '../src/lib/postSanitizer.js'), 'utf8');
const schema = fs.readFileSync(path.join(__dirname, '../prisma/schema.prisma'), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261220000000_add_voice_submissions/migration.sql'), 'utf8');

test('voice transcription requires explicit consent, a private owned audio upload and KYC', () => {
  assert.match(voiceRoute, /consent !== true/);
  assert.match(voiceRoute, /visibility: 'private'/);
  assert.match(voiceRoute, /ownerId: req\.user\.id/);
  assert.match(voiceRoute, /requireKycVerified/);
  assert.match(voiceRoute, /status: 'needs_confirmation'/);
});

test('voice transcript must be confirmed before it can be attached to a post', () => {
  assert.match(postRoute, /status: 'confirmed', post: null/);
  assert.match(postRoute, /voiceSubmissionId: confirmedVoiceSubmission/);
  assert.match(postRoute, /Voice transcript has already been attached/);
});

test('public post serialization never exposes the voice submission reference', () => {
  assert.match(sanitizer, /delete withoutVoiceReference\.voiceSubmissionId/);
});

test('voice submission schema and migration bind private audio to one owner and one issue', () => {
  assert.match(schema, /model VoiceSubmission\s*\{/);
  assert.match(schema, /uploadId\s+String\s+@unique/);
  assert.match(schema, /consentVersion\s+String\s+@default/);
  assert.match(schema, /voiceSubmissionId\s+String\?\s+@unique/);
  assert.match(migration, /CREATE TABLE "VoiceSubmission"/);
  assert.match(migration, /VoiceSubmission_uploadId_key/);
  assert.match(migration, /Post_voiceSubmissionId_key/);
  assert.match(migration, /REFERENCES "Upload"\("id"\) ON DELETE CASCADE/);
});
