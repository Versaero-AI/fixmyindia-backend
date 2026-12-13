# Realtime Event Architecture

City-wide realtime events for FixMyIndia: **REST for requests, WebSockets for
live updates, Postgres as the source of truth, Redis for fan-out, a
transactional outbox so no event is ever lost, and MQTT only as a push
fallback for devices with no live socket.**

This document is the contract: event envelope, event catalogue, channel
permissions, the WebSocket wire protocol, the recovery (snapshot → subscribe →
resume) flow, and the operational knobs.

- WS server: `ws-server.js` (default port `4001`)
- API server: `src/server.js` (default port `4000`)
- Event core: `src/lib/events/` (envelope, scopes, authorization, bus, outbox)
- Outbox worker: `src/workers/outbox.worker.js` (+ `src/workers/run.js`)

---

## 1. Data flow

```
mutation (REST) ──same DB transaction──▶ Postgres rows + OutboxEvent rows
                                              │
                              outbox worker (SKIP LOCKED, retries)
                                              │
                                              ▼
                              Redis stream  evts:<scope>   (durable, replayable)
                              Redis pub/sub evt:<scope>    (live fan-out)
                                              │
                    ┌─────────────────────────┴───────────────────────┐
                    ▼                                                 ▼
          ws-server (subscribed sockets)              REST GET /realtime/snapshot
          live frames + resume replay                 state + cursor for recovery
                    │
                    └─ no live socket & notification.created ─▶ MQTT user/<id>/inbox
```

Design rules:

1. **One path.** Every delivered event went through the outbox → bus → Redis.
   There is no direct "publish to a user" shortcut anymore.
2. **Same-transaction events.** `enqueue(tx, …)` runs inside the mutation's
   Prisma transaction: an event exists iff the change that caused it committed.
3. **Clients never publish.** The WebSocket accepts only control frames
   (`subscribe`, `unsubscribe`, `subscriptions`, `resume`, `ack`, `ping`).
   Domain events are server-originated only.
4. **Postgres is truth.** Streams are a bounded replay window (500 events per
   scope), not a database. When the window is gone, clients re-snapshot over
   REST.

---

## 2. Event envelope

Every event is a JSON object with exactly these fields:

```json
{
  "eventId":   "0f0f9a1e-…",            // stable UUID, used for dedupe/resume
  "type":      "report.created",        // registry key, validated (§3)
  "version":   1,                       // schema version of this event type
  "occurredAt":"2026-12-13T07:19:32.993Z",
  "actorId":   null,                    // UUID or null (null for anonymous)
  "entityType":"post",
  "entityId":  "c8b1c91b-…",
  "scope":     "district:Kanpur",       // primary scope (the frame may target more)
  "payload":   { "postId": "…", "category": "roads", "district": "Kanpur" }
}
```

Enforced by `src/lib/events/envelope.js` — not by call sites:

| Rule | Behaviour |
|---|---|
| Unknown `type` | rejected (publish throws, outbox row is marked `failed`) |
| Payload allow-list | keys not listed for the type are **dropped** before publish |
| Secret scrubbing | recursive removal of anything matching `phone|otp|password|secret|token|jwt|…|reasonText|internal|lastError|ciphertext|…` at any depth |
| Anonymous author | `actorId` is forced to `null` |
| Size cap | whole envelope ≤ 8 KB, text previews capped at 200 chars |

**What never appears in an event payload:** private user data (phone numbers,
KYC data), internal moderation notes / `reasonText`, confidential government
information, and the contents of private conversations (chat messages are
ciphertext delivered only to conversation participants over their own channel
and REST endpoint).

---

## 3. Event catalogue

12 event types. "Scopes" lists where the event is written (all scopes listed
are published to; a socket receives it if it is subscribed to any of them).

| Type | v | Emitted by | Scopes | Payload keys |
|---|---|---|---|---|
| `report.created` | 1 | `POST /posts` | district, state, report, author `user:` | `postId, category, lat, lng, state, district, pincode, status, isAnonymous, descriptionPreview, createdAt` |
| `report.confirmed` | 1 | `POST/DELETE /posts/:id/confirm` (idempotent) | report, district, state | `postId, confirmed, totalConfirms, district, state` |
| `report.voted` | 1 | `POST /votes/:postId` | report, district, state | `postId, vote, score, district, state` |
| `comment.created` | 1 | `POST /comments` | report, district, state | `commentId, postId, textPreview, authorId, createdAt, district, state` |
| `comment.removed` | 1 | moderation `remove_comment` | report, district, state (else moderation:queue) | `commentId, postId, actionId, district, state` |
| `report.status_changed` | 1 | moderation removal (`field:"status"`) and govt status updates (`field:"govtStatus"`) | report, district, state | `postId, field, from, to, district, state` |
| `report.resolved` | 1 | `POST /govt/posts/:id/status` (`resolved`) | report, district, state | `postId, govtStatus, district, state, resolvedAt` |
| `report.rejected` | 1 | `POST /govt/posts/:id/status` (`rejected`) | report, district, state | `postId, govtStatus, district, state` |
| `report.assigned` | 1 | `POST /moderation/reports/:id/assign` | moderation:queue + assignee `user:` | `moderationReportId, targetType, targetId, reasonCode, assigneeId, assigneeRole, assignedBy` |
| `moderation.report_created` | 1 | `POST /moderation/report` | moderation:queue | `reportId, targetType, targetId, reasonCode` — **no reporter free text** |
| `moderation.action_taken` | 1 | `POST /moderation/reports/:id/resolve` | moderation:queue | `actionId, action, targetType, targetId, reportId` — **no internal note** |
| `notification.created` | 1 | notification service (comments, mentions, govt updates, support replies, moderation, assignment) | recipient `user:` only | `notificationId, category, title, body, data` |

