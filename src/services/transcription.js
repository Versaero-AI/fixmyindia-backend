'use strict';

const fs = require('node:fs');
const axios = require('axios');
const FormData = require('form-data');

class TranscriptionError extends Error {
  constructor(message, code = 'TRANSCRIPTION_FAILED', statusCode = 502) {
    super(message);
    this.name = 'TranscriptionError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function createTranscriptionService({
  apiKey = process.env.OPENAI_API_KEY,
  model = process.env.VOICE_TRANSCRIPTION_MODEL || 'gpt-transcribe',
  endpoint = 'https://api.openai.com/v1/audio/transcriptions',
  timeoutMs = Number.parseInt(process.env.VOICE_TRANSCRIPTION_TIMEOUT_MS, 10) || 45000,
  axiosClient = axios,
  FormDataCtor = FormData,
  fsModule = fs,
} = {}) {
  async function transcribe({ filePath, language }) {
    if (!apiKey) {
      throw new TranscriptionError('Voice transcription is not configured on this server', 'VOICE_TRANSCRIPTION_NOT_CONFIGURED', 503);
    }
    const form = new FormDataCtor();
    form.append('file', fsModule.createReadStream(filePath));
    form.append('model', model);
    // gpt-transcribe accepts the documented ISO language hints. Odia is left
    // to provider language detection until its exact supported code is verified.
    if (language === 'hi' || language === 'en') form.append('languages[]', language);

    let response;
    try {
      response = await axiosClient.post(endpoint, form, {
        headers: { ...form.getHeaders(), Authorization: `Bearer ${apiKey}` },
        timeout: timeoutMs,
        maxBodyLength: 10 * 1024 * 1024,
        maxContentLength: 1024 * 1024,
      });
    } catch (error) {
      const status = Number(error && error.response && error.response.status) || 502;
      const code = error && error.code === 'ETIMEDOUT' ? 'VOICE_TRANSCRIPTION_TIMEOUT' : 'VOICE_TRANSCRIPTION_PROVIDER_ERROR';
      throw new TranscriptionError(
        status === 429 ? 'Voice transcription is temporarily rate limited' : 'Voice transcription provider failed',
        code,
        status === 429 ? 503 : 502,
      );
    }

    const text = response && response.data && typeof response.data.text === 'string'
      ? response.data.text.trim()
      : '';
    if (!text) throw new TranscriptionError('Voice transcription returned no text');
    const detectedLanguage = Array.isArray(response.data.languages) && response.data.languages[0]
      ? String(response.data.languages[0].code || '').slice(0, 16) || null
      : null;
    return { text, detectedLanguage, provider: 'openai', model };
  }

  return { transcribe };
}

const defaultService = createTranscriptionService();
module.exports = { TranscriptionError, createTranscriptionService, transcribe: defaultService.transcribe };
