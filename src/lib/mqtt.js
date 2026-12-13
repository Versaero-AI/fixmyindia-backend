// src/lib/mqtt.js
// MQTT push fallback (used when a user has no live WebSocket).
// Resilience: commands published while disconnected are queued by the mqtt
// client (queueQoSZero: false + reconnectPeriod) instead of being dropped.
const mqtt = require('mqtt');
const log = require('./logger');
const { redactUrl } = require('./redact');

const url = process.env.MQTT_URL || 'mqtt://localhost:1883';
const safeUrl = redactUrl(url); // never log credentials embedded in MQTT_URL
// Empty strings from compose templates must become "unset", or the broker
// receives an empty username flag and may refuse an otherwise anonymous login.
const opts = {
  username: process.env.MQTT_USERNAME || undefined,
  password: process.env.MQTT_PASSWORD || undefined,
  rejectUnauthorized: process.env.MQTT_REJECT_UNAUTHORIZED !== 'false',
  reconnectPeriod: 2000,          // retry connection every 2s
  connectTimeout: 10 * 1000,
  queueQoSZero: false,            // don't buffer fire-and-forget QoS0 spam
  resubscribe: true
};

const client = mqtt.connect(url, opts);
let connected = false;

client.on('connect', () => {
  connected = true;
  log.info({ mod: 'mqtt' }, 'connected to', safeUrl);
});
client.on('reconnect', () => log.debug({ mod: 'mqtt' }, 'reconnecting'));
client.on('error', (err) => {
  // Never crash the process over the push fallback
  log.error({ mod: 'mqtt' }, err);
});
client.on('close', () => {
  connected = false;
  log.warn({ mod: 'mqtt' }, 'connection closed');
});
client.on('offline', () => {
  connected = false;
  log.warn({ mod: 'mqtt' }, 'offline — push fallback unavailable');
});

function publishUserPush(userId, payload, publishOpts = { qos: 1, retain: false }) {
  const topic = `user/${userId}/inbox`;
  const message = typeof payload === 'string' ? payload : JSON.stringify(payload);

  client.publish(topic, message, publishOpts, (err) => {
    if (err) log.error({ mod: 'mqtt' }, 'publish error for user', userId, err);
  });
}

function isConnected() {
  return connected;
}

module.exports = { publishUserPush, client, isConnected };
