# Phase 2 Implementation Checklist (Baseline)

Derived entirely from `PHASE_2_BASELINE_AUDIT.md` (the complete Phase 2 report — 760 lines, read from
disk before any implementation; sections 2, 3, 4, 5, 6, 7, 8 are the authoritative source for controls,
findings, risks, order, dependencies, milestones and do-not-change items).

**No code is written until this baseline is documented. This file is that baseline.**

---

## 0. Repository & environment baseline

| Item | Value |
|---|---|
| Repository | `Versaero-AI/fixmyindia-backend` |
| Branch | `feat/gap-closure-production-readiness` |
| HEAD at baseline | `b6bb187` — `docs: file storage & access control, upload visibility API, WS ticket auth in §7.21` |
| Remote sync | `origin/feat/gap-closure-production-readiness` == HEAD (0 ahead / 0 behind) |
| `origin/main` | `da10a53` — untouched; **never modified** |
| Working tree | only untracked `PHASE_2_BASELINE_AUDIT.md` (report) + this checklist |
| Test baseline | `TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test npm test` → **300 tests / 12 files** (Phase 1 CI run `49454321072` green: 15 steps). Re-run at every milestone; 300 is the floor. |
| Runner | `node --test --test-concurrency=1 test/*.test.js`; unit-only: `npm run test:unit` (173) |
| Test harness | integration tests spawn the real `src/server.js` / `ws-server.js` child processes against a guarded isolated test DB (`test/helpers/testDbGuard.js`), plain `fetch`, ports 4310 / 4320-4322 |
| Migrations present | 14 (`20251206194354_initial_database_structure` … `20261215023529_upload_visibility`) |
| Tooling | Node here: v26 (prompt's Roxy VPS specifies Node 22 — see Environment note), Prisma 7 + `@prisma/adapter-pg`, `prisma` CLI in dependencies |

**Environment note (discrepancy recorded, not invented around):** the implementation prompt describes a
dev VPS "Roxy" at `/opt/fixmyindia-lab` (Ubuntu 24.04, Node 22, ports 4100/4101, systemd units).
That path **does not exist on this machine** and no systemd/VPS access is available here. All work is
therefore executed in the actual workspace `/home/shakti/Desktop/fixmyindia-backend` with the locally
available services (PostgreSQL 5432, Redis 6379, MQTT 1883) and the documented test command. Port /
systemd / `.env`-on-VPS items of §6 of the prompt are marked **BLOCKED-ENV** in the final acceptance
table rather than falsely reported as verified. `.env` is never read into any output or committed.

**Rules carried from the prompt (binding for every milestone):**
follow M1→M6 order; one milestone at a time; never skip an exit criterion; never weaken authz to make
tests pass; never remove a working control (§2 list); no changes to production/`main`; no pushing
unverified changes; no secrets in git/logs/output; backward-compatible migrations; no destructive
migrations without explicit justification; maintain API compatibility; update README + Postman whenever
behaviour changes.

---

## 1. Recovered plan (from report §7, verbatim scope + exit criteria)

| Milestone | Scope (report IDs) | Exit criteria (verbatim) |
|---|---|---|
| **P2-M1 — Traceability & Correctness** | OBS-01, OBS-03, DB-01 (chat/comment/support transactions), DB-03, DB-07, API-01, API-05 | every listed endpoint returns documented status codes under simulated failure; one access log + request id per request; suite green (baseline: 300 tests) |
| **P2-M2 — Abuse Surface** | API-07 mounts, API-02 pagination, API-03 validation, API-08, PRIV-03, PRIV-08, DB-02, DB-04 (+ migration), API-10 | every write endpoint has a budget; report pipeline validates targets and dedupes; device ownership regression tests pass; Postman lint green |
| **P2-M3 — Observability & Realtime Integrity** | OBS-02 metrics pack, RES-01 WS revocation, RES-02 shutdown, RES-03 OTP timeout, RES-04 readyz MQTT (+ compose healthchecks pending approval), PRIV-07 log/token PII | dashboards exist for auth/rate-limit/file/WS-refusal; banned user's WS closes ≤5 s; shutdown bounded ≤10 s; no raw phone in logs |
| **P2-M4 — Scale** | DB-05/PERF-02 indexes (+ migration), PERF-01 fan-out, PERF-05 socket index, PERF-04 cursor, DB-10 pool bounds | `EXPLAIN ANALYZE` before/after captured for feed/comments; fan-out latency measured; deep-page cost bounded |
| **P2-M5 — Privacy & Lifecycle** | PRIV-10 policy sign-off → DB-08/PRIV-01 purge, PRIV-02 block matrix, PRIV-05 mutes, PRIV-04 audit (+ migration), API-06 owner delete, API-04 shape normalization + README/Postman sync, PRIV-06 decision | written retention policy; deletion contract tests pass; block matrix table green; audit rows asserted for every privileged mutation |
| **P2-M6 — Verify & Document** | full-suite run + new regression inventory, README §7 re-sync, Postman collection, Phase 2 report | all M1-M5 tests in CI; zero Known-Gaps remaining or each explicitly deferred with owner |

Reported implementation order (§5): 1) OBS-01/OBS-03 → 2) DB-01/DB-03/DB-07/API-01/API-05 →
3) API-07/API-02/API-03/API-08/PRIV-03/PRIV-08/DB-04 → 4) DB-02 → 5) OBS-02 → 6) RES-01/RES-02 →
7) DB-05/PERF-* → 8) PRIV-02/05/04/06/07, API-09 → 9) API-06 + API-04 + API-10 →
10) PRIV-10→DB-08/PRIV-01 → 11) PERF-03 measurement-gated. Milestones group these steps; where the
report's step order and milestone grouping differ (step 3 before step 4), the **milestone order wins**
(per prompt rule "Follow the actual M1–M6 milestone order").

