# Phase 2 Implementation Log

Milestone-by-milestone record of the `feat/gap-closure-production-readiness`
work (prompt §7). One section per milestone: requirements completed, files
changed, migrations created, tests added, actual test results, exit criteria,
known risks/blockers.

**Rules in force for every entry:** test counts are copied from real command
output (never estimated); VPS-only verification items are marked
**BLOCKED-ENV** (no VPS access from this workspace — documented, not faked);
no secrets are reproduced anywhere in this log.

---

## M1 — Traceability & Correctness

**Scope (report §7):** OBS-01, OBS-03, DB-01 (chat/comment/support
transactions), DB-03, DB-07, API-01, API-05.
**Exit criteria (verbatim):** *every listed endpoint returns documented
status codes under simulated failure; one access log + request id per
request; suite green (baseline: 300 tests, Phase 1 CI `49454321072`)*.

### Requirements completed

| Req | What was implemented |
|---|---|
| **OBS-01** | New `src/middleware/requestContext.js`: accepts a sane inbound `X-Request-Id` (`^[A-Za-z0-9._-]{1,64}$`) or mints a UUID; sets the response header (also CORS-exposed); attaches `req.id` + a `req.log` child; writes **exactly one** structured access line on `res.on('finish')` (method, redacted path+query, status, durationMs, reqId, userId-at-finish) covering 200/404/error paths. `reqId` added to the JSON 404 body and the global error handler body/log. |
| **OBS-03** | **Zero `console.*` call sites remain in `src/`** (94 sites → `logger.*` with per-module `mod` bindings, including the fail-fast messages in `lib/config.js`); deep key-redaction added to `logger.write()` (`phone/otp/password/token/jwt/authorization/ciphertext/docNumber/secret/apiKey/...` → `***`, depth-limited, cycle-safe); `auth.routes.js` fallback-delivery line now masks the phone (`***1234`) even in dev — production still never prints the OTP. Access-log query masking for `phone|otp|token|ticket|key|secret|password|authorization|ciphertext`. |
| **DB-01** | `$transaction` batches: chat message + `conversation.updatedAt`; support message + notification; support assign + notification; support status + (conditional) notification; govt status + notification; user-keys deactivation + insert. Comment notifications are now **isolated from the response** (committed comment → 200 even if the fan-out fails; failure logged with `reqId`). Redis/WS side effects stay post-commit and fire-and-forget (`notifyRecipients(...).catch`). Moderation resolve transaction (control C-12) untouched. |
| **DB-03** | Extracted `findOrCreateUserByPhone(phone, rawPhone, client)` (exported for tests): find → create → on `P2002` (concurrent first login) re-fetch the winner's row instead of failing the request with 500. |
| **DB-07** | `PATCH /users/me` maps the username unique-violation (`P2002` from the race between pre-check and update) → **409** `Username already taken`; other failures stay 500. |
| **API-01** | `POST /votes/:postId` checks post existence **before** the upsert → **404** `Post not found`; `P2003`/`P2023` in the catch also map to 404 (post deleted mid-request / malformed id). Valid-vote response `{postId, score}` and upsert idempotency unchanged. |
| **API-05** | Shared `src/lib/prismaErrors.js` (`P2025`/`P2023` → record missing, `P2003` → FK parent missing, `P2002` → unique). Mapped to **404** on: admin user role, admin user status, admin jurisdiction (pre-check + race), support ticket assign, support status, support internal-note (FK), support message (FK), govt status update (race). |

### Files changed

- **New:** `src/middleware/requestContext.js`, `src/lib/prismaErrors.js`,
  `test/m1.observability.unit.test.js`, `test/m1.integrity.unit.test.js`,
  `test/m1.traceability.integration.test.js`, `test/helpers/routeHandler.js`.
- **Modified (source):** `src/server.js` (mount, CORS expose/allow
  `X-Request-Id`, 404/error-handler `reqId`),
  `src/lib/logger.js` (deep redaction), `src/lib/config.js`,
  `src/middleware/auth.js`,
  `src/modules/{auth,users,votes,admin,support,govt,comments,chat,follow,posts,moderation,notifications,storage,devices,whatsapp}/**.routes.js`,
  `src/services/whatsapp.js` (console→logger only).
- **Modified (docs/meta):** `README.md` (new §5.3 request correlation +
  status-code mapping; §7.7 vote 404 note), `package.json`
  (`test:unit` now includes the two new unit files).
- Diff size at log time: 22 tracked files, +477/−257, plus 6 new files.

### Migrations created

**None** (correct per plan — M1 is code-only).
Housekeeping: `npx prisma migrate status` showed Phase 1's already-reviewed
`20261215023529_upload_visibility` pending on the local **development**
database. SQL reviewed (additive only: new `Upload` table + unique/index
constraints + FK; no destructive change) and applied with
`npx prisma migrate deploy` to the dev DB `fixmyindia` — status now
**"Database schema is up to date!" (14/14)**. The test database already had
it. Nothing was applied to production.

