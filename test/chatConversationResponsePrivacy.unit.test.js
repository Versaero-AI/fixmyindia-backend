const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../src/modules/chat/chat.routes.js'), 'utf8');
test('conversation create and reuse responses exclude encrypted participant keys', () => {
  const start = source.indexOf("router.post('/conversations'");
  const end = source.indexOf("// GET /chat/conversations", start);
  const block = source.slice(start, end);
  assert.ok((block.match(/select:\s*\{/g) || []).length >= 2);
  assert.doesNotMatch(block, /include:\s*\{/);
  assert.doesNotMatch(block, /encryptedConversationKey/);
  assert.match(block, /participants:\s*\{\s*select:/);
  assert.match(block, /user:\s*\{\s*select:\s*\{\s*id: true, displayName: true/);
});
test('conversation list selects only participant identity and last-message fields', () => {
  const start = source.indexOf("router.get('/conversations'");
  const end = source.indexOf("// GET /chat/conversations/:id/mute", start);
  const block = source.slice(start, end);
  assert.match(block, /participants:\s*\{\s*select:/);
  assert.match(block, /messages:\s*\{[\s\S]*?select:\s*\{/);
  assert.doesNotMatch(block, /include:\s*\{|encryptedConversationKey/);
});

test('direct conversation creation uses a canonical unique pair key and recovers a concurrent winner', () => {
  const start = source.indexOf("router.post('/conversations'");
  const end = source.indexOf("// GET /chat/conversations", start);
  const block = source.slice(start, end);
  assert.match(block, /canonicalConversationPair\(meId, userId\)/);
  assert.match(block, /findUnique\(\{\s*where:\s*\{ pairKey \}/);
  assert.match(block, /data:\s*\{\s*pairKey,/);
  assert.match(block, /createErr\.code === 'P2002'/);
  assert.match(block, /const winner = await prisma\.conversation\.findUnique/);
});
