# Phase 2.0 Baseline Audit — FixMyIndia Backend

| | |
|---|---|
| **Repository** | `Versaero-AI/fixmyindia-backend` |
| **Branch** | `feat/gap-closure-production-readiness` |
| **HEAD at audit** | `b6bb187` (working tree clean, `origin/main` = `da10a53` untouched) |
| **Audit mode** | Strictly read-only. No application code, configuration, migrations, dependencies or Docker files were modified. No tests were executed as part of this audit; every claim below is backed by file/line evidence read from the source. Prior test/CI evidence (300/300 suite, CI run `49454321072`) is cited only as Phase 1 history, not as a result of this audit. |
| **Scope** | (1) Database integrity (2) Runtime resilience (3) Observability (4) API correctness (5) Performance/scalability (6) Privacy & abuse prevention |

**Status vocabulary**

- **Confirmed** — the code as written proves the behavior; a reproduction scenario is given.
- **Potential** — the code path exists and the risk is real, but triggering it requires conditions that could not be proven statically (concurrency timing, production volume, external dependency behavior).
- **Recommendation** — improvement with no current defect proven.

**Severity** — Critical / High / Medium / Low / Informational as defined per finding.

---

## 1. Executive summary

Phase 1 hardened the security perimeter: production config fail-fast, DB-backed role/status checks on every authenticated request, Redis fail-closed OTP/rate-limiting/WebSocket tickets, single-use WS ticket handshake, private/public file access control, and a green CI production smoke test. This audit finds that the **next layer — operational reliability, data integrity, observability, API consistency, scale, and privacy lifecycle — has systemic gaps**, not isolated bugs.

Headline conclusions:

1. **Transactions are almost absent.** There is exactly **one** `prisma.$transaction` in the entire codebase (`src/modules/moderation/moderation.routes.js:108`). At least six multi-step write sequences commit step-by-step; a failure after the first commit returns HTTP 500 for a write that *succeeded*, which makes client retries produce duplicates (chat messages, comments, support replies). [DB-01, API-01]
2. **A client-controlled primary key allows device takeover.** `POST /devices/register` upserts `Device` by an attacker-chosen `id` and overwrites `userId` with no ownership check (`device.routes.js:23-42`), breaking delivery-receipt integrity and locking the victim out of their own unregister path. [DB-02]
3. **Account deletion is cosmetic.** `POST /users/me/delete-request` flips a status flag and nulls display fields; phone, KYC documents/hashes, messages, posts and consents are retained forever, and **no purge/retention job exists anywhere** (repo-wide `deleteMany` grep returns only follow-unfollow and block-unblock). [DB-08 / PRIV-01]
4. **Abuse surfaces are unlimited.** `/moderation/report`, `/support/tickets`, `/devices/register` and most read endpoints sit behind **no rate limiter at all** (`server.js:114-133` mounts only `/auth`, `/auth/request-otp`, `/storage`, `/admin` with limiters), and reports have neither a unique constraint nor a target-existence check. [API-07, PRIV-03]
5. **Observability stops at the infrastructure layer.** There are no request correlation IDs, **no per-request access logs**, and metrics cover only HTTP counters/histograms and WebSocket lifecycle — nothing for auth failures, OTP outcomes, rate-limit trips, file-access denials, DB errors, or WS handshake refusals. In a production incident an operator cannot reconstruct what a single request did. [OBS-01, OBS-02]
6. **The hot feed path has zero indexes.** `Post` and `Comment` models contain no `@@index` at all (`schema.prisma:120-171`); the public feed (`where status + state/district, orderBy createdAt desc`) is a sequential scan that degrades linearly with table size. [DB-05, PERF-02]
7. **Privacy features are half-built:** `ConversationMute` exists in the schema but is referenced nowhere in application code (mute enforcement is a literal `// TODO` at `service.js:62`); blocks are enforced in follow/chat/notifications but **not** in commenting or profile viewing; admin role/status changes leave **no audit trail**. [PRIV-05, PRIV-02, PRIV-04]

**Quantitative snapshot:** ~40 findings (1 High-priority cluster on deletion, 1 High on device takeover, ~12 Medium-High on integrity/abuse, ~15 Medium, rest Low/Informational), against ~7,400 lines of application code and 300 existing tests that (per Phase 1 CI) all pass — the existing suite covers security regressions well but has **no coverage** for transactions, races, pagination bounds on the endpoints listed below, deletion/retention, or admin audit.

---

## 2. Existing controls that are already working

These are proven by code and, where noted, by the Phase 1 test suite/CI. They anchor the remediation plan and are listed again in §8 as do-not-change.

| # | Control | Evidence |
|---|---|---|
| C-1 | **Config fail-fast** before anything binds: missing/weak `JWT_SECRET`, weak `KYC_DOC_HMAC_KEY`, production CORS allowlist validation, OTP store mode validation — all `process.exit(1)` | `src/lib/config.js:5-113`, invoked at `server.js:9` and `ws-server.js:31` |
| C-2 | **Roles and account status rebuilt from the DB on every request**; JWT `roles` claims never trusted (30-day tokens stay safe under demotion/ban) | `middleware/auth.js:11-21` (`rolesFromDbRole`), `:41-72` (fresh `findUnique` + status gates), same for `authAllowDisabled` `:98-128` and `optionalAuth` `:152-164` |
| C-3 | **OTP store fails closed**: atomic Lua issue/verify scripts, 5-minute TTL, 5 attempts, 30 s per-number generation throttle, 503 on store unavailability, no per-process fallback in production | `lib/otpStore.js:116-160`, `lib/otp.js:6-8`, `auth.routes.js:71-95,107-124`, config guard `config.js:101-113` |
| C-4 | **Rate limiting fails closed in production** via shared Redis (`RedisRateStore` returns over-budget on any store error, with 30 s log throttling) | `middleware/rateLimit.js:51-117`, `:20-22` (production-only Redis mode) |
| C-5 | **WS handshake hardening**: origin allowlist at handshake, 64 KB frame cap, per-IP Redis-shared handshake limiter (fail-closed), single-use atomic ticket redemption (GET+DEL script), fresh DB status check with default-deny, no `?token=` JWT fallback | `ws-server.js:114-132, 237-274, 279-325` |
| C-6 | **Graceful HTTP shutdown**: SIGTERM/SIGINT drain, Redis quit → Prisma disconnect, 10 s forced-exit backstop, idempotent guard | `server.js:170-203` |
| C-7 | **Health separation**: `/healthz` never touches dependencies; `/readyz` checks DB + Redis with a bounded Redis ping and returns 503 on failure | `server.js:73-93`, `lib/redis.js:153-163` |
| C-8 | **File access control** (Phase 1): `/files` served only from `Upload.visibility` policy; posts/avatars/messages validate upload paths server-side (public-only for feed, owner-only for chat media) | `server.js:63-66`, `post.routes.js:42-54`, `user.routes.js:311-325`, `chat.routes.js:250-259` |
| C-9 | **KYC hardening**: bounded 15 s single-attempt provider call (no retries → no double-submit), doc-hash duplicate detection incl. race mapped to 409 (P2002), allowlisted response fields (no `docHash`/`docMeta` leakage), 10 MB in-memory cap, magic-byte content validation | `user.routes.js:30-33, 470-480, 674-686, 700-775`, sanitized provider logging `lib/providerLog.js` |
| C-10 | **Anonymous-post masking in feed and detail reads** (`user`/`userId` nulled) | `post.routes.js:144-155, 191-197` |
| C-11 | **Block filtering in the notification pipeline** (both directions, before any row is created) | `notifications/service.js:42-60` |
| C-12 | **Moderation resolve is transactional with an atomic claim** — the only correct multi-step write in the repo: loser of a moderator race gets 409, failed target update rolls back the claim, P2025 mapped to 404, `ModerationAction` audit row written | `moderation.routes.js:103-179` |
| C-13 | **Shared pagination helper** rejects malformed/out-of-range limits (cap 100) *before* any query | `lib/pagination.js:17-52` |
| C-14 | **Idempotent upserts** for votes, follows, blocks, KYC rows; unique constraints on `(postId,userId)`, `(followerId,followingId)`, `(blockerId,blockedId)`, `(docType,docHash)`, `(conversationId,userId)`, `(userId)` for `UserKyc`, `phone`, `username`, `storageName` | `vote.routes.js:18-28`, `follow.routes.js:44-57`, `user.routes.js:919-928`, `schema.prisma:11,12,115,159,208,234,292,418,432` |
| C-15 | **Profile privacy gate** applied to profile page, follower/following lists and E2EE key fetch (owner-or-staff) | `lib/profilePrivacy.js:17-22`, `user.routes.js:886-888,1104-1106` |
| C-16 | **Response-size and payload bounds**: JSON body 10 MB, KYC multer 10 MB, chat ciphertext 64 KB, WS frames 64 KB, Redis event streams `MAXLEN ~200` | `server.js:60`, `user.routes.js:17`, `chat.routes.js:15,236-238`, `ws-server.js:65`, `redis.js:95-100` |
| C-17 | **Redis clients purpose-built**: shared client (queue-while-offline), dedicated subscriber, and a **fail-fast client with `withTimeout`** for all security decisions | `lib/redis.js:36-80`, used at `user.routes.js:372-376`, `rateLimit.js:81-85`, `ws-server.js:255-288` |
| C-18 | **JSON 404 + global JSON error handler** with production message redaction (`err.message` never leaks in production) | `server.js:136-150` |
| C-19 | **Helmet, explicit CORS allowlist** (never reflects arbitrary origins), request metrics middleware with route normalization (bounded label cardinality) | `server.js:39-58`, `lib/metrics.js:77-93` |
| C-20 | **WS liveness hygiene**: ping/pong heartbeat with dead-socket termination, Redis-backed stale-socket sweeper using `SCAN` (not `KEYS`), node-local socket registry so nodes never evict each other | `ws-server.js:179-203, 425-437` |

---

## 3. Confirmed gaps (findings)

> Every finding below is **Confirmed** unless its Status column says otherwise. "Regression tests" lists tests that must exist before/with the fix. "Migration/dependency" notes whether a Prisma migration or another fix is required.

### 3.1 Database integrity

---