Every mutation that emits an event also writes its notification rows in the
**same transaction** (when applicable), so notifications and events cannot
diverge.

`notification.created` is delivered to legacy clients in the old shape
(§5.4); new events are delivered as the raw envelope.

---

## 4. Channels (scopes) and permissions

Scope grammar: `<kind>:<id>` — parsed by `src/lib/events/scopes.js`.
Authorisation lives in `src/lib/events/authorization.js` and is used by **both**
the WebSocket subscribe path and `GET /realtime/snapshot`, so a snapshot can
never reveal more than a subscription could.

| Scope | Who may subscribe | Authorisation source |
|---|---|---|
| `user:<id>` | the owner only | verified JWT id — never a client claim |
| `district:<name>` | any authenticated user, but only if the district exists on at least one visible (`status != removed`) post | `Post.district` in DB |
| `state:<name>` | same rule as district | `Post.state` in DB |
| `report:<postId>` | any authenticated user while the post is not removed; a **removed** post is limited to its author and moderators/admins | `Post` row in DB |
| `conversation:<id>` | participants only (staff are not auto-participants) | `ConversationParticipant` row |
| `moderation:queue` | exactly the roles that can call `GET /moderation/reports` (`moderator`, `admin`) — no new permissions are invented | role from a fresh DB read |

Anti-enumeration: **every** failure returns the same
`{ "type": "error", "code": "denied" }` — "does not exist" and "not allowed"
are indistinguishable, over both WS and REST.

On connect each socket is implicitly subscribed to its own `user:<id>` channel,
so pre-existing clients that never send `subscribe` keep receiving
notifications exactly as before.

---

## 5. WebSocket protocol

### 5.1 Connecting

```text
ws://host:4001/?token=<JWT>            # legacy (query strings land in access logs)
ws://host:4001/                        # + one of:
                                       #   Authorization: Bearer <JWT>
                                       #   Sec-WebSocket-Protocol: fixmyindia.v1, <JWT>
```

Token precedence (`src/lib/ws-auth.js`): `Authorization: Bearer` →
`Sec-WebSocket-Protocol` (browsers cannot set headers on an upgrade) → legacy
`?token=`. A present-but-wrong `Authorization` scheme fails closed instead of
falling back. The negotiated subprotocol is always the fixed string
`fixmyindia.v1` — a JWT offered as a subprotocol is **never** echoed back into
the handshake response.

Handshake validation, in order: origin allowlist (`CORS_ORIGINS`, non-browser
clients with no `Origin` are allowed) → per-IP connection rate limit → JWT
signature → user exists in DB → status not banned/deleted/disabled. Roles are
always read fresh from the database, never trusted from the token.

Close codes:

| Code | Meaning |
|---|---|
| `4001` | no token |
| `4002` | invalid token |
| `4003` | token payload without a user id |
| `4004` | user not found |
| `4005` | banned/deleted |
| `4006` | disabled |
| `1001` | graceful server shutdown |
| `1011` | unexpected server error |

### 5.2 Client → server frames

Max frame size **4 KB**; unknown/malformed frames are rejected, not ignored.

```jsonc
{ "type": "ping" }                                             // → pong
{ "type": "subscribe",   "scope": "district:Kanpur", "reqId": 1 }
{ "type": "unsubscribe", "scope": "district:Kanpur", "reqId": 2 }
{ "type": "subscriptions", "reqId": 3 }                        // list my scopes
{ "type": "resume", "scope": "district:Kanpur", "lastEventId": "1765612345678-0",
  "limit": 50, "reqId": 4 }                                    // replay after a cursor
{ "type": "ack", "messageId": "<chat message id>", "event": "read",
  "deviceId": "optional" }                                     // chat delivery/read receipt
```

Limits (env-tunable, defaults in parentheses): 50 subscriptions per socket,
60 subscribe frames/min/socket, 120 frames/10s/socket, 30 handshakes/10s/IP.

