// src/lib/mqtt.js
// MQTT push fallback (used when a user has no live WebSocket).
// Resilience: commands published while disconnected are queued by the mqtt
// client (queueQoSZero: false + reconnectPeriod) instead of being dropped.
const mqtt = require('mqtt');
const log = require('./logger');
const metrics = require('./metrics');

const url = process.env.MQTT_URL || 'mqtt://localhost:1883';
const opts = {
  username: process.env.MQTT_USERNAME,
  password: process.env.MQTT_PASSWORD,
  rejectUnauthorized: process.env.MQTT_REJECT_UNAUTHORIZED !== 'false',
  reconnectPeriod: 2000,          // retry connection every 2s
  connectTimeout: 10 * 1000,
  queueQoSZero: false,            // don't buffer fire-and-forget QoS0 spam
  resubscribe: true
};

const client = mqtt.connect(url, opts);
let connected = false;

// OBS-02: `mqtt_up` is the push-fallback liveness signal surfaced by
// /readyz (RES-04) and scraped by the dashboards. Starts at 0 — the process
// is NOT push-capable until the broker actually accepts the connection.
metrics.setGauge('mqtt_up', {}, 0);

client.on('connect', () => {
  connected = true;
  metrics.setGauge('mqtt_up', {}, 1);
  // URL is redacted — MQTT_URL may embed credentials.
  log.info({ mod: 'mqtt' }, 'connected to', log.redactUrl(url));
});
client.on('reconnect', () => log.debug({ mod: 'mqtt' }, 'reconnecting'));
client.on('error', (err) => {
  // Never crash the process over the push fallback
  log.error({ mod: 'mqtt' }, err);
});
client.on('close', () => {
  connected = false;
  metrics.setGauge('mqtt_up', {}, 0);
  log.warn({ mod: 'mqtt' }, 'connection closed');
});
client.on('offline', () => {
  connected = false;
  metrics.setGauge('mqtt_up', {}, 0);
  log.warn({ mod: 'mqtt' }, 'offline — push fallback unavailable');
});

function publishUserPush(userId, payload, publishOpts = { qos: 1, retain: false }) {
  const topic = `user/${userId}/inbox`;
  const message = typeof payload === 'string' ? payload : JSON.stringify(payload);

  client.publish(topic, message, publishOpts, (err) => {
    if (err) {
      // OBS-02: a failed fallback push is counted per stage so a broken
      // broker shows up as a rate, not as a silent delivery gap.
      metrics.inc('notify_failures_total', { stage: 'mqtt' }, 1);
      log.error({ mod: 'mqtt' }, 'publish error for user', userId, err);
    }
  });
}

function isConnected() {
  return connected;
}

module.exports = { publishUserPush, client, isConnected };