### Tests added (62)

| File | Count | Covers |
|---|---|---|
| `test/m1.observability.unit.test.js` | 19 | id accept/reject/mint, header echo, one access line for 200/404/500, query masking, userId in line, deep redaction (depth/cycles/keys), prismaErrors mapping |
| `test/m1.integrity.unit.test.js` | 28 | failure injection: notification/push failure never 500s a committed write; all `$transaction` batches asserted (op counts/order); DB-03 race (P2002→re-fetch), non-race errors propagate; DB-07 →409 vs 500; API-01 404 + upsert-not-attempted + idempotent response; API-05 six 404 paths; OBS-03 no-`console.` guard + logger-require guard |
| `test/m1.traceability.integration.test.js` | 15 | real spawned server: X-Request-Id echo/mint, exactly-one-access-line, 404 & error-handler `reqId`, masked query, `/healthz`+`/readyz`, vote 404 + idempotency, admin/support 404s + valid flow, username race `[200,409]` + single-row check, OTP login for a new phone (DB-03), no raw phone in server logs |

Infrastructure for the unit failure-injection tests is stubbed in
`require.cache` (Prisma/Redis/MQTT/notification fan-out) **before** the route
modules load — no services needed, deterministic, and the helper
(`test/helpers/routeHandler.js`) extracts terminal handlers from Express
routers. The integration test reuses `test/helpers/testDbGuard.js`
(refuses unsafe/missing `TEST_DATABASE_URL`; skip only when PG unreachable).

### Test results (actual output)

- `npm run test:unit` → **tests 220, pass 220, fail 0** (baseline unit 173 + 47 new).
- Full suite `TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test npm test` → **exit 0, tests 362, pass 362, fail 0, cancelled 0, skipped 0** (baseline 300 + 62 new; every pre-existing test still green — the 20 controls included).
- Individual new files: 19/19, 28/28, 15/15 (all verified by direct runs).
- `npx prisma validate` → *“The schema at prisma/schema.prisma is valid 🚀”*.
- `npx prisma migrate status` → *“Database schema is up to date!”*.
- `git diff --check` → clean (exit 0).

### Live behaviour verification (not just tests)

- `PORT=4400 node src/server.js`: `/healthz` → `{"status":"ok",...}` 200;
  `/readyz` → `{"status":"ready","checks":{"database":"ok","redis":"ok"}}` 200;
  404 response carried `X-Request-Id: m1-smoke-1` (echoed, CORS-exposed) and
  body `{"error":"Not Found",...,"reqId":"m1-smoke-1"}`; one structured
  access line per request in the log; SIGTERM → graceful drain → exit 0.
- `WS_PORT=4401 node ws-server.js`: boots (`listening on ws://0.0.0.0:4401`),
  a handshake with a bogus ticket is refused (`closed code=4001
  reason=no_ticket`), SIGTERM shutdown logged. The full `ws.integration`
  suite (19 tests) is part of the 362 green.

### Exit criteria

| Criterion | Status |
|---|---|
| All seven M1 requirements implemented | ✅ |
| One access log + request id per request (incl. 404/error paths) | ✅ unit + integration + live smoke |
| Every listed endpoint returns documented status codes under simulated failure | ✅ failure-injection unit tests + integration 404/409/404 checks |
| Suite green, ≥300 tests | ✅ **362/362** |
| `prisma validate` + `migrate status` clean | ✅ (0 new migrations; 14/14 applied to dev DB) |
| `git diff --check` | ✅ clean |
| `/healthz` + `/readyz` OK on a live run | ✅ |
| API + WS services start and serve | ✅ (smoke above + ws suite) |
| M1 log written | ✅ this section |

### Known risks & blockers (M1)

- **BLOCKED-ENV:** VPS-specific checks (systemd units, ports 4100/4101 on
  Roxy, `.env` on the VPS, public-port privacy) cannot be verified from this
  workspace — recorded in the checklist's acceptance table, not faked.
- **Accepted, documented:** the development-only fallback OTP echo line is
  retained (it is the dev/test delivery channel and is asserted by the
  existing suite) — now with a **masked phone**; production never prints
  OTPs. Access-log lines are the OBS-01 contract and are scrubbed.
- Route-level `catch` logs carry `reqId` where added during M1; older
  converted sites log without it (module `mod` binding only) — correlation
  still holds through the access line. Candidate for a later sweep, not a gap
  in the M1 exit criteria.
- The username-race integration test exercises a real two-writer race; on a
  loaded CI runner the interleaving varies (pre-check hit vs constraint hit)
  but the asserted outcome `[200,409]` + exactly-one-row holds either way.

---
