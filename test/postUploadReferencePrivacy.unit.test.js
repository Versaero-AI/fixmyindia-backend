const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('post attachment validation fetches only public upload identifiers and names', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/modules/posts/post.routes.js'), 'utf8');
  const start = source.indexOf('const uploads = await prisma.upload.findMany');
  const end = source.indexOf(';', start);
  const query = source.slice(start, end);
  assert.match(query, /storageName: \{ in: storageNames \}/);
  assert.match(query, /visibility: 'public'/);
  assert.match(query, /select: \{ id: true, storageName: true \}/);
  assert.doesNotMatch(query, /include: \{/);
  assert.doesNotMatch(query, /ownerId|mimeType|sizeBytes|createdAt/);
});
