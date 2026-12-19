const crypto = require('crypto');
const prisma = require('../config/prisma');

const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

function createFcmPush({
  serviceAccountJson = process.env.FCM_SERVICE_ACCOUNT_JSON,
  fetchImpl = global.fetch,
  prismaClient = prisma,
  now = () => Date.now(),
} = {}) {
  let account = null;
  let cachedAccessToken = null;
  let tokenExpiresAt = 0;

  function getAccount() {
    if (!serviceAccountJson) return null;
    if (account) return account;
    const parsed = typeof serviceAccountJson === 'string'
      ? JSON.parse(serviceAccountJson)
      : serviceAccountJson;
    if (!parsed || !parsed.project_id || !parsed.client_email || !parsed.private_key) {
      throw new Error('FCM service account must include project_id, client_email and private_key');
    }
    account = {
      projectId: String(parsed.project_id),
      clientEmail: String(parsed.client_email),
      privateKey: String(parsed.private_key).replace(/\\n/g, '\n'),
    };
    return account;
  }

  async function accessToken() {
    const credentials = getAccount();
    if (!credentials) return null;
    if (cachedAccessToken && tokenExpiresAt > now() + 60_000) return cachedAccessToken;

    const issuedAt = Math.floor(now() / 1000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64url(JSON.stringify({
      iss: credentials.clientEmail,
      scope: FCM_SCOPE,
      aud: TOKEN_URI,
      iat: issuedAt,
      exp: issuedAt + 3600,
    }));
    const signingInput = header + '.' + claims;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const assertion = signingInput + '.' + signer.sign(credentials.privateKey, 'base64url');

    const response = await fetchImpl(TOKEN_URI, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.access_token) {
      throw new Error('FCM OAuth token request failed with status ' + response.status);
    }
    cachedAccessToken = body.access_token;
    tokenExpiresAt = now() + Math.max(60, Number(body.expires_in) || 3600) * 1000;
    return cachedAccessToken;
  }

  async function sendOne(credentials, token, access, payload) {
    const data = {};
    for (const [key, value] of Object.entries(payload.data || {})) {
      data[key] = typeof value === 'string' ? value : JSON.stringify(value);
    }
    data.type = String(payload.type || 'notification');

    const response = await fetchImpl(
      'https://fcm.googleapis.com/v1/projects/' + credentials.projectId + '/messages:send',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + access,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token,
            notification: {
              title: String(payload.title || 'FixMyIndia'),
              body: String(payload.body || 'You have a new update'),
            },
            data,
            android: { priority: 'HIGH' },
            apns: { headers: { 'apns-priority': '10' } },
          },
        }),
      },
    );
    if (response.ok) return { sent: true };

    const body = await response.json().catch(() => ({}));
    const errorCode = body && body.error && body.error.details
      ? JSON.stringify(body.error.details)
      : JSON.stringify(body);
    if (response.status === 404 || /UNREGISTERED|registration-token-not-registered/i.test(errorCode)) {
      await prismaClient.device.updateMany({
        where: { pushToken: token },
        data: { pushToken: null, pushPlatform: null, pushTokenUpdatedAt: null },
      });
    }
    return { sent: false, status: response.status };
  }

  async function sendUserPush(userId, payload) {
    const credentials = getAccount();
    if (!credentials) return { disabled: true, sent: 0, failed: 0 };

    const devices = await prismaClient.device.findMany({
      where: { userId, pushToken: { not: null } },
      select: { id: true, pushToken: true, pushPlatform: true },
    });
    const tokens = [...new Set(devices.map(device => device.pushToken).filter(Boolean))];
    if (tokens.length === 0) return { disabled: false, sent: 0, failed: 0 };

    const access = await accessToken();
    const results = await Promise.allSettled(tokens.map(token => sendOne(credentials, token, access, payload)));
    const sent = results.filter(result => result.status === 'fulfilled' && result.value.sent).length;
    const failed = results.length - sent;
    return { disabled: false, sent, failed };
  }

  return { sendUserPush, accessToken };
}

const defaultClient = createFcmPush();

module.exports = {
  createFcmPush,
  sendUserPush: defaultClient.sendUserPush,
};