### 5.3 Server → client frames

```jsonc
{ "type": "connected", "userId": "…", "socketId": "…", "sessionId": "…",
  "nodeId": "…", "scopes": ["user:…"] }                        // hello

{ "type": "subscribed", "scope": "district:Kanpur",
  "lastEventId": "1765612345678-0", "reqId": 1 }               // cursor BEFORE live events

{ "type": "unsubscribed", "scope": "…", "reqId": 2 }
{ "type": "subscriptions", "scopes": ["…"], "reqId": 3 }
{ "type": "pong", "ts": 1765612345678 }

{ "type": "replayed", "scope": "…", "count": 12,
  "lastEventId": "…", "hasMore": false, "expired": false, "reqId": 4 }

{ "type": "error", "code": "denied", "scope": "…", "reqId": 1 }
{ "type": "ack:ok", "messageId": "…", "event": "read" }
```

Error codes: `denied` (indistinguishable not-found/not-allowed),
`rate_limited`, `too_many_subscriptions`, `bad_json`, `bad_shape`,
`unknown_type`, `frame_too_large`, `server_error`.

### 5.4 Event frames

Live events (and replayed ones) are the envelope of §2 plus a resume cursor:

```jsonc
{ "eventId": "…", "type": "report.voted", "version": 1, "occurredAt": "…",
  "actorId": "…", "entityType": "post", "entityId": "…",
  "scope": "district:Kanpur",
  "payload": { "postId": "…", "vote": 1, "score": 4, "district": "Kanpur" },
  "streamId": "1765612345678-0" }        // ← use as lastEventId for `resume`
```

`notification.created` keeps its legacy shape for existing clients:

```jsonc
{ "type": "notification", "id": "…", "category": "comment",
  "title": "…", "body": "…", "data": { }, "sentAt": 1765612345678,
  "eventId": "1765612345678-0", "eventType": "notification.created" }
```

### 5.5 Delivery semantics

- Fan-out is **per subscription**: a socket only receives scopes it asked for
  (plus its own `user:` channel). Nothing is broadcast to everyone.
- Multi-instance: every `ws-server` node subscribes to the Redis pattern
  `evt:*` and forwards only to its local sockets, so scaling nodes scales
  delivery; `fan-out reaches a second instance` is covered by tests.
- Heartbeat: server ping/pong every 30 s (dead sockets are terminated), and
  the same tick refreshes the `socket:<id>` Redis keys a sweeper uses to drop
  registry entries of crashed nodes.

---

## 6. Recovery: snapshot → subscribe → resume

Streams retain the last **500 events per scope** (`STREAM_MAXLEN`). Recovery
never depends on the stream alone:

```http
GET /realtime/snapshot?scopes=district:Kanpur,report:<postId>
Authorization: Bearer <JWT>
```

```jsonc
{
  "scopes": [
    { "scope": "district:Kanpur",
      "cursor": "1765612345678-0",          // captured BEFORE the state read
      "state":  { "posts": [ /* paginated active feed, anonymous authors masked */ ] } }
  ],
  "denied": ["report:<postId>"],            // same single code as WS `denied`
  "takenAt": "2026-12-13T07:19:32.993Z"
}
```

Client flow (race-free by construction):

1. `GET /realtime/snapshot?scopes=…` — apply `state` to the UI, remember `cursor`.
2. Open the WebSocket and `subscribe` to the same scopes.
3. Send `resume` per scope with `lastEventId = cursor`.
4. Apply replayed events, **deduplicating by `eventId`** against what the
   snapshot already contains (the cursor is taken before the state read, so
   overlap is expected and harmless; nothing can fall in between).
5. From then on, live frames carry `streamId` — keep it as the resume cursor.

State per scope mirrors the existing REST queries:

| Scope | `state` |
|---|---|
| `district:` / `state:` | `{ posts: [...] }` — active feed, anonymous authors masked |
| `report:` | `{ post, score, totalConfirms, comments }` |
| `user:` | `{ notifications, unread }` — own channel only |
| `conversation:` | `{ messages }` — participants only, ciphertext as-is |
| `moderation:queue` | `{ reports }` — moderators/admins only |

Expired history: `resume` answers `{"type":"replayed","expired":true}` when the
requested cursor has been trimmed out of the retained window — the client must
re-run the snapshot flow instead of silently skipping events. `hasMore:true`
means page again with the returned `lastEventId` (bounded batches, ≤ 200
events per request).

Rate limit: `GET /realtime/snapshot` has its own limiter (120 per 5 min per
IP) so legitimate reconnects are not throttled by the tighter sensitive-API
limits.

---

## 7. Transactional outbox

`src/lib/events/outbox.js` inserts the event row **inside the caller's
transaction**; `src/workers/outbox.worker.js` publishes it afterwards.