**Migration inventory (report §6).** Renamed `DB-M1..DB-M5` below to avoid collision with milestone names:

| ID | Migration | Content | Created in | Blocks / needs |
|---|---|---|---|---|
| DB-M1 | Report uniqueness | `@@unique([reporterId, targetType, targetId])` + historical dedupe | M2 | data dedupe first; re-report semantics decision |
| DB-M2 | Index pack | Post/Comment/Report/SupportTicket/Message/Notification indexes | M4 | ship with API-02 query shapes |
| DB-M3 | Admin audit | new audit table (or `ModerationAction` widening) | M5 | policy: required reason for destructive actions |
| DB-M4 | Conversation pair-key | deterministic pair column + unique + existing-pair dedupe (or app-level lock, no migration) | M5 (optional) | dedupe of existing duplicate conversations |
| DB-M5 | Purge/anonymization | soft-delete completion, `onDelete` policy | M5 (last) | **PRIV-10 retention policy sign-off** |

---

## 2. Regression requirements — the 20 working controls (report §2, do-not-change §8)

Each control must still pass at every milestone's suite run. "Covering test" = existing test that pins it
today; **NEW** = no coverage exists yet and a regression test is required (added no later than the
milestone shown).

| # | Control (evidence) | Covering test today | Added in |
|---|---|---|---|
| C-1 | Config fail-fast (`config.js:5-113`) | `config.test.js` (21) | — |
| C-2 | DB-rebuilt roles + per-request status gates (`auth.js:11-21,41-72`) | `authz.test.js` (10), `security.*` | — |
| C-3 | OTP store fail-closed, atomic Lua, TTL/attempts/throttle (`otpStore.js:116-160`) | `otpStore.test.js` (22), `otp.test.js` (21) | — |
| C-4 | `RedisRateStore` fail-closed, prod-only Redis (`rateLimit.js:20-22,94-117`) | `rateLimit.store.test.js` (14) | — |
| C-5 | WS ticket protocol (atomic single-use, origin, frame cap, limiter, fresh status) | `ws.integration.test.js` (19) | — |
| C-6 | HTTP graceful shutdown + 10 s force-exit (`server.js:170-203`) | none | **M3** (shutdown smoke test; WS twin per RES-02) |
| C-7 | `/healthz` dependency-free vs `/readyz` bounded (`server.js:73-93`) | partial (`security.integration` healthz) | **M3** (readyz checks map incl. mqtt) |
| C-8 | File access control (`fileRoutes.js`, post/avatar/media path checks) | `fileAccess.integration.test.js` (12) | — |
| C-9 | KYC pipeline (15 s single attempt, dup-hash 409, allowlist) | `security.*` (partial) | **M3** regression for OTP-timeout change must not touch KYC |
| C-10 | Anonymous-post masking in feed/detail (`post.routes.js:144-155,191-197`) | `security.unit`/`integration` (partial) | **M5** (extend to create-response + govt feed per API-04/PRIV-06) |
| C-11 | Block filtering in `createAndPushNotifications` (`service.js:42-60`) | none direct | **M5** (block-matrix table, PRIV-02) |
| C-12 | Moderation resolve transaction + claim + P2025 (`moderation.routes.js:103-179`) | `security.integration` (partial) | **M1** (explicit tx regression) |
| C-13 | `parsePagination` reject-then-cap (`pagination.js:17-52`) | `pagination.test.js` (13) | **M2** (endpoint-coverage test, API-02) |
| C-14 | Idempotent upserts + existing uniques | `security.integration` (partial) | **M2** (device ownership, DB-02) |
| C-15 | Profile privacy gate (`profilePrivacy.js:17-22`) | `security.*` (partial) | **M5** (block matrix must not weaken it) |
| C-16 | Payload bounds (10 MB JSON/KYC, 64 KB ciphertext/frame, stream MAXLEN) | `security.unit` (partial) | **M2** (input caps, API-03) |
| C-17 | Redis fail-fast + `withTimeout` (`redis.js:36-80`) | via `otpStore`/`rateLimit` tests | — |
| C-18 | JSON 404 + global error redaction (`server.js:136-150`) | `security.integration` | **M1** (error handler now also emits reqId) |
| C-19 | CORS allowlist + helmet + metric label normalization (`metrics.js:77-93`) | `metrics.test.js` (5) | **M3** (new metrics reuse the same normalization) |
| C-20 | WS heartbeat/sweeper/node-local registry (`ws-server.js:179-203,425-437`) | `ws.integration` (partial) | **M3** (revocation + shutdown edits must keep them green) |