**P2-DB-01 — Multi-step writes are unprotected (single `$transaction` in the codebase)**
- **Category:** DB integrity · **Severity:** High · **Status:** Confirmed
- **Affected:** repo-wide; representative sites — `src/modules/chat/chat.routes.js:279-305` (message create → conversation update → notify), `src/modules/comments/comment.routes.js:31-104` (comment create → owner notification → mention notifications), `src/modules/support/support.routes.js:165-199` (support message → notification), `src/modules/users/user.routes.js:829-844` (deactivate old keys → create new key), `src/modules/govt/govt.routes.js:130-151` (post update → notification). Only transaction: `src/modules/moderation/moderation.routes.js:108`.
- **Evidence / repro:** `grep -rn '\$transaction' src/ ws-server.js` → exactly one hit. In `chat.routes.js`, if `conversation.update` (line 292) fails after `message.create` (line 279), the catch at 307-310 returns `500` although the message is committed; the client retries `POST .../messages` and a **duplicate message** is stored. Same pattern: `comment.routes.js` throws after `comment.create` (line 31) → 500 + duplicate comment on retry.
- **Impact:** Partial failure states, duplicate content on retry, notifications referencing writes that "failed" per the client; inconsistent `updatedAt` on conversations.
- **Remediation:** Wrap commit-worthy steps in `$transaction`; perform notification/publish side effects **after** the transaction commits (or make them idempotent with a dedupe key). Adopt the `moderation.routes.js:108` pattern as the house style.
- **Regression tests:** simulate a failure between step 1 and step 2 (mock the second call to throw) and assert: no partial row, HTTP status matches reality, retry produces exactly one row.
- **Migration/dependency:** none (code-only).

---

**P2-DB-02 — Device takeover via client-controlled primary key**
- **Category:** DB integrity / authorization · **Severity:** High · **Status:** Confirmed
- **Affected:** `src/modules/devices/device.routes.js:11-43` (`POST /devices/register`), `:59-73` (`POST /devices/unregister`); `prisma/schema.prisma:376-393` (`Device.id String @id` — no `@default`, the client supplies it).
- **Evidence / repro:**
  ```js
  // device.routes.js:23-32
  const device = await prisma.device.upsert({
    where: { id: deviceId },        // deviceId comes straight from req.body (line 13)
    update: { userId, ... },        // reassigns ownership, no ownership check
    create: { ... }
  });
  ```
  1. Victim registers device `D` (row: `id=D, userId=victim`). 2. Attacker (any authenticated user) POSTs `/devices/register {deviceId:"D"}` → row now `userId=attacker`. 3. Victim's `POST /devices/unregister` uses `updateMany({where:{id:deviceId, userId}})` (lines 64-67) → **0 rows**, victim can never clear it; attacker controls the row indefinitely. `MessageDelivery.deviceId` FK (`schema.prisma:405`) now points at a device owned by the wrong user.
- **Impact:** Cross-user state corruption of the device registry, denial of the victim's own unregister, wrong device attribution for delivery receipts; unlimited Device row creation (see API-07).
- **Remediation:** Refuse re-assignment: fetch the row first and 403 when `row.userId !== userId` (or scope the upsert by `(id, userId)` and treat a foreign row as conflict). Consider server-generated device ids. Add a uniqueness/ownership regression test.
- **Regression tests:** register → foreign register attempt → 403 + row unchanged; unregister by owner succeeds, by non-owner is a no-op with correct semantics; duplicate register idempotent for the same owner.
- **Migration/dependency:** none for the fix; a future cleanup of already-poisoned rows is a data task.

---

**P2-DB-03 — First-login user creation race → HTTP 500**
- **Category:** DB integrity / race · **Severity:** Medium · **Status:** Confirmed (path proven; frequency depends on concurrency)
- **Affected:** `src/modules/auth/auth.routes.js:126-135` inside `POST /auth/verify-otp`; `prisma/schema.prisma:11` (`phone String @unique`).
- **Evidence / repro:**
  ```js
  let user = await findUserByPhone(phone, req.body?.phone);   // line 126
  if (!user) {
    user = await prisma.user.create({ data: { phone, ... } }); // lines 129-134 — no try/catch
  }
  ```
  Two concurrent `verify-otp` calls for the same *new* phone both pass the `findFirst`, both `create`; the loser hits `P2002` on `phone @unique`, which is uncaught in this handler and propagates to the global error handler → `500 {error:"INTERNAL_ERROR"}` even though the OTP was valid and the account may now exist.
- **Impact:** Failed logins under concurrency (mobile retry storms, proxy retries), 500s in the primary login path, confusing UX.
- **Remediation:** catch `P2002` and re-fetch the row (treat as "user exists"), or use `create` → catch → `findFirst` idempotently; ideally wrap find+create in a retry-on-conflict helper.
- **Regression tests:** concurrent `verify-otp` for one new phone (Promise.all ×5) → every response is 200 with a token and exactly one `User` row.
- **Migration/dependency:** none.

---

**P2-DB-04 — `Report` has no unique constraint (duplicate report spam)**
- **Category:** DB integrity · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `prisma/schema.prisma:173-187` (no `@@unique` on `(reporterId, targetType, targetId)`), `src/modules/moderation/moderation.routes.js:21-29` (blind `report.create`).
- **Evidence / repro:** schema grep shows uniques on Follow/Block/PostVote/UserKyc/ConversationParticipant/ConversationMute/Upload/WhatsAppSession but **none on Report**; the route performs no pre-check. One user can POST `/moderation/report` for the same target thousands of times (also see PRIV-03: no rate limit).
- **Impact:** Duplicate rows flood the moderator queue (`GET /moderation/reports` is also unbounded — API-02), wasted review time, report-based DoS.
- **Remediation:** add `@@unique([reporterId, targetType, targetId])` (dedupe existing rows first), map `P2002` → 200/409 idempotent response; plus rate limiting (API-07).
- **Regression tests:** double report same target → single row + idempotent response; distinct users still allowed.
- **Migration/dependency:** **Migration required** (additive unique index). Must first dedupe historical rows; decide semantics for re-reporting after a resolved report (likely needs `status`-aware partial index or a `firstReportedAt`-style design).

---

**P2-DB-05 — Missing indexes on the hottest query paths**
- **Category:** DB integrity / performance · **Severity:** Medium · **Status:** Confirmed (query patterns and schema both read directly)
- **Affected:** `prisma/schema.prisma` — `Post` `:120-146` (**zero** `@@index`), `Comment` `:162-171` (**zero**), `Report` `:173-187` (**zero**), `SupportTicket` `:324-340` (**zero**), `Message` `:266` (single-column `conversationId` only), `Notification` `:320` (`(userId,isRead)` but list sorts by `createdAt`).
- **Evidence / repro (code-supported query ↔ missing index):**
  | Query | Location | Missing index |
  |---|---|---|
  | Feed: `where {status, state?, district?} orderBy createdAt desc` | `post.routes.js:111-142` | `(status, createdAt)` + `(state, district)` |
  | Comments by post: `where {postId, status} orderBy createdAt asc` | `comment.routes.js:116-127` | `(postId, createdAt)` or `(postId, status)` |
  | Pending reports: `where {status} orderBy createdAt asc` | `moderation.routes.js:41-52` | `(status, createdAt)` |
  | My tickets: `where {userId} orderBy createdAt desc` | `support.routes.js:71-80` | `(userId, createdAt)` |
  | Messages: `where {conversationId} orderBy createdAt asc` | `chat.routes.js:197-207` | `(conversationId, createdAt)` |
  | Unread notifications: `where {userId,isRead}` then sort | `notification.routes.js:22-27` | `(userId, isRead, createdAt)` |
- **Impact:** sequential scans + full sorts on every feed/comments page; cost grows linearly with table size — the public feed is the highest-QPS read path in the product.
- **Remediation:** additive `@@index` declarations per table above; verify with `EXPLAIN ANALYZE` on production-like data before/after.
- **Regression tests:** schema snapshot test asserting the indexes exist; optional query-plan test in CI with seeded data.
- **Migration/dependency:** **Migration required** (indexes only — additive, safe on existing data; take table locks into account for the deploy window).

---

**P2-DB-06 — Duplicate 1-1 conversations under concurrent create**
- **Category:** DB integrity / race · **Severity:** Medium · **Status:** Confirmed (check-then-act with no constraint)
- **Affected:** `src/modules/chat/chat.routes.js:81-126` (`findFirst` existing pair → `create`), `prisma/schema.prisma:214-236` (no constraint expressing "these two users share exactly one conversation"; `@@unique([conversationId,userId])` only prevents duplicate participants *within* one conversation).
- **Evidence / repro:** two users simultaneously `POST /chat/conversations {userId: eachOther}` → both `findFirst` return null → two Conversation rows with two participants each. There is no unique key that could reject the second.
- **Impact:** split threads (messages land in different conversations), confusing "last message" list, permanent data-level inconsistency that later uniqueness work must migrate.
- **Remediation:** no clean single-column unique exists for a pair-of-users; options: (a) application-level advisory/serializing lock per sorted-pair key, (b) deterministic `pairKey` column (`minId:maxId`) with `@unique` populated at create, (c) `SELECT ... FOR UPDATE` on the participants inside a transaction. Also merge existing duplicates as a data task.
- **Regression tests:** concurrent create race → exactly one conversation; subsequent create returns the existing one.
- **Migration/dependency:** **Migration required for the clean fix** (new column or partial index) + **pre-migration dedupe of existing duplicate pairs** — this is a dependency for any later conversation-related uniqueness work.

---

**P2-DB-07 — Username-change race returns 500 instead of 409**
- **Category:** DB integrity / API correctness · **Severity:** Low · **Status:** Confirmed
- **Affected:** `src/modules/users/user.routes.js:285-301` (check-then-set), `:340-350` (generic catch).
- **Evidence / repro:** two concurrent `PATCH /users/me {username:"same"}` both pass `findUnique` (line 294), both write; the loser gets `P2002` on `username @unique` (`schema.prisma:12`) → catch → `500 {error:'Server error'}` instead of the intended `409 'Username already taken'` (line 298).
- **Impact:** rare but real 500 on profile save; inconsistent error contract (the same conflict is a 409 when detected pre-write).
- **Remediation:** map `P2002` on `username` to 409 in the catch; keep the pre-check for the friendly path.
- **Regression tests:** forced conflict (mock/second writer) → 409, never 500.
- **Migration/dependency:** none.

---

