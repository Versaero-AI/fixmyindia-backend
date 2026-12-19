const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { publicPost } = require('../src/lib/postSanitizer');

test('public post attachment serializer exposes only public file paths and safe media metadata', () => {
  const row = {
    id: 'post-1',
    isAnonymous: false,
    attachments: [{
      id: 'attachment-internal',
      postId: 'post-1',
      uploadId: 'upload-internal',
      position: 0,
      upload: { storageName: 'generated-1.jpg', mimeType: 'image/jpeg', sizeBytes: 1234 }
    }]
  };
  const result = publicPost(row);
  assert.deepEqual(result.attachments, [{
    position: 0,
    path: '/files/generated-1.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 1234
  }]);
  assert.equal(JSON.stringify(result).includes('upload-internal'), false);
  assert.equal(JSON.stringify(result).includes('attachment-internal'), false);
});

test('anonymous post attachment serialization preserves media but still masks author identity', () => {
  const result = publicPost({
    id: 'post-2',
    isAnonymous: true,
    userId: 'secret-user',
    user: { id: 'secret-user', displayName: 'Hidden' },
    attachments: [{
      position: 1,
      upload: { storageName: 'generated-2.webp', mimeType: 'image/webp', sizeBytes: 456 }
    }]
  });
  assert.equal(result.userId, null);
  assert.equal(result.user, null);
  assert.equal(result.attachments[0].path, '/files/generated-2.webp');
});

test('post create stores a bounded attachment list in the same transaction as the post', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/modules/posts/post.routes.js'), 'utf8');
  assert.match(source, /extraAttachments\.length > 7/);
  assert.match(source, /prisma\.\$transaction\(async tx =>/);
  assert.match(source, /tx\.postAttachment\.createMany\(/);
  assert.match(source, /attachments:\s*\{/);
});

test('post attachment migration backfills classified public primary images', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261219235800_add_post_attachments/migration.sql'), 'utf8');
  assert.match(sql, /CREATE TABLE "PostAttachment"/);
  assert.match(sql, /u\."visibility" = 'public'/);
  assert.match(sql, /INSERT INTO "PostAttachment"/);
  assert.match(sql, /ON DELETE RESTRICT/);
});
