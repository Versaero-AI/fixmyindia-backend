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

test('delivery and resolution evidence are private and exposed only through the reviewer evidence route', () => {
  const createStart = source.indexOf("router.post('/posts/:id/events'");
  const evidenceStart = source.indexOf("router.get('/posts/:id/events/:eventId/evidence'");
  const verifyStart = source.indexOf("router.post('/posts/:id/events/verify-resolution'");
  const createBlock = source.slice(createStart, evidenceStart);
  const evidenceBlock = source.slice(evidenceStart, verifyStart);
  assert.match(createBlock, /\['delivery_recorded', 'resolution_reported'\]\.includes\(b\.eventType\)/);
  assert.match(createBlock, /ownerId: req\.user\.id, visibility: 'private'/);
  assert.match(createBlock, /eventType: b\.eventType[\s\S]*?uploadId/);
  assert.match(evidenceBlock, /requireAnyRole\(\['moderator', 'admin'\]\)/);
  assert.match(evidenceBlock, /eventType: \{ in: \['delivery_recorded', 'resolution_reported'\] \}/);
  assert.match(evidenceBlock, /visibility: 'private'/);
});

test('private government case evidence is available only to active moderators/admins', () => {
  const fileSource = fs.readFileSync(path.join(__dirname, '../src/modules/storage/fileRoutes.js'), 'utf8');
  const start = fileSource.indexOf('async function governmentCaseReviewerAllowed');
  const end = fileSource.indexOf('// Verify credentials', start);
  const block = fileSource.slice(start, end);
  assert.match(block, /\['moderator', 'admin'\]/);
  assert.match(block, /reviewer\.status !== 'active'/);
  assert.match(block, /'delivery_recorded', 'resolution_reported'/);
  assert.match(fileSource, /governmentCaseReviewerAllowed\(name, userId\)/);
});
