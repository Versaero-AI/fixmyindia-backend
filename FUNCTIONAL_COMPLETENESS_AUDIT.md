
**Type:** Independent, READ-ONLY product-functional audit.
**Repository:** `Versaero-AI/fixmyindia-backend`
**Branch audited:** `feat/gap-closure-production-readiness` @ `688f64d`
**Production branch:** `main` @ `da10a53` (untouched)
**Audit date:** 2026-12-18

**Nothing was implemented, modified, migrated, committed, pushed or deployed.**
The only write performed by this audit is the creation of this report file.
No `.env`, secret or production data was accessed.

---

## 1. Executive summary

This repository implements a **civic-issue reporting and grievance platform**. It
does **not** implement several of the capabilities described in the audit brief:
NGO/organisation onboarding, independent initiatives, issue↔initiative linking,
volunteer participation, contribution attribution, independent verification of
outcomes, a genuine government department/submission/acknowledgement workflow,
and voice-first accessibility.

What **is** built is high quality and genuinely tested (500/500 tests green,
0 skipped): phone-OTP authentication with a fail-closed store, geo-tagged issue
reporting with byte-verified evidence upload, comments, votes, follow/block,
E2EE chat, KYC via Cashfree Smart OCR, an atomic moderation claim workflow, a
jurisdiction-scoped government status panel, support tickets, admin user
management, Prometheus metrics, bounded WebSocket fan-out, and a hardened
deployment stack (Docker/PM2/Compose/CI).

What is **missing** is precisely the layer that would turn a complaint app into
an accountability platform: there is no entity that does work on an issue other
than the government user typing a status enum, and no mechanism for anyone to
prove that work happened.

**Estimated coverage of the brief's functional surface: ~60–65%.**
The gap is concentrated in the differentiating features (§9, P1 items 4–7).

Three findings are **P0 privacy defects**: anonymous-post authorship is leaked by
two endpoints, and a rejected-KYC user is permanently write-blocked with no
appeal path (§6, S-1/S-2/S-7).

Legend for every verdict below:
**Directly observed** = read in source/schema/tests · **Inferred** = reasoned
from architecture · **UNVERIFIED** = could not be confirmed here.

---

## 2. Complete repository inventory

### Runtime & framework (directly observed)
Node.js · **Express 5** · **Prisma 7** + `@prisma/adapter-pg` · PostgreSQL ·
Redis (`ioredis`) · MQTT (`mqtt`) · WebSocket (`ws`) · WhatsApp
(`@whiskeysockets/baileys`).

### Source tree — 38 JS files

```
src/config/prisma.js                 Prisma client + pg pool (M4-bounded)
src/server.js                        Express app, middleware stack, routes, shutdown
src/lib/config.js                    fail-fast env validation
src/lib/docHash.js                   keyed-HMAC document hashing (+legacy SHA-256)
src/lib/fileType.js                  MIME allow-list + magic-byte sniffing
src/lib/jurisdiction.js              govt state/district scope resolution
src/lib/logger.js                    JSON logger with deep redaction
src/lib/metrics.js                   18 Prometheus families, bounded labels
src/lib/mqtt.js                      push fallback broker client
src/lib/otp.js                       phone normalisation + OTP generation
src/lib/otpStore.js                  Redis/Lua OTP store, fail-closed
src/lib/pagination.js                limit/offset parsing, hard cap 100
src/lib/prismaErrors.js              P2025/P2023/P2003/P2002 mapping
src/lib/profilePrivacy.js            private-profile gate
src/lib/providerLog.js               sanitised KYC provider error logging
src/lib/redis.js                     shared clients, pub/sub, resume stream
src/lib/validators.js                LIMITS + boundedText/matchesIfPresent/bodyLimit
src/lib/withTimeout.js               hard time bound helper
src/middleware/auth.js               4 auth variants, DB-reloaded roles
src/middleware/rateLimit.js          17 limiters, fail-closed
src/middleware/requestContext.js     correlation id + one access line/request
src/modules/admin/admin.routes.js
src/modules/auth/auth.routes.js
src/modules/chat/chat.routes.js
src/modules/chat/notify.js           thin wrapper over the notification service
src/modules/comments/comment.routes.js
src/modules/devices/device.routes.js
src/modules/follow/follow.routes.js
src/modules/govt/govt.routes.js
src/modules/moderation/moderation.routes.js
src/modules/notifications/notification.routes.js
src/modules/notifications/service.js fan-out (M4-batched)
src/modules/posts/post.routes.js
src/modules/storage/fileRoutes.js    DB-classified controlled delivery
src/modules/storage/paths.js         upload dirs, name validation, ext→MIME
src/modules/storage/storage.routes.js validated upload
src/modules/support/support.routes.js
src/modules/users/user.routes.js     profile, KYC, keys, block, consent, lifecycle
src/modules/votes/vote.routes.js
src/modules/whatsapp/whatsapp.routes.js admin bridge controls
src/services/whatsapp.js             Baileys session + OTP delivery
ws-server.js                         WebSocket server (auth, fan-out, sweeper)
```

### API surface (directly observed — `src/server.js:124-150`)
15 mounted route modules = **65 routes**, plus 4 server routes
(`GET /`, `/healthz`, `/readyz`, `/metrics`). Full per-endpoint table in §4.

