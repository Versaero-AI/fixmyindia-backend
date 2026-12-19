const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/modules/devices/device.routes.js'), 'utf8');

test('push token registration is scoped to the authenticated owner and validates platform/token', () => {
  const start = source.indexOf("router.post('/push-token'");
  const end = source.indexOf("router.post('/push-token/unregister'", start);
  const block = source.slice(start, end);
  assert.match(block, /router\.post\('\/push-token', authRequired/);
  assert.match(block, /where: \{ id: deviceId, userId \}/);
  assert.match(block, /max: 4096, name: 'pushToken'/);
  assert.match(block, /\['android', 'ios', 'web'\]\.includes\(platform\)/);
  assert.match(block, /isUniqueViolation\(err\)/);
  assert.match(block, /status\(409\)/);
});

test('push token unregister and device unregister clear native push credentials', () => {
  const start = source.indexOf("router.post('/push-token/unregister'");
  const end = source.indexOf("router.post('/unregister'", start);
  const block = source.slice(start, end);
  assert.match(block, /pushToken: null/);
  assert.match(block, /pushPlatform: null/);
  assert.match(block, /pushTokenUpdatedAt: null/);
  const deviceUnregister = source.slice(end);
  assert.match(deviceUnregister, /pushToken: null/);
});

test('device registration responses never echo raw FCM registration tokens', () => {
  assert.match(source, /function deviceView\(device\)/);
  assert.match(source, /const \{ pushToken, \.\.\.safe \} = device/);
  assert.match(source, /device: deviceView\(device\)/);
});

test('device push-token migration adds nullable unique FCM token columns', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261219235930_add_device_push_tokens/migration.sql'), 'utf8');
  assert.match(sql, /ADD COLUMN "pushToken" TEXT/);
  assert.match(sql, /ADD COLUMN "pushPlatform" TEXT/);
  assert.match(sql, /ADD COLUMN "pushTokenUpdatedAt"/);
  assert.match(sql, /CREATE UNIQUE INDEX "Device_pushToken_key"/);
});
