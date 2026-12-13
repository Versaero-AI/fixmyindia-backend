#!/usr/bin/env node
// scripts/bench-realtime.js — focused realtime pipeline benchmark.
//
//   npm run bench
//
// Two measurements against the LOCAL Postgres + Redis (no production data,
// no external services). It is not a load test: it answers "does the
// pipeline move data at a healthy rate on one node, and what is the
// end-to-end fan-out latency?" and prints the numbers for the ops notes.
//
//   A) outbox drain   — N committed OutboxEvent rows -> published to Redis
//   B) WebSocket fan-out — M sockets subscribed to one district scope,
//                          K events published, every socket must receive all K
//
// Knobs (env): BENCH_OUTBOX_ROWS (1000), BENCH_SOCKETS (40), BENCH_EVENTS (100)
//
// Everything the benchmark creates (user, post, outbox rows, Redis streams)
// is removed on exit — success or failure.

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'warn';

const crypto = require('crypto');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const jwt = require('jsonwebtoken');
const dotenv = require('dotenv');

dotenv.config({ quiet: true });

const ROOT = path.join(__dirname, '..');
const prisma = require('../src/config/prisma');
const { redis, quit: quitRedis } = require('../src/lib/redis');
const { startOutboxWorker } = require('../src/workers/outbox.worker');
const { publishToScope } = require('../src/lib/events/bus');
const { createEvent } = require('../src/lib/events/envelope');
const { scopeStream } = require('../src/lib/events/scopes');

const STAMP = crypto.randomUUID().slice(0, 8);
const DISTRICT = `Bench-District-${STAMP}`;
const SCOPE = `district:${DISTRICT}`;
const WS_PORT = Number(process.env.BENCH_WS_PORT || 4112);

const N_OUTBOX = Number(process.env.BENCH_OUTBOX_ROWS || 1000);
const N_SOCKETS = Number(process.env.BENCH_SOCKETS || 40);
const N_EVENTS = Number(process.env.BENCH_EVENTS || 100);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const percentile = (sorted, p) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0;

let user = null;
let post = null;
let wsChild = null;
const sockets = [];

async function cleanup() {
  for (const ws of sockets) {
    try { ws.terminate(); } catch { /* ignore */ }
  }
  if (wsChild) {
    try { wsChild.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(400);
  }
  try {
    await prisma.outboxEvent.deleteMany({ where: { scope: SCOPE } });
    if (post) await prisma.comment.deleteMany({ where: { postId: post.id } }).catch(() => {});
    if (post) await prisma.postVote.deleteMany({ where: { postId: post.id } }).catch(() => {});
    if (post) await prisma.post.delete({ where: { id: post.id } }).catch(() => {});
    if (user) await prisma.notification.deleteMany({ where: { userId: user.id } }).catch(() => {});
    if (user) await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
    await redis.del(scopeStream(SCOPE)).catch(() => {});
    await redis.del(`user:sockets:${user ? user.id : 'none'}`).catch(() => {});
  } catch (err) {
    console.error('cleanup error:', err.message);
  }
}

function startWsServer() {
  const child = spawn(process.execPath, ['ws-server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      WS_PORT: String(WS_PORT),
      // the bench opens N_SOCKETS connections from 127.0.0.1 at once
      WS_CONN_LIMIT: String(Math.max(60, N_SOCKETS * 4))
    },
    stdio: ['ignore', 'inherit', 'inherit']
  });
  return child;
}

async function waitForWs(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${WS_PORT}/healthz`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await sleep(150);
  }
  throw new Error('ws-server did not become healthy');
}

function openSocket(token, scope, idx) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}?token=${encodeURIComponent(token)}`);
    const state = { ws, received: 0, latencies: [], done: false };
    const timer = setTimeout(() => reject(new Error(`socket ${idx} timed out`)), 15000);

    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      reject(new Error(`socket ${idx} handshake HTTP ${res.statusCode}`));
    });
    ws.on('error', (err) => { clearTimeout(timer); reject(err); });
    ws.on('close', () => { clearTimeout(timer); });
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'connected') {
        ws.send(JSON.stringify({ type: 'subscribe', scope, reqId: idx }));
        return;
      }
      if (msg.type === 'subscribed' && msg.scope === scope) {
        clearTimeout(timer);
        resolve(state);
        return;
      }
      if (msg.type === 'error' && msg.code === 'denied') {
        clearTimeout(timer);
        reject(new Error(`socket ${idx} subscription denied`));
        return;
      }
      if (msg.scope === scope && msg.eventId && publishedAt.has(msg.eventId)) {
        state.received += 1;
        state.latencies.push(Date.now() - publishedAt.get(msg.eventId));
      }
    });
  });
}

const publishedAt = new Map(); // eventId -> Date.now() at publish