**P2-DB-08 — Deletion is a soft flag; no purge, no retention, and a Restrict-by-default FK web blocks any future purge**
- **Category:** DB integrity / privacy lifecycle · **Severity:** High · **Status:** Confirmed
- **Affected:** `src/modules/users/user.routes.js:1046-1068` (`POST /users/me/delete-request`); `prisma/schema.prisma` (all User relations have **no** `onDelete` → Prisma/Postgres default `Restrict` for required relations; only `Upload.owner` specifies `onDelete: Cascade` at `:435`); repo-wide absence of cleanup code.
- **Evidence / repro:**
  ```js
  // user.routes.js:1050-1061 — the entire "deletion"
  const user = await prisma.user.update({ where: { id: userId }, data: {
    status: 'deleted', deletedAt: new Date(),
    displayName: null, username: null, bio: null, avatarPath: null }});
  ```
  `grep -rn "deleteMany|\.delete(" src/ ws-server.js scripts/` → only `follow.routes.js:71`, `user.routes.js:943` (unfollow/unblock) and in-memory OTP maps. **Phone, `UserKyc` (name/dob/address/masked number/docHash/docMeta), posts, comments, votes, messages, consents, devices, notifications all persist indefinitely.** Required FKs to `User` number ~18 models (`Post`, `Comment`, `Message`, `Report`, `Notification`, `SupportTicket`, `SupportMessage`, `Device`, `MessageDelivery`, `Follow`×2, `Block`×2, `PostVote`, `UserKey`, `UserConsent`, `ModerationAction`, `ConversationParticipant`) — a future hard purge will fail on `Restrict` unless every relation is deliberately re-designed (cascade vs anonymize vs archive).
- **Impact:** No right-to-erasure capability; regulatory/privacy exposure; "deleted" accounts still hold PII reachable by staff endpoints (`/admin/users` search includes phone — `admin.routes.js:27-33`); any future purge is a high-risk migration blocked by this design debt.
- **Remediation:** (Phase 2, design-first) define a retention policy (what is erased, what is anonymized, what is archived for integrity), implement a purge job, and decide per-relation `onDelete` behavior in a dedicated migration. Document the current soft-delete semantics in README.
- **Regression tests:** end-to-end account deletion → assert exactly the documented field set is scrubbed/retained; purge-job tests on seeded fixtures.
- **Migration/dependency:** **Migration required (large)** — blocks on the retention-policy decision (PRIV-10) and interacts with Upload cascade (file deletion on disk) and with every FK above. Schedule last (see §6).

---

