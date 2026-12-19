const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/modules/notifications/service.js'), 'utf8');

test('native FCM is attempted for offline users and MQTT remains the fallback', () => {
  assert.match(source, /const \{ sendUserPush \} = require\('\.\.\/\.\.\/lib\/fcmPush'\)/);
  assert.match(source, /const NOTIFY_STAGES = \[[^\]]*'fcm'/);
  assert.match(source, /fcmResult = await sendUserPush/);
  assert.match(source, /fcmResult\.disabled \|\| fcmResult\.sent === 0 \|\| fcmResult\.failed > 0/);
  assert.match(source, /publishUserPush\(uId, payload/);
  assert.match(source, /notificationOutbox\.createMany/);
  assert.match(source, /prisma\.\$transaction/);
});