---

## 3. Nine potential risks — measurement & disposition plan (report §4)

| ID | Risk | Measurement method | Milestone | Disposition required by |
|---|---|---|---|---|
| R-1 (DB-10) | No pool/statement timeouts → hang on DB stall | chaos test: proxied socket accepts then black-holes; assert bounded failure, no hang | M4 (pool bounds) | M4 exit |
| R-2 (RES-03) | Baileys send may stall OTP request | stub never-resolving send → assert bounded response (this becomes the M3 fix itself) | M3 | M3 exit |
| R-3 (RES-05) | QoS1 offline queue growth during broker outage | read installed `mqtt.js` queue code; add depth gauge; broker-down publish test | M3 (gauge) / M6 (final) | M6 disposition |
| R-4 (PERF-03) | 2 user lookups/request materiality | `http_request_duration_seconds` p95 on write endpoints before/after; **no cache unless measured** | M4 (measure) | M6 disposition |
| R-5 (PERF-05) | WS O(sockets) fan-out ceiling | simulate N sockets locally; count iterations (fixed by M4 socket index — then measure) | M4 | M4 exit |
| R-6 (DB-06) | Conversation duplicate race frequency | concurrency test (deterministic) + `conversation_create_conflict` counter | M5 (DB-M4/app-lock) | M5 exit |
| R-7 | Anonymous authorship leak via other paths (beyond PRIV-06) | grep all raw `Post` row returns; review notification `data:` payloads | M5 (PRIV-06) | M5 exit |
| R-8 | WS ack `deviceId` not validated (`ws-server.js:398-407`) | test: ack with foreign `deviceId` → assert 0 rows mutated; decide 400 vs ignore | M3 (WS work) | M3 disposition |
| R-9 | 10 MB JSON body on unauthenticated endpoints | confirm 413 behaviour; per-route body limits if warranted | M2 (input limits) | M6 disposition |

---

## 4. The checklist — requirement → behaviour → change → files → migration → tests → acceptance

Legend for **Migration dep.**: DB-M1..DB-M5 from §1, or "none".

### M1 — Traceability & Correctness