Row lifecycle:

```
pending ──claim (FOR UPDATE SKIP LOCKED)──▶ processing ──publish ok──▶ published
   ▲                                          │
   └── retry, exponential backoff (500ms…30s) ┘   attempts ≥ 10 ──▶ failed (logged)
```

- **No loss on Redis outage:** while Redis is unreachable the row stays
  `pending`/`processing` and is retried; publishing is wrapped in a timeout so
  a dead Redis can never stall the loop. ioredis queues commands while offline.
- **Multi-instance safe:** claims use `SKIP LOCKED`, so N API replicas drain
  the same table without double-publishing; rows left `processing` by a crashed
  worker are recovered after 2 minutes.
- **Duplicates are safe:** `eventId` is the row id and is stable — consumers
  dedupe on it (the outbox may legitimately republish after a crash between
  "publish" and "mark published").
- **Worker topology:** in-process inside the API by default
  (`OUTBOX_WORKER=false` disables it), standalone via `npm run start:worker`,
  PM2 app `fixmyindia-worker`, or `docker compose --profile worker up`.
- **MQTT fallback:** only for `notification.created` on a `user:` scope when
  the recipient has no live socket — published to `user/<id>/inbox`, never for
  public events, and never able to fail the event itself.

---

## 8. Operations

Endpoints:

| Endpoint | Server | Purpose |
|---|---|---|
| `GET /healthz` | API + WS | liveness |
| `GET /readyz` | API + WS | readiness (Redis ping with timeout; DB for API) |
| `GET /metrics` | API | Prometheus text format (dependency-free) |

Notable metrics: `ws_connections_total`, `ws_active_connections`,
`ws_upgrade_rejected_total{reason}`, `ws_conn_rejected_total{reason}`,
`ws_token_source_total{source}`, `ws_subscribes_total`,
`ws_subscribe_denied_total{reason}`, `ws_resumes_total{expired}`,
`ws_events_sent_total`, `outbox_published_total{type}`,
`outbox_failed_total{type}`, `outbox_rows{status}`, `mqtt_push_total{reason}`.

Environment (see `.env.example` for the full list): `JWT_SECRET` (required,
validated at boot), `CORS_ORIGINS` (CORS **and** WS origin allowlist),
`WS_PORT`, `WS_CONN_LIMIT` / `WS_MSG_LIMIT` / `WS_SUB_LIMIT` (+ window
variants), `OUTBOX_WORKER`, `OUTBOX_POLL_MS`, `REDIS_URL`, `MQTT_URL` /
`MQTT_USERNAME` / `MQTT_PASSWORD`.

Logging: JSON lines to stdout/stderr; every record passes through
`src/lib/redact.js`, so connection URLs lose their credentials and
secret-shaped keys (`password`, `token`, `authorization`, …) are masked before
serialization.

Security summary: origin allowlist on the upgrade, per-IP/socket/frame rate
limits, 4 KB frame cap with schema validation, server-side authorisation on
every subscribe/resume/snapshot, no client-published domain events, no
enumeration via error codes, graceful shutdown (1001) with worker recovery.

---

## 9. Running and testing locally

```bash
npm install                       # needs --allow-git=all (baileys → libsignal)
cp .env.example .env              # set JWT_SECRET (openssl rand -hex 32)

npm run dev                       # API on :4000 (nodemon)
npm run dev:ws                    # WS server on :4001
# or: docker compose up -d --build  (postgres+redis+mosquitto+migrate+api+ws)
#      docker compose --profile worker up -d   # dedicated outbox worker

npm test                          # unit tests (no DB needed)
npm run test:integration          # full-stack tests (needs local Postgres + Redis)
npm run bench                     # outbox drain + WS fan-out benchmark
```

Benchmark reference (local Postgres + Redis, single node, defaults):
outbox drain 1000/1000 rows in 7.3 s (**138 events/s**, 0 failed);
WS fan-out 40 sockets × 100 events = 4000 deliveries in 0.2 s
(**~19k deliveries/s**), end-to-end latency p50 4 ms / p95 12 ms / max 17 ms.

---

## 10. Known limits / future work

- **Persistent report following** (`report.follow`: notify me about this
  report even while I'm offline) is not implemented — today "following" a
  report means subscribing to `report:<postId>` while connected. It needs a
  `ReportFollower` table, a fan-out step in the outbox worker, and a new
  event type.
- Streams retain 500 events per scope; busy scopes rely on the snapshot path
  (by design), and `expired` tells the client when that is required.
- The outbox drain rate is bounded by `CLAIM_LIMIT` (25 rows/pass) and per-row
  DB round-trips; raise it if the benchmark number becomes a bottleneck.
- MQTT remains an anonymous, network-internal broker in the compose stack —
  production must enable `allow_anonymous false` + `password_file` (see
  `deploy/mosquitto.conf`).
