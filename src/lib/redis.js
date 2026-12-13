// src/lib/redis.js
// Shared Redis clients. Previously every module did `new Redis(url)` with no
// retry policy — a Redis blip silently dropped notifications. Here we:
//   - share one client (fewer connections)
//   - retry forever with backoff and queue commands while offline
//   - expose a typed client + a dedicated subscriber (ioredis requires a
//     separate connection for subscribe/psubscribe)
const Redis = require('ioredis');
const log = require('./logger');
const { redactUrl } = require('./redact');

const url = process.env.REDIS_URL || 'redis://localhost:6379';
const safeUrl = redactUrl(url); // never log the password embedded in REDIS_URL

function makeClient(name) {
  const client = new Redis(url, {
    // retry forever with capped exponential backoff
    retryStrategy: (times) => Math.min(times * 200, 5000),
    maxRetriesPerRequest: null, // keep commands queued while disconnected
    enableReadyCheck: true,
    lazyConnect: false
  });

  client.on('connect', () => log.info({ mod: 'redis', client: name }, 'connecting to', safeUrl));
  client.on('ready', () => log.info({ mod: 'redis', client: name }, 'ready'));
  client.on('error', (err) => {
    // Never let a Redis error crash the process; ioredis keeps retrying.
    log.error({ mod: 'redis', client: name }, err);
  });
  client.on('reconnecting', (ms) => log.warn({ mod: 'redis', client: name }, `reconnecting in ${ms}ms`));

  return client;
}

// General-purpose client (commands + publishes)
const redis = makeClient('main');
// Dedicated subscriber connection (ioredis blocks commands on a subscribed conn)
const redisSub = makeClient('sub');

// NOTE: publishing moved to the event bus + transactional outbox
// (src/lib/events/bus.js, src/workers/outbox.worker.js). The legacy
// `user:events:<id>` stream and its direct publish path were removed once
// every caller migrated, so there is a single, replayable event path.

/** Liveness probe for /readyz. Resolves true when PING succeeds in time. */
async function ping(timeoutMs = 2000) {
  try {
    const res = await Promise.race([
      redis.ping(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('redis ping timeout')), timeoutMs))
    ]);
    return res === 'PONG';
  } catch {
    return false;
  }
}

async function quit() {
  await Promise.allSettled([redis.quit(), redisSub.quit()]);
}

module.exports = { redis, redisSub, ping, quit };
