const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../src/modules/support/support.routes.js'), 'utf8');
test('user ticket list selects only ticket and visible message fields', () => {
  const start = source.indexOf("router.get('/tickets'");
  const end = source.indexOf("// GET /support/tickets/:id", start);
  const block = source.slice(start, end);
  assert.match(block, /select:\s*\{/);
  assert.match(block, /messages:\s*\{[\s\S]*?select:\s*\{/);
  assert.match(block, /where: \{ internal: false \}/);
  assert.doesNotMatch(block, /include:\s*\{/);
});
test('ticket detail and staff ticket queue use explicit projections', () => {
  const detailStart = source.indexOf("router.get('/tickets/:id'");
  const detailEnd = source.indexOf('// POST /support/tickets/:id/messages', detailStart);
  const detail = source.slice(detailStart, detailEnd);
  assert.match(detail, /select:\s*\{/);
  assert.match(detail, /sender:\s*\{\s*select:/);
  assert.match(detail, /where: \{ internal: false \}/);
  assert.doesNotMatch(detail, /include:\s*\{/);
  const staffStart = source.indexOf("router.get('/staff/tickets'");
  const staffEnd = source.indexOf('// POST /support/tickets/:id/assign', staffStart);
  const staff = source.slice(staffStart, staffEnd);
  assert.match(staff, /select:\s*\{/);
  assert.doesNotMatch(staff, /include:\s*\{/);
});