| Req | Existing behaviour | Required change | Affected files | Migration | Test coverage | Acceptance criteria |
|---|---|---|---|---|---|---|
| **OBS-01** request correlation IDs + access logs | No request id, no per-request log (audit: `server.js` has only metrics middleware at :40; repo grep `requestId|correlation` empty) | middleware: accept sane inbound `X-Request-Id` else generate; attach `req.id`; one structured access line on `res.on('finish')` (method, redacted path+query, status, durationMs, reqId, userId if present); include `reqId` in 404 (:137) and global error handler (:143) | new `src/middleware/requestContext.js`; `src/server.js` | none | NEW unit (id generation/validation/redaction) + integration (header echoed, line emitted for 200/404/500, no OTP/phone/token in line) | every response carries `X-Request-Id`; exactly one access log per request incl. error paths; suite green |
| **OBS-03** structured logging, no sensitive data | Routes use raw `console.*` (~60 sites) while infra uses JSON logger; `logger.js` has no field redaction; `auth.routes.js:19` logs raw phone in production | switch all `src/` console call sites to `logger`; add deep key-redaction (`phone|token|otp|password|authorization|ciphertext|docNumber|secret`) to `logger.write`; mask phone in `auth.routes.js:19` (overlaps PRIV-07 logging half) | `src/lib/logger.js`; every `src/modules/**` file with `console.*`; `src/modules/auth/auth.routes.js` | none | extend `logger.test.js` (redaction cases); grep-guard test: no `console.` in `src/` (allowlist: none) | zero `console.` in `src/`; redaction unit tests pass; no raw phone/OTP in captured logs (test asserts) |
| **DB-01** non-atomic multi-step writes | chat: message.create→conversation.update (:279-295); comment: comment.create→notifications (:31-104); support: create→notification (:165-199), assign (:257-275), status (:296-313); govt: update→notification (:130-151); keys: updateMany→create (:829-844) | DB writes → `$transaction`; notification/redis side effects **after** commit and isolated from the response (never 500 a committed write) | `chat.routes.js`, `comment.routes.js`, `support.routes.js`, `govt.routes.js`, `user.routes.js` | none | NEW failure-injection tests (mock 2nd step throws → committed step persists, response status correct, retry does not duplicate); C-12 explicit regression | simulated mid-sequence failure never returns 500 for a committed write; no duplicates on retry; moderation tx (C-12) unchanged |
| **DB-03** verify-otp create race | `auth.routes.js:126-135` find→create, no P2002 handling → 500 | extract `findOrCreateUserByPhone`; catch `P2002` → re-fetch | `src/modules/auth/auth.routes.js` (+ small helper export for testability) | none | NEW unit: mocked prisma create throws P2002 → returns existing row; integration: login still works for new & existing phone | concurrent first-login never yields 500; exactly one User row |
| **DB-07** username race → 500 | `user.routes.js:294-301` check-then-set; P2025/P2002 → generic 500 (:347-350) | map `P2002` → 409 `'Username already taken'` | `src/modules/users/user.routes.js` | none | NEW: forced-conflict test (mock update throw P2002) → 409 | 409 never 500 for username conflict |
| **API-01** vote on missing post → 500 | `vote.routes.js:18` upsert FK violation P2003 → 500 | post existence check before upsert → 404 (mirrors `comment.routes.js:22-29`) | `src/modules/votes/vote.routes.js` | none | NEW integration: random uuid → 404; valid post → score response unchanged | 404 for unknown post; upsert idempotency (C-14) intact |
| **API-05** P2025 → 500 | admin role/status/jurisdiction (`admin.routes.js:72-81,95-108,156-166`), support assign/status/internal-note (`support.routes.js:257,296,333`) | catch `P2025` (and `P2003` for FK-create) → 404, mirroring `moderation.routes.js:172-176` | `admin.routes.js`, `support.routes.js` | none | NEW integration: random-uuid requests → 404 for each of the 6 endpoints | documented status codes under missing-id; valid flows unchanged |

**M1 exit-criteria checklist:** [x] all seven reqs above implemented · [x] one access log + reqId per request
[x] documented status codes under simulated failure · [x] 300+ tests green (`npm test`) ·
[x] `npx prisma validate` + `npx prisma migrate status` clean (no new migrations in M1) · [x] `git diff --check` ·
[x] `/healthz` + `/readyz` OK on a local run · [x] API + WS processes start and serve ·
[x] M1 log written (see §6).

### M2 — Abuse Surface

| Req | Existing behaviour | Required change | Affected files | Migration | Test coverage | Acceptance criteria |
|---|---|---|---|---|---|---|
| **API-07** limiter mounts | only `/auth/request-otp`, `/auth`, `/storage`, `/admin` limited (`server.js:109-128`) | mount limiters on `/moderation`, `/support`, `/devices`, `/whatsapp`; light limiter on `/users` (covers check-username/block); per-user write budgets for `/votes`,`/comments`,`/follow`,`/chat` (authenticated, keyed by user) | `src/middleware/rateLimit.js` (new named limiters), `src/server.js` | none | NEW: budget tests per mount (429 past budget) reusing `rateLimit.store.test.js` patterns; C-4 fail-closed must hold for new limiters | every write endpoint has a budget; existing four limiters unchanged (C-4) |
| **API-02** unbounded lists | 10+ `findMany` without `take` (audit table: comments, 4× follow, support own-tickets, conversations, moderation reports, blocked, keys×2, consent) | apply `parsePagination`+`take` to every list endpoint; default sizes per endpoint; fix README §7.6.2 claim | `comment.routes.js`, `follow.routes.js`, `support.routes.js`, `chat.routes.js`, `moderation.routes.js`, `user.routes.js`, `README.md` | none | NEW parameterized test: default page / `limit=1000`→400 / big-fixture bound; C-13 stays green | all list endpoints bounded; README statement true |
| **API-03** input caps | min-only/no limits on comment text, post fields, support subject/text, govtNote, consent type/version, reasonCode, publicKey; unvalidated mediaMimeType/size | shared validators: max lengths, enums, UUID path checks; per-route JSON body limits where small | routes listed in audit API-03 + new `src/lib/validators.js` | none | NEW boundary tests per field (400, no DB write) | all listed fields bounded/enum-checked; C-16 intact |
| **API-08** phone enumeration | `auth.routes.js:163-177` 404/400/403 distinct pre-OTP | constant-shape response; reveal state only post-OTP (verify path already does) | `src/modules/auth/auth.routes.js` | none | NEW: unknown vs active vs disabled → identical pre-OTP response; enable flow still works end-to-end | enumeration removed; disabled re-enable UX preserved |
| **PRIV-03** report pipeline | no target check, no dedupe, no limit, unbounded queue (`moderation.routes.js:9-52`) | target existence check per targetType; dedupe (DB-M1); limiter (API-07); queue pagination (API-02) | `moderation.routes.js`, schema | **DB-M1** (+ dedupe data step) | NEW: nonexistent target→404; duplicate→single row; 429; queue bounds | report pipeline validates + dedupes; migration applied to dev DB |
| **PRIV-08** username oracle | `user.routes.js:387-401` unauthenticated, unthrottled | rate-limit via `/users` mount (API-07); optional response shaping | `server.js`, `rateLimit.js` | none | NEW: 429 after budget | throttled; single legit check unaffected |
| **DB-02** device takeover | `device.routes.js:23-42` upsert overwrites `userId` | ownership check: foreign row → 403; same-owner idempotent; unregister semantics preserved | `src/modules/devices/device.routes.js` | none | NEW ownership regression suite (register→foreign re-register→403+row unchanged; owner unregister works) | ownership tests pass (M2 exit line) |
| **DB-04** report unique | no unique (`schema.prisma:173-187`) | `@@unique([reporterId, targetType, targetId])` + P2002→idempotent response; dedupe existing rows first | `prisma/schema.prisma`, `moderation.routes.js` | **DB-M1** | NEW: double report → one row; distinct users OK | migration validated + applied to dev DB; tests green |
| **API-10** Postman drift | "Whatsapp Status" has no URL; missing devices/ws-ticket/jurisdiction/health endpoints; mixed bases | fix URL, add missing requests, `{{baseUrl}}` variable; CI-able lint script | `postman/collections/*.json`, new `scripts/lint-postman.js` | none | NEW: lint script exit 0 in test/CI | Postman lint green (M2 exit line) |

