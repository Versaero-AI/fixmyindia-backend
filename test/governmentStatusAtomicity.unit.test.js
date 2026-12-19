const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/modules/govt/govt.routes.js'), 'utf8');

test('legacy government status updates lock the post and validate lifecycle evidence inside the transaction', () => {
  const start = source.indexOf("router.post('/posts/:id/status'");
  const end = source.indexOf('// Evidence-backed, append-only government case lifecycle.', start);
  const block = source.slice(start, end);
  assert.match(block, /prisma\.\$transaction\(async tx =>/);
  assert.match(block, /\$queryRawUnsafe\('SELECT "id" FROM "Post" WHERE "id" = \$1 FOR UPDATE', postId\)/);
  assert.match(block, /tx\.governmentCaseEvent\.findMany\(/);
  assert.match(block, /canTransitionGovernmentStatus\(previousStatus, govtStatus, events, nextNote\)/);
  assert.doesNotMatch(block, /tx\.notification\.create\(/);
  assert.match(block, /createPrivilegedAudit\(tx, req/);
  assert.match(block, /postVote\.findMany\(/);
  assert.match(block, /createAndPushNotifications\(/);
  assert.ok(block.indexOf('createAndPushNotifications') > block.indexOf('return { post }'), 'notifications run after the status transaction commits');
});

test('independent resolution verification is serialized and updates the public status atomically', () => {
  const start = source.indexOf("router.post('/posts/:id/events/verify-resolution'");
  const end = source.indexOf('module.exports', start);
  const block = source.slice(start, end);
  assert.match(block, /prisma\.\$transaction\(async tx =>/);
  assert.match(block, /\$queryRawUnsafe\('SELECT "id" FROM "Post" WHERE "id" = \$1 FOR UPDATE'/);
  assert.match(block, /canIndependentlyVerifyResolution\(prior, req\.user\.id, alreadyVerified\)/);
  assert.match(block, /eventType: 'verified_resolved'/);
  assert.match(block, /govtStatus: 'resolved'/);
  assert.match(block, /createPrivilegedAudit\(tx, req/);
  assert.match(block, /createAndPushNotifications\(/);
  assert.ok(block.indexOf('createAndPushNotifications') > block.indexOf('return { row }'), 'notifications run after the verification transaction commits');
});
