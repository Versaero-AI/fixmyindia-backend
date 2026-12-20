const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/modules/support/support.routes.js'), 'utf8');

test('support ticket creation selects only the ticket and message response fields', () => {
  const start = source.indexOf('const ticket = await prisma.supportTicket.create');
  const end = source.indexOf("res.json(ticket);", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const block = source.slice(start, end);
  assert.match(block, /select:\s*\{/);
  assert.match(block, /messages:\s*\{\s*select:/);
  assert.doesNotMatch(block, /include:\s*\{\s*messages:\s*true/);
});

test('support assignment and status updates return minimal ticket projections', () => {
  for (const route of ['// POST /support/tickets/:id/assign', '// POST /support/tickets/:id/status']) {
    const start = source.indexOf(route);
    const end = source.indexOf('res.json(outcome.ticket);', start);
    assert.notEqual(start, -1);
    assert.notEqual(end, -1);
    const block = source.slice(start, end);
    assert.match(block, /select:\s*\{/);
    assert.match(block, /id: true/);
    assert.match(block, /status: true/);
    assert.match(block, /assignedToId: true/);
    assert.match(block, /updatedAt: true/);
    assert.match(block, /select:\s*\{ id: true, status: true, assignedToId: true, updatedAt: true \}/);
  }
});