**M2 exit checklist:** [x] write budgets everywhere · [x] report validate+dedupe · [x] device ownership tests ·
[x] Postman lint green · [x] DB-M1 applied to dev DB only · [x] full suite green · [x] `git diff --check` ·
[x] health/readiness + API/WS operational · [x] M2 log written.

### M3 — Observability & Realtime Integrity

| Req | Existing behaviour | Required change | Affected files | Migration | Test coverage | Acceptance criteria |
|---|---|---|---|---|---|---|
| **OBS-02** metrics pack | only HTTP counters + ws lifecycle (audit table of 9 metric sites) | add: `auth_otp_total{kind,result}`, `auth_login_total{result}`, `rate_limit_decisions_total{limiter,verdict}`, `file_access_total{result}`, `ws_handshake_total{outcome,code}`, `redis_up`/`mqtt_up` gauges, `notify_failures_total`; bounded labels (C-19 pattern) | `src/lib/metrics.js`, `auth.routes.js`, `rateLimit.js`, `fileRoutes.js`, `ws-server.js`, `redis.js`, `mqtt.js`, `notifications/service.js` | none | NEW metrics tests per series (render contains, labels bounded) | dashboards exist for auth/rate-limit/file/WS-refusal (exit line) |
| **RES-01** WS revocation | status checked only at handshake (`ws-server.js:300-325`); fan-out never re-checks | on admin status change publish revocation event; nodes `close(4005)` that user's sockets; optional ≤30 s cached re-check in fan-out | `ws-server.js`, `admin.routes.js` (publish), maybe `src/lib/redis.js` (helper) | none | NEW integration: connect → ban → socket closed ≤5 s, no further events (exit line) | banned user's WS closes ≤5 s |
| **RES-02** WS shutdown | no force-exit (`ws-server.js:442-456`) | 10 s forced-exit timer mirroring `server.js:191-194`; terminate stragglers after grace | `ws-server.js` | none | NEW: client ignoring close → exit ≤10 s; normal path exit 0; C-20 stays green | shutdown bounded ≤10 s (exit line) |
| **RES-03** OTP timeout + honest failure | no timeout on send (`auth.routes.js:85-95`); prod failure returns `{success:true}` | `withTimeout` around send; explicit failure response/flag; never claim success when delivery failed (prompt §3B) | `auth.routes.js` | none | NEW: never-resolving send → bounded response; failure path response asserted | no success response on failed delivery (exit line) |
| **RES-04** readyz MQTT | `server.js:78-93` db+redis only | add `checks.mqtt` (degraded≠unready); compose healthchecks for api/ws → **implemented in-repo** (M3 review remediation, below); Roxy deployment-side application stays with the release/deployment owner | `server.js`; `docker-compose.yml`, `docker-compose.dev.yml` | none | NEW: readyz checks map test + `compose.healthcheck.unit.test.js` (11) | readyz reports mqtt ✅; every compose service has a service-specific healthcheck ✅ |
| **R-8** ack deviceId scope | `ws-server.js:398-407` deviceId unvalidated | test first; then 400 or ignore (choose based on test) | `ws-server.js` | none | NEW ack-scope test | disposition recorded |
| **PRIV-07** log/token PII | phone in prod log (:19, fixed M1), phone in JWT payload (`auth.routes.js:44`) | drop `phone` from JWT payload (grep-verified: nothing reads it), logger redaction (M1) | `auth.routes.js` | none | NEW: token payload has no `phone`; login flows unchanged | no raw phone in logs (exit line) + token payload minimal |

