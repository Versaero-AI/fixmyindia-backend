'use strict';

const crypto = require('crypto');
const prisma = require('../config/prisma');

const WORKSPACE_DEFAULTS = Object.freeze({
  citizen: ['feed', 'map', 'voice_report', 'initiatives', 'support'],
  moderator: ['feed', 'map', 'moderation', 'government_review', 'initiative_review', 'support_staff'],
  admin: ['feed', 'map', 'admin', 'government', 'support_staff', 'moderation', 'government_review', 'initiative_review'],
  govt: ['feed', 'map', 'government'],
  support: ['feed', 'map', 'support_staff'],
});

const WORKSPACE_MODULES = new Set([
  'feed', 'map', 'voice_report', 'initiatives', 'support', 'moderation',
  'government_review', 'initiative_review', 'support_staff', 'admin', 'government',
]);

const DEFAULTS = Object.freeze({
  kyc_enabled: true,
  cashfree_enabled: true,
  video_uploads_enabled: false,
  live_streaming_enabled: false,
  integrations_enabled: true,
  cashfree_cost_paise: 0,
});

function encryptionKey() {
  // Stable deployment secret. JWT_SECRET is retained as a backwards-compatible
  // fallback; set PLATFORM_CONFIG_ENCRYPTION_KEY before rotating JWT_SECRET.
  const source = process.env.PLATFORM_CONFIG_ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!source || source.length < 32) throw new Error('Platform configuration encryption key is unavailable');
  return crypto.createHash('sha256').update('fixmyindia:platform-config:v1:').update(source).digest();
}

function encryptSecret(value) {
  if (typeof value !== 'string' || !value) throw new TypeError('A non-empty secret is required');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { v: 1, iv: iv.toString('base64'), tag: tag.toString('base64'), data: ciphertext.toString('base64') };
}

function decryptSecret(envelope) {
  if (!envelope || envelope.v !== 1 || !envelope.iv || !envelope.tag || !envelope.data) return null;
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(envelope.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

async function getSetting(key, fallback = DEFAULTS[key]) {
  const row = await prisma.platformSetting.findUnique({ where: { key }, select: { value: true } });
  return row ? row.value : fallback;
}

async function setSetting(tx, key, value, updatedById) {
  return tx.platformSetting.upsert({
    where: { key },
    create: { key, value, updatedById },
    update: { value, updatedById },
  });
}

function normalizeWorkspaceConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('workspaceConfig must be an object');
  }
  const result = {};
  for (const role of Object.keys(WORKSPACE_DEFAULTS)) {
    const modules = input[role];
    if (!Array.isArray(modules) || modules.length > WORKSPACE_MODULES.size) {
      throw new TypeError('workspaceConfig.' + role + ' must be a module array');
    }
    const unique = [...new Set(modules)];
    if (unique.some((module) => typeof module !== 'string' || !WORKSPACE_MODULES.has(module))) {
      throw new TypeError('workspaceConfig.' + role + ' contains an unsupported module');
    }
    result[role] = unique;
  }
  if (Object.keys(input).some((role) => !Object.prototype.hasOwnProperty.call(WORKSPACE_DEFAULTS, role))) {
    throw new TypeError('workspaceConfig contains an unsupported role');
  }
  return result;
}

async function getWorkspaceConfig() {
  const stored = await getSetting('workspace_config', null);
  if (stored == null) return Object.fromEntries(
    Object.entries(WORKSPACE_DEFAULTS).map(([role, modules]) => [role, [...modules]])
  );
  try {
    return normalizeWorkspaceConfig(stored);
  } catch {
    // Fail safely to known-good defaults if a manually edited DB value is malformed.
    return Object.fromEntries(
      Object.entries(WORKSPACE_DEFAULTS).map(([role, modules]) => [role, [...modules]])
    );
  }
}

async function getPublicConfig() {
  const keys = Object.keys(DEFAULTS);
  const rows = await prisma.platformSetting.findMany({
    where: { key: { in: keys } },
    select: { key: true, value: true },
  });
  const values = { ...DEFAULTS };
  for (const row of rows) values[row.key] = row.value;
  const workspaces = await getWorkspaceConfig();
  return {
    workspaces,
    features: {
      kyc: values.kyc_enabled === true,
      videoUploads: values.video_uploads_enabled === true,
      liveStreaming: values.live_streaming_enabled === true,
    },
    integrations: {
      cashfree: values.integrations_enabled === true && values.cashfree_enabled === true,
      all: values.integrations_enabled === true,
    },
  };
}

