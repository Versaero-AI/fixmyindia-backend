// src/lib/mqtt.js
const mqtt = require('mqtt');

const url = process.env.MQTT_URL || 'mqtt://localhost:1883';
const opts = {
  username: process.env.MQTT_USERNAME,
  password: process.env.MQTT_PASSWORD,
  rejectUnauthorized: process.env.MQTT_REJECT_UNAUTHORIZED !== 'false'
};

const client = mqtt.connect(url, opts);

client.on('connect', () => console.log('[mqtt] connected to', url));
client.on('reconnect', () => console.log('[mqtt] reconnecting'));
client.on('error', (err) => console.error('[mqtt] error', err));
client.on('close', () => console.log('[mqtt] closed'));

function publishUserPush(userId, payload, opts = { qos: 1, retain: false }) {
  const topic = `user/${userId}/inbox`;
  const message = typeof payload === 'string' ? payload : JSON.stringify(payload);
  client.publish(topic, message, opts, (err) => {
    if (err) console.error('[mqtt] publish error', err);
  });
}

module.exports = { publishUserPush, client };