**M3 exit checklist:** [x] metrics dashboards series exist · [x] ban→WS close ≤5 s · [x] shutdown ≤10 s ·
[x] no success on failed OTP delivery · [x] no raw phone anywhere in logs · [x] readyz mqtt ·
[x] full suite green · [x] health + API/WS operational · [x] M3 log written.

*(Dashboard = `docs/dashboards/phase2-observability.json` — validated by
`m3.metrics.unit.test.js`; importing it into the live Grafana is
BLOCKED-ENV, recorded in the M3 log. RES-04 compose healthchecks: now
**implemented in-repo** — see the remediation record below; applying them
to the Roxy deployment itself stays with the release/deployment owner.)*

#### M3 review remediation — five findings closed (record: `PHASE_2_IMPLEMENTATION_LOG.md`)

| # | Finding | Reproduced before fixing | Fix | Regression test | Actual result |
|---|---|---|---|---|---|
| 1 | Healthcheck mismatch — shared image probe targeted `GET /healthz` on `$PORT`, but `ws` serves only `GET /metrics` (404 elsewhere) | yes — ws probe could never pass | parameterised image `HEALTHCHECK` (`HEALTHCHECK_PATH`/`HEALTHCHECK_PORT`, 2xx-only) + explicit **service-specific** `healthcheck:` for api/ws in both compose files (probe `GET /metrics` on `$WS_PORT`; no new endpoint) | `compose.healthcheck.unit.test.js` (11) — probes executed for real: 200→0, 404→1, refused→1; CI waits for both containers `healthy` and asserts ws `/healthz`→404 | all 5 compose services `healthy` locally; tests pass |
| 2 | Cardinality — raw request path used as `path` label | **yes — 500 unknown paths → 504 distinct label values** | `routeLabel()` = registered route template, else fixed `unmatched`; `method`/`status` bounded | `metrics.exposition.unit.test.js` — 500 distinct unknown paths over real HTTP add exactly one label; no raw path/UUID/digit leaks | 504 → **2** (`/ping`, `unmatched`); live container: `["/healthz","/readyz","unmatched"]` |
| 3 | Exposition — `# TYPE` per label combination, no `# HELP`, unescaped newlines | **yes — 504 `# TYPE`, 0 `# HELP`; `back\slash`/`new\nline` split the sample** | family-grouped `render()` (one HELP+TYPE then samples), `escapeLabelValue`/`escapeHelp`, frozen 18-family `HELP_TEXT` + fallback, empty registry → `''` | `metrics.exposition.unit.test.js` (13) with a strict in-test structural parser (**no new dependency** — repo has no parser) | `# TYPE` 504→**1**, `# HELP` 0→**1**, 0 unparseable lines |
| 4 | Compose healthchecks only for postgres/redis; RES-04 deferred | yes — api/ws/mosquitto had none | service-specific healthcheck for **every** service; mosquitto = authenticated QoS-1 `mosquitto_pub` (`$$VAR`, no literal secret); MQTT stays `service_started`; no cycle; no internal ports | `compose.healthcheck.unit.test.js` + CI rendered-JSON assertions | local `docker compose up`: 5/5 healthy; `$$`→`$` confirmed in the container Cmd; broker stopped → api/ws stay healthy, `/readyz` `mqtt:"degraded"` |
| 5 | PM2 invoked but declared nowhere; `start:pm2` omitted `--env production` | yes — clean machine → `pm2: command not found`; bare start boots **dev** mode | documented global install `npm install -g pm2@7` (7.x) in new **README §9.13** (clean-environment procedure), deliberately **not** a package dependency; `--env production` in script; explicit `NODE_ENV` for both apps in both env blocks | `pm2.config.unit.test.js` (5) — `node --check`, ecosystem shape, script↔file↔README parity, no `pm2` in `package.json` | 5/5 pass; `npx pm2@7.1.4 --version` → 7.1.4; daemon killed afterwards |

**Remediation exit line:** unit **315/315** (was 286) · full suite
**500/500** (was 471) · Postman lint OK · `prisma validate` + `migrate
status` clean · `npm audit --audit-level=high` 0 vulnerabilities ·
`git diff --check` clean · Docker image built · local Compose stack 5/5
`healthy` with the MQTT-outage behaviour verified · `docker compose
config` renders with the full variable set and **refuses** without it.
**Phase 2 is not complete — M4–M6 remain pending.**

