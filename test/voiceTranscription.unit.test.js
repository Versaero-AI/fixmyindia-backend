'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTranscriptionService, TranscriptionError } = require('../src/services/transcription');
const { validateUpload, sniffMime } = require('../src/lib/fileType');

class FakeFormData {
  constructor() { this.fields = []; }
  append(name, value) { this.fields.push([name, value]); }
  getHeaders() { return { 'content-type': 'multipart/form-data; boundary=test-boundary' }; }
}

function fakeFs() {
  return { createReadStream: (filePath) => Buffer.from(`audio:${filePath}`) };
}

test('voice transcription uses the current gpt-transcribe file endpoint and returns detected language', async () => {
  let captured;
  const service = createTranscriptionService({
    apiKey: 'test-key',
    axiosClient: { post: async (...args) => { captured = args; return { data: { text: 'Road pothole near school', languages: [{ code: 'en' }] } }; } },
    FormDataCtor: FakeFormData,
    fsModule: fakeFs(),
  });
  const result = await service.transcribe({ filePath: '/private/audio.wav', language: 'en' });
  assert.equal(captured[0], 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(captured[1].fields.find(([key]) => key === 'model')[1], 'gpt-transcribe');
  assert.deepEqual(captured[1].fields.find(([key]) => key === 'languages[]'), ['languages[]', 'en']);
  assert.equal(captured[2].headers.Authorization, 'Bearer test-key');
  assert.equal(result.text, 'Road pothole near school');
  assert.equal(result.detectedLanguage, 'en');
  assert.equal(result.provider, 'openai');
});

test('Odia is sent without an unverified language hint so provider detection can decide', async () => {
  let fields;
  const service = createTranscriptionService({
    apiKey: 'test-key',
    axiosClient: { post: async (_url, form) => { fields = form.fields; return { data: { text: 'ରାସ୍ତାରେ ଗାତ ଅଛି', languages: [{ code: 'ori' }] } }; } },
    FormDataCtor: FakeFormData,
    fsModule: fakeFs(),
  });
  const result = await service.transcribe({ filePath: '/private/odia.webm', language: 'od' });
  assert.equal(fields.some(([key]) => key === 'languages[]'), false);
  assert.equal(result.detectedLanguage, 'ori');
});

test('voice transcription fails closed when the provider credential is absent', async () => {
  const service = createTranscriptionService({ apiKey: '', FormDataCtor: FakeFormData, fsModule: fakeFs() });
  await assert.rejects(
    service.transcribe({ filePath: '/private/audio.wav', language: 'hi' }),
    (error) => error instanceof TranscriptionError && error.code === 'VOICE_TRANSCRIPTION_NOT_CONFIGURED' && error.statusCode === 503,
  );
});

test('provider errors are sanitised and never surface raw provider response text', async () => {
  const service = createTranscriptionService({
    apiKey: 'test-key',
    axiosClient: { post: async () => { throw { response: { status: 401 }, message: 'secret provider response' }; } },
    FormDataCtor: FakeFormData,
    fsModule: fakeFs(),
  });
  await assert.rejects(
    service.transcribe({ filePath: '/private/audio.wav', language: 'hi' }),
    (error) => error instanceof TranscriptionError && !error.message.includes('secret') && error.statusCode === 502,
  );
});

test('audio upload validation requires matching MIME, extension and file signature', () => {
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(8)]);
  assert.equal(sniffMime(wav), 'audio/wav');
  assert.deepEqual(validateUpload({ mimetype: 'audio/wav', originalname: 'issue.wav', buffer: wav }), {
    ok: true, mime: 'audio/wav', ext: '.wav',
  });
  assert.equal(validateUpload({ mimetype: 'audio/wav', originalname: 'issue.mp3', buffer: wav }).reason, 'extension_mismatch');
  assert.equal(validateUpload({ mimetype: 'audio/mpeg', originalname: 'issue.mp3', buffer: wav }).reason, 'content_mismatch');
});

test('voice upload route refuses public audio storage', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/modules/storage/storage.routes.js'), 'utf8');
  assert.match(source, /audio_must_be_private/);
  assert.match(source, /visibility !== 'private'/);
});
