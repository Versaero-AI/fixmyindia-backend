const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/modules/govt/govt.routes.js'), 'utf8');

test('government event creation locks the post and rechecks lifecycle under the lock', () => {
  const start = source.indexOf("router.post('/posts/:id/events'");
  const end = source.indexOf("router.post('/posts/:id/events/verify-resolution'", start);
  const block = source.slice(start, end);
  assert.match(block, /prisma\.\$transaction\(async tx =>/);
  assert.match(block, /tx\.\$queryRaw`SELECT "id" FROM "Post" WHERE "id" = \$\{post\.id\} FOR UPDATE`/);
  assert.match(block, /tx\.governmentCaseEvent\.findMany\(/);
  assert.match(block, /canCreateGovernmentCaseEvent\(b\.eventType, latestEvents\)/);
  assert.match(block, /tx\.governmentCaseEvent\.create\(/);
});