### M4 — Scale

| Req | Existing behaviour | Required change | Affected files | Migration | Test coverage | Acceptance criteria |
|---|---|---|---|---|---|---|
| **DB-05/PERF-02** indexes | Post/Comment/Report/SupportTicket zero indexes; Message single-column; Notification sort gap | `@@index` pack per audit table | `schema.prisma` | **DB-M2** | schema snapshot assertions; `EXPLAIN ANALYZE` before/after captured (seeded) | before/after plans captured (exit line) |
| **PERF-01** fan-out sequential | `service.js:139-184` 3 sequential RTTs × N in request path | `Promise.all`/pipeline; publish post-commit, errors never fail response | `notifications/service.js` | none | NEW: publish failure never fails HTTP request; once-only per recipient; latency measured | fan-out latency measured (exit line) |
| **PERF-05** WS socket scan | `ws-server.js:155-164` O(all sockets) per event | `Map<userId, Set<socketId>>` index maintained at :337/:227 | `ws-server.js` | none | NEW: index consistency under connect/close; delivery equivalence | measured iterations O(matches) |
| **PERF-04** message offset | `chat.routes.js:197-207` skip/offset, single-col index | cursor pagination (createdAt,id) or documented bound + composite index (DB-M2) | `chat.routes.js`, schema | DB-M2 | page-stability under concurrent insert | deep-page cost bounded |
| **DB-10** pool bounds | `prisma.js:7-9` driver defaults | explicit `connectionTimeoutMillis`, `statement_timeout`, conscious `max` (code defaults — no deploy-config change) | `src/config/prisma.js` | none | config test asserting options; bounded-failure test if feasible | R-1 dispositioned (chaos test or documented bound) |
| **R-4** measure first | 2 lookups/request | measure p95 before/after; **no cache unless measured benefit** | — | none | measurement recorded in M4 log | disposition recorded |

**M4 exit checklist:** [ ] EXPLAIN before/after captured · [ ] fan-out latency measured ·
[ ] deep-page bounded · [ ] R-1/R-4/R-5 dispositioned · [ ] DB-M2 applied to dev DB · [ ] full suite green ·
[ ] health + API/WS operational · [ ] M4 log written.

### M5 — Privacy & Lifecycle

| Req | Existing behaviour | Required change | Affected files | Migration | Test coverage | Acceptance criteria |
|---|---|---|---|---|---|---|
| **PRIV-10** retention policy | none exists | written policy (what is scrubbed/retained/archived; durations) committed as doc section; sign-off recorded | `README.md` (new §) or `docs/retention.md` | none (precedes DB-M5) | n/a (doc) | **written retention policy** (exit line) |
| **DB-08/PRIV-01** purge | soft flag only (`user.routes.js:1046-1068`); no purge anywhere; ~18 Restrict FKs | implement per policy: scrub on delete (posts visibility, phone tombstone, KYC per policy), scheduled purge job for past-grace accounts | `user.routes.js`, new `src/jobs/purge.js` or script, schema (`onDelete` decisions) | **DB-M5** (after policy) | deletion contract tests (documented retained/scrubbed set); feed visibility of deleted users' posts; purge job idempotence | deletion contract tests pass (exit line) |
| **PRIV-02** block matrix | enforced only follow/chat/notify | shared `isBlockedBetween` lib; enforce in comment create + profile read + keys read (either-direction) | new `src/lib/blocks.js`; `comment.routes.js`, `user.routes.js`; keep chat/follow semantics identical | none | NEW table-driven matrix across follow/chat/comment/profile/keys/notify; C-11/C-15 must stay green | block matrix table green (exit line) |
| **PRIV-05** mutes | table exists, TODO at `service.js:62`, no API | mute CRUD route + honor `skipIfMuted` (respect `mutedUntil`) | `chat.routes.js` or `notification.routes.js`, `service.js` | none (schema exists) | NEW: muted → no row/push; unmute; expiry; participant-scoped | mutes implemented end-to-end; dead table no longer dead |
| **PRIV-04** admin audit | admin/support mutations unlogged; moderation reason optional | audit row for every admin/support mutation; destructive actions require reason | `admin.routes.js`, `support.routes.js`, `moderation.routes.js` | **DB-M3** | NEW: audit row asserted per mutation; ban without reason → 400 | audit rows asserted for every privileged mutation (exit line) |
| **API-06** owner delete | no routes for post/comment delete/edit | `DELETE /posts/:id`, `DELETE /comments/:id` owner-scoped soft delete (columns exist) | `post.routes.js`, `comment.routes.js` | none | NEW: owner→gone from feed/detail; non-owner→403/404 | owner delete works; feed filters unchanged |
| **API-04** shape normalization | mixed raw rows/wrappers (audit table) | one success envelope + shared sanitizers (anonymous create-response masked); backward-compat: additive where possible, documented breaking changes | all touched routes, `README.md` §5 | none | NEW contract tests per family; anonymous create asserts `userId:null` | shapes consistent; C-10 extended |
| **PRIV-06** govt unmask | `govt.routes.js:79-91` raw rows incl. userId of anonymous posts | policy decision → mask (reuse sanitizer) **or** document as intended; if reveal action, audit it | `govt.routes.js`, `README.md` §7.16 | none | NEW: behavior per decision | decision recorded + implemented |
| **API-09** status exposure | `user.routes.js:1090`, `follow.routes.js:97,127` | drop `status` from public selects (client usage grep first) | `user.routes.js`, `follow.routes.js`, README | none | NEW: public profile payload lacks status | no public moderation-state leak |
| **PRIV-09** phone minimization | phone in report list + ticket payloads | drop from moderation reporter select; support contact via audited action | `moderation.routes.js`, `support.routes.js` | rides DB-M3 | NEW: payloads lack `phone` | minimized |
| **DB-09** retention jobs | nothing prunes Notification/Device/Consent/Key/streams | jobs per retention policy (part of DB-M5 work) | new job script | DB-M5 | job tests (seeded expired rows, idempotent) | growth bounded |