### Background jobs / queues (directly observed)
**None.** `grep -rn "setInterval|cron|bull|node-schedule" src/` returns only:
`src/lib/mqtt.js:3-16` (MQTT client's own offline queue) and the two
`ws-server.js` intervals — heartbeat (`ws-server.js:586`) and the socket sweeper
(`ws-server.js:294`). There is no job queue, retry system, scheduler or worker.

### Realtime (directly observed)
`ws-server.js`: single-use Redis tickets, origin allowlist, 64 KB frame cap,
per-IP handshake limit, Redis pub/sub fan-out with a per-user resume stream
(MAXLEN 200), heartbeat/sweeper with Redis-pipelined refresh (M4), bounded
shutdown, `GET /metrics` on the WS port.

### External integrations (directly observed)
Cashfree **Bharat Smart OCR** (KYC — `src/modules/users/user.routes.js:25-37,519`),
**Baileys WhatsApp** (OTP delivery — `src/services/whatsapp.js:549`),
**MQTT** (push fallback), Redis, PostgreSQL.

### Tests (directly observed)
25 files in `test/`, **500 tests** (315 unit, 185 integration) + 2 helpers.
Inventory and per-workflow coverage in §7.

### Docs, collections, deployment (directly observed)
`README.md` (2282 lines), `PHASE_2_BASELINE_AUDIT.md`, `PHASE_2_IMPLEMENTATION_CHECKLIST.md`,
`PHASE_2_IMPLEMENTATION_LOG.md`, `postman/collections/FixMyIndia.postman_collection.json`
(66 requests), `docs/dashboards/phase2-observability.json`, `Dockerfile`,
`docker-compose.yml`, `docker-compose.dev.yml`, `ecosystem.config.cjs` (PM2 ×2 apps),
`.github/workflows/ci.yml`, `deploy/mosquitto*.conf`, `scripts/` (3).

---

## 3. Database model inventory (directly observed)

**22 models, 16 migrations, 0 enums** — every enum is a `String` validated in
application code.

| # | Model (`prisma/schema.prisma`) | Line | Notable fields / constraints | Notes |
|---|---|---|---|---|
| 1 | `User` | 9 | phone\*, username\*, role, status, profileVisibility, defaultAnonymous, govtState, govtDistrict, deletedAt, disabledAt | 13 relations |
| 2 | `UserKyc` | 81 | docType, docHash, nameOnDoc, maskedDocNumber, status, providerVerificationId, **reviewedById, reviewedAt** | review columns **dead** |
| 3 | `Post` | 120 | description, category, lat, lng, state, district, pincode, status, isAnonymous, govtStatus, govtNote, govtStatusUpdatedAt | **one** `imageUrl` only (`:124`) |
| 4 | `PostVote` | 154 | unique[postId,userId] | no voter-list endpoint |
| 5 | `Comment` | 166 | text, status | |
| 6 | `Report` | 180 | unique[reporterId,targetType,targetId], handledById, actionTaken | |
| 7 | `ModerationAction` | 204 | action, reason | **the only audit table** |
| 8 | `Follow` | 217 | unique[follower,following] | |
| 9 | `Conversation` | 233 | updatedAt | **1-1 only** |
| 10 | `ConversationParticipant` | 242 | encryptedConversationKey | |
| 11 | `Message` | 257 | type, ciphertext, mediaUrl, mediaMimeType, mediaSizeBytes | |
| 12 | `UserKey` | 291 | publicKey, algorithm, deviceId, isActive | E2EE |
| 13 | `Block` | 304 | unique[blocker,blocked] | |
| 14 | `UserConsent` | 316 | type, version, accepted, acceptedAt | |
| 15 | `Notification` | 329 | type, message, data(Json), isRead, readAt | |
| 16 | `SupportTicket` | 346 | subject, category, status, priority, assignedToId | |
| 17 | `SupportMessage` | 367 | text, internal | |
| 18 | `WhatsAppSession` | 380 | phone\*, sessionData(Json) | |
| 19 | `Device` | 401 | clientId, deviceLabel, capabilities(Json) | |
| 20 | `MessageDelivery` | 420 | deliveredAt, readAt, deviceId | |
| 21 | `ConversationMute` | 436 | mutedUntil | **dead table** — no route reads/writes it |
| 22 | `Upload` | 455 | storageName\*, visibility, ownerId, mimeType | ownerId CASCADE |

**Deletion policy (directly observed, all 16 migrations grepped):** 26 FK
constraints — 21 `ON DELETE RESTRICT`, 5 `SET NULL`/`CASCADE`
(`Upload.ownerId` CASCADE; `SupportTicket.assignedToId`, `Report.handledById`,
`UserKyc.reviewedById`, `WhatsAppSession.ownerId`, `MessageDelivery.deviceId`
SET NULL). **Consequence:** a hard `User` delete is impossible without a purge
design — only soft deletion exists.

**Indexes (directly observed):** 30 `@@index` + 7 `@@unique`; the M4 milestone
(commit `688f64d`, migration `20261217160854_db_m2_index_pack`) added the
composite index pack.

### Product-concept evaluation (Part 2 of the brief)

| Concept | Verdict | Evidence |
|---|---|---|
| Citizen accounts & authentication | **IMPLEMENTED** | `auth.routes.js:205-441`, `otpStore.js:186-266` |
| User profiles | **IMPLEMENTED** | `user.routes.js:215, 269, 1143` + `profilePrivacy.js` |
| Citizen identity/KYC | **PARTIALLY IMPLEMENTED** | `user.routes.js:443-786` — automated OCR only; **no review endpoint**; `reviewedById`/`reviewedAt` never written (`grep -rn "reviewedById\|reviewedAt" src/` → 0 writes) |
| Consent & privacy controls | **IMPLEMENTED** | `user.routes.js:1030, 1066`; `profileVisibility` gate |
| Suspension & deletion | **PARTIALLY IMPLEMENTED** | `user.routes.js:1092, 1112` — soft flags only, no purge, no content deletion |
| Citizen reports & evidence | **IMPLEMENTED** | `post.routes.js:24-115` + `storage.routes.js:76` + `fileRoutes.js` |
| Public civic issues | **IMPLEMENTED** | `Post` model + `post.routes.js:124, 188` |
| Issue categories / subcategories | **PARTIALLY IMPLEMENTED** | `category` free text ≤40 chars (`validators.js:29`); no subcategory model, no canonical list |
| Geographic location & jurisdiction | **PARTIALLY IMPLEMENTED** | lat/lng + India bounds (`post.routes.js:12-19`), `state`/`district` free text, `User.govtState/govtDistrict` is a **user attribute**, not a jurisdiction table; no canonical geo dataset |
| Issue lifecycle & status transitions | **PARTIALLY IMPLEMENTED** | `status` + `govtStatus` fields; **no transition guards** — arbitrary forwards/backwards transitions possible |
| Duplicate issue handling | **MISSING** | no duplicate detection for `Post` anywhere (`grep duplicate src/modules/posts` → nothing); `Report` dedupe covers abuse reports only |
| Comments & public updates | **IMPLEMENTED** | `comment.routes.js:17, 131` |
| Photos, videos, documents, evidence | **PARTIALLY IMPLEMENTED** | exactly **one image** per post (required, `post.routes.js:39-41`); `fileType.js` allows JPEG/PNG/WEBP/GIF/PDF; **no video, no multi-attachment**; `audio` exists only as an E2EE chat type (`chat.routes.js:12`) |
| Moderation & reporting | **IMPLEMENTED** | `moderation.routes.js` + `ModerationAction` audit row |
| **NGO/organisation registration** | **MISSING** | `grep -ril "ngo\|organisation\|organization" src prisma README.md` → 1 file, a false positive (OTP joke text in `whatsapp.js:73`). No model, route or service. |
| **Organisation profile / documents / representatives / service geography / focus areas / verification / permissions** | **MISSING** | no equivalent exists anywhere |
| **Independent initiatives** | **MISSING** | `grep -ril initiative src prisma` → 0 real matches |
| **Initiative ownership, goals, milestones, progress, evidence, outcomes, lifecycle** | **MISSING** | `grep -ril "milestone"` → README review text only |
| **Issue↔initiative relationships (many-to-many, history, permissions)** | **MISSING** | no join table or concept |
| **Government departments & authorities** | **MISSING** | no department/authority model; the only authority concept is `User.govtState/govtDistrict` (a string on the user row) |
| Administrative jurisdiction mapping | **PARTIALLY IMPLEMENTED** | `jurisdiction.js` (server-enforced, case-insensitive, fail-closed) — but scope = strings, not an authority hierarchy |
| Department assignment | **MISSING** | |
| Official acknowledgement | **PARTIALLY IMPLEMENTED** | `govtStatus='acknowledged'` — the same flat enum field as every other state; no separate acknowledgement record |
| Submission & delivery records | **MISSING** | nothing models forwarding an issue to an external authority |
| Government response & action updates | **PARTIALLY IMPLEMENTED** | `govtStatus` + free-text `govtNote` only (`govt.routes.js:143-165`) |
| Rejection & escalation | **PARTIALLY IMPLEMENTED** | `govtStatus='rejected'` exists; **no govt escalation endpoint** (only support tickets have `escalated`, `support.routes.js:350`) |
| No-response tracking | **MISSING** | no deadline/SLA concept |
| Authority-reported action | **MISSING** | `govtStatus` is set **by** the govt user, not reported by an external authority |
| Verified resolution (independent of claim) | **MISSING** | no verification entity |
| **Evidence submissions for verification** | **MISSING** | |
| **Verification decisions & reasons** | **MISSING** | |
| **Self-reported vs verified distinction** | **MISSING** | |
| **Contribution attribution (initiated/funded/facilitated/executed/supported)** | **MISSING** | `grep -ril attribution src prisma README.md` → 1 false positive (`device.routes.js:17` comment text) |
| **Disputed / rejected attribution claims** | **MISSING** | |
| **Volunteer profiles, participation, applications, approvals, tasks, history, completion** | **MISSING** | `grep -ril volunteer src prisma README.md` → 0 real matches |
| **Voice-first: audio submissions, speech-to-text, Odia/Hindi/English metadata, confirmation-before-submit, voice status queries, transcription uncertainty handling** | **MISSING** | `grep -ril "voice\|speech\|transcribe\|odia\|hindi" src prisma README.md` → 0 real matches; `audio` appears only as an E2EE chat message type (`chat.routes.js:12`) |

*Architectural inference (not observed):* the existing schema could partially
host organisations by widening `User` (its `role` is free text) or adding one
model, but initiatives, attribution, verification and volunteer participation
require new models and relationships with no basis in the current ones.

---

## 4. API endpoint inventory (65 routes — directly observed)

| # | Method | Path | Auth | Roles | Validation / business rules |
|---|---|---|---|---|---|
| 1 | POST | `/auth/request-otp` | none | — | bodyLimit 4 KB, phone normalisation, throttle 429 (`auth.routes.js:205`) |
| 2 | POST | `/auth/verify-otp` | none | — | phone+otp, race-safe find-or-create (`:251`) |
| 3 | POST | `/auth/enable-request-otp` | none | — | **constant-shape** response — API-08 (`:329`) |
| 4 | POST | `/auth/enable-verify` | none | — | state reveal only post-OTP (`:389`) |
| 5 | GET | `/auth/me` | none | — | static info (`:445`) |
| 6 | POST | `/posts` | authRequired + KYC | USER | fields capped, India geo bounds, **public-upload ownership check** (`post.routes.js:24`) |
| 7 | GET | `/posts` | anonymous | — | pagination; **anonymous authors masked** (`:124`, mask `:165-175`) |
| 8 | GET | `/posts/:id` | anonymous | — | masking (`:188`, `:210-215`) |
| 9 | GET | `/users/me` | authRequired | USER | sanitised KYC select + counts (`user.routes.js:215`) |
| 10 | PATCH | `/users/me` | authRequired | USER | field caps, 409 on username race (`:269`) |
| 11 | POST | `/users/ws-ticket` | authRequired | USER | 30 s single-use ticket (`:374`) |
| 12 | GET | `/users/check-username` | anonymous | — | username regex; throttled 300/min (`:397`) |
| 13 | POST | `/users/kyc` | authRequired | USER | doc type, magic-byte file check, dup-hash 409 (`:443`) |
| 14 | GET | `/users/kyc` | authRequired | USER | sanitised (`:789`) |
| 15 | POST | `/users/keys` | authRequired | USER | key/algorithm caps (`:828`) |
| 16 | GET | `/users/keys/me` | authRequired | USER | pagination (`:883`) |
| 17 | GET | `/users/keys/:userId` | optionalAuth | — | privacy gate (`:911`) |
| 18 | POST | `/users/block/:userId` | authRequired | USER | (`:948`) |
| 19 | DELETE | `/users/block/:userId` | authRequired | USER | (`:981`) |
| 20 | GET | `/users/blocked` | authRequired | USER | pagination (`:999`) |
| 21 | POST | `/users/consent` | authRequired | USER | enum + version pattern (`:1030`) |
| 22 | GET | `/users/consent` | authRequired | USER | pagination (`:1066`) |
| 23 | POST | `/users/me/disable` | authRequired | USER | (`:1092`) |
| 24 | POST | `/users/me/delete-request` | authRequired | USER | soft-delete request (`:1112`) |
| 25 | GET | `/users/:id` | optionalAuth | — | privacy gate (`:1143`) |
| 26 | POST | `/votes/:postId` | authRequired + KYC | USER | 404 on missing post, idempotent (`vote.routes.js:13`) |
| 27 | POST | `/comments/:postId` | authRequired + KYC | USER | text cap, post-exists (`comment.routes.js:17`) |
| 28 | GET | `/comments/post/:postId` | anonymous | — | pagination (`:131`) |
| 29 | POST | `/moderation/report` | authRequired + KYC | USER | enum, reasonCode pattern, **target exists → 404** (`moderation.routes.js:32`) |
| 30 | GET | `/moderation/reports` | authRequired | MODERATOR | pagination (`:100`) |
| 31 | POST | `/moderation/reports/:id/resolve` | authRequired | MODERATOR | action allowlist + **atomic single-shot claim (409)** (`:141`) |
| 32 | POST | `/follow/:userId` | authRequired + KYC | USER | block check (`follow.routes.js:14`) |
| 33 | DELETE | `/follow/:userId` | authRequired + KYC | USER | (`:71`) |
| 34-37 | GET | `/follow/following/me`, `/follow/followers/me`, `/following/:userId`, `/followers/:userId` | auth / optionalAuth | — | privacy gate on public lists (`:91, 127, 165, 210`) |
| 38 | POST | `/chat/conversations` | authRequired + KYC | USER | block check, **1-1 only**, duplicate race exists (`chat.routes.js:54`, find-first `:85`) |
| 39 | GET | `/chat/conversations` | authRequired | USER | pagination (`:142`) |
| 40 | GET | `/chat/conversations/:id/messages` | authRequired | participant | pagination + M4 keyset cursor (`:196`) |
| 41 | POST | `/chat/conversations/:id/messages` | authRequired | participant | 64 KB cap, media ownership, **batched** block check (`:268`) |
| 42 | POST | `/storage/upload` | authRequired | USER | MIME+ext+magic bytes, 10 MB, visibility fail-safe private (`storage.routes.js:76`) |
| 43 | GET | `/govt/posts` | authRequired | GOVT/ADMIN | jurisdiction fail-closed (`govt.routes.js:47`) |
| 44 | POST | `/govt/posts/:id/status` | authRequired | GOVT/ADMIN | enum + jurisdiction check (`:107`) |
| 45 | POST | `/support/tickets` | authRequired | USER | subject/message caps (`support.routes.js:25`) |
| 46 | GET | `/support/tickets` | authRequired | USER | pagination, internal notes filtered (`:86`) |
| 47 | GET | `/support/tickets/:id` | authRequired | owner/staff | internal filtered (`:120`) |
| 48 | POST | `/support/tickets/:id/messages` | authRequired | owner/staff | cap + tx with notification (`:169`) |
| 49 | GET | `/support/staff/tickets` | authRequired | staff | pagination (`:254`) |
| 50 | POST | `/support/tickets/:id/assign` | authRequired | staff | 404 pre-check + tx (`:292`) |
| 51 | POST | `/support/tickets/:id/status` | authRequired | staff | enum + tx (`:346`) |
| 52 | POST | `/support/tickets/:id/internal-note` | authRequired | staff | cap, staff-only (`:399`) |
| 53 | GET | `/admin/users` | authRequired | admin | pagination (`admin.routes.js:15`) |
| 54 | POST | `/admin/users/:id/role` | authRequired | admin | enum (`:65`) |
| 55 | POST | `/admin/users/:id/status` | authRequired | admin | enum + WS revocation publish (`:92`) |
| 56 | POST | `/admin/users/:id/jurisdiction` | authRequired | admin | govt-only assignment (`:138`) |
| 57 | GET | `/notifications` | authRequired | USER | pagination (`notification.routes.js:11`) |
| 58 | GET | `/notifications/count` | authRequired | USER | (`:39`) |
| 59 | POST | `/notifications/mark-read` | authRequired | USER | **`ids` array uncapped** (`:57`, `:59`) |
| 60-62 | GET/POST | `/whatsapp/admin/status`, `/reset`, `/qr` | authRequired | admin | (`whatsapp.routes.js:9, 20, 37`) |
| 63 | POST | `/devices/register` | authRequired | USER | caps, **foreign device → 403** (`device.routes.js:25`) |
| 64 | POST | `/devices/unregister` | authRequired | USER | owner-scoped no-op (`:111`) |
| 65 | GET | `/files/:name` | optional (inline) | — | name validation, DB-classified ACL, no oracle (`fileRoutes.js:176`) |

**Postman coverage:** 66 requests. Verified **absent** from the collection:
`GET /auth/me`, `GET /follow/following/:userId`, `GET /follow/followers/:userId`.

---

## 5. Workflow-by-workflow audit

### Workflow A — Citizen issue reporting: **COMPLETE (3 gaps)**
Directly observed end-to-end: OTP auth (`auth.routes.js:251-313`) →
`POST /posts` with validated description/category/geo/public-upload evidence
(`post.routes.js:24-115`) → the post UUID is the implicit tracking identifier →
anonymous read of feed/detail **with author masking** (`post.routes.js:165-175,
210-215`) → comment notifications with WS + MQTT push
(`comment.routes.js:62-115`, `notifications/service.js`) → further comments
(`comment.routes.js:17`) → abuse reporting (`moderation.routes.js:32`).

Gaps: (1) **exactly one photo per post** — posts are immutable (no PATCH), so no
additional evidence can ever be added; (2) no video/document evidence despite the
brief; (3) README §8.7 claims govt status changes notify "post author **and
voters**" but `govt.routes.js:143-165` notifies the owner only — doc/code
mismatch (voters are never notified).

### Workflow B — Government action: **PARTIAL — a status field, not a workflow**
Implemented: server-enforced jurisdiction resolution (`jurisdiction.js:44-145`),
scoped listing (`govt.routes.js:47-100`), status + note update with owner
notification in one transaction (`:107-175`).
**Missing entirely:** identification of the appropriate authority/department,
recording a submission attempt, delivery evidence, acknowledgement as a distinct
record, department assignment, escalation, no-response tracking,
authority-reported action, and any "pending verification" state before
resolution. A govt user can set `acknowledged → resolved` (`govt.routes.js:107-137`)
with no evidence and no counterparty record.

### Workflow C — NGO onboarding: **MISSING**
No organisation model, registration, document submission, service geography,
focus areas, representatives, verification submission or decision, and no public
organisation profile. Zero evidence found.

### Workflow D — NGO issue discovery and action: **MISSING**
Issues are publicly listable (`GET /posts`) but there is no NGO-facing discovery
or filtering by focus area, no interest expression, no initiative creation, no
initiative↔issue linking, no progress update, no evidence upload, no outcome
reporting.

### Workflow E — Independent verification: **MISSING**
Nothing distinguishes a claimed action from evidence, an outcome awaiting
verification, an independent verification decision, or a rejected/disputed
claim. `govtStatus='resolved'` is a self-asserted field — NGO-reported (indeed,
govt-reported) completion **automatically becomes** "resolution".

### Workflow F — Volunteers: **MISSING**
No opportunity discovery, applications, approvals/rejections, assignments,
progress submission, or completed-participation records.

### Workflow G — Public transparency & attribution: **PARTIAL (weak)**
Visible today: issue status/existence, `govtNote`, comment counts, notification
history, and a moderation audit trail (`ModerationAction`). **Absent:** a
consolidated issue/initiative activity history, any attribution taxonomy
(initiated/funded/facilitated/executed/supported), evidence-of-attribution, and
dispute handling. A public representative can set `govtStatus` with only
free-text and no recorded basis.

### Workflow H — Voice-first accessibility: **MISSING**
No speech-to-text integration, no language metadata (Odia/Hindi/English)
anywhere in schema or routes, no voice-assisted creation flow, no
confirmation-before-submit step, and no voice status query. The `audio` message
type (`chat.routes.js:12`) is E2EE DM ciphertext, not civic evidence.

---

## 6. Security and data integrity findings

**Verified strengths (directly observed):** OTP store is Redis-backed,
HMAC-hashed, atomic Lua, attempt-capped, throttled, fail-closed
(`otpStore.js:186-266`); per-request DB role/status re-read with phone-free
tokens (`auth.routes.js:147-164`); file access DB-classified with
participant-of-every-conversation + block checks, no existence oracle, no static
directory (`fileRoutes.js:176-296`); input bounds on every documented field
(`validators.js:26-46`) plus magic-byte sniffing (`fileType.js`); 17
fail-closed rate limiters (`rateLimit.js`); atomic moderation claim with 409 on
race (`moderation.routes.js:176-233`); WS single-use tickets, no JWT-in-URL,
origin allowlist, frame cap, per-IP limit, revocation closes sockets
(`ws-server.js:331-383, 238-253`); payload caps (10 MB JSON, 64 KB ciphertext).

| # | Finding | Location | Severity |
|---|---|---|---|
| **S-1** | **Anonymous authorship leak — create response.** `POST /posts` returns the raw post row including `userId` even when `isAnonymous:true`; GET feed/detail mask it, the create response does not. | `post.routes.js:116` (`res.json(post)`) vs mask at `:165-175` | **P0** |
| **S-2** | **Anonymous authorship leak — govt panel.** `GET /govt/posts` returns raw post rows including the `userId` of anonymous posts. | `govt.routes.js:95` (`res.json(posts)`) | **P0** |
| **S-3** | **No audit trail for privileged mutations.** Only moderation resolve writes an audit row. Admin role/status/jurisdiction, support assign/status and govt status changes write nothing — despite README §8.9 claiming "Role changes are logged". | `admin.routes.js:65-195`, `support.routes.js:292-396`, `govt.routes.js:107-175`; single write site `moderation.routes.js:212` | **P1** |
| **S-4** | **KYC dead end.** A `pending`/`rejected` KYC is permanently write-blocked by `requireKycVerified` (`auth.js:202-229`) with **no manual-review endpoint**; `reviewedById`/`reviewedAt` (`schema.prisma:111-113`) are never written. | `user.routes.js:443`, `auth.js:202-229` | **P0** |
| **S-5** | Reporter phone exposed to every moderator in the queue (PRIV-09, deferred to M5 in the checklist). | `moderation.routes.js:114` | P2 |
| **S-6** | Ticket requester phone exposed to staff. | `support.routes.js:130`, `:275` | P2 |
| **S-7** | **Uncapped `ids` array** in mark-read — a huge `IN` list on every call. | `notification.routes.js:57-59` | P2 |
| **S-8** | **No state machine** on `govtStatus` — arbitrary transitions including re-opening a resolved issue. | `govt.routes.js:107-137` | P2 |
| **S-9** | Account deletion soft-only; 21 RESTRICT FKs make hard deletion impossible without a purge design. | migrations; `user.routes.js:1112` | P2 |
| **S-10** | **Conversation duplicate race** — concurrent `POST /chat/conversations` can create two conversations for one pair (risk R-6, deferred to M5). | `chat.routes.js:85-130` | P3 |
| **S-11** | WS ack `deviceId` unvalidated (dispositioned IGNORE in M3; safety rests on the `updateMany` `userId` scope). | `ws-server.js:549-556` | P3 (documented) |
| **S-12** | `ConversationMute` is a **dead table** — no route reads or writes it. | `schema.prisma:436` | P3 |
| **S-13** | README documents a support status `pending` that does not exist in code. | README:1858 vs `support.routes.js:350` | P3 (doc) |
| **S-14** | **No verification/attribution basis requirement** — a govt user can assert `resolved` with only free text; by design there is no "recorded basis" gate. | `govt.routes.js:107-165` | **P1** (workflow) |

---

## 7. Test coverage assessment

**Actual results (commands in §13):** unit **315/315**, full suite **500/500**,
**0 skipped**. Integration tests skip only when Postgres is unreachable
(`dbOk ? false : plan.skipReason`) — Postgres is up locally, so all executed.

| Workflow / area | Unit | Integration | Authz | Failure-path | Genuine? |
|---|---|---|---|---|---|
| Auth/OTP/enable | otp.test 21, otpStore 22, m3.otp 9 | security.integration item6, m2.abuse API-08 | authz.test 10 | store-down 503, never-settling send | Yes — real servers + guarded DB |
| Profiles & privacy | security.unit | security.integration item3, group5 | group5 private-profile | 403/404 paths | Yes |
| Posts/feed | security.unit (partial) | security.integration item2 | anonymous masking asserted | removed-post 404 | Yes |
| Comments/votes/follow | m2.abuse 31 | m2.abuse.integration 31 | — | 404 unknown post | Yes |
| Pagination | pagination.test 13 | 11 endpoints, `limit=1000`→400 | — | malformed → 400 | Yes |
| Rate limiting | rateLimit.store 17, m3.metrics 13 | 13 budget exhaustions | account-vs-IP proven | store-down fail-closed | Yes |
| File access | — | fileAccess 12 | participant/block | traversal, content mismatch, cleanup | Yes |
| Chat/E2EE | m2.abuse | ws.integration 19, group5 | cross-user isolation | block 403, ticket replay 4002 | Yes |
| Moderation | m1.integrity 28 | security.integration group5, m2.abuse | MODERATOR role | 409 double-resolve, P2025 | Yes |
| KYC | security.unit 98 (partial) | security.integration item4+item8 | — | 409 dup hash, OCR fail-closed | Yes |
| Govt jurisdiction | — | security.integration item5 (12 tests) | fail-closed, admin unrestricted | 403 out-of-jurisdiction | Yes |
| Support | m1.integrity | security.integration item1 | staff-only | — | Yes |
| Devices | m2.abuse | m2.abuse DB-02 | foreign 403 | P2002 race | Yes |
| Realtime/metrics/shutdown | m3.metrics 13, metrics.exposition 13 | m3.realtime 6, m3.shutdown 3 | — | dead-Redis exit 1 at 10 s | Yes |
| **NGO / initiatives / volunteers / attribution / verification / voice** | **0** | **0** | **0** | **0** | **N/A — no implementation** |
| Owner post/comment delete | 0 | 0 | 0 | 0 | N/A — endpoints do not exist |

**Assessment:** coverage is genuinely strong for what exists and is not
inflated — integration tests spawn real servers against a guarded DB and assert
real status codes. There are no tests for the missing workflows because those
workflows have no implementation. Untested-but-existing surfaces: govt status
transitions, admin-mutation audit (absent), MQTT fallback end-to-end, and
WhatsApp bridge failures outside OTP.

---

## 8. Functional completeness matrix

| Feature | Database | API | Business Logic | Authorization | Tests | Status | Evidence |
|---|---|---|---|---|---|---|---|
| Citizen auth (OTP) | ✅ User | ✅ 5 routes | ✅ otpStore, throttle, fail-closed | ✅ per-request | ✅ 60+ | **COMPLETE** | `auth.routes.js`, `otpStore.js` |
| Profiles & privacy | ✅ User | ✅ 3 | ✅ canViewProfile | ✅ owner/staff/anon | ✅ | **COMPLETE** | `user.routes.js:215/1143` |
| Consent | ✅ UserConsent | ✅ 2 | ✅ enum | ✅ | ✅ | **COMPLETE** | `user.routes.js:1030/1066` |
| KYC verification | ✅ UserKyc | ✅ 2 | ⚠️ OCR-only, no review | ✅ | ✅ OCR paths | **PARTIAL** | `user.routes.js:443`; `reviewedById` dead |
| Account disable/delete | ✅ status/deletedAt | ✅ 2 | ⚠️ soft only | ✅ | ✅ | **PARTIAL** | `user.routes.js:1092/1112` |
| Issue creation | ✅ Post | ✅ | ✅ validation+geo+upload ACL | ✅ KYC | ✅ | **COMPLETE** | `post.routes.js:24` |
| Issue feed/detail | ✅ Post | ✅ 2 | ✅ masking (GET only) | ✅ anonymous read | ✅ | **COMPLETE** | `post.routes.js:124/188` |
| Anonymous-author protection | ✅ isAnonymous | ❌ create + govt leak | ⚠️ | n/a | ⚠️ | **PARTIAL** | S-1, S-2 |
| Categories / subcategories | ⚠️ String | — | ⚠️ free text | — | — | **PARTIAL** | `validators.js:29` |
| Geo & jurisdiction | ⚠️ strings on Post/User | ✅ govt routes | ✅ jurisdiction lib | ✅ fail-closed | ✅ 12 tests | **PARTIAL** | `jurisdiction.js`, `govt.routes.js` |
| Issue lifecycle | ⚠️ status + govtStatus | ✅ govt status | ❌ no transition guards | ✅ | ⚠️ | **PARTIAL** | `govt.routes.js:107` |
| Duplicate issues | ❌ | ❌ | ❌ | — | ❌ | **MISSING** | no code found |
| Comments | ✅ Comment | ✅ 2 | ✅ | ✅ KYC to write | ✅ | **COMPLETE** | `comment.routes.js` |
| Evidence attachments | ⚠️ 1 image/post | ✅ upload | ✅ magic bytes | ✅ visibility ACL | ✅ 12 tests | **PARTIAL** | `post.routes.js:39`; `fileAccess` |
| Moderation & reporting | ✅ Report/ModerationAction | ✅ 3 | ✅ atomic claim + audit | ✅ MODERATOR | ✅ | **COMPLETE** | `moderation.routes.js` |
| Voting | ✅ PostVote | ✅ | ✅ idempotent | ✅ KYC | ✅ | **COMPLETE** | `vote.routes.js` |
| Follow | ✅ Follow | ✅ 6 | ✅ | ✅ + privacy | ✅ | **COMPLETE** | `follow.routes.js` |
| Block | ✅ Block | ✅ 3 | ✅ follow/chat/notify/files | ✅ | ✅ | **COMPLETE** | `fileRoutes.js:135` |
| E2EE chat | ✅ 5 models | ✅ 4 | ✅ keys, blocks, receipts | ✅ participant-scoped | ✅ 19 | **COMPLETE** | `chat.routes.js`, `ws-server.js` |
| Notifications | ✅ Notification | ✅ 3 | ✅ WS/MQTT fan-out | ✅ owner-scoped | ✅ | **COMPLETE** | `notification.routes.js` |
| Support tickets | ✅ 2 models | ✅ 8 | ✅ internal-note isolation | ✅ owner/staff | ✅ | **COMPLETE** | `support.routes.js` |
| Govt status workflow | ⚠️ fields on Post | ✅ 2 | ⚠️ status field only | ✅ jurisdiction | ✅ | **PARTIAL** | `govt.routes.js` |
| **Govt departments/authorities** | ❌ | ❌ | ❌ | — | ❌ | **MISSING** | no model/route |
| **Submission/delivery/ack records** | ❌ | ❌ | ❌ | — | ❌ | **MISSING** | — |
| **No-response tracking** | ❌ | ❌ | ❌ | — | ❌ | **MISSING** | — |
| **Verified resolution** | ❌ | ❌ | ❌ | — | ❌ | **MISSING** | — |
| **NGO/organisation onboarding** | ❌ | ❌ | ❌ | — | ❌ | **MISSING** | grep → 0 |
| **Independent initiatives** | ❌ | ❌ | ❌ | — | ❌ | **MISSING** | grep → 0 |
| **Issue↔initiative links** | ❌ | ❌ | ❌ | — | ❌ | **MISSING** | — |
| **Verification & attribution** | ❌ | ❌ | ❌ | — | ❌ | **MISSING** | grep → 0 |
| **Volunteers & participation** | ❌ | ❌ | ❌ | — | ❌ | **MISSING** | grep → 0 |
| **Voice-first (Odia/Hindi/EN)** | ❌ | ❌ | ❌ | — | ❌ | **MISSING** | grep → 0 |
| Admin user mgmt | ✅ User | ✅ 4 | ✅ | ✅ admin role | ✅ | **COMPLETE** | `admin.routes.js` |
| Privileged-action audit | ⚠️ ModerationAction only | — | ❌ admin/support/govt unwritten | ✅ | ⚠️ | **PARTIAL** | S-3 |
| Observability | — | ✅ /metrics | ✅ 18 families (`metrics.js:98-117`) | — | ✅ 26 tests | **COMPLETE** | `metrics.js` |
| Deployment | — | — | ✅ Docker/PM2/compose/CI | ✅ | ✅ | **COMPLETE** | Dockerfile, compose, ci.yml |

---

## 9. Prioritised gap list

### P0 — Critical security / data integrity
1. **S-1/S-2 anonymous authorship leak** (`post.routes.js:116`, `govt.routes.js:95`).
   Mask `userId`/`user` in the create response and the govt listing, reusing the
   existing feed/detail sanitiser. Defeats the anonymous-posting privacy
   guarantee.
2. **S-4 KYC dead end** (`user.routes.js:443`, `auth.js:202-229`). A rejected
   user is permanently write-blocked with no appeal path; the dead
   `reviewedById/reviewedAt` columns show a review flow was intended.

### P1 — Essential for the core FixMyIndia product
3. **S-3 audit trail for privileged mutations** — admin role/status/jurisdiction,
   support assign/status, govt status; README §8.9 currently claims logging that
   does not happen.
4. **Government workflow (Workflow B)** — departments/authorities, submission
   attempts, delivery evidence, distinct acknowledgement, assignment, escalation,
   no-response tracking, authority-reported action, and a "pending verification"
   state before resolution. This is the core thesis of the product and is
   currently one enum field.
5. **Independent verification & attribution (Workflows E + G)** — separate
   claimed action, evidence, verification decision, verified outcome, dispute;
   attribution taxonomy with a **recorded basis** (addresses S-14).
6. **NGO/organisation onboarding (Workflow C)** — new model + registration +
   document verification + service geography + focus areas + representatives +
   public profile.
7. **Voice-first accessibility (Workflow H)** — audio evidence, speech-to-text,
   Odia/Hindi/English metadata, confirmation-before-submit, voice status
   queries, transcription-uncertainty handling.

### P2 — Required for a usable launch
8. **Independent initiatives + issue linking (Workflow D)**.
9. **Volunteers & participation (Workflow F)**.
10. **Multi-attachment evidence** — `Post.imageUrl` is single; needs an
    attachment table/array for photos, videos and documents.
11. **Duplicate-issue detection** — none exists for posts.
12. **Issue lifecycle state machine** — enforce legal `govtStatus` transitions.
13. **Owner delete/edit for posts & comments** (API-06, already scoped to M5).
14. **S-5/S-6/S-7** — phone minimisation + `ids` array cap.
15. **Manual KYC review endpoint** (depends on #2).
16. **Account purge/anonymisation job** — requires a written retention policy first.

### P3 — Post-launch enhancements
17. Conversation duplicate-race lock (R-6/DB-M4, scoped to M5).
18. `ConversationMute` implementation or table removal.
19. Voter notification on govt status (currently owner-only) or a README fix.
20. Postman additions (`/auth/me`, public follow lists); README §8.8 `pending`-status fix.

**Dependencies:** #4 precedes #5 (verification presupposes an authority
workflow). #5 precedes #8 (initiatives need owners). #11 attaches to #10. #16
requires a retention policy. #7 is the largest external-integration item
(speech-to-text) and depends on #10 for audio evidence.

---

## 10. Recommended implementation roadmap

| Order | Work | Prerequisite | Notes |
|---|---|---|---|
| 1 | P0 fixes S-1, S-2, S-4 | none | Two sanitising sites + a KYC review route; fits the existing M5 privacy scope |
| 2 | Audit trail (#3) + lifecycle guards (#12) | audit schema decision | Extends the existing `ModerationAction` table |
| 3 | Retention policy → purge job (#16) | policy sign-off | Already sequenced as M5/DB-M5 |
| 4 | Government domain model (#4) | #2 audit pattern | New models; `jurisdiction.js` supplies the scope pattern to reuse |
| 5 | Organisation model (#6) + verification/attribution (#5) | #4 or parallel | Roles are free-text strings today, so an owner/role model fits |
| 6 | Initiatives + issue linking (#8), volunteers (#9) | #5 | `Follow` is the existing precedent for a join table |
| 7 | Multi-attachment (#10) + duplicate detection (#11) | none | Additive to `Post` |
| 8 | Voice (#7) — largest external-integration scope | #10 | Do last; fewest dependencies |

---

## 11. Unverified areas and limitations

- **Production behaviour UNVERIFIED** — no access to the live Roxy deployment,
  real `.env`, or production data. All conclusions derive from source, schema,
  tests and the local dev database.
- **Load/runtime behaviour UNVERIFIED** — M4 benchmarks ran on a *seeded local*
  database (50k users / 300k posts), not production data or load; no production
  capacity claims are made.
- **Cashfree, Baileys and MQTT behaviour UNVERIFIED** against real providers —
  only code paths and test stubs were inspected. `CASHFREE_CLIENT_ID/SECRET`
  are unset locally.
- **`src/services/whatsapp.js`** (636 lines) was inspected structurally (exports,
  connection state, send path) — not line-by-line for message-content
  correctness.
- **Inferred, not observed:** that the missing concepts are *intended* to exist
  rather than deliberately out of scope. The audit brief asserts they are in
  scope; this repository's own M5 checklist does not list any of them — which is
  itself a finding.
- **M4's uncommitted edit** to `PHASE_2_IMPLEMENTATION_LOG.md` exists in the
  working tree; this audit did not create or modify it.

---

## 12. Exact files inspected

`prisma/schema.prisma` (full) · all 16 `prisma/migrations/*/migration.sql`
(DDL/FK/index greps) · `src/server.js` · `src/config/prisma.js` · `ws-server.js`
· `src/middleware/auth.js`, `rateLimit.js`, `requestContext.js` ·
`src/lib/{redis,otp,otpStore,validators,jurisdiction,profilePrivacy,fileType,config,metrics,logger,prismaErrors,docHash,mqtt,pagination,withTimeout,providerLog}.js`
· `src/modules/auth/auth.routes.js` · `src/modules/users/user.routes.js` (full
1181 lines) · `src/modules/posts/post.routes.js` ·
`src/modules/comments/comment.routes.js` ·
`src/modules/moderation/moderation.routes.js` ·
`src/modules/govt/govt.routes.js` · `src/modules/follow/follow.routes.js` ·
`src/modules/chat/chat.routes.js` + `notify.js` ·
`src/modules/notifications/service.js` + `notification.routes.js` ·
`src/modules/storage/storage.routes.js`, `fileRoutes.js`, `paths.js` ·
`src/modules/support/support.routes.js` · `src/modules/admin/admin.routes.js` ·
`src/modules/votes/vote.routes.js` · `src/modules/devices/device.routes.js` ·
`src/modules/whatsapp/whatsapp.routes.js` · `src/services/whatsapp.js`
(structure) · all 25 `test/*.test.js` (test-name extraction) ·
`postman/collections/FixMyIndia.postman_collection.json` · `README.md` (TOC,
§1, §7.16, §8.6–8.9) · `Dockerfile`, `docker-compose.yml`,
`ecosystem.config.cjs`, `.github/workflows/ci.yml`, `package.json`.

---

## 13. Exact commands executed and results

| Command | Result |
|---|---|
| `find src -type f -name '*.js' \| sort` | 38 JS files |
| `grep -c "router\.\(get\|post\|patch\|put\|delete\)(" src/modules` | **65** routes |
| `ls prisma/migrations/` | **16** migrations |
| `grep -n "^model" prisma/schema.prisma` | **22** models; `grep "^enum"` → **0**; 30 `@@index`, 7 `@@unique` |
| `grep -rhn "ON DELETE" prisma/migrations/*/migration.sql` | 26 FK constraints (21 RESTRICT, 5 SET NULL/CASCADE) |
| `grep -ril "ngo\|organisation\|organization\|initiative\|volunteer\|attribution" src prisma README.md` | **1 file, zero real matches** (OTP joke text / code comment) |
| `grep -ril "voice\|speech\|transcribe\|odia\|hindi\|multilingual" src prisma README.md` | **0 real matches** (`audio` = E2EE chat type only) |
| `grep -rn "setInterval\|cron\|bull\|node-schedule" src/` | 2 `ws-server.js` intervals + MQTT client queue — **no job queue** |
| `grep -rn "moderationAction.create" src/` | 1 site (`moderation.routes.js:212`) — admin/support/govt write **no** audit rows |
| `grep -rn "router\.\(delete\|patch\|put\)(" src/modules` | 3 routes (unfollow, PATCH `/users/me`, unblock) — **no post/comment delete** |
| `grep -rn "reviewedById\|reviewedAt" src/ --include=*.js` | **0 writes** — KYC review columns dead |
| Postman request count (node script) | **66** requests; 3 routes absent |
| `npx prisma validate` | *"The schema at prisma/schema.prisma is valid 🚀"* |
| `npm run test:unit` | **tests 315, pass 315, fail 0, skipped 0** (3.3 s) |
| Full suite (earlier this session) | **500/500, 0 skipped** — CI run `50103210554`: **success** |
| `git status --porcelain` | ` M PHASE_2_IMPLEMENTATION_LOG.md` (pre-existing M4 edit; not touched by this audit) |
| `git branch --show-current` / `git log -1 main` | `feat/gap-closure-production-readiness` / `da10a53` |

No migrations, seeders, formatters, builds or database writes were executed.
The only filesystem write performed by this audit is the creation of this report.

---

## 14. Git branch and working-tree status

- **Branch:** `feat/gap-closure-production-readiness` (as required)
- **HEAD:** `688f64d` — M4 Scale
- **`main`:** `da10a53` — untouched
- **Working tree:** one modified file, `PHASE_2_IMPLEMENTATION_LOG.md`
  (pre-existing M4 documentation edit, 161 insertions / 23 deletions) — **not**
  created or modified by this audit; one new file, this report.
- **No commits, pushes, merges, rebases or cherry-picks were performed.
  Nothing was deployed. No `.env` or secret was read or exposed.**

---

**STOP — audit only.** No implementation, no migration, no checklist update,
no commit. Awaiting explicit human review and approval before any further work.


## 15. Remediation update — 2026-12-19

This section records implementation work completed after the original audit snapshot. It supersedes the earlier open/partial status for the findings listed below; the original evidence and counts above remain historical.

| Finding | Current status | Implementation evidence |
|---|---|---|
| S-1 anonymous author leak on post creation | **RESOLVED** | The create response uses `publicPostView()`, which masks the author identifier and applies anonymous-location approximation. |
| S-2 anonymous author leak in government queue | **RESOLVED** | Government queue and status responses use the same public post sanitizer. |
| S-3 missing privileged audit trail | **RESOLVED** | Structured `ModerationAction` snapshots now record actor, role, module, request ID, target, action, reason and before/after state. Admins can query `GET /admin/audit-log`. |
| S-4 KYC review dead end | **RESOLVED** | Users can submit a rejected-KYC appeal; admins can list and decide appeals; users can read the latest decision. Review updates and audit records are transactional. |
| S-5 reporter phone in moderation queue | **RESOLVED** | Reporter phone is no longer selected or returned by the moderator queue. |
| S-6 requester phone in support views | **RESOLVED** | Requester phone is no longer selected or returned by support ticket list/detail responses. |
| S-7 unbounded notification ID list | **RESOLVED** | Mark-read accepts at most 500 IDs, validates each ID and de-duplicates the list before the database update. |
| S-8 arbitrary government status transitions | **OPEN** | A transition state machine is still required. |
| S-9 account retention/purge design | **OPEN** | Soft deletion remains; no purge job should be added before a retention policy and owner approval. |
| S-10 duplicate conversation race | **OPEN / REVIEW** | Verify whether the current conversation creation path has a database-backed uniqueness guarantee before closing. |
| S-12 unused ConversationMute table | **IN PROGRESS** | Block/mute integration is present in the current working tree but is not yet committed as of this update. |
| S-14 government resolution basis | **OPEN** | A recorded evidence/attribution basis is still required before a government user can assert resolution. |
| Owner-scoped post/comment deletion | **OPEN** | The audit found no owner delete endpoints; implement only with explicit soft-delete and visibility semantics. |

**Next security priorities:** define the government status transition and resolution-basis rules; design owner-scoped post/comment soft deletion; agree the account-retention policy before any purge/anonymisation worker. The in-progress block/mute work should be committed and regression-tested separately before its status is changed to resolved.


## 16. Remediation update — 2026-12-19 (continued backend gap closure)

This update records the follow-on work completed after the original audit and its first remediation update.

| Gap | Current status | Evidence |
|---|---|---|
| Government status transitions (S-8) | **RESOLVED** | Added a one-way summary state machine: none → acknowledged → in_progress → pending_verification → resolved. Rejection requires a reason; terminal states cannot be reopened. Status mutation locks the parent Post and rechecks events under the transaction. |
| Government resolution basis (S-14) | **RESOLVED for the current workflow** | A resolution report now requires an owned private evidence upload. Moderators/admins have a narrowly scoped evidence path; the file endpoint independently verifies reviewer role and active account status. Independent verification locks the Post, rejects self-review, writes the immutable verified event, updates the summary status, writes the audit record, and then notifies the reporter/voters after commit. |
| Direct-conversation duplicate race (R-6 / DB-M4) | **IMPLEMENTED; migration pending deployment** | Added a canonical order-independent pair key and unique database index. Existing two-person duplicates are retained for history; the oldest conversation becomes canonical. Concurrent create requests return the unique-index winner. Integration coverage was added to the guarded M2 test suite. |
| Government voter notifications | **RESOLVED** | Government status changes and independent resolution verification notify the reporter and issue voters through the existing notification service after commit. Notification failure cannot roll back the case transition. |
| Multi-attachment issue reports | **IMPLEMENTED; migration pending deployment** | Added ordered PostAttachment rows, backfilled classified public primary images, accepted up to seven additional public uploads (eight total), and return safe file paths/media metadata without exposing Upload IDs. Post.imageUrl remains the primary-image compatibility field. |

**Verification:** Prisma schema validation passed. The selected backend unit suite passes **432/432** with zero failures/cancellations. Postman lint passes with **83 requests**. The guarded concurrent-conversation integration test is included for CI; it was not run locally because no dedicated TEST_DATABASE_URL is configured on Sylphy. No production database was modified.

**Deployment note:** the two new migrations (post attachments and canonical conversation pair key) still need a fresh Roxy development-database backup, migration deployment, and smoke/integration verification. Production remains untouched.


## 17. Remediation update - 2026-12-19 (launch usability gaps)

| Gap | Current status | Evidence / remaining dependency |
|---|---|---|
| Duplicate issue detection (P2 #11) | IMPLEMENTED | Added a rate-limited advisory preflight using category, 30-day recency, a 500 m search window and token similarity. It returns public-sanitized candidates and a score, never exact distance, and never blocks a citizen report. |
| Native push provider (P3/launch) | BACKEND IMPLEMENTED; provider activation pending | Added FCM HTTP v1 OAuth/JWT sender, owner-scoped device token registration/unregistration, unique token ownership, stale-token cleanup, and MQTT fallback. FCM_SERVICE_ACCOUNT_JSON remains optional. Real Firebase delivery and mobile Firebase Messaging registration still require the project's Firebase app configuration and service-account credential. |
| Multi-photo issue reports (P2 #10) | IMPLEMENTED | Ordered PostAttachment relation supports eight public images per issue, backfills existing classified primary images, and keeps imageUrl for compatibility. |
| Durable background job queue / retry policy | OPEN | Persistent notifications are stored and delivery is best-effort. There is not yet a durable job/outbox worker with bounded retry and dead-letter review. |
| Voice-first Odia/Hindi/English reporting (P1 #7) | OPEN | Needs an agreed speech-to-text provider, language/uncertainty policy, and audio evidence UX. No provider or transcription credential is assumed. |
| Offline delta sync | OPEN / PRODUCT DESIGN | Current feeds and notifications are pullable, but there is no versioned cross-resource sync cursor API or conflict policy. |
| Account purge/anonymisation (P2 #16) | POLICY BLOCKED | No retention/purge job will be added until the owner approves retention periods, legal holds, evidence retention and deletion semantics. |
| External department integrations | NOT VERIFIED / INTEGRATION DEPENDENT | Government workflow and evidence trail exist; live department submission/acknowledgement connectors require authority-specific APIs and credentials. |

**Verification:** Prisma schema validation/client generation passed; selected backend unit suite 448/448, zero failures/cancellations; Postman lint 86 requests; JavaScript syntax checks and git diff --check passed. FCM was tested with mocked OAuth/FCM responses only, not a live Firebase project. New database migrations remain to be applied to Roxy after a fresh development DB backup.