// ---------------------------------------------------------------------------
async function benchOutbox() {
  console.log(`\n[outbox] inserting ${N_OUTBOX} committed rows...`);
  const now = new Date();
  const rows = Array.from({ length: N_OUTBOX }, (_, i) => {
    const env = createEvent({
      type: 'report.created',
      entityType: 'post',
      entityId: `bench-${i}`,
      scope: SCOPE,
      payload: {
        postId: `bench-${i}`,
        category: 'roads',
        district: DISTRICT,
        state: 'Bench-State',
        status: 'active',
        isAnonymous: false,
        createdAt: now.toISOString()
      },
      occurredAt: now
    });
    return {
      id: env.eventId,
      type: env.type,
      version: env.version,
      occurredAt: now,
      actorId: null,
      entityType: env.entityType,
      entityId: env.entityId,
      scope: SCOPE,
      scopes: [SCOPE],
      payload: env.payload,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: now
    };
  });

  await prisma.outboxEvent.createMany({ data: rows });

  const worker = startOutboxWorker({ intervalMs: 50 });
  const t0 = Date.now();
  let published = 0;
  let failed = 0;
  const timeoutAt = t0 + 120000;

  while (Date.now() < timeoutAt) {
    const counts = await prisma.outboxEvent.groupBy({
      by: ['status'],
      where: { scope: SCOPE },
      _count: true
    });
    published = counts.find((c) => c.status === 'published')?._count || 0;
    failed = counts.find((c) => c.status === 'failed')?._count || 0;
    if (published + failed >= N_OUTBOX) break;
    await sleep(100);
  }
  const elapsedMs = Date.now() - t0;
  await worker.stop();

  const rate = Math.round((published / elapsedMs) * 1000);
  console.log(
    `[outbox] ${published}/${N_OUTBOX} published in ${(elapsedMs / 1000).toFixed(1)}s ` +
    `(${rate} events/s) — failed: ${failed}`
  );
  if (published < N_OUTBOX) throw new Error(`outbox bench incomplete: ${published}/${N_OUTBOX}`);
  return { published, elapsedMs, rate, failed };
}

// ---------------------------------------------------------------------------
async function benchFanout() {
  console.log(`\n[fanout] starting ws-server on :${WS_PORT}`);
  wsChild = startWsServer();
  await waitForWs();

  const token = jwt.sign(
    { id: user.id, phone: user.phone, roles: ['USER'] },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );

  console.log(`[fanout] connecting ${N_SOCKETS} sockets and subscribing to ${SCOPE}`);
  for (let i = 0; i < N_SOCKETS; i++) {
    sockets.push(await openSocket(token, SCOPE, i));
  }

  const envelopes = Array.from({ length: N_EVENTS }, (_, i) =>
    createEvent({
      type: 'report.voted',
      entityType: 'post',
      entityId: `bench-vote-${i}`,
      scope: SCOPE,
      actorId: user.id,
      payload: { postId: `bench-vote-${i}`, vote: 1, score: i, district: DISTRICT }
    })
  );

  console.log(`[fanout] publishing ${N_EVENTS} events to ${N_SOCKETS} sockets...`);
  const t0 = Date.now();
  for (const env of envelopes) {
    publishedAt.set(env.eventId, Date.now());
    await publishToScope(SCOPE, env);
  }
  const publishMs = Date.now() - t0;

  const target = N_SOCKETS * N_EVENTS;
  const deadline = t0 + 60000;
  let received = 0;
  while (Date.now() < deadline) {
    received = sockets.reduce((n, s) => n + s.received, 0);
    if (received >= target) break;
    await sleep(50);
  }
  const elapsedMs = Date.now() - t0;

  const all = sockets.flatMap((s) => s.latencies).sort((a, b) => a - b);
  const rate = Math.round((received / elapsedMs) * 1000);

  console.log(
    `[fanout] ${received}/${target} deliveries in ${(elapsedMs / 1000).toFixed(1)}s ` +
    `(${rate} deliveries/s; publish loop ${publishMs}ms for ${N_EVENTS} events)`
  );
  console.log(
    `[fanout] end-to-end latency p50 ${percentile(all, 50)}ms  ` +
    `p95 ${percentile(all, 95)}ms  p99 ${percentile(all, 99)}ms  max ${all[all.length - 1] ?? 0}ms`
  );
  if (received < target) throw new Error(`fan-out incomplete: ${received}/${target}`);
  return { received, target, elapsedMs, rate, publishMs, all };
}

// ---------------------------------------------------------------------------
(async () => {
  try {
    if (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'change-me') {
      throw new Error('JWT_SECRET must be set (copy .env.example -> .env)');
    }

    user = await prisma.user.create({
      data: {
        phone: `9${Date.now()}${Math.floor(Math.random() * 1000)}`,
        role: 'user',
        displayName: `Bench-${STAMP}`,
        status: 'active'
      }
    });
    post = await prisma.post.create({
      data: {
        userId: user.id,
        imageUrl: 'http://example.com/bench.jpg',
        description: 'bench fixture',
        category: 'roads',
        lat: 21.0,
        lng: 79.0,
        state: 'Bench-State',
        district: DISTRICT,
        status: 'active',
        isAnonymous: false
      }
    });

    const outbox = await benchOutbox();
    const fanout = await benchFanout();

    console.log('\n=== bench summary ===');
    console.log(`outbox drain      : ${outbox.rate} events/s (${outbox.published} rows, ${outbox.failed} failed)`);
    console.log(`ws fan-out        : ${fanout.rate} deliveries/s (${fanout.target} total)`);
    console.log(`ws publish loop   : ${Math.round((fanout.publishMs / N_EVENTS) * 1000)}µs/event`);
    const sorted = [...fanout.all].sort((a, b) => a - b);
    console.log(`ws latency p50/p95: ${percentile(sorted, 50)}ms / ${percentile(sorted, 95)}ms`);
    process.exitCode = 0;
  } catch (err) {
    console.error('\nbench failed:', err.message);
    process.exitCode = 1;
  } finally {
    await cleanup();
    try { await quitRedis(); } catch { /* ignore */ }
    try { await prisma.$disconnect(); } catch { /* ignore */ }
    try { require('../src/lib/mqtt').client.end(true); } catch { /* ignore */ }
    // mqtt/redis handles keep the loop alive otherwise
    setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
  }
})();
