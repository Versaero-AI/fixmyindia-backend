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
  const assignmentStart = source.indexOf("prisma.supportTicket.update({", source.indexOf("// POST /support/tickets/:id/assign"));
  const assignmentEnd = source.indexOf("}),", assignmentStart) + 3;
  const assignment = source.slice(assignmentStart, assignmentEnd);
  assert.ok(assignment.includes('select:'), 'assignment update should select a minimal response');
  const statusStart = source.indexOf("prisma.supportTicket.update({", source.indexOf("// POST /support/tickets/:id/status"));
  const statusEnd = source.indexOf("})];", statusStart) + 3;
  const status = source.slice(statusStart, statusEnd);
  assert.ok(status.includes('select:'), 'status update should select a minimal response');
  for (const block of [assignment, status]) {
    assert.match(block, /id: true/);
    assert.match(block, /status: true/);
    assert.match(block, /assignedToId: true/);
    assert.match(block, /updatedAt: true/);
    assert.doesNotMatch(block, /userId: true|subject: true|category: true/);
  }
});
