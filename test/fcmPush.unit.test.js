const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createFcmPush } = require('../src/lib/fcmPush');

function fakeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function serviceAccount() {
  const pair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return {
    project_id: 'fixmyindia-test',
    client_email: 'firebase-adminsdk@example.iam.gserviceaccount.com',
    private_key: pair.privateKey,
  };
}

test('FCM remains safely disabled when no service-account credential is configured', async () => {
  let calls = 0;
  const client = createFcmPush({
    serviceAccountJson: '',
    fetchImpl: async () => { calls += 1; return fakeResponse(200, {}); },
    prismaClient: { device: { findMany: async () => [] } },
  });
  assert.deepEqual(await client.sendUserPush('user-1', {}), {
    disabled: true, sent: 0, failed: 0,
  });
  assert.equal(calls, 0);
});

test('FCM uses cached OAuth credentials and sends native notification/data payloads', async () => {
  const account = serviceAccount();
  const calls = [];
  const prismaClient = {
    device: {
      findMany: async () => [
        { id: 'device-1', pushToken: 'fcm-token-1', pushPlatform: 'android' },
      ],
      updateMany: async () => ({ count: 0 }),
    },
  };
  const client = createFcmPush({
    serviceAccountJson: account,
    prismaClient,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.includes('oauth2.googleapis.com')) {
        return fakeResponse(200, { access_token: 'access-token', expires_in: 3600 });
      }
      return fakeResponse(200, { name: 'projects/fixmyindia-test/messages/1' });
    },
  });

  const payload = {
    type: 'notification',
    title: 'Issue update',
    body: 'The authority acknowledged your report',
    data: { postId: 'post-1', govtStatus: 'acknowledged' },
  };
  assert.deepEqual(await client.sendUserPush('user-1', payload), {
    disabled: false, sent: 1, failed: 0,
  });
  assert.deepEqual(await client.sendUserPush('user-1', payload), {
    disabled: false, sent: 1, failed: 0,
  });

  assert.equal(calls.filter(call => call.url.includes('oauth2.googleapis.com')).length, 1);
  const sends = calls.filter(call => call.url.includes('fcm.googleapis.com/v1/'));
  assert.equal(sends.length, 2);
  const body = JSON.parse(sends[0].options.body);
  assert.equal(body.message.token, 'fcm-token-1');
  assert.equal(body.message.notification.title, 'Issue update');
  assert.equal(body.message.data.postId, 'post-1');
  assert.equal(body.message.data.govtStatus, 'acknowledged');
  assert.equal(sends[0].options.headers.Authorization, 'Bearer access-token');
});

test('FCM removes an unregistered token after the provider reports UNREGISTERED', async () => {
  const account = serviceAccount();
  const updates = [];
  const prismaClient = {
    device: {
      findMany: async () => [{ id: 'device-1', pushToken: 'stale-token', pushPlatform: 'ios' }],
      updateMany: async args => { updates.push(args); return { count: 1 }; },
    },
  };
  const client = createFcmPush({
    serviceAccountJson: account,
    prismaClient,
    fetchImpl: async url => {
      if (url.includes('oauth2.googleapis.com')) return fakeResponse(200, { access_token: 'access-token', expires_in: 3600 });
      return fakeResponse(404, { error: { details: [{ errorCode: 'UNREGISTERED' }] } });
    },
  });
  const result = await client.sendUserPush('user-1', { title: 'x', body: 'y' });
  assert.deepEqual(result, { disabled: false, sent: 0, failed: 1 });
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0], {
    where: { pushToken: 'stale-token' },
    data: { pushToken: null, pushPlatform: null, pushTokenUpdatedAt: null },
  });
});