async function getCashfreeConfig() {
  const [masterEnabled, enabled] = await Promise.all([
    getSetting('integrations_enabled', true),
    getSetting('cashfree_enabled', true),
  ]);
  if (masterEnabled !== true || enabled !== true) return { enabled: false, clientId: null, clientSecret: null, baseUrl: null };
  const [idRow, secretRow, baseUrlRow] = await Promise.all([
    prisma.platformSetting.findUnique({ where: { key: 'cashfree_client_id' }, select: { value: true } }),
    prisma.platformSetting.findUnique({ where: { key: 'cashfree_client_secret' }, select: { value: true } }),
    prisma.platformSetting.findUnique({ where: { key: 'cashfree_base_url' }, select: { value: true } }),
  ]);
  const clientId = idRow && typeof idRow.value === 'string' ? idRow.value : process.env.CASHFREE_CLIENT_ID;
  const storedSecret = secretRow && secretRow.value ? decryptSecret(secretRow.value) : null;
  return {
    enabled: true,
    clientId: clientId || null,
    clientSecret: storedSecret || process.env.CASHFREE_CLIENT_SECRET || null,
    baseUrl: (baseUrlRow && baseUrlRow.value) || process.env.CASHFREE_BASE_URL || 'https://sandbox.cashfree.com',
  };
}

async function getImageKitConfig() {
  const [privateRow, publicRow, endpointRow] = await Promise.all([
    prisma.platformSetting.findUnique({ where: { key: 'imagekit_private_key' }, select: { value: true } }),
    prisma.platformSetting.findUnique({ where: { key: 'imagekit_public_key' }, select: { value: true } }),
    prisma.platformSetting.findUnique({ where: { key: 'imagekit_url_endpoint' }, select: { value: true } }),
  ]);
  let storedPrivateKey = null;
  if (privateRow?.value) storedPrivateKey = decryptSecret(privateRow.value);
  return {
    privateKey: storedPrivateKey || process.env.IMAGEKIT_PRIVATE_KEY || null,
    publicKey: (publicRow?.value || process.env.IMAGEKIT_PUBLIC_KEY || '').trim() || null,
    urlEndpoint: (endpointRow?.value || process.env.IMAGEKIT_URL_ENDPOINT || '').trim().replace(/\/+$/, '') || null,
  };
}

async function getAdminConfig() {
  const publicConfig = await getPublicConfig();
  const [clientIdRow, secretRow, baseUrlRow, costRow, imagekitPrivateRow, imagekitPublicRow, imagekitEndpointRow] = await Promise.all([
    prisma.platformSetting.findUnique({ where: { key: 'cashfree_client_id' }, select: { value: true } }),
    prisma.platformSetting.findUnique({ where: { key: 'cashfree_client_secret' }, select: { value: true } }),
    prisma.platformSetting.findUnique({ where: { key: 'cashfree_base_url' }, select: { value: true } }),
    prisma.platformSetting.findUnique({ where: { key: 'cashfree_cost_paise' }, select: { value: true } }),
    prisma.platformSetting.findUnique({ where: { key: 'imagekit_private_key' }, select: { value: true } }),
    prisma.platformSetting.findUnique({ where: { key: 'imagekit_public_key' }, select: { value: true } }),
    prisma.platformSetting.findUnique({ where: { key: 'imagekit_url_endpoint' }, select: { value: true } }),
  ]);
  const clientId = (clientIdRow && clientIdRow.value) || process.env.CASHFREE_CLIENT_ID || '';
  const hasStoredSecret = !!(secretRow && secretRow.value);
  const hasEnvSecret = !!process.env.CASHFREE_CLIENT_SECRET;
  return {
    ...publicConfig,
    cashfree: {
      configured: !!clientId && (hasStoredSecret || hasEnvSecret),
      clientId: clientId ? String(clientId).slice(0, 4) + '••••' : null,
      secretConfigured: hasStoredSecret || hasEnvSecret,
      baseUrl: (baseUrlRow && baseUrlRow.value) || process.env.CASHFREE_BASE_URL || 'https://sandbox.cashfree.com',
      source: hasStoredSecret || clientIdRow ? 'database' : 'environment',
      estimatedCostPaise: Number.isInteger(costRow?.value) ? costRow.value : 0,
      masterEnabled: await getSetting('integrations_enabled', true),
    },
    imagekit: {
      configured: !!(imagekitPrivateRow?.value || process.env.IMAGEKIT_PRIVATE_KEY) && !!(imagekitPublicRow?.value || process.env.IMAGEKIT_PUBLIC_KEY) && !!(imagekitEndpointRow?.value || process.env.IMAGEKIT_URL_ENDPOINT),
      publicKey: (imagekitPublicRow?.value || process.env.IMAGEKIT_PUBLIC_KEY || '').trim() || null,
      urlEndpoint: (imagekitEndpointRow?.value || process.env.IMAGEKIT_URL_ENDPOINT || '').trim() || null,
      privateKeyConfigured: !!(imagekitPrivateRow?.value || process.env.IMAGEKIT_PRIVATE_KEY),
      source: imagekitPrivateRow?.value || imagekitPublicRow?.value || imagekitEndpointRow?.value ? 'database' : 'environment',
    },
  };
}

module.exports = {
  DEFAULTS,
  WORKSPACE_DEFAULTS,
  WORKSPACE_MODULES,
  normalizeWorkspaceConfig,
  getWorkspaceConfig,
  encryptSecret,
  decryptSecret,
  getSetting,
  setSetting,
  getPublicConfig,
  getCashfreeConfig,
  getImageKitConfig,
  getAdminConfig,
};
