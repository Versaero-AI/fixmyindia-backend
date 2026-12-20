'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const schema = fs.readFileSync(path.join(__dirname, '../prisma/schema.prisma'), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261219235900_add_notification_outbox/migration.sql'), 'utf8');

test('notification outbox is one-to-one with notifications and indexed for claim/retry', () => {
  assert.match(schema, /model NotificationOutbox\s*\{/);
  assert.match(schema, /notificationId\s+String\s+@unique/);
  assert.match(schema, /notification\s+Notification\s+@relation\(fields: \[notificationId\], references: \[id\], onDelete: Cascade\)/);
  assert.match(migration, /CREATE TABLE "NotificationOutbox"/);
  assert.match(migration, /NotificationOutbox_notificationId_key/);
  assert.match(migration, /NotificationOutbox_status_availableAt_createdAt_idx/);
  assert.match(migration, /NotificationOutbox_status_lockedAt_idx/);
  assert.match(migration, /REFERENCES "Notification"\("id"\) ON DELETE CASCADE/);
});

test('sync delta resources have mutable timestamps for edit/read/removal events', () => {
  assert.match(schema, /model Comment\s*\{[\s\S]*?updatedAt\s+DateTime\s+@updatedAt/);
  assert.match(schema, /model Notification\s*\{[\s\S]*?updatedAt\s+DateTime\s+@updatedAt/);
  assert.match(migration, /ALTER TABLE "Comment" ADD COLUMN "updatedAt"/);
  assert.match(migration, /ALTER TABLE "Notification" ADD COLUMN "updatedAt"/);
});