**M5 exit checklist:** [ ] retention policy written · [ ] deletion contract tests pass · [ ] block matrix green ·
[ ] audit rows asserted for privileged mutations · [ ] DB-M3 (+DB-M5, DB-M4 if chosen) applied to dev DB ·
[ ] full suite green · [ ] health + API/WS operational · [ ] M5 log written.

### M6 — Verify & Document

| Req | Required change | Affected files | Acceptance criteria |
|---|---|---|---|
| Full regression inventory | run full suite; list every new test file + count vs 300 baseline | `test/*` | all M1-M5 tests in run; count recorded |
| README §7 re-sync | every changed/added endpoint documented (status codes, limits, pagination, WS revocation, shutdown, metrics) | `README.md` | README ↔ code ↔ Postman consistent (spot-check table) |
| Postman sync | collection covers all routes incl. devices/ws-ticket/health; lint green | `postman/*`, `scripts/lint-postman.js` | lint green |
| Known-Gaps register | each of the ~40 findings marked Fixed+test / Deferred+justification+owner / Not-applicable | this file or `PHASE_2_STATUS.md` | zero unaddressed confirmed gaps |
| Risk disposition | all 9 risks (§3) measured or explicitly dispositioned | M1-M5 logs | 9/9 dispositioned |
| Controls re-verification | all 20 controls green in final run (§2) | suite | 20/20 |
| Phase 2 report | implementation report with per-milestone results | `PHASE_2_IMPLEMENTATION_REPORT.md` | produced |

---

## 5. Per-milestone testing protocol (prompt §5 — executed for every milestone)

1. Unit tests added for the milestone's logic · 2. Integration tests for affected workflows ·
3. Regression tests for controls the milestone touches · 4. Concurrency/retry tests where applicable ·
5. Failure-scenario tests (not just happy paths) · 6. **Full** suite `npm test` (≥300) ·
7. Prisma validation (`npx prisma validate` + `npx prisma migrate status`; apply new migrations to the
**development** database only, after reviewing generated SQL) · 8. `git diff --check` ·
9. `/healthz` + `/readyz` verified against a live local run · 10. API **and** WebSocket services start,
connect and serve (ticket flow smoke).

Definition of "verified": test output in the milestone log; never a claim without output.

## 6. Implementation log

Kept in `PHASE_2_IMPLEMENTATION_LOG.md` — one section per milestone: requirements completed, files
changed, migrations created (+ generated SQL reviewed), tests added, test results (actual output
counts), exit criteria pass/fail, known risks/blockers.

## 7. Final acceptance criteria (prompt §8) — status tracking

| # | Criterion | Status |
|---|---|---|
| 1 | All six milestones satisfy documented exit criteria | pending |
| 2 | Every confirmed gap addressed or explicitly documented with justification | pending |
| 3 | All 20 working controls functional | pending |
| 4 | Nine potential risks measured and dispositioned | pending |
| 5 | All migrations validated + applied to development database | pending |
| 6 | Full test suite passes | pending (baseline 300) |
| 7 | No known critical/high regression remains | pending |
| 8 | API and WS services pass operational checks | pending |
| 9 | README, migration docs, Postman synchronized | pending |
| 10 | All changes committed to development branch (reviewed; push only when verified) | pending |
| — | VPS-specific items (systemd units, ports 4100/4101, `.env` on Roxy, public-port privacy) | **BLOCKED-ENV** — no VPS access from this workspace; documented, not faked |