**P2-DB-09 — Unbounded growth: tables and Redis keys with no lifecycle**
- **Category:** DB integrity / performance · **Severity:** Low · **Status:** Confirmed
- **Affected:** `Notification` (`schema.prisma:309-321`, rows only created — `notifications/service.js:78`, `support.routes.js:178,266,303`, `govt.routes.js:140`), `Device` (client-created, `device.routes.js:23-42`), `UserConsent` (unvalidated `type`, one row per POST — `user.routes.js:990-997`), `UserKey` (no cap — `user.routes.js:836-844`), Redis streams `user:events:<userId>` (`MAXLEN ~200` but **no TTL** — `redis.js:95-100`).
- **Evidence / repro:** no `setInterval`/cron/retention job exists in `src/` or `scripts/` (only `scripts/backfill-uploads.js`, a one-shot migration aid). Each account delete leaves all rows; each `POST /users/consent` appends a row with an arbitrary `type` string; each register call with a fresh `deviceId` appends a Device row.
- **Impact:** steady table growth → longer seq scans (compounds DB-05), unbounded Redis keyspace (one stream per user forever), consent/kyc-adjacent tables accumulating garbage.
- **Remediation:** retention jobs (read/clear TTL'd notifications, prune stale devices, dedupe consents), `@@index`+capping where applicable; add TTL or periodic trim for `user:events:*` of deleted users.
- **Regression tests:** job tests over seeded expired/stale rows; idempotent re-runs.
- **Migration/dependency:** mostly code/jobs; any table restructure rides along with the DB-08 migration.

---

**P2-DB-10 — PostgreSQL pool uses driver defaults (no connect/statement timeout)**
- **Category:** DB integrity / resilience · **Severity:** Medium · **Status:** Potential (failure requires a stalled DB, which static code cannot prove)
- **Affected:** `src/config/prisma.js:7-9`.
- **Evidence / repro:** `new Pool({ connectionString: process.env.DATABASE_URL })` — no `connectionTimeoutMillis`, no `statement_timeout`, no `max`/`idleTimeoutMillis` tuning; the HTTP server has no per-request DB bound either. A stalled primary (network black-hole, lock-held query) leaves requests awaiting pool connections indefinitely; `/readyz`'s `SELECT 1` (server.js:82) may still succeed on a *different* pooled connection, so readiness would not predict the hang.
- **Impact:** thread-of-requests pile-up behind one bad DB state; shutdown's 10 s force-exit (server.js:191-194) becomes the only bound.
- **Remediation:** set explicit `connectionTimeoutMillis`, `statement_timeout` (e.g. via `options=-c statement_timeout=…` or per-transaction), and a conscious `max`; document values in README §9.7.
- **Regression tests:** config test asserting the pool options; optional chaos test with an unresponsive DB socket asserting bounded 5xx (not hang).
- **Migration/dependency:** none (code/config only — note: `.env`/compose *values* would change only if you choose to externalize them; keep defaults in code to avoid touching deployment config).

---

### 3.2 Runtime resilience

---

**P2-RES-01 — WebSocket account state is checked only at handshake; revoked users keep receiving events**
- **Category:** Runtime resilience / security · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `ws-server.js:300-325` (status check runs once, during connection auth), `:144-164` (the `pmessage` fan-out loop has **no** status check), `:365-411` (message handler has none either).
- **Evidence / repro:** 1. User connects via WS. 2. Admin bans them (`POST /admin/users/:id/status {status:'banned'}` — `admin.routes.js:85-109`). 3. HTTP requests now 403 (middleware re-checks), **but the live socket continues to receive every `user:<id>` event** — DMs, notifications, mention payloads — until the client disconnects or the heartbeat cycle ends it. Nothing publishes a revocation event to close sockets.
- **Impact:** banned/disabled/suspended users retain real-time read access for the session lifetime; undermines the otherwise-excellent per-request status re-check (C-2).
- **Remediation:** on status change, publish a control event (Redis `user:<id>` or a dedicated channel) that causes each node to `close(4005)` that user's sockets; optionally re-validate status in the fan-out with a cached (≤30 s) lookup.
- **Regression tests:** integration test: connect WS → ban user → assert socket receives close code 4005 within N seconds and no further events.
- **Migration/dependency:** none; benefits from a shared "user state changed" event helper.

---

**P2-RES-02 — WS-server shutdown has no forced-exit backstop or drain**
- **Category:** Runtime resilience · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `ws-server.js:442-456`.
- **Evidence / repro:**
  ```js
  wss.clients.forEach(ws => { try { ws.close(1001,'server_shutdown'); } ... });
  await new Promise((resolve) => wss.close(resolve));   // waits for ALL clients to close
  await quitRedis(); ... process.exit(0);
  ```
  Unlike the HTTP server (`server.js:191-194`, 10 s `setTimeout(...).unref()` → `exit(1)`), the WS shutdown has **no timeout**: a client that never completes the closing handshake keeps `wss.close` pending forever → SIGTERM handling hangs until the orchestrator SIGKILLs the container. In-flight `ack` writes (`ws-server.js:398-407`) are also cut mid-flight with no drain window.
- **Impact:** non-deterministic pod termination, possible unclean Redis/Prisma teardown on force-kill, longer rollouts.
- **Remediation:** add the same 10 s forced-exit timer; `terminate()` remaining sockets after a short grace; optionally await in-flight message-handler work with a bound.
- **Regression tests:** unit: fake a client that ignores `close` → shutdown still exits ≤10 s with code 1; normal path exits 0.
- **Migration/dependency:** none.

---

**P2-RES-03 — OTP delivery await has no timeout; production failure reports success without delivering a code**
- **Category:** Runtime resilience · **Severity:** Low · **Status:** Confirmed (behavior) / Potential (hang frequency depends on Baileys internals)
- **Affected:** `src/modules/auth/auth.routes.js:85-95` (`POST /auth/request-otp`) and `:193-201` (enable flow); `src/services/whatsapp.js:548-554+` (`sendOtpViaWhatsApp` — grep shows no `timeout`/`AbortSignal` anywhere in the file).
- **Evidence / repro:** the handler `await whatsapp.sendOtpViaWhatsApp(phone, otp)` with no timeout wrapper (compare Cashfree, which correctly bounds at 15 s — `user.routes.js:30-33,509-513`). If the Baileys send promise stalls, the HTTP request stalls (Node's default request timeout is the only backstop). When the WA session is down the function returns `false` → `logFallbackOtp` → in production only `[otp] … OTP not logged (production)` is written (`auth.routes.js:18-20`) and the client still gets `{success:true}` (line 95) — **the user never receives a code but is told the request succeeded**; a retry is then needed (and the per-number 30 s throttle blocks it, `otpStore.js:33`).
- **Impact:** hung auth requests under provider stalls; silent delivery failure → support burden; and the production error line **includes the raw phone number** (see PRIV-07).
- **Remediation:** `withTimeout(...)` around the send (reuse `lib/redis.js` helper pattern); return a distinct, honest response (or at least a `delivery: 'deferred'` field) on failure; redact phone from the log line.
- **Regression tests:** stubbed never-resolving send → request completes within bound with the documented response; delivery-failure path asserts no raw phone in captured logs.
- **Migration/dependency:** none.

---

**P2-RES-04 — Readiness omits MQTT; compose lacks container healthchecks for api/ws**
- **Category:** Runtime resilience · **Severity:** Low · **Status:** Confirmed
- **Affected:** `src/server.js:78-93` (checks DB + Redis only), `docker-compose.yml:30,47` (healthchecks exist **only** for postgres and redis; `api` at `:65` and `ws` at `:109` define none).
- **Evidence / repro:** notifications fall back to MQTT when a user has no live socket (`notifications/service.js:165-183`); with mosquitto down, `/readyz` still reports `ready`, dashboards stay green, and push degradation is invisible except via scattered `log.error` lines (`mqtt.js:28-39`). Docker never marks api/ws unhealthy, so `depends_on`-style orchestration and `docker ps` STATUS give no signal.
- **Impact:** silent push-notification outages; weaker operational signal in the compose stack (README §9.5 documents endpoint checks for external LBs, but container-level status is absent).
- **Remediation:** add MQTT (non-fatal, report as `degraded` rather than failing readiness, since HTTP can still serve) to `/readyz`; add compose healthchecks hitting `/healthz` for api/ws (⚠ deployment-config change — requires explicit sign-off per the do-not-change rules of this audit).
- **Regression tests:** readyz check map includes `mqtt`; unit for degraded-not-unready semantics.
- **Migration/dependency:** compose change is gated (Phase 2 milestone decision), no DB impact.

---

**P2-RES-05 — MQTT client: unbounded QoS1 offline queue, fixed 2 s reconnect, no backoff**
- **Category:** Runtime resilience · **Severity:** Low · **Status:** Potential
- **Affected:** `src/lib/mqtt.js:9-17` (`reconnectPeriod: 2000`, `queueQoSZero: false`, no `queueLimit` option), `:41-48` (QoS1 publishes fire-and-forget into that queue).
- **Evidence / repro:** every notification to an offline-socket user enqueues a QoS1 publish (`notifications/service.js:179`). While the broker is unreachable, mqtt.js queues QoS1/2 packets with no application-visible bound or metric; a long outage + high notification volume grows the in-process queue. Reconnect is a fixed 2 s interval (no exponential backoff → reconnect storms against a struggling broker).
- **Impact:** memory growth during broker outages, reconnect amplification; invisible because no metric exists (OBS-02).
- **Remediation:** set an explicit queue bound + drop-with-counter policy, enable backoff (or rely on broker-side queuing with `retain`/persistent sessions), export a `mqtt_queue_depth`/`mqtt_connected` gauge.
- **Regression tests:** with broker down, publish N → queue bounded, counter increments, no unhandled rejection; recovery drains correctly.
- **Migration/dependency:** none.

---

### 3.3 Observability

---

**P2-OBS-01 — No request correlation IDs and no per-request access logs**
- **Category:** Observability · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `src/server.js` (no request-logging middleware; `:40` mounts only `metrics.httpRequestMiddleware()`), `src/lib/logger.js` (no per-request context), whole-repo grep for `requestId|correlation|x-request` → **no hits** (only `providerLog.js`'s self-generated verification id).
- **Evidence / repro:** issue any request; the only durable signals are aggregate counters (`metrics.js:77-93`) and any `console.error` a handler chose to write. There is no line containing method, path, status, duration, caller, or a request id; two errors from the same request cannot be joined.
- **Impact:** incident forensics ("what happened to user X's request?") is impossible; log lines from different requests are indistinguishable; error-only logging hides slow/4xx behavior entirely.
- **Remediation:** middleware generating/propagating `X-Request-Id` (accept inbound when sane), attaching it to a child logger and the error handler, and emitting one structured access line per request (`method, path, status, durationMs, userId?, reqId`) — via `res.on('finish')`.
- **Regression tests:** logger/request-id unit tests (inbound propagation, generation, no trust of hostile values); access-line emitted exactly once per request including 404/500 paths.
- **Migration/dependency:** none; do this **first** (foundation for everything else in §6).

---

**P2-OBS-02 — Metrics cover only HTTP counters and WS lifecycle; every security/operational event is unmeasured**
- **Category:** Observability · **Severity:** Medium · **Status:** Confirmed
- **Affected:** registered metrics — `http_requests_total`, `http_request_duration_seconds` (`metrics.js:77-93`), `http_errors_total` (`server.js:144`), `ws_nodes_total`, `ws_active_connections`, `ws_connections_total`, `ws_events_sent_total`, `ws_resumes_total`, `ws_acks_total` (`ws-server.js:135,160,228,359-360,393,405`), `process_uptime_seconds` (`metrics.js:46-48`).
- **Evidence / repro (events with zero metric coverage, all present in code):**
  - auth failures / OTP issue+verify outcomes (`auth.routes.js:116-151` — only `console.error`),
  - rate-limit trips and **fail-closed decisions** (`rateLimit.js:94-117` — logged at most once/30 s, never counted),
  - file-access denials (`fileRoutes.js` — Phase 1 path, log-only),
  - WS handshake refusals — close codes 4001/4002/4029/1013/4005/4006 are logged (`ws-server.js:238,246,267,272,292,312,318,323`) but **never incremented** (only successful connections count),
  - DB errors (global handler increments `http_errors_total` without cause labels), MQTT/Redis connection state (log-only, `mqtt.js:22-39`, `redis.js:24-30`), notification fan-out failures (`service.js:88-91,154`).
- **Impact:** alerts cannot distinguish "traffic spike" from "auth broken" from "rate limiter failing closed during a Redis outage"; WS capacity planning lacks refusal rates.
- **Remediation:** add counters: `auth_otp_total{kind,result}`, `auth_login_total{result}`, `rate_limit_decisions_total{limiter,verdict}`, `file_access_total{result}`, `ws_handshake_total{outcome,code}`, `redis_up/mqtt_up` gauges, `notify_failures_total`. Keep label sets bounded (existing normalization pattern at `metrics.js:84-88` is the template).
- **Regression tests:** metrics unit tests per new counter (render contains expected series); no unbounded labels.
- **Migration/dependency:** none; after OBS-01 (labels may include nothing request-specific anyway).

---

**P2-OBS-03 — Mixed logging stack: structured JSON only at the edges, `console.*` everywhere else; no field redaction**
- **Category:** Observability / privacy · **Severity:** Low · **Status:** Confirmed
- **Affected:** structured logger used by `server.js`, `ws-server.js`, `lib/redis.js`, `lib/mqtt.js`, `middleware/rateLimit.js`, `notifications/service.js`; route handlers use raw `console.error` (e.g. `comment.routes.js:106`, `user.routes.js:258,348,409`, `support.routes.js:57,84`, `chat.routes.js:130,178,212,308`, `admin.routes.js:56,79`, `moderation.routes.js:33,56,177`, `post.routes.js:98,159,199`, `auth.routes.js:91,199`). `logger.js:21-32` performs **no field-level redaction** (only the `redactUrl` helper at `:57-66` exists).
- **Evidence / repro:** one process emits two formats (JSON lines vs Node's default `console.error` formatting) → log pipelines lose level/field structure for the majority of application errors; any future `console.log(someObject)` with a phone/token field ships verbatim (already happens — PRIV-07).
- **Impact:** inconsistent ingest, no uniform levels, redaction depends entirely on call-site discipline.
- **Remediation:** route all call sites through `log.error/warn` (mechanical change), add an allowlist-based field redactor for `phone|token|otp|ciphertext|authorization|docNumber` keys.
- **Regression tests:** extend `logger.test.js` (5 tests today) with redaction cases; a lint/grep guard against `console.` in `src/modules`.
- **Migration/dependency:** after OBS-01 (request-id child loggers make the migration coherent).

---

### 3.4 API correctness

---

**P2-API-01 — Voting on a non-existent post returns 500 instead of 404**
- **Category:** API correctness · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `src/modules/votes/vote.routes.js:8-41`.
- **Evidence / repro:** `POST /votes/<unknown-uuid>` → `prisma.postVote.upsert` (line 18) violates the `PostVote.postId → Post.id` FK → Prisma `P2003` → catch (38-40) → `500 {error:'Server error'}`. No `post.findUnique` existence check precedes it (compare `comment.routes.js:22-29`, which correctly 404s first).
- **Impact:** wrong status code for a routine client error; pollutes `http_errors_total`; clients cannot distinguish bad id from server fault.
- **Remediation:** look up the post first (or catch `P2003` → 404); keep the existing vote value validation (line 13-15).
- **Regression tests:** vote on missing post → 404; vote on existing post unchanged (idempotent upsert, score math at lines 30-37 preserved).
- **Migration/dependency:** none.

---

**P2-API-02 — Ten list endpoints are unbounded (bypass `parsePagination`), contradicting README §7.6.2**
- **Category:** API correctness / performance · **Severity:** Medium · **Status:** Confirmed
- **Affected (each is a `findMany` with no `take` and no `parsePagination`):**
  | Endpoint | Evidence |
  |---|---|
  | `GET /comments/post/:postId` | `comment.routes.js:116-127` |
  | `GET /follow/following/me` | `follow.routes.js:90-105` |
  | `GET /follow/followers/me` | `follow.routes.js:119-135` |
  | `GET /follow/following/:userId` | `follow.routes.js:158` |
  | `GET /follow/followers/:userId` | `follow.routes.js:196` |
  | `GET /support/tickets` (own, **with all messages included**) | `support.routes.js:71-80` |
  | `GET /chat/conversations` | `chat.routes.js:141-161` |
  | `GET /moderation/reports` (pending queue) | `moderation.routes.js:41-52` |
  | `GET /users/blocked` | `user.routes.js:959-966` |
  | `GET /users/keys/me`, `GET /users/keys/:userId`, `GET /users/consent` | `user.routes.js:858-861, 890-893, 1011-1014` |
- **Evidence / repro:** README §7.6.2 states: *"limit ≤ 100 … the same rule applies to every list endpoint, §6"* — false for all rows above. Repro: a user with 50k followers calls `GET /follow/followers/me` → full row set in one response (each row includes nested user objects).
- **Impact:** multi-MB responses, memory spikes, easy unauthenticated-ish scraping (public variants `GET /follow/followers/:userId` accept anonymous callers via `optionalAuth`), contradicts documented contract; compounds DB-05 (unbounded reads on unindexed tables).
- **Remediation:** apply `parsePagination` + `take` to every list route (shared helper makes this mechanical); decide default page sizes per endpoint; update README wording to match reality.
- **Regression tests:** parameterized test over the endpoint table: no `limit` → default page; `limit=1000` → 400; huge dataset fixture → response length ≤ cap. (Extends the existing `pagination.test.js`, 13 tests.)
- **Migration/dependency:** none (but see PERF-02: indexes should land alongside).

---

**P2-API-03 — Missing input length/enum validation on write endpoints**
- **Category:** API correctness · **Severity:** Medium · **Status:** Confirmed
- **Affected:**
  - `comment.routes.js:17-19` — only `trim().length < 2`; **no maximum** (bounded only by the 10 MB JSON limit, `server.js:60`).
  - `post.routes.js:34-36` — presence check only; `description`, `category`, `state`, `district`, `pincode` all unbounded/unvalidated strings (`category` has no enum; `pincode` accepts any string, line 90).
  - `support.routes.js:26-28,144-146,328-330` — `subject ≥5`, `text ≥2`, no maxima; `category` unvalidated (line 35).
  - `govt.routes.js:130-137` — `govtNote` unbounded.
  - `user.routes.js:979-997` — consent `type`/`version` accept arbitrary strings (comment at :978 documents `terms|privacy|marketing` but code enforces nothing) → row spam (DB-09).
  - `moderation.routes.js:16-28` — `reasonCode` unvalidated free text; `reasonText` unbounded.
  - `user.routes.js:818-826` — `publicKey`/`algorithm` any strings, no per-user key-count cap (DB-09).
  - `chat.routes.js:223-244` — `mediaMimeType`/`mediaSizeBytes` stored unvalidated (ciphertext and mediaUrl are well bounded — good).
- **Impact:** 10 MB "comments"/"subjects" stored and echoed to every reader; unbounded rows in consent/report tables; inconsistent validation story undermines the otherwise strong input handling.
- **Remediation:** shared validators (max lengths per field, enums for `category`/`reasonCode`/`consent.type`, UUID format checks for path ids — also turns malformed ids into 400 instead of DB round-trips).
- **Regression tests:** boundary tests per field (min/max/enum/junk), asserting 400 and no DB write.
- **Migration/dependency:** none; decide enums against existing production values first (read-only data survey).

---

**P2-API-04 — Inconsistent response shapes and error contracts**
- **Category:** API correctness · **Severity:** Low · **Status:** Confirmed
- **Affected:** mixed success shapes — raw Prisma rows: `POST /posts` (`post.routes.js:96`), `POST /comments` (`comment.routes.js:104`), `POST /follow` (`follow.routes.js:59`), `POST /users/block` (`user.routes.js:930`), `POST /support/tickets` (`support.routes.js:55`), `GET /chat/conversations/:id/messages` (`chat.routes.js:210`); wrapped objects: `{success:true}` DELETE `/follow` (`follow.routes.js:79`), `{success:true, user}` disable/delete-request (`user.routes.js:1038,1063`), `{success:true, kycId,…}` KYC (`user.routes.js:740-755`), `{token, user}` auth (`auth.routes.js:151,258`), `{updated:n}` (`notification.routes.js:71`), `{ok:true}` (`device.routes.js:43` vs `{success:true}` elsewhere). Error shapes: `{error}` from handlers vs `{error, message}` from the global handler/404 (`server.js:137,146-149`).
- **Evidence / repro:** `POST /posts` returns the raw row **including `userId` even when `isAnonymous:true`** (line 96) while the very same post is masked in `GET /posts` (lines 145-155) — clients that render the create-response leak the author id client-side (the caller's own id, but the shape asymmetry invites bugs).
- **Impact:** client SDKs must special-case per endpoint; docs/Postman samples drift (API-10); anonymous masking must be re-implemented wherever the raw row is echoed.
- **Remediation:** adopt one envelope (README §5.2 already defines the error side; define the success side), route create-responses through the same sanitizers as reads (reuse `post.routes.js` masking helper).
- **Regression tests:** contract tests per endpoint family asserting shape keys; anonymous create-response asserts `userId === null`.
- **Migration/dependency:** coordinate with README + Postman updates (API-10); changing response shapes is a **client-breaking** change — version or announce it.

---

**P2-API-05 — Missing-row updates surface as 500 (P2025 unmapped)**
- **Category:** API correctness · **Severity:** Low · **Status:** Confirmed
- **Affected:** `admin.routes.js:72-81` (role), `:95-108` (status), `:156-166` (jurisdiction — has a pre-check at :143-149 but the later `update` can still race to P2025), `support.routes.js:257-281` (assign), `:296-319` (status), `:333-346` (internal-note — no existence check at all).
- **Evidence / repro:** `POST /admin/users/<random-uuid>/role` → `prisma.user.update` throws `P2025` → generic catch → `500 {error:'Server error'}` instead of 404. Same for `POST /support/tickets/<random>/status` and `/internal-note`.
- **Impact:** wrong status codes on routine "id not found" cases; monitoring sees 500s from admin typos; support tooling can't distinguish missing ticket from outage.
- **Remediation:** map `P2025 → 404` in these catches (pattern already exists at `moderation.routes.js:172-176`), or pre-check existence like the jurisdiction route does.
- **Regression tests:** unknown-id requests to each endpoint → 404; valid requests unchanged.
- **Migration/dependency:** none.

---

**P2-API-06 — Users cannot delete or edit their own posts/comments (no routes exist)**
- **Category:** API correctness / privacy · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `src/modules/posts/post.routes.js` defines only `POST /`, `GET /`, `GET /:id` (lines 19,104,168); `src/modules/comments/comment.routes.js` only `POST /:postId`, `GET /post/:postId` (lines 12,112). Repo-wide route inventory contains **no** `router.delete` for posts or comments (the only DELETEs are `/follow/:userId`, `/users/block/:userId`).
- **Evidence / repro:** a user who posted or commented has no API to remove it; the only removal path is being reported and resolved by a moderator (`moderation.routes.js:131-135`). README §7 documents no delete for these resources either (consistent absence), confirming this is an unbuilt feature rather than a doc gap.
- **Impact:** no user-driven erasure (compounds DB-08/PRIV-01), no correction path for mistakes, forced reliance on the report queue for self-moderation.
- **Remediation:** add owner-scoped `DELETE /posts/:id` and `DELETE /comments/:id` (soft-delete via existing `status:'removed'` for comments; `status:'removed'` + `reasonRemoved` for posts — both columns already exist, `schema.prisma:133,169`), with block/status checks; decide whether anonymous posts keep author linkage for the owner's own delete.
- **Regression tests:** owner delete → gone from feed/detail (reuse `status:'active'` filters at `post.routes.js:112,173`); non-owner → 403/404; removed content invisible to comments list (`comment.routes.js:119` already filters).
- **Migration/dependency:** none (soft delete uses existing columns); interacts with PRIV-01 retention design.

---

**P2-API-07 — Rate-limiter coverage stops at auth/storage/admin; core write endpoints are unlimited**
- **Category:** API correctness / abuse · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `src/server.js:109-133` — limiters mounted only on `/auth/request-otp` (3/5 min/IP), `/auth` (5/min/IP), `/storage` and `/admin` (30/15 min/IP). **No limiter:** `/posts`, `/users` (incl. `/users/register`-style KYC-adjacent flows, `/users/check-username`, `/users/block`), `/votes`, `/comments`, `/follow`, `/chat`, `/moderation`, `/govt`, `/support`, `/notifications`, `/whatsapp`, `/devices`.
- **Evidence / repro:** any authenticated (or, for `check-username`, *unauthenticated*) client can call e.g. `POST /moderation/report`, `POST /support/tickets`, `POST /devices/register`, `POST /comments/:postId`, `GET /users/check-username?username=…` at line rate. Combined with DB-02/DB-04: unlimited Device rows, unlimited duplicate reports, unlimited tickets, unlimited comment floods (KYC required for comments/posts, which helps, but KYC-gated spam is still spam).
- **Impact:** the rate-limit investment (C-4, Redis-shared, fail-closed) covers the OTP hotspot but not the data-flood hotspots; scraping of public feeds/username oracle is also unthrottled.
- **Remediation:** mount `sensitiveLimiter` (or purpose-built limiters) on `/moderation`, `/support`, `/devices`, `/whatsapp`; a light limiter on `/users` (covers check-username/block); consider write-specific budgets for `/votes`, `/comments`, `/follow`, `/chat` (per-user rather than per-IP where authenticated).
- **Regression tests:** limiter config tests (pattern exists in `rateLimit.store.test.js`, 14 tests) asserting each new mount returns 429 past budget, and that Redis-fail-closed semantics carry over.
- **Migration/dependency:** none; must not disturb the four existing limiters (do-not-change C-4).

---

**P2-API-08 — Phone/account-state enumeration via the enable flow**
- **Category:** API correctness / privacy · **Severity:** Low · **Status:** Confirmed
- **Affected:** `src/modules/auth/auth.routes.js:157-177` (`POST /auth/enable-request-otp`).
- **Evidence / repro:** three distinct outcomes before any OTP is issued: unknown phone → `404 'User not found'` (line 166); existing-but-active → `400 'Account is not disabled…'` (lines 174-177); banned/deleted → `403` (line 170). An attacker enumerates "which phone numbers have accounts" and their state at 5 requests/min/IP (authLimiter) — trivially scaled across IPs since the per-number OTP throttle is only applied *after* the existence check (line 183).
- **Impact:** account-existence oracle for a product keyed on phone numbers; enables targeted social engineering ("your account is disabled" lures).
- **Remediation:** constant-shape response for all non-error outcomes (issue a generic OTP flow result regardless of state, or require the OTP to reveal state — verify *after* OTP like login does), keeping true negatives indistinguishable.
- **Regression tests:** unknown vs active vs disabled phone → identical status/body (except rate-limit headers); disabled-only behavior preserved for legitimate users post-OTP.
- **Migration/dependency:** coordinate with the enable-flow UX (client change if the error copy disappears).

---

**P2-API-09 — Account moderation state exposed on public reads**
- **Category:** API correctness / privacy · **Severity:** Low · **Status:** Confirmed
- **Affected:** `src/modules/users/user.routes.js:1077-1108` — `GET /users/:id` selects `status: true` (line 1090) for **any** caller passing `optionalAuth`; `follow.routes.js:97,127` — follower/following lists include the related user's `status`.
- **Evidence / repro:** anonymous `GET /users/<uuid>` returns `{"status":"banned"}`; so does every follower entry. README §7.3.4's sample response does not include `status`.
- **Impact:** leaks moderation outcomes (banned/disabled/suspended) about individuals to the public and to the blocked party; small but unnecessary disclosure.
- **Remediation:** drop `status` from public selects (or map to a coarse `isActive` boolean if clients need it); align README sample.
- **Regression tests:** public profile response never contains `status` values other than the documented set (ideally none); private-profile 403 behavior unchanged.
- **Migration/dependency:** client consumers must be checked for `status` usage first.

---

**P2-API-10 — Postman collection drift (broken request, missing endpoints, mixed bases)**
- **Category:** API correctness / documentation · **Severity:** Informational · **Status:** Confirmed
- **Affected:** `postman/collections/FixMyIndia.postman_collection.json`.
- **Evidence / repro (sampled all 59 requests against code):**
  1. Request **"Whatsapp Status"** has `"method": "GET"` with **no `url` block at all** — unusable definition (`whatsapp.routes.js:36-47` defines `GET /whatsapp/admin/qr`; the status route is `/whatsapp/admin/status`).
  2. **Missing entirely:** `POST /devices/register`, `POST /devices/unregister` (README §7.19), `POST /users/ws-ticket` (README §3.4/§7.21 — a Phase 1 deliverable), `POST /users/:id/jurisdiction` (README §7.18.4), `GET /healthz`, `GET /readyz`, `GET /metrics`.
  3. Mixed base URLs: most requests use `http://localhost:4000/…` but admin/support/consent/delete/follow-DELETE requests use scheme-less `localhost:4000/…`.
- **Impact:** onboarding/QA runs a broken request; Phase 1's ticket flow is untestable from the collection; subtle scheme inconsistency breaks some HTTP clients.
- **Remediation:** fix the URL, add the missing requests, normalize to a `{{baseUrl}}` collection variable.
- **Regression tests:** a collection-lint script ( Newman dry-run or a JSON schema check in CI) asserting every request has a URL and every code route has a collection entry.
- **Migration/dependency:** none.

---

### 3.5 Performance and scalability

> All findings below are code-supported with the exact query/loop cited; none is speculative. Where volume assumptions are needed, they are stated explicitly.

---

**P2-PERF-01 — Notification fan-out runs sequential Redis round-trips per recipient inside the request path**
- **Category:** Performance · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `src/modules/notifications/service.js:139-184` (per-recipient `for` loop with three awaited remote calls each: `publishUserEvent` → `XADD` + `PUBLISH` at `redis.js:95-116`, then `redis.smembers` at line 160, then conditional MQTT), called **synchronously before the HTTP response** from `comment.routes.js:50,88`, `follow.routes.js` (follow notification path), etc.
- **Evidence / repro:** one comment mentioning N users → `createAndPushNotifications` awaited by the route → for each recipient: `XADD` (await) + `PUBLISH` (await) + `SMEMBERS` (await) = **3 sequential Redis RTTs × N** before `res.json`. At ~0.5-1 ms RTT each, a 20-mention comment adds 30-60 ms; a malicious/bulk mention case multiplies linearly.
- **Impact:** latency added to the write path, head-of-line blocking under fan-out bursts; sequential design also delays MQTT fallback decisions.
- **Remediation:** `Promise.all` over recipients (already done for row creation at line 94 — extend the publish phase), pipeline the Redis commands, and/or move publishing to a post-response microtask/queue since rows are already committed.
- **Regression tests:** concurrency test asserting publish failures never fail the HTTP request (today a throw is caught per-recipient — preserve that); ordering/once-only assertions per recipient.
- **Migration/dependency:** none; do after OBS-01 so failures are measurable.

---

**P2-PERF-02 — Feed and list queries are unindexed sequential scans (measured from schema ↔ query pairing)**
- **Category:** Performance · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `schema.prisma:120-146` (`Post` — no indexes), `:162-171` (`Comment` — none), `:173-187` (`Report` — none), `:324-340` (`SupportTicket` — none); queries at `post.routes.js:111-142`, `comment.routes.js:116-127`, `moderation.routes.js:41-52`, `support.routes.js:71-80`.
- **Code-supported reason:** the feed executes `WHERE status='active' [AND state=… AND district=…] ORDER BY createdAt DESC LIMIT 20 OFFSET n` against a table with **no index** → Postgres must scan + sort every `Post` row on every page (plan: `Seq Scan` + `Sort`). Comments-by-post likewise scans all comments and filters by `postId` (no index at all). This is deterministic from the schema, not a guess; the absolute cost depends on row count (state it in the fix PR with `EXPLAIN ANALYZE` on seeded data).
- **Impact:** feed latency grows linearly with total posts; the same for comment threads, report queue, ticket lists — these are the product's core reads.
- **Remediation:** the DB-05 index set; capture before/after `EXPLAIN ANALYZE` as the acceptance evidence.
- **Regression tests:** schema index assertions; optional seeded-plan smoke.
- **Migration/dependency:** one additive migration; see DB-05.

---

**P2-PERF-03 — Two full user lookups on every KYC-gated authenticated request**
- **Category:** Performance · **Severity:** Low · **Status:** Confirmed (behavior) / Potential (materiality needs measurement)
- **Affected:** `middleware/auth.js:41-49` (`authRequired` → `user.findUnique`) plus `:207-210` (`requireKycVerified` → another `user.findUnique` with `include:{kyc}`) — every `POST /posts`, `POST /comments`, `POST /votes`, `POST /follow`, `POST /chat/conversations` performs **two** user round-trips (lines: `post.routes.js:19`, `comment.routes.js:12`, `vote.routes.js:8`, `follow.routes.js:9`, `chat.routes.js:50`).
- **Evidence / repro:** grep of middleware chain — no cache layer exists anywhere (`grep -rn "cache" src/` → none). At production volume this is 2 extra indexed point reads per write; correctness-wise it is the right call (C-2), so the fix must not weaken it.
- **Remediation:** **measure first** (this audit cannot prove materiality — no load test was run). If measured as significant: short-TTL (≤5 s) in-process cache of `{id, role, status, kycStatus}` invalidated by an explicit `user:changed` event — never a longer-lived token-claims shortcut.
- **Regression tests:** cache invalidation on ban/role-change/demote (must match C-2 semantics exactly); existing `authz.test.js` (10 tests) extended.
- **Migration/dependency:** none; explicitly gated on measurement.

---

**P2-PERF-04 — Offset pagination on the messages endpoint**
- **Category:** Performance · **Severity:** Low · **Status:** Confirmed
- **Affected:** `chat.routes.js:197-207` (`take: page.limit, skip: page.offset`, `orderBy createdAt asc`), supported only by `@@index([conversationId])` (`schema.prisma:266`).
- **Evidence / repro:** `skip: 50000` requires Postgres to walk 50k index/heap entries before discarding them — deep pages cost linearly more, and `createdAt` sorting isn't covered by the single-column index (adds a sort per query).
- **Impact:** only material for very long threads (assumption: most 1-1 threads are short — flag as low), but the pattern will be copied to other endpoints.
- **Remediation:** cursor pagination (`createdAt,id` composite cursor) or accept the bound and document it; at minimum add `(conversationId, createdAt)` (DB-05).
- **Regression tests:** cursor/offset equivalence tests; page-stability test under concurrent inserts.
- **Migration/dependency:** rides along with DB-05 migration.

---

**P2-PERF-05 — WS event fan-out scans every local socket per event**
- **Category:** Performance · **Severity:** Low · **Status:** Confirmed (code) / Potential (materiality depends on connection count per node)
- **Affected:** `ws-server.js:155-164` — `for (const [socketId, ent] of socketMap) { if (ent.userId !== userId) continue; … }` executed for **every** Redis `pmessage`.
- **Evidence / repro:** no per-user index exists (`socketMap` at :103 is socketId-keyed). With S sockets on a node and E events/second, the loop performs S×E iterations/second per node — e.g. 10k connections × 50 events/s = 500k comparisons/s (pure CPU, plus `JSON.stringify` only for matches).
- **Impact:** CPU growth linear in connections × event rate; this is the WS scaling ceiling per node before any network cost.
- **Remediation:** maintain `Map<userId, Set<socketId>>` alongside `socketMap` (add on connect, delete on close — both sites already exist at :337/:227) → O(matches) per event.
- **Regression tests:** registry consistency under connect/close/re-register races; fan-out delivers exactly to owner sockets on both indexes.
- **Migration/dependency:** none; independent of RES-01 (do both in the WS milestone).

---

### 3.6 Privacy and abuse prevention

---

**P2-PRIV-01 — "Delete account" retains all personal data; no purge or retention job exists**
- **Category:** Privacy · **Severity:** High · **Status:** Confirmed
- **Affected:** `user.routes.js:1046-1068`; retention absence repo-wide (evidence in DB-08); staff endpoints that keep reading the data: `admin.routes.js:27-33` (phone search over all users incl. `status:'deleted'`).
- **Evidence / repro:** call `POST /users/me/delete-request` → only `status/deletedAt/displayName/username/bio/avatarPath` change. `GET /users/me` afterwards still returns the full KYC block (`user.routes.js:223-241` selects name/dob/address/masked doc for the "deleted" owner), phone remains on the row (`schema.prisma:11`), messages (`ciphertext`), posts, votes, consents, devices, notifications all persist. No job anywhere deletes them (DB-08 evidence).
- **Impact:** erasure requests cannot be honored; deleted users' PII remains queryable by admins and (for content) publicly visible in the feed — deleted users' **posts stay active** because nothing flips them (`post.routes.js:112` only filters `status:'active'`, and deletion never touches posts).
- **Remediation:** retention policy decision first (see PRIV-10), then: scrub or anonymize on delete (at minimum: hide/mark the user's posts, drop phone to a tombstone hash, delete KYC row per policy), plus a scheduled purge for accounts past a grace window.
- **Regression tests:** full deletion contract test (documented retained vs scrubbed set), feed visibility of deleted users' posts, admin search behavior.
- **Migration/dependency:** **blocks on the policy decision**; implementation likely needs the DB-08 migration; see §6.

---

**P2-PRIV-02 — Blocks are enforced in follow/chat/notifications but not in commenting or profile viewing**
- **Category:** Privacy / abuse · **Severity:** Medium · **Status:** Confirmed
- **Affected:**
  - Enforced: `follow.routes.js:29+` (block check before follow), `chat.routes.js:65,272-276` (conversation + per-message), `notifications/service.js:42-60` (fan-out filter).
  - **Not enforced:** `comment.routes.js:12-109` — no block check anywhere; a blocked user can comment on the blocker's posts (their comment appears in the thread the blocker reads; the *notification* is filtered by the service, but the content is not). `lib/profilePrivacy.js:17-22` and `user.routes.js:1077-1113` — profile visibility depends only on `profileVisibility`, never on blocks: blocked users can still view the blocker's public profile, follower lists and E2EE keys (`user.routes.js:875-900`).
- **Evidence / repro:** A blocks B → B still `POST /comments/<A's post>` → 201/200 and the comment renders for A; B `GET /users/<A>` → 200 (if public).
- **Impact:** block is a notification-level mute, not a separation control; harassment via comments/profile-adjacent activity remains possible; inconsistent with the product's own chat/follow semantics.
- **Remediation:** extract the existing `isBlockedBetween` helper (currently private to `chat.routes.js:35-45`) into a shared lib; check it in comment creation, profile reads, and keys fetch (decide directionality: usually "either direction hides").
- **Regression tests:** table-driven block matrix across follow/chat/comment/profile/keys/notification endpoints.
- **Migration/dependency:** none; shared-helper extraction must not alter chat/follow behavior (do-not-change C-11 semantics).

---

**P2-PRIV-03 — Report pipeline accepts anything: no target validation, no dedupe, no rate limit, unbounded queue**
- **Category:** Abuse prevention · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `moderation.routes.js:9-36` (create), `:41-52` (queue read), `schema.prisma:173-187` (`targetId` is a bare String — **no FK**, so targets need not exist), `server.js:125` (no limiter on `/moderation`).
- **Evidence / repro:** authenticated KYC'd user loops `POST /moderation/report {targetType:'post', targetId:'<random uuid>', reasonCode:'spam'}` → each call inserts a row (no existence check, no unique, no 429) → `GET /moderation/reports` returns the entire pending set unbounded (line 41) → moderator queue unusable. Reports against already-deleted targets only fail later at resolve (P2025 → 404, line 172-176).
- **Impact:** report-queue DoS, wasted moderator attention, potential harassment vector (mass-reporting a user triggers `ban_user` workflow pressure), memory/payload growth for staff clients.
- **Remediation:** target existence check per `targetType` before insert; unique (DB-04); per-user rate limit (API-07); pagination on the queue (API-02); consider one-open-report-per-user-per-target dedupe with "additional evidence" append.
- **Regression tests:** nonexistent target → 404/400; duplicate report → single row; rate limit 429; queue pagination bounds.
- **Migration/dependency:** DB-04 migration required; rate-limit mount is code-only.

---

**P2-PRIV-04 — Admin and support actions have no audit trail; moderation reasons are optional**
- **Category:** Auditability · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `admin.routes.js:62-167` — role changes, status changes (incl. `banned`/`deleted`), jurisdiction assignments write **only** the target row; no `ModerationAction`/audit insert anywhere in this file (contrast `moderation.routes.js:144-152`, which does audit — and only there). `support.routes.js:249-320` — assign/status changes likewise unlogged. `moderation.routes.js:150` — `reason: note || ''` makes the audit reason optional, so a ban can be recorded with an empty reason.
- **Evidence / repro:** `POST /admin/users/<id>/role {role:'admin'}` (privilege grant!) → 200, zero trace of *who* did it or *when* beyond `updatedAt` on the victim row. An insider could silently grant themselves admin on a second account with no forensic record.
- **Impact:** no accountability for the highest-privilege operations; incident investigation and compliance (who banned whom, who elevated privilege) impossible; undermines the one good audit path (moderation).
- **Remediation:** write an audit row (reuse `ModerationAction` with `targetType:'user'` or a new `AdminAction` table) for every admin/support mutation — actor, action, target, before/after, reason **required** for destructive actions (ban/role/status); also log via structured logger (OBS-03).
- **Regression tests:** each admin/support mutation asserts an audit row with correct actor/target; missing reason on ban → 400.
- **Migration/dependency:** a new audit table (or widening `ModerationAction.action` semantics) → **small additive migration**; decide before implementation.

---

**P2-PRIV-05 — `ConversationMute` exists but mutes are never implemented (dead table + literal TODO)**
- **Category:** Privacy / product completeness · **Severity:** Medium · **Status:** Confirmed
- **Affected:** `schema.prisma:411-420` (model + `@@unique` + index, created in migration `20251211165521_add_devices_and_deliveries`); `notifications/service.js:62` — `// TODO: check user preferences / mutes here (skipIfMuted)`; repo-wide grep for `ConversationMute|mutedUntil` returns **only schema and migration SQL** — zero application code, and no route creates or reads a mute.
- **Evidence / repro:** the `skipIfMuted` option is documented in the service's own header comment (`service.js:18`) and accepted in the destructure (`:31`) but the check is a TODO; there is also no `POST /chat/conversations/:id/mute` endpoint for a client to set it.
- **Impact:** users cannot silence any conversation; the schema/migration shipped a table nothing uses; notification spam complaints have no remedy (compounds PERF-01).
- **Remediation:** implement mute CRUD + honor `skipIfMuted` in the service (respect `mutedUntil` null = forever), or remove the dead model in a cleanup migration (prefer implement — the table is already deployed).
- **Regression tests:** muted recipient gets no row/no push, unmute restores; expiry (`mutedUntil` past) restores; mute is participant-scoped.
- **Migration/dependency:** schema already exists — **no migration needed to implement**; removal would need one.

---

**P2-PRIV-06 — Govt panel returns raw rows: anonymous post authors are de-anonymized for govt users**
- **Category:** Privacy · **Severity:** Medium · **Status:** Confirmed (behavior) — product-intent decision required
- **Affected:** `govt.routes.js:79-91` (`findMany` with `include: {_count…}` → raw `Post` rows including `userId`), vs the masking applied everywhere public: `post.routes.js:145-155,191-197`.
- **Evidence / repro:** user posts anonymously (`isAnonymous:true`) → `GET /govt/posts` as a govt user returns `userId` of the author (and `POST /govt/posts/:id/status` then notifies `post.userId`, line 140-151 — which is fine). Moderators can already de-anonymize? Note: `GET /moderation/reports` returns reporter info but not post authorship — so **govt is currently the only read path that un-masks authors**, and it does so for every post in scope.
- **Impact:** if anonymity is a product promise ("anonymous to the public"), the govt panel breaks it for a large staff population; jurisdiction scoping limits *which* posts, not *whether* authorship is revealed.
- **Remediation:** decide the policy (a) mask `userId` in govt reads unless a explicit "reveal author" audited action exists, or (b) document govt de-anonymization as intended in README §7.16. If (a): reuse the `post.routes.js` sanitizer.
- **Regression tests:** govt feed masks `userId` for `isAnonymous` posts (if policy = mask); reveal action (if any) writes an audit row (links PRIV-04).
- **Migration/dependency:** policy decision first; code-only afterwards.

---

**P2-PRIV-07 — PII in logs and tokens: raw phone in a production log line, phone embedded in JWTs, no logger redaction**
- **Category:** Privacy · **Severity:** Low · **Status:** Confirmed
- **Affected:**
  - `auth.routes.js:17-23` — `logFallbackOtp` production branch: `console.error(\`[otp] ${kind} delivery failed for ${phone} …\`)` (line 19) — **phone number written to stderr in production** on every WA delivery failure.
  - `auth.routes.js:44` — `jwt.sign({ id, phone, roles })` — the phone travels inside every 30-day token (client storage, any decode, logs of decoded payloads).
  - `logger.js:21-32` — no field redaction (only `redactUrl`, :57-66); nothing prevents future call sites from logging PII.
  - Dev-only, acceptable but noted: OTP echo `auth.routes.js:22` (guarded by `NODE_ENV !== 'production'` at :18), device error detail `device.routes.js:49-51` (dev-guarded).
- **Evidence / repro:** trigger OTP while WA is unpaired in production → stderr contains the full phone; grep the log pipeline for it.
- **Impact:** phone numbers (the product's primary identifier) accumulate in log aggregators with their retention/access policies; JWT payloads leak phone on any token disclosure.
- **Remediation:** mask in the log (`phone.slice(0,2)+'****'+phone.slice(-3)`), drop `phone` from the JWT payload (it is re-fetched per request anyway — C-2), add key-based redaction to the logger.
- **Regression tests:** logger redaction tests (extend `logger.test.js`), assert no unmasked phone in captured output for the failure path; token payload assertion (no `phone` claim).
- **Migration/dependency:** dropping `phone` from JWT payload is safe only because nothing reads `payload.phone` — verify with grep before changing (callers use `extractUserIdFromPayload`, `auth.js:6-9`).

---

**P2-PRIV-08 — Unauthenticated, unthrottled username-availability oracle**
- **Category:** Abuse prevention · **Severity:** Low · **Status:** Confirmed
- **Affected:** `user.routes.js:387-401` (`GET /users/check-username` — no `authRequired`, and `/users` has no limiter per API-07).
- **Evidence / repro:** anonymous loop over candidate usernames → `{available:true|false}` at unlimited rate; combined with `GET /users/:id` (public) this is a full account-enumeration/scraping primitive for the username namespace.
- **Impact:** scraping of the username space, enumeration of registered handles, seed for credential/social attacks; also contributes to follower-list scraping via public `GET /follow/followers/:userId` (API-02).
- **Remediation:** rate-limit `/users` (API-07); optionally require auth or add light proof-of-work/blur for repeated misses; standardize response to a constant-shape for invalid vs taken where product allows.
- **Regression tests:** 429 after budget; response shape unchanged for single legit checks.
- **Migration/dependency:** API-07 (limiter mount) — do together.

---

**P2-PRIV-09 — Phone numbers returned in staff list payloads (minimization review)**
- **Category:** Privacy · **Severity:** Low · **Status:** Confirmed (behavior) — minimization decision needed
- **Affected:** `moderation.routes.js:46` (`reporter: { select: { id, phone, displayName } }` → every pending report exposes the reporter's phone to all moderators), `support.routes.js:100,232` (ticket owner's phone to support staff), `admin.routes.js:43` (phone in admin user search results — arguably necessary for admin).
- **Evidence / repro:** `GET /moderation/reports` response items contain `reporter.phone`; a moderator can bulk-scrape every reporter's phone number with paginated (once fixed) reads.
- **Impact:** staff-side PII exposure without an apparent need (moderation acts on *content*, not on calling reporters); support contact need is more defensible but should be explicit; increases blast radius of a staff-account compromise.
- **Remediation:** drop `phone` from the moderation reporter select (keep id/displayName); gate phone in support payloads behind an explicit "contact" action with its own audit (links PRIV-04); document any retained exposure.
- **Regression tests:** report list payload has no `phone` key; support flows that genuinely need contact still work via the designated path.
- **Migration/dependency:** audit logging (PRIV-04) is the natural companion.

---

**P2-PRIV-10 — No data-retention policy exists for KYC, messages, notifications or logs (Recommendation-level baseline for the purge work)**
- **Category:** Privacy / retention · **Severity:** Medium · **Status:** Recommendation (the absence is Confirmed; the correct policy is a decision)
- **Affected:** `UserKyc` (`schema.prisma:81-115` — stores `fullName`, `dob`, `addressSummary`, `maskedDocNumber`, `aadhaarLast4`, `docMeta Json`, `docHash`; read back by the owner at `user.routes.js:779-812` and never deleted), `Message.ciphertext` (never purged), `Notification` (DB-09), log retention (OBS-03), upload files (`Upload` rows + disk files, no lifecycle).
- **Evidence / repro:** grep for retention/TTL/cleanup in application code → none (DB-09); KYC row survives account deletion (PRIV-01).
- **Impact:** without a written policy, every purge implementation (DB-08) is a guess; KYC data is the highest-sensitivity class (identity documents derived fields) with an open-ended shelf life.
- **Remediation:** write the retention schedule (e.g., KYC retained X after verification/verification-purpose end, messages Y after account deletion, notifications Z days, logs N days), get sign-off, then implement as the DB-08 purge job + log-pipeline config.
- **Regression tests:** per-schedule fixtures once implemented.
- **Migration/dependency:** **first** in the privacy chain (see §6).

---

## 4. Potential risks requiring further investigation

These carry real code paths but could not be confirmed statically; each needs a targeted test, measurement, or design answer before being treated as a defect.

| ID | Risk | Why "potential" | How to investigate |
|---|---|---|---|
| P2-DB-10 | Pool/statement timeouts absent — hang risk on DB stall | requires a stalled DB to observe | chaos test with a proxied socket that accepts then black-holes; assert bounded failure |
| P2-RES-03 | Baileys `sendMessage` can stall the OTP HTTP request | depends on library internals not read in full | stub a never-resolving send in a test; review `services/whatsapp.js` send path for internal timeouts |
| P2-RES-05 | QoS1 offline queue growth during broker outage | mqtt.js queue bounds not verified in installed version | read installed `mqtt.js` queue implementation; load-test with broker down; add depth gauge first (OBS-02) |
| P2-PERF-03 | 2 user lookups/request materiality | no load test executed in this audit | measure `http_request_duration_seconds` p95 on write endpoints before/after any cache |
| P2-PERF-05 | WS O(sockets) fan-out ceiling | depends on real connections/node and event rate | add a counters-based probe; simulate 10k sockets locally |
| — | **Conversation duplicate race frequency** (DB-06) | race window is milliseconds; no production telemetry on it exists | add a `conversation_create_conflict` counter; concurrency test (already specified) |
| — | **Anonymous-post authorship via other paths** (PRIV-06 is one confirmed path) | not exhaustively probed: notification `data` payloads, export/backup flows, support attachments | grep all raw `Post` row returns; review `data:` JSON in notifications for `userId` |
| — | **WS ack spoofing scope** (`ws-server.js:398-407`) | `updateMany` is scoped to `userId` (sender of the ack = recipient), so cross-user acks fail — but `deviceId` is not validated against the caller's devices | write a test: ack with foreign `deviceId` → confirm 0 rows mutated, decide whether to 400 |
| — | **`express.json` 10 MB on unauthenticated endpoints** | bounded but large; interacts with API-03 | confirm 413 behavior and add per-route body limits where small payloads are expected |

---

## 5. Recommended implementation order

Ordering principle: **foundation → correctness → abuse surface → measurement → scale → lifecycle** (the last because it needs policy sign-off and the largest migration).

1. **Request IDs + access logs + logger unification** (OBS-01, OBS-03) — everything after this is debuggable.
2. **Status-code and race correctness in the write paths** (DB-01 transactions at the three retry-duplicating sites, DB-03, DB-07, API-01, API-05) — small, isolated, high-value; each has a clear test.
3. **Rate-limiter mounts + report/comment abuse controls** (API-07, PRIV-03, API-02 pagination, API-03 validation caps, API-08 enumeration, PRIV-08) — stops the bleeding on unlimited endpoints; DB-04 migration rides along here.
4. **Device ownership fix** (DB-02) — self-contained authorization bug.
5. **Metrics coverage** (OBS-02) — now the new limits/races are observable.
6. **Account-state revocation on WS + WS shutdown force-exit** (RES-01, RES-02).
7. **Indexes + notification fan-out + WS per-user index + message cursor** (DB-05/PERF-02, PERF-01, PERF-05, PERF-04) — one migration, measurable before/after.
8. **Privacy enforcement: block matrix, mute implementation, admin audit, status-field exposure, PII-in-logs/JWT** (PRIV-02, PRIV-05, PRIV-04, API-09, PRIV-07, PRIV-06 decision).
9. **Owner delete/edit for posts & comments** (API-06) + response-shape normalization (API-04) with README/Postman sync (API-10).
10. **Retention policy → purge design → soft-delete completion** (PRIV-10 → DB-08/PRIV-01) — last, by design.
11. **Measure-gated optimizations** (PERF-03) only after numbers justify them.

---

## 6. Dependencies between fixes

```text
OBS-01 (request IDs/logs)
   └─→ OBS-03 (logger unification uses request-id child loggers)
        └─→ OBS-02 (metrics labeled with request context only if bounded)

API-07 (limiter mounts) ──┬─→ PRIV-08 (check-username throttling rides the /users mount)
                          ├─→ PRIV-03 (report throttling rides the /moderation mount)
                          └─→ DB-02 abuse reduction (device spam budget)

DB-04 (Report unique) ── requires ── historical duplicate-report dedupe (data task)
API-06 (post/comment delete) ── soft-delete columns already exist ── no migration ── independent

DB-06 (conversation pair uniqueness) ── requires ── dedupe of existing duplicate conversations (data task)
                                          └─ (optional) pairKey column migration

DB-05 / PERF-02 (indexes) ── best shipped with ── API-02 (pagination changes the same queries' shapes)
Message cursor (PERF-04) ── rides ── the same migration

PRIV-04 (admin audit table) ── migration decision ── blocks ── PRIV-09 (audited phone-contact action)
                                                   └─ blocks ── PRIV-06 reveal-author action (if chosen)

PRIV-10 (retention policy, needs sign-off) ── blocks ── DB-08 / PRIV-01 (purge job + FK redesign migration)
                                              └─ blocks ── DB-09 (retention jobs define what "expired" means)

RES-01 (WS revocation) ── benefits from ── a shared "user state changed" Redis event helper
PERF-05 (per-user socket index) ── same file as ── RES-01 (do together to avoid double edits to ws-server.js)
```

**Migration inventory for Phase 2 (all additive, none destructive):**
M1 `Report` unique + dedupe (DB-04) · M2 index pack: Post/Comment/Report/SupportTicket/Message/Notification (DB-05) · M3 admin-audit table or `ModerationAction` widening (PRIV-04) · M4 conversation pair-key + dedupe (DB-06, optional if app-level lock chosen) · M5 purge/anonymization + `onDelete` policy (DB-08, last).

---

## 7. Proposed Phase 2 milestone plan

| Milestone | Window | Scope | Exit criteria |
|---|---|---|---|
| **P2-M1 — Traceability & Correctness** | Weeks 1-2 | OBS-01, OBS-03, DB-01 (chat/comment/support transactions), DB-03, DB-07, API-01, API-05 | every listed endpoint returns documented status codes under simulated failure; one access log + request id per request; suite green (baseline: 300 tests, Phase 1 CI `49454321072`) |
| **P2-M2 — Abuse Surface** | Weeks 2-3 | API-07 mounts, API-02 pagination, API-03 validation, API-08, PRIV-03, PRIV-08, DB-02, DB-04 (+ migration M1), API-10 | every write endpoint has a budget; report pipeline validates targets and dedupes; device ownership regression tests pass; Postman lint green |
| **P2-M3 — Observability & Realtime Integrity** | Weeks 3-4 | OBS-02 metrics pack, RES-01 WS revocation, RES-02 shutdown, RES-03 OTP timeout, RES-04 readyz MQTT (+ optional compose healthchecks pending approval), PRIV-07 log/token PII | dashboards exist for auth/rate-limit/file/WS-refusal; banned user's WS closes ≤5 s; shutdown bounded ≤10 s; no raw phone in logs |
| **P2-M4 — Scale** | Weeks 4-5 | DB-05/PERF-02 indexes (+ migration M2), PERF-01 fan-out, PERF-05 socket index, PERF-04 cursor, DB-10 pool bounds | `EXPLAIN ANALYZE` before/after captured for feed/comments; fan-out latency measured; deep-page cost bounded |
| **P2-M5 — Privacy & Lifecycle** | Weeks 5-7 | PRIV-10 policy sign-off → DB-08/PRIV-01 purge, PRIV-02 block matrix, PRIV-05 mutes, PRIV-04 audit (+ M3), API-06 owner delete, API-04 shape normalization + README/Postman sync, PRIV-06 decision | written retention policy; deletion contract tests pass; block matrix table green; audit rows asserted for every privileged mutation |
| **P2-M6 — Verify & Document** | Week 7-8 | full-suite run + new regression inventory, README §7 re-sync, Postman collection, Phase 2 report | all M1-M5 tests in CI; zero Known-Gaps remaining or each explicitly deferred with owner |

Every milestone keeps the Phase 1 guarantees green (C-1 … C-20 in §8) — the existing 300-test suite must pass unmodified at every merge.

---

## 8. Items that must NOT be changed (they already work)

1. **`middleware/auth.js` DB-rebuilt roles + per-request status gates** (`:11-21, :41-72, :98-128, :152-164`) — the core authorization model. Any caching introduced for PERF-03 must preserve its semantics exactly.
2. **OTP store fail-closed design** (`lib/otpStore.js` atomic Lua, TTL 5 min, 5 attempts, 30 s throttle, 503-on-outage) and its config guard (`config.js:101-113`).
3. **`RedisRateStore` fail-closed behavior + production-only Redis mode** (`rateLimit.js:20-22, 94-117`) — extend by *adding mounts*, never by weakening failure policy.
4. **WS ticket protocol**: single-use atomic redemption, origin allowlist, frame cap, per-IP handshake limiter, fresh DB status check, no `?token=` fallback (`ws-server.js` — RES-01/RES-02 edits must not alter ticket semantics).
5. **File access control** (Phase 1): `/files` policy route, public-only feed/avatar uploads, owner-only chat media (`fileRoutes.js`, `post.routes.js:42-54`, `user.routes.js:311-325`, `chat.routes.js:250-259`).
6. **KYC pipeline**: 15 s single-attempt provider call, hash-duplicate detection incl. P2002 mapping, allowlisted response fields, content validation (`user.routes.js:433-776`).
7. **Moderation resolve transaction + atomic claim + P2025 mapping** (`moderation.routes.js:103-179`) — the reference pattern other fixes should copy.
8. **Anonymous-post masking in feed/detail reads** (`post.routes.js:144-155, 191-197`) — extend it (PRIV-06, API-04), never bypass it.
9. **Block filtering inside `createAndPushNotifications`** (`service.js:42-60`).
10. **`parsePagination` semantics** (`pagination.js` — reject-then-cap) — endpoints should *converge on it*, not fork it.
11. **Config fail-fast** (`config.js`) and the health-endpoint split (`/healthz` dependency-free, `/readyz` bounded checks).
12. **Existing schema uniques/indexes** (`phone`, `username`, `UserKyc.userId`, `(docType,docHash)`, `(postId,userId)`, `(followerId,followingId)`, `(blockerId,blockedId)`, `(conversationId,userId)`, `(userId,isRead)`, `WhatsAppSession.phone`, `Upload.storageName`, Follow/Block/Device/Message indexes) — only additive schema changes in Phase 2.
13. **HTTP graceful-shutdown structure with 10 s force-exit** (`server.js:170-203`) — WS shutdown should *match* it (RES-02), not replace it.
14. **Response-time metric normalization** (`metrics.js:77-93`) — reuse for new metrics; don't change label rules.
15. **CORS allowlist + helmet + JSON 404/global error redaction** (`server.js:39-58, 136-150`).

---

## 9. Final verification

| Check | Result |
|---|---|
| Current branch | `feat/gap-closure-production-readiness` (unchanged — no branch switch) |
| HEAD | `b6bb187` (same commit as audit start; no commits made) |
| Working tree | Clean before audit; after audit the **only** entry is the new untracked file `PHASE_2_BASELINE_AUDIT.md` |
| Application code modified | **None** — no `src/`, `ws-server.js`, `prisma/`, `test/`, `docker-compose.yml`, `Dockerfile`, `package.json` changes |
| Migrations created/applied | **None** |
| Dependencies changed | **None** |
| Tests executed during this audit | **None** (no test output exists to cite; the 300/300 figure is Phase 1 history from CI run `49454321072`, not a result of this audit) |
| Push/merge/deploy | **None** |
| Report committed | **Not committed** — awaiting explicit authorization |

**Report path:** `PHASE_2_BASELINE_AUDIT.md`
