const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('post image reference validation fetches only upload visibility', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/modules/posts/post.routes.js'), 'utf8');
  const start = source.indexOf('const imageUpload = await prisma.upload.findUnique');
  const end = source.indexOf(';', start);
  const query = source.slice(start, end);
  assert.match(query, /where: \{ storageName: imageUrl\.slice\(7\) \}/);
  assert.match(query, /select: \{ visibility: true \}/);
  assert.doesNotMatch(query, /include: \{/);
  assert.doesNotMatch(query, /ownerId|mimeType|sizeBytes|createdAt/);
});
