const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
test('moderation queue selects only report workflow fields and reviewer identities', () => {
  const source = read('src/modules/moderation/moderation.routes.js');
  const start = source.indexOf("router.get('/reports'");
  const end = source.indexOf('// Actions a moderator may take', start);
  const block = source.slice(start, end);
  assert.match(block, /where:\s*\{\s*status:\s*\{\s*in:\s*\['pending', 'under_review'\]\s*\}\s*\}/);
  assert.match(block, /select:\s*\{/);
  for (const field of ['id', 'targetType', 'targetId', 'reasonCode', 'reasonText', 'status', 'createdAt']) assert.match(block, new RegExp(`${field}: true`));
  assert.match(block, /reporter:\s*\{\s*select:\s*\{\s*id: true, displayName: true/);
  assert.doesNotMatch(block, /reporterId: true|handledById: true|handledAt: true|actionTaken: true/);
  assert.doesNotMatch(block, /include:\s*\{/);
});
test('moderation resolution fetches only decision fields and returns a minimal report projection', () => {
  const source = read('src/modules/moderation/moderation.routes.js');
  const start = source.indexOf("router.post('/reports/:id/resolve'");
  const block = source.slice(start);
  assert.match(block, /const report = await prisma\.report\.findUnique\([\s\S]*?select:\s*\{\s*id: true, targetType: true, targetId: true, status: true/);
  assert.match(block, /const updatedReport = await tx\.report\.findUnique\([\s\S]*?select:\s*\{/);
  assert.doesNotMatch(block, /reporterId: true|handledById: true|handledAt: true|actionTaken: true/);
});
test('conversation and profile visibility checks fetch only their policy inputs', () => {
  const chat = read('src/modules/chat/chat.routes.js');
  assert.match(chat, /const target = await prisma\.user\.findUnique\(\{ where: \{ id: userId \}, select: \{ id: true \} \}\)/);
  const follow = read('src/modules/follow/follow.routes.js');
  assert.equal((follow.match(/select: \{ id: true, profileVisibility: true \}/g) || []).length, 2);
});

test('moderation queue adds target context using explicit privacy-safe projections', () => {
  const source = read('src/modules/moderation/moderation.routes.js');
  const start = source.indexOf("router.get('/reports'");
  const end = source.indexOf('// Actions a moderator may take', start);
  const block = source.slice(start, end);
  assert.match(block, /targetContext/);
  assert.match(block, /prisma\.post\.findUnique/);
  assert.match(block, /prisma\.comment\.findUnique/);
  assert.match(block, /prisma\.user\.findUnique/);
  assert.match(block, /publicPostView\(target\)/);
  assert.match(block, /text: true, status: true, createdAt: true/);
  assert.doesNotMatch(block, /phone: true|email: true|kyc: true|userId: true/);
});
