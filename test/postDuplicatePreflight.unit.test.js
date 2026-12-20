const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/modules/posts/post.routes.js'), 'utf8');

test('duplicate preflight is public, rate-limited, location-bounded and advisory-only', () => {
  const start = source.indexOf("router.get('/duplicates'");
  const end = source.indexOf('// GET /posts?district=', start);
  const block = source.slice(start, end);
  assert.match(block, /sensitiveLimiter/);
  assert.match(block, /isInsideIndia\(lat, lng\)/);
  assert.match(block, /createdAt: \{ gte:/);
  assert.match(block, /take: 100/);
  assert.match(block, /rankDuplicateCandidates\(/);
  assert.match(block, /publicPostView\(post\)/);
  assert.doesNotMatch(block, /res\.status\(409\)/);
});
