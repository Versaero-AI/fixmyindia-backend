const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
test('file delivery looks up only upload fields needed for authorization and headers', () => {
  const source = read('src/modules/storage/fileRoutes.js');
  const start = source.indexOf('upload = await prisma.upload.findUnique');
  const end = source.indexOf(';', start);
  const query = source.slice(start, end);
  assert.match(query, /select:\s*\{\s*visibility: true, ownerId: true, mimeType: true, storageProvider: true, remoteUrl: true\s*\}/);
  assert.doesNotMatch(query, /include:\s*\{/);
});
test('follow creation fetches only target identity and account status', () => {
  const source = read('src/modules/follow/follow.routes.js');
  const start = source.indexOf('const target = await prisma.user.findUnique');
  const end = source.indexOf(';', start);
  const query = source.slice(start, end);
  assert.match(query, /select:\s*\{\s*id: true, status: true\s*\}/);
  assert.doesNotMatch(query, /include:\s*\{/);
});
