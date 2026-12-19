'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { routeHandler, mockReq, mockRes, stubModule } = require('./helpers/routeHandler');

const prismaPath = require.resolve('../src/config/prisma');
const authPath = require.resolve('../src/middleware/auth');
const limiterPath = require.resolve('../src/middleware/rateLimit');
const pathsPath = require.resolve('../src/modules/storage/paths');
const transcriptionPath = require.resolve('../src/services/transcription');
const validatorsPath = require.resolve('../src/lib/validators');
const loggerPath = require.resolve('../src/lib/logger');
const routePath = require.resolve('../src/modules/voice/voice.routes');

function loadRouter({ privateDir, upload, voiceRow, transcriptionResult } = {}) {
  const calls = { upload: 0, transcribe: 0, create: 0, confirm: 0 };
  const prisma = {
    upload: { findFirst: async () => { calls.upload += 1; return upload; } },
    voiceSubmission: {
      findUnique: async (args) => args.where && args.where.id ? voiceRow : null,
      create: async ({ data }) => { calls.create += 1; return { id: 'voice-1', ...data, createdAt: new Date(), updatedAt: new Date() }; },
      updateMany: async ({ data }) => { calls.confirm += 1; calls.confirmData = data; return { count: 1 }; },
      findFirst: async () => voiceRow,
    },
  };
  class FakeTranscriptionError extends Error {
    constructor(message, code = 'VOICE_TRANSCRIPTION_NOT_CONFIGURED', statusCode = 503) { super(message); this.code = code; this.statusCode = statusCode; }
  }
  stubModule(prismaPath, prisma);
  stubModule(authPath, { authRequired: (_req, _res, next) => next(), requireKycVerified: (_req, _res, next) => next() });
  stubModule(limiterPath, { postWriteLimiter: (_req, _res, next) => next() });
  stubModule(pathsPath, { PRIVATE_DIR: privateDir, isValidName: (name) => /^[A-Za-z0-9._-]+$/.test(name) });
  stubModule(transcriptionPath, { TranscriptionError: FakeTranscriptionError, transcribe: async () => { calls.transcribe += 1; return transcriptionResult || { text: 'Road pothole near school', detectedLanguage: 'en', provider: 'openai', model: 'gpt-transcribe' }; } });
  stubModule(validatorsPath, { boundedText: (value) => typeof value === 'string' && value.trim().length > 0 ? null : 'transcript is required', LIMITS: { postDescription: 2000 } });
  stubModule(loggerPath, { error: () => {}, warn: () => {} });
  delete require.cache[routePath];
  return { router: require(routePath), calls };
}

test('voice transcription requires explicit consent before any provider call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmi-voice-'));
  try {
    const ctx = loadRouter({ privateDir: dir });
    const handler = routeHandler(ctx.router, 'post', '/transcriptions');
    const res = mockRes();
    await handler(mockReq({ user: { id: 'user-1' }, body: { uploadId: 'upload-1', language: 'hi', consent: false } }), res);
    assert.equal(res.statusCode, 400);
    assert.equal(ctx.calls.upload, 0);
    assert.equal(ctx.calls.transcribe, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('voice transcription reads only the owner private audio upload and creates a confirmation-required transcript', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmi-voice-'));
  try {
    fs.writeFileSync(path.join(dir, 'recording.wav'), Buffer.alloc(64));
    const ctx = loadRouter({
      privateDir: dir,
      upload: { id: 'upload-1', storageName: 'recording.wav', mimeType: 'audio/wav', sizeBytes: 64 },
    });
    const handler = routeHandler(ctx.router, 'post', '/transcriptions');
    const res = mockRes();
    await handler(mockReq({ user: { id: 'user-1' }, body: { uploadId: 'upload-1', language: 'hi', consent: true } }), res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.status, 'needs_confirmation');
    assert.equal(res.body.transcript, 'Road pothole near school');
    assert.equal(ctx.calls.transcribe, 1);
    assert.equal(ctx.calls.create, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('voice transcript confirmation stores the user-reviewed text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmi-voice-'));
  try {
    const ctx = loadRouter({ privateDir: dir, voiceRow: { id: 'voice-1', userId: 'user-1', status: 'confirmed', transcript: 'Edited transcript', createdAt: new Date(), updatedAt: new Date() } });
    const handler = routeHandler(ctx.router, 'post', '/transcriptions/:id/confirm');
    const res = mockRes();
    await handler(mockReq({ params: { id: 'voice-1' }, user: { id: 'user-1' }, body: { transcript: 'Edited transcript' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(ctx.calls.confirm, 1);
    assert.equal(ctx.calls.confirmData.status, 'confirmed');
    assert.equal(ctx.calls.confirmData.transcript, 'Edited transcript');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
