'use strict';

const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified } = require('../../middleware/auth');
const { postWriteLimiter } = require('../../middleware/rateLimit');
const { PRIVATE_DIR, isValidName } = require('../storage/paths');
const { withTimeout } = require('../../lib/withTimeout');
const transcription = require('../../services/transcription');
const { boundedText, LIMITS } = require('../../lib/validators');
const log = require('../../lib/logger');

const LANGUAGES = new Set(['od', 'hi', 'en']);
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const TRANSCRIPTION_TIMEOUT_MS = Number.parseInt(process.env.VOICE_TRANSCRIPTION_TIMEOUT_MS, 10) || 45000;

function view(row) {
  return {
    id: row.id, uploadId: row.uploadId, requestedLanguage: row.requestedLanguage,
    detectedLanguage: row.detectedLanguage, transcript: row.transcript,
    status: row.status, provider: row.provider, model: row.model,
    confirmedAt: row.confirmedAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

// POST /voice/transcriptions { uploadId, language, consent: true }
// Audio must first be uploaded with visibility=private. Machine output always
// requires human confirmation before it can be attached to a public issue.
router.post('/transcriptions', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const { uploadId, language, consent } = req.body || {};
  if (typeof uploadId !== 'string' || uploadId.length < 1 || uploadId.length > 128) {
    return res.status(400).json({ error: 'uploadId is required' });
  }
  if (!LANGUAGES.has(language)) return res.status(400).json({ error: 'language must be od, hi or en' });
  if (consent !== true) return res.status(400).json({ error: 'Explicit consent is required before sending audio for transcription' });

  try {
    const existing = await prisma.voiceSubmission.findUnique({ where: { uploadId } });
    if (existing) {
      if (existing.userId !== req.user.id) return res.status(404).json({ error: 'Audio upload not found' });
      return res.json(view(existing));
    }
    const upload = await prisma.upload.findFirst({
      where: { id: uploadId, ownerId: req.user.id, visibility: 'private' },
      select: { id: true, storageName: true, mimeType: true, sizeBytes: true },
    });
    if (!upload || !isValidName(upload.storageName) || !String(upload.mimeType).startsWith('audio/')) {
      return res.status(404).json({ error: 'Private audio upload not found' });
    }
    if (upload.sizeBytes > MAX_AUDIO_BYTES) return res.status(413).json({ error: 'Audio file exceeds the 10 MB limit' });
    const filePath = path.join(PRIVATE_DIR, upload.storageName);
    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size > MAX_AUDIO_BYTES) return res.status(404).json({ error: 'Audio file is unavailable' });

    const result = await withTimeout(
      transcription.transcribe({ filePath, language }),
      TRANSCRIPTION_TIMEOUT_MS + 1000,
      'voice transcription',
    );
    const row = await prisma.voiceSubmission.create({
      data: {
        userId: req.user.id, uploadId: upload.id, requestedLanguage: language,
        detectedLanguage: result.detectedLanguage, transcript: result.text,
        status: 'needs_confirmation', provider: result.provider, model: result.model,
      },
    });
    return res.status(201).json(view(row));
  } catch (error) {
    if (error && error.code === 'P2002') {
      const winner = await prisma.voiceSubmission.findUnique({ where: { uploadId } }).catch(() => null);
      if (winner && winner.userId === req.user.id) return res.json(view(winner));
    }
    if (error instanceof transcription.TranscriptionError) {
      if (error.statusCode === 503) return res.status(503).json({ error: error.message, code: error.code });
      log.warn({ mod: 'voice', reqId: req.id, code: error.code }, 'voice transcription provider failed');
      return res.status(error.statusCode || 502).json({ error: error.message, code: error.code });
    }
    if (error && error.code === 'ETIMEDOUT') return res.status(504).json({ error: 'Voice transcription timed out' });
    log.error({ mod: 'voice', reqId: req.id }, 'voice transcription failed', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /voice/transcriptions/:id — owner-only transcript review.
router.get('/transcriptions/:id', authRequired, async (req, res) => {
  try {
    const row = await prisma.voiceSubmission.findFirst({ where: { id: req.params.id, userId: req.user.id } });
    if (!row) return res.status(404).json({ error: 'Voice submission not found' });
    return res.json(view(row));
  } catch (error) {
    log.error({ mod: 'voice', reqId: req.id }, 'voice submission lookup failed', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /voice/transcriptions/:id/confirm { transcript }
router.post('/transcriptions/:id/confirm', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  const textError = boundedText(req.body && req.body.transcript, { min: 1, max: LIMITS.postDescription, name: 'transcript' });
  if (textError) return res.status(400).json({ error: textError });
  try {
    const result = await prisma.voiceSubmission.updateMany({
      where: { id: req.params.id, userId: req.user.id, status: 'needs_confirmation' },
      data: { transcript: req.body.transcript.trim(), status: 'confirmed', confirmedAt: new Date() },
    });
    if (result.count !== 1) {
      const current = await prisma.voiceSubmission.findFirst({ where: { id: req.params.id, userId: req.user.id }, select: { id: true, status: true } });
      if (!current) return res.status(404).json({ error: 'Voice submission not found' });
      return res.status(409).json({ error: 'Voice transcript is no longer awaiting confirmation', status: current.status });
    }
    const row = await prisma.voiceSubmission.findUnique({ where: { id: req.params.id } });
    return res.json(view(row));
  } catch (error) {
    log.error({ mod: 'voice', reqId: req.id }, 'voice transcript confirmation failed', error);
    return res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
