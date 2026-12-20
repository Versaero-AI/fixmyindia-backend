const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const votes = fs.readFileSync(path.join(__dirname, '../src/modules/votes/vote.routes.js'), 'utf8');
const comments = fs.readFileSync(path.join(__dirname, '../src/modules/comments/comment.routes.js'), 'utf8');

test('vote write and score aggregation are transactionally guarded by active post state', () => {
  const start = votes.indexOf("router.post('/:postId'");
  const end = votes.indexOf('module.exports = router', start);
  const block = votes.slice(start, end);
  assert.match(block, /prisma\.\$transaction\(async tx =>/);
  assert.match(block, /tx\.post\.updateMany\(\{\s*where: \{ id: postId, status: 'active' \}/);
  assert.match(block, /tx\.postVote\.upsert\(/);
  assert.match(block, /tx\.postVote\.aggregate\(/);
  assert.match(block, /if \(result === null\) return res\.status\(404\)/);
});

test('comment creation serializes with post deletion before notification fan-out', () => {
  const start = comments.indexOf("router.post('/:postId'");
  const end = comments.indexOf('// DELETE /comments/:id', start);
  const block = comments.slice(start, end);
  assert.match(block, /prisma\.\$transaction\(async tx =>/);
  assert.match(block, /tx\.post\.updateMany\(\{\s*where: \{ id: postId, status: 'active' \}/);
  assert.match(block, /tx\.comment\.create\(/);
  assert.match(block, /if \(!comment\) return res\.status\(404\)/);
  assert.ok(block.indexOf('if (!comment)') < block.indexOf('createAndPushNotifications'));
});
