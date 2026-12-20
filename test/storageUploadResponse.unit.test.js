const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/modules/storage/storage.routes.js'), 'utf8');

test('ordinary uploads return the Upload row id required by evidence attachment APIs', () => {
  const start = source.indexOf('let uploadId = null;');
  const end = source.indexOf('  } catch (err) {', start);
  const block = source.slice(start, end);
  assert.match(block, /const record = await prisma\.upload\.create\([\s\S]*?select: \{ id: true \}/);
  assert.match(block, /uploadId = record\.id/);
  assert.match(source, /const body = \{\s*uploadId,/);
});

test('sanitised uploads return the private original Upload id separately', () => {
  const start = source.indexOf('let uploadId = null;');
  const end = source.indexOf('  } catch (err) {', start);
  const block = source.slice(start, end);
  assert.match(block, /const \[publicRecord, originalRecord\] = await prisma\.\$transaction/);
  assert.match(block, /uploadId = publicRecord\.id/);
  assert.match(block, /originalUploadId = originalRecord\.id/);
  assert.match(source, /body\.originalUploadId = originalUploadId/);
});
