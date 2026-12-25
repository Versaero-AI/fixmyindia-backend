# FixMyIndia – Civic Issue Reporting Platform  
**Production REST API Documentation**  
Version 2.1.0 | Last Updated: 2025-12-08  

---

## 1. Project Overview  
FixMyIndia is a civic-issue reporting and governance platform that enables citizens to report, track, and escalate infrastructure and public-service issues. The platform supports multi-role access (Citizen, Moderator, Government, Support, Admin), geo-tagged issue reporting, end-to-end encrypted messaging, KYC verification, and a full moderation and escalation workflow.  

This document describes the complete REST API specification for the FixMyIndia backend service.

---

## 2. Base URL & Environment Setup  

| Environment | Base URL                          |
|-------------|-----------------------------------|
| Local       | `http://localhost:4000`           |
| Staging     | `https://api.staging.fixmyindia.in` |
| Production  | `https://api.fixmyindia.in`       |

All API endpoints are relative to the base URL.

### 2.1 Running the Tests  

```bash
# Unit tests only (no database required):
npm run test:unit

# Full suite — unit + integration. REQUIRES an explicit test database:
TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test npm test

# Integration suite alone (same requirement):
TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test npm run test:integration
```

**Unit tests** (the files in the `test:unit` script: `test/authz.test.js`, `test/config.test.js`, `test/logger.test.js`, `test/metrics.test.js`, `test/otp.test.js`, `test/pagination.test.js`, `test/security.unit.test.js`, `test/m1.observability.unit.test.js`, `test/m1.integrity.unit.test.js`, `test/m2.abuse.unit.test.js`, `test/m3.metrics.unit.test.js`, `test/m3.otp.unit.test.js`, `test/postman.lint.test.js`) need no database. `test/rateLimit.store.test.js` is not in that list because it needs a reachable **Redis** (it runs in the full suite).

**Integration tests** (`test/initiatives.integration.test.js`, `test/security.integration.test.js`, `test/kycAppeal.integration.test.js`, `test/fileAccess.integration.test.js`, `test/privilegedAudit.integration.test.js`, plus the realtime and shutdown suites in the full `npm test` run) spawn the real API server and exercise the security and feature workflows over HTTP. They require an **explicitly configured, isolated test database**:

```bash
createdb fixmyindia_test
DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test npx prisma migrate deploy
TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test npm test
```

The safety guard (`test/helpers/testDbGuard.js`) enforces, at load time:

- **Missing `TEST_DATABASE_URL` → hard failure** (the suite refuses to run; it never falls back to `DATABASE_URL` and never reports a guard failure as a "skip").
- **Unsafe target → hard failure** with a clear explanation: `NODE_ENV=production`, a database name not containing `test` (this covers production-looking names such as `fixmyindia_prod`), a non-loopback host, `TEST_DATABASE_URL` equal to `DATABASE_URL`, or a non-PostgreSQL protocol.
- **Valid configuration but PostgreSQL unreachable → skipped** with a clear reason (the only skip case; nothing executes and no other database is used).
- Before touching any data the suite asserts `current_database()` equals the configured test database; fixtures are tracked by id and cleanup deletes only what the run created.

**Continuous integration:** `.github/workflows/ci.yml` runs, in order: a `node --check` syntax pass over every JS file, `npm ci`, a dependency vulnerability scan (`npm audit --audit-level=high`), Prisma generate/validate, `migrate deploy` + `migrate status`, the full suite (unit **and** integration — never skipped) against an ephemeral PostgreSQL **and Redis** service container with `NODE_ENV=test`, a dedicated `TEST_DATABASE_URL` and non-production test secrets, a production Docker image build (plus an image-hygiene check that no `.env` was baked in), production config smoke tests (the image must reach `/readyz` with `database:ok` and `redis:ok`, the `ws-server` entrypoint must boot, missing/invalid production secrets must fail fast with exit 1), and a `docker-compose.yml` render check that refuses to proceed without its required variables. It never connects to production infrastructure.

### 2.2 Production Environment Variables  

Every variable below is read by `src/lib/config.js` (which **fails fast at boot** on missing or weak values) and by `docker-compose.yml` (whose `${VAR:?}` placeholders refuse to render when a value is absent). Use `.env.example` as the template — it documents every variable. **Never commit real values.**

**Required by the application (production):**

| Variable | Purpose | Notes |
|----------|---------|-------|
| `DATABASE_URL` | PostgreSQL connection string | `postgresql://user:pass@host:5432/dbname` |
| `JWT_SECRET` | Signs auth tokens **and** (as fallback) hashes stored OTPs | ≥ 32 chars; losing it invalidates every session |
| `KYC_DOC_HMAC_KEY` | Keyed HMAC for KYC document hashes | ≥ 32 chars; **required** in production — boot fails without it (see §2.3) |
| `CORS_ORIGINS` | Browser origins allowed by CORS **and** the WebSocket Origin check | Comma-separated absolute `https://` origins; `*` and localhost are refused in production |

**Required by the production compose file (infrastructure):**

| Variable | Purpose |
|----------|---------|
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | Database bootstrap (password must be URL-safe: no `@ : /` or spaces) |
| `REDIS_PASSWORD` | `requirepass` for Redis (URL-safe: `openssl rand -base64 24 \| tr '+/' '-_'`) |
| `MQTT_PASSWORD` (+ `MQTT_USERNAME`, default `app`) | Mosquitto broker credential; the password file is created once with `mosquitto_passwd` (§9.6) |

**OTP storage (production):**

| Variable | Purpose |
|----------|---------|
| `OTP_STORE` | `redis` in production (the default when unset). `OTP_STORE=memory` **refuses to boot** — OTPs must be shared by every replica or the instance that issued a code is usually not the one verifying it |
| `OTP_HMAC_KEY` | Optional dedicated key (≥ 32 chars) for hashing OTPs before storage; defaults to `JWT_SECRET` when unset |

**Rotation / optional:**

| Variable | Purpose |
|----------|---------|
| `KYC_DOC_HMAC_KEY_PREVIOUS` | Set **only** while rotating `KYC_DOC_HMAC_KEY` (§2.3); ≥ 32 chars |
| `REDIS_URL` | Defaults to `redis://localhost:6379`; compose builds it from `REDIS_PASSWORD` |
| `MQTT_URL`, `MQTT_REJECT_UNAUTHORIZED` | Broker URL (credentials belong in `MQTT_USERNAME`/`MQTT_PASSWORD`) and TLS verification |
| `PORT` / `WS_PORT` | Published host ports (defaults 4000/4001) |
| `LOG_LEVEL` | `info` default |
| `CASHFREE_BASE_URL`, `CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET`, `CASHFREE_API_VERSION` | KYC OCR provider; use sandbox values unless production OCR is intended |
| `WS_CONN_RATE_LIMIT` | WebSocket handshakes per IP per minute (default 60), shared across instances via Redis |
| `TEST_DATABASE_URL` | **Test runs only** — required by `npm test`, never set in production |

### 2.3 Secret Generation & HMAC Key Rotation  

**Generate any secret:**
```bash
openssl rand -hex 32          # JWT_SECRET, KYC_DOC_HMAC_KEY, OTP_HMAC_KEY
openssl rand -base64 24 | tr '+/' '-_'   # REDIS_PASSWORD / POSTGRES_PASSWORD (URL-safe)
```

**KYC document HMAC rotation (`KYC_DOC_HMAC_KEY`):**
1. Generate a new key and set `KYC_DOC_HMAC_KEY_PREVIOUS` to the **old** value; set `KYC_DOC_HMAC_KEY` to the new one.
2. Redeploy. New hashes use the new key; duplicate-document lookups check **both** keys, so previously stored rows still match.
3. Once every document has been resubmitted / re-hashed, remove `KYC_DOC_HMAC_KEY_PREVIOUS` and redeploy.
- Losing **either** key breaks duplicate-document matching for the rows hashed with it — store both in your secret manager.
- `OTP_HMAC_KEY` follows the same ≥ 32-char rule but has no `_PREVIOUS` rotation: OTPs live ≤ 5 minutes, so rotate by simply changing the value (worst case one in-flight code fails verification).
- `JWT_SECRET` rotation logs every user out (all tokens invalid) — plan it as a maintenance window.

**Reminder:** all of these are placeholders in `.env.example`. Real values live only in the deployment's secret store / environment — never in git, images, or logs (the logger redacts URLs that may embed credentials).

---

## 3. Authentication & Authorization  

### 3.1 Authentication Flow  
- Phone-based OTP authentication is used for user registration and login.  
- After OTP verification, a **JWT bearer token** is issued.  
- This token must be included in the `Authorization` header for all protected endpoints.
- Account `status` is enforced on **every** authenticated request from the database: `banned` / `deleted` → 403 `Account permanently blocked`, `disabled` → 403 `Account temporarily disabled` (except the re-enable flow), `suspended` → 403 `Account suspended` (also blocked at login and in the relaxed enable-flow middleware).

### 3.2 Token Format  
```
Authorization: Bearer <JWT_TOKEN>
```

### 3.3 User Roles  
The platform supports the following roles, which define access permissions:  

| Role        | Description                                                                 |
|-------------|-----------------------------------------------------------------------------|
| `user`      | Standard citizen user. Can report issues, vote, comment, follow, chat.      |
| `moderator` | Can review reported content and moderate posts/comments.                    |
| `support`   | Handles user support tickets and platform assistance.                       |
| `govt`      | Government officials who can update issue status and add official notes.    |
| `admin`     | Full system access, including user role management and platform oversight.  |

Each user has exactly **one** role (stored lowercase in the `role` field). The JWT also carries a derived `roles` array (e.g. an `admin` gets `["USER","MODERATOR","SUPPORT","GOVT","ADMIN"]`) for client-side UI gating — but **the server always authorises from the database value**, so role changes take effect immediately without re-login.

### 3.4 WebSocket Authentication (single-use tickets)  
WebSocket connections are **never** authenticated with a JWT — neither in the URL (`?token=` is actively rejected with close code `4001` / `ticket_required`) nor in any frame. Tokens in URLs leak through logs, proxies and Referer headers.

**Connect flow:**
1. `POST /users/ws-ticket` with `Authorization: Bearer <token>` → `{ "ticket": "<32-char base64url>", "expiresIn": 30 }`.
   - Limited to **60 requests per minute per IP**; the ticket value is never written to any log.
   - The ticket is stored in Redis for **30 seconds** and is **single-use** (redeemed atomically — a replayed ticket is refused).
   - If Redis is unavailable the endpoint answers **503** (fail closed) instead of issuing a ticket that could never be verified.
2. Connect: `ws(s)://<host>:<ws-port>/?ticket=<ticket>` (fetch a **fresh** ticket for every connection; they expire in 30 s).
3. During the handshake the server verifies, in order:
   - **Origin** — browsers must send an Origin from `CORS_ORIGINS` (403 otherwise). Non-browser clients (mobile) may send no Origin, matching HTTP CORS policy.
   - **Per-IP handshake rate limit** — default 60/minute per IP, shared by all instances through Redis (`WS_CONN_RATE_LIMIT`); over-budget handshakes are closed.
   - **Ticket redemption** — atomic GET+DEL in Redis; unknown, expired or replayed tickets are refused (`4001`).
   - **Fresh account status from the database** — `suspended` / `banned` / `disabled` / `deleted` accounts are refused even with a valid ticket (a token or ticket minted before a suspension never outlives it).
   - Frame size is capped at **64 KB** (`maxPayload`); larger frames terminate the connection.

If the WebSocket server cannot reach Redis, ticket verification **fails closed** — connections are rejected rather than trusted unverified.

---

## 4. API Naming Conventions  
- Resource names are plural (e.g., `/posts`, `/users`).  
- Actions are expressed as suffixes (e.g., `/request-otp`, `/mark-read`).  
- Path parameters use kebab-case (e.g., `post-id`).  
- Query parameters use snake_case (e.g., `username`).  

---

## 5. Error Handling Standards  

### 5.1 HTTP Status Codes  

| Code | Meaning                              |
|------|--------------------------------------|
| 200  | Success                              |
| 201  | Created                              |
| 400  | Bad Request (validation error)       |
| 401  | Unauthorized (missing/invalid token) |
| 403  | Forbidden (insufficient permissions) |
| 404  | Resource Not Found                   |
| 409  | Conflict (e.g., duplicate username)  |
| 429  | Too Many Requests                    |
| 500  | Internal Server Error                |

### 5.2 Error Response Format  
All error responses use a single human-readable `error` field:  
```json
{
  "error": "Human-readable error description."
}
```
Rate-limit responses (429) follow the same shape. Unexpected server errors are returned as `{ "error": "INTERNAL_ERROR", "message": "..." }` (the `message` is omitted in production).

#### 5.3 Request Correlation IDs & Access Logs (Phase 2)

Every response carries an **`X-Request-Id`** header:

- If the client sends a sane `X-Request-Id` (1–64 chars of `A–Z a–z 0–9 . _ -`), it is echoed verbatim so client-side logs and server logs can be joined.
- Otherwise the server mints a UUID (hostile/oversized values are discarded).

The same id appears as **`reqId`** in JSON **404** bodies and in every **error-handler** body, and exactly **one structured access log line** is written per request (success, 404 and error paths alike):

```json
{"time":"...","level":"info","msg":"request completed","mod":"access","event":"access","method":"GET","path":"/feed?limit=20","status":200,"durationMs":3.42,"reqId":"…","userId":"…"}
```

Sensitive query values (`phone`, `otp`, `token`, `ticket`, `key`, `secret`, `password`, `authorization`, `ciphertext`, …) are masked as `***` in the logged path, and structured log bindings are scrubbed by key (phones, OTPs, tokens, passwords, document numbers…) before any line is written. Request bodies and `Authorization` headers are never logged.

**Status-code mapping for missing records (Phase 2):** endpoints that address a row by id answer **404** when the id does not name an existing row — including the create-side foreign-key violation (P2003) and the update-side "record not found" (P2025) cases that previously surfaced as 500 (admin user role/status/jurisdiction, support ticket assign/status/messages/internal-note, govt status updates, votes on unknown posts). A duplicate username under concurrency answers **409**, never 500.

---

## 6. Rate Limiting & Security Notes  
- `POST /auth/request-otp` and `POST /auth/enable-request-otp`: **3 requests per 5 minutes per IP**.  
- All other `/auth/*` endpoints: **5 requests per minute per IP**.  
- `/storage/upload`, `POST /users/kyc` and `/admin/*`: **30 requests per 15 minutes per IP**.  
- `POST /users/ws-ticket`: **60 requests per minute per IP**; WebSocket handshakes: **60 per minute per IP** (shared across instances via Redis).  
- **Mount budgets (per IP, per minute):** `/moderation/*` **60**, `/support/*` **60**, `/users/*` **300**, `/devices/*` **30**, `/whatsapp/admin/*` **30**. These were previously unlimited (Phase 2 finding API-07).
- **Per-user write budgets (keyed by account, per minute):** `POST /moderation/report` **10**, post creation **10**, vote writes **120**, comment writes **60**, follow/unfollow **120** (POST and DELETE share one budget), chat writes **240** (conversation creation + message sends), govt status changes **60**, notification mark-read **120**. Together with the mount budgets above, **every write endpoint now has a budget**. The key is the authenticated user id, so one account gets one budget no matter how many IPs it rotates through; requests that pass authentication but carry no user id fall back to the IP key.
- **Input caps (Phase 2 finding API-03):** every write endpoint bounds its free-text fields — post `description` ≤ 2000, comment `text` ≤ 5000, support `subject` 5–200 / `message` 2–5000 / `category` ≤ 40, report `reasonCode` `^[A-Za-z0-9_-]{1,40}$` / `reasonText` ≤ 1000, consent `type` ∈ `terms|privacy|marketing` with `version` `^[A-Za-z0-9._-]{1,32}$`, E2EE `publicKey` ≤ 2048 with `algorithm` `^[A-Za-z0-9._-]{1,32}$`, device `deviceId`/`clientId` ≤ 128, `deviceLabel` ≤ 100, govt note ≤ 1000, `state`/`district` ≤ 80, post `pincode` `^\d{6}$`. Post `category` and support `category` stay **bounded free text** (≤ 40 chars) on purpose: their production value sets cannot be surveyed from this workspace, and an invented enum would reject real data (deferral recorded in `PHASE_2_IMPLEMENTATION_LOG.md`).
- **OTP request bodies** are capped at **4 KB** (`/auth/request-otp`, `/auth/verify-otp`, `/auth/enable-request-otp`, `/auth/enable-verify` answer **413** beyond it).
- **Per-number OTP throttle:** a second `request-otp` for the **same phone number within 30 seconds** is answered **429** with a `Retry-After` header (whole seconds) and **no new code is issued or sent** — this bounds both abuse and outbound SMS cost. The first code in the window still verifies normally.  
- **Fail-closed storage (production):** OTPs and rate-limit counters live in **Redis**, not process memory. If Redis is unreachable or stalls, `/auth/*-otp` answers **503** and every rate-limited route answers **429** — the system denies traffic rather than silently degrading to a per-instance (and therefore per-replica) budget. There is no flag to fail open.  
- OTPs expire after **5 minutes**, are invalidated after **5 wrong attempts** (HTTP 429), and are stored **HMAC-hashed** (never plaintext) — see `OTP_STORE` / `OTP_HMAC_KEY` in §2.2.  
- All authenticated endpoints require a valid JWT.  
- **Pagination:** every list endpoint validates `limit` / `offset` — they must be non-negative integers, `limit` is capped at **100**, and anything else (`abc`, `-5`, `1.5`, repeated params) is rejected with **400** before any query runs.  
- File uploads are restricted to 10 MB per file; chat messages are capped at **64 KB** of ciphertext with an allow-listed `type` and a `/files/<name>`-shaped `mediaUrl` (§7.12.4). Uploaded files are access-controlled per request against the database: public media is world-readable, private media (chat attachments, any undeclared upload) requires authorization, and no static directory is served (§7.14.2, §9.11).  
- CORS is restricted to the origins listed in the `CORS_ORIGINS` env var (comma-separated); the same list gates the WebSocket Origin check.  
- Use HTTPS in production; local development uses HTTP.  

---

## 7. Detailed API Reference  

### 7.1 Health & System  

#### 7.1.1 Server Status  
**Endpoint:** `/`  
**Method:** `GET`  
**Description:** Check if the API server is running.  
**Headers:** None  
**Sample Request:**  
```http
GET http://localhost:4000/
```
**Sample Success Response:**  
```json
{
  "status": "ok",
  "service": "FixMyIndia API"
}
```
**Authorization:** None  

---

### 7.2 Authentication  

#### 7.2.1 Request OTP  
**Endpoint:** `/auth/request-otp`  
**Method:** `POST`  
**Description:** Send an OTP to the provided phone number.  
**Headers:** `Content-Type: application/json`  
**Request Body:**  
```json
{
  "phone": "8888888888"
}
```
**Sample Success Response:**  
```json
{
  "success": true,
  "message": "OTP sent successfully."
}
```
**Notes:** A second request for the **same phone number within 30 seconds** returns **429** with a `Retry-After` header and issues no new code (§6). If the OTP store is unavailable the endpoint fails closed with **503** — it never falls back to process-local storage.  

**Delivery honesty (production):** the WhatsApp send is bounded by `OTP_SEND_TIMEOUT_MS` (default 10 s) so a stalled bridge can never stall the request. When the bridge is **known to be down**, the endpoint refuses **before issuing a code** with **503** `{"error":"OTP delivery failed. Please try again later."}` — identically for every phone number, so the answer never reveals whether an account exists (API-08). If the pre-check passed but the send itself fails or times out, the endpoint also answers **503** instead of claiming success. In development/test the fallback log line (`(FALLBACK) LOGIN OTP for ***NNNN: NNNNNN`, phone always masked) **is** the delivery channel and the endpoint keeps answering **200**.

**Authorization:** None  

#### 7.2.2 Verify OTP  
**Endpoint:** `/auth/verify-otp`  
**Method:** `POST`  
**Description:** Verify OTP and receive JWT token.  
**Headers:** `Content-Type: application/json`  
**Request Body:**  
```json
{
  "phone": "8888888888",
  "otp": "421166"
}
```
**Sample Success Response:**  
```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "user": {
    "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "phone": "9999999999",
    "displayName": "User9999",
    "role": "user",
    "status": "active"
  }
}
```
**Notes:** `phone` is normalised to a 10-digit Indian number (the `+91` / `0` prefix is stripped). OTPs expire after 5 minutes and are invalidated after 5 wrong attempts (429). Accounts with status `banned` / `deleted` / `suspended` receive **403** and no token is issued; `disabled` accounts are directed to the re-enable flow (§7.2.3).  
**Authorization:** None  

#### 7.2.3 Request Enable Account OTP  
**Endpoint:** `/auth/enable-request-otp`  
**Method:** `POST`  
**Description:** Send OTP to re-enable a disabled account.  
**Headers:** `Content-Type: application/json`  
**Request Body:**  
```json
{
  "phone": "9999999999"
}
```
**Sample Success Response:** (identical for **every** syntactically valid number — disabled, active, banned or unknown)
```json
{
  "success": true

}
```
**Notes (Phase 2, API-08):** this endpoint used to answer 404 (unknown phone), 400 (account not disabled) or 403 (banned) before issuing anything — an account-existence-and-state oracle. The response is now a **constant 200** for all numbers, and the per-number OTP throttle (§6) runs for all of them too, so unknown/active/banned numbers are indistinguishable from the outside. The code itself is **delivered only to `disabled` accounts**; for every other number nothing is sent. Account state is revealed only **after** a correct OTP in §7.2.4, which the caller can only reach by receiving the code. Body over 4 KB → **413**.

**Authorization:** None  

#### 7.2.4 Verify Enable Account OTP  
**Endpoint:** `/auth/enable-verify`  
**Method:** `POST`  
**Description:** Verify OTP and re-enable the account.  
**Headers:** `Content-Type: application/json`  
**Request Body:**  
```json
{
  "phone": "9999999999",
  "otp": "585756"
}
```
**Sample Success Response:** (also logs the user in — returns a fresh token)  
```json
{
  "success": true,
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "user": { "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "status": "active" }
}
```
**Notes:** this is where account state is finally revealed, and only to a caller who holds a real code: unknown phone → **404**, active phone → **400**, banned/deleted → **403**, disabled → **200** (re-enabled + logged in). Wrong/expired/locked OTP answers **400/400/429** before any state check.

**Authorization:** None  

---

### 7.3 User & Profile Management  

#### 7.3.1 Get Current User  
**Endpoint:** `/users/me`  
**Method:** `GET`  
**Description:** Retrieve authenticated user's profile.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:** (the full user record, including `kyc` and `_count`)  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "phone": "9999999999",
  "displayName": "Shakti",
  "username": "shakti_01",
  "bio": "Fixing India",
  "avatarPath": "/files/1765127392869-899130489.png",
  "role": "user",
  "status": "active",
  "profileVisibility": "public",
  "defaultAnonymous": true,
  "createdAt": "2025-12-01T12:00:00Z",
  "kyc": null,
  "_count": { "posts": 4, "comments": 12, "votes": 30, "followers": 5, "following": 8 }
}
```
**Authorization:** User  

#### 7.3.2 Update Profile  
**Endpoint:** `/users/me`  
**Method:** `PATCH`  
**Description:** Update authenticated user's profile.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "displayName": "Shakti",
  "username": "shakti_01",
  "bio": "Fixing India",
  "avatarPath": "/files/1765127392869-899130489.png",
  "profileVisibility": "public",
  "defaultAnonymous": true
}
```
**Sample Success Response:** (the full updated user record)  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "phone": "9999999999",
  "displayName": "Shakti",
  "username": "shakti_01",
  "bio": "Fixing India",
  "avatarPath": "/files/1765127392869-899130489.png",
  "profileVisibility": "public",
  "defaultAnonymous": true
}
```
**Notes:** `avatarPath` is public profile data — when present it must be a `/files/<name>` path whose upload exists and is classified **public** (`POST /storage/upload?visibility=public`). Private, unclassified or foreign uploads, absolute URLs and traversal are refused with **400**; `null` clears the avatar.  
**Authorization:** User
#### 7.3.3 Check Username Availability  
**Endpoint:** `/users/check-username`  
**Method:** `GET`  
**Description:** Check if a username is available.  
**Query Parameters:** `username` (required)  
**Sample Request:**  
```http
GET /users/check-username?username=shakti_01
```
**Sample Success Response:**  
```json
{
  "available": true
}
```
**Authorization:** None  

#### 7.3.4 Get User Profile by ID  
**Endpoint:** `/users/{userId}`  
**Method:** `GET`  
**Description:** Retrieve public profile of another user.  
**Headers:** `Authorization: Bearer <token>` (optional — a token only grants extra access, never less)  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:** (public profile with follower counts)  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "displayName": "Shakti",
  "username": "shakti_01",
  "bio": "Fixing India",
  "avatarPath": "/files/1765127392869-899130489.png",
  "profileVisibility": "public",
  "status": "active",
  "createdAt": "2025-12-01T12:00:00Z",
  "_count": { "posts": 4, "followers": 5, "following": 8 }
}
```
**Visibility rules:** when the target user's `profileVisibility` is `private`, the full profile is returned **only** to the owner themselves and to staff (`moderator` / `support` / `admin`). Every other caller (including anonymous) receives **403** `{ "error": "Private profile" }`. Public profiles are unchanged. The same rule gates **all profile-derived data**: `GET /follow/followers/{userId}`, `GET /follow/following/{userId}` and `GET /users/keys/{userId}` (§7.13.3) return 403 to non-owner/non-staff callers when the target profile is private.  
**Authorization:** None (public profiles) / User (own or staff access to private profiles)  

#### 7.3.5 Disable My Account  
**Endpoint:** `/users/me/disable`  
**Method:** `POST`  
**Description:** Disable the authenticated user's account.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "success": true,
  "user": { "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "status": "disabled" }
}
```
**Authorization:** User  

#### 7.3.6 Delete Account Request  
**Endpoint:** `/users/me/delete-request`  
**Method:** `POST`  
**Description:** Delete the authenticated user's account. The record is immediately anonymised (name, username, bio and avatar are cleared) and the status is set to `deleted`.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "success": true,
  "user": { "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "status": "deleted" }
}
```
**Notes:** There is currently **no grace period** — deletion takes effect immediately.  
**Authorization:** User  

---

### 7.4 KYC (Know Your Customer)  

#### 7.4.1 Submit KYC Request  
**Endpoint:** `/users/kyc`  
**Method:** `POST`  
**Description:** Submit KYC document for verification (smart OCR via provider).  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: multipart/form-data`  
**Form Data:**  
- `docType` (string: `aadhaar` | `pan` | `dl` | `voter` | `passport`)  
- `docNumber` (string)  
- `fullName` (string)  
- `file` (image/PDF of the document, max 10 MB)  

**Sample Success Response:** (verification is synchronous — result is returned immediately)  
```json
{
  "success": true,
  "kycId": "kyc_abc123",
  "status": "verified",
  "rejectionReason": null,
  "docType": "aadhaar",
  "fullName": "Shakti Biplab",
  "method": "smart_ocr",
  "provider": "cashfree",
  "verifiedAt": "2025-12-05T14:30:00Z",
  "aadhaarLast4": "1234",
  "nameOnDoc": "SHAKTI BIPLAB",
  "maskedDocNumber": "XXXX-XXXX-1234"
}
```
**Notes:** `status` is `verified` or `rejected`; when rejected, `rejectionReason` is one of `fraud_suspected` | `poor_image_quality` | `qr_invalid_or_missing` | `missing_ocr_fields` | `name_mismatch` | `aadhaar_number_mismatch` | `document_number_mismatch`.  
**Aadhaar validation:** the supplied number must contain **only digits, ordinary spaces and hyphens** — any other character (letters, `/`, `.`, `_`, tabs …) is rejected at a strict character gate **before** normalization, hashing, duplicate lookup or the provider call (so malformed input such as `2345AB67890123` can never collapse into a valid 12-digit number). Only after that gate are the permitted spaces/hyphens stripped, and the result must be exactly 12 digits with a leading digit 2–9; anything else returns **400** with a constant error that never echoes the submitted value. The verification decision requires a valid last-four comparison: both the OCR value and the supplied number must yield exactly 4 digits. If the comparison cannot be performed (missing/non-numeric OCR last-four), the KYC is **rejected** with `missing_ocr_fields` — verification never succeeds without the comparison; a differing last-four yields `aadhaar_number_mismatch`.  
**Fail-closed OCR:** verification never succeeds with missing identity fields — if the provider omits the name, or the document number (Aadhaar: last 4 digits), the KYC is rejected with `missing_ocr_fields` instead of being silently verified.  
**Document normalization:** every document identifier is normalized per type **before** hashing and duplicate lookup — `pan` is case-insensitive (separators dropped: `" abcde 1234f "` ≡ `"ABCDE1234F"`), `aadhaar` accepts only digits, ordinary spaces and hyphens and strips only those formatting characters (`"1234 5678-9012"` ≡ `"123456789012"`; any other character is **rejected** rather than silently removed), `dl`/`voter`/`passport` are uppercased with whitespace removed (other separators such as DL hyphens are preserved). Case and formatting variations of the same document therefore hash identically and match each other as duplicates.  
**Duplicate documents:** the **normalized** document number is stored as a **keyed HMAC-SHA256** (`hmac-sha256:` prefix, key = `KYC_DOC_HMAC_KEY` — never an unsalted hash). Submitting a document already linked to another account returns **409** (legacy unsalted-SHA256 rows are still matched via raw/normalized/lowercased candidates, so identity matching survives the migration).  
**Legacy-hash compatibility limitation (unavoidable):** legacy rows store an unsalted SHA-256 of the *original* raw input, which was never persisted. Duplicate lookup therefore tries the new submission's raw (trimmed), normalized and lowercased forms — a legacy row is matched only when the resubmission reproduces one of those forms of the original input (exact resubmission, or the original happened to be normalized/lowercase). A historical mixed-case/oddly-spaced variant (e.g. `"Abcde 1234F"`) resubmitted as a *different* variant will not match that legacy row; complete legacy compatibility cannot be claimed without the original representation. New rows are unaffected (current-key HMAC always matches).  
**HMAC key management (production):** `KYC_DOC_HMAC_KEY` (≥ 32 chars, generate with `openssl rand -hex 32`) is **required in production** — boot fails without it, and hashing throws rather than silently deriving a replacement key after a key change (a derived fallback would mint hashes that can never match previously stored rows). **Persist the key in your secret store**: losing it breaks duplicate-document matching. **Rotation:** set the outgoing key as `KYC_DOC_HMAC_KEY_PREVIOUS` (≥ 32 chars) alongside the new `KYC_DOC_HMAC_KEY` — duplicate lookups check both keys while rotating; new rows always hash with the current key. Remove the previous key once no stored rows depend on it. In non-production only, an unset key is derived from `JWT_SECRET` with domain separation (never the raw JWT secret).  
**File validation:** the uploaded file must be an allowed type (`image/jpeg|png|webp|gif` or `application/pdf`) whose extension and **actual file bytes** agree with the declared MIME type; anything else returns **415** before the provider is contacted.  
**Authorization:** User  

#### 7.4.2 Get KYC Status  
**Endpoint:** `/users/kyc`  
**Method:** `GET`  
**Description:** Retrieve current KYC verification status.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "status": "verified",
  "docType": "aadhaar",
  "verifiedAt": "2025-12-05T14:30:00Z"
}
```
**Authorization:** User  

#### 7.4.3 Appeal a Rejected KYC Decision
**Endpoint:** `/users/kyc/appeal`
**Method:** `POST`
**Description:** Request a manual review when automated KYC is rejected. The reason must be 10–1000 characters. Only one pending appeal per KYC record is allowed. A new OCR submission is blocked while an appeal is pending; after a decision, the user may submit a new appeal if KYC remains rejected.
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`
**Request Body:**
```json
{ "reason": "The document image was clear and the OCR result appears incorrect." }
```
**Success:** `201` with `{ success: true, appeal: { id, status: "pending", createdAt } }`. Missing KYC returns `404`; non-rejected KYC or an existing pending appeal returns `409`.
**Admin review:** `GET /admin/kyc/appeals?status=pending&limit=30&offset=0` lists the queue without exposing document hashes. `POST /admin/kyc/appeals/:id/review` accepts `{ "decision": "approve" | "reject", "note": "..." }`. Review is single-shot and transactional. Approval sets KYC to `verified`; rejection keeps it `rejected`. Each appeal remains in the database as review history, and the user receives a notification. The latest appeal status and review note are included in `GET /users/kyc`.
**Authorization:** Authenticated user for appeal; admin only for queue and decision.

---

### 7.5 Consent Management  

#### 7.5.1 Submit Consent  
**Endpoint:** `/users/consent`  
**Method:** `POST`  
**Description:** Record user consent for terms, privacy, or marketing.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "type": "terms",
  "version": "1.0",
  "accepted": true
}
```
**Sample Success Response:** (the created consent record)  
```json
{
  "id": "consent_123",
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "type": "terms",
  "version": "1.0",
  "accepted": true,
  "acceptedAt": "2025-12-01T10:00:00Z"
}
```
**Authorization:** User  

#### 7.5.2 List Consents  
**Endpoint:** `/users/consent`  
**Method:** `GET`  
**Description:** Retrieve all consent records for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:** `limit` (default **50**, max 100), `offset` (default 0) — malformed/out-of-range → **400** (§6).

**Sample Success Response:** (a raw array of consent records)  
```json
[
  {
    "type": "terms",
    "version": "1.0",
    "accepted": true,
    "acceptedAt": "2025-12-01T10:00:00Z"
  },
  {
    "type": "privacy",
    "version": "1.2",
    "accepted": true,
    "acceptedAt": "2025-12-01T10:00:00Z"
  }
]
```
**Authorization:** User  

---

### 7.6 Posts & Feeds  

#### 7.6.1 Create Post  
**Endpoint:** `/posts`  
**Method:** `POST`  
**Description:** Report a civic issue with geo-tag and optional anonymity.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "imageUrl": "/files/1765127392869-899130489.jpg",
  "attachments": [
    "/files/1765127392870-899130490.jpg"
  ],
  "description": "Massive pothole near main market, water filled and dangerous.",
  "category": "road",
  "lat": 20.2961,
  "lng": 85.8245,
  "state": "Odisha",
  "district": "Bhubaneswar",
  "pincode": "751001",
  "isAnonymous": false,
  "clientRequestId": "550e8400-e29b-41d4-a716-446655440000"
}
```
**Notes:** `clientRequestId` is an optional UUID v4 generated by the client and must be reused unchanged when retrying the same report after a timeout or network interruption. The server enforces uniqueness per user and returns the original post for an identical retry; reusing the same ID with different report content returns **409**. This protects against ambiguous network outcomes and duplicate reports. Older clients may omit the field. `imageUrl` is the primary image and must be a path previously obtained from `POST /storage/upload?visibility=public`. Optional `attachments` is an array of up to **7 additional** public `/files/<name>` paths (8 total including `imageUrl`); every path must resolve to an existing public Upload row, and duplicates/private/unclassified files are rejected with **400**. All attachment rows are created in the same transaction as the post. The response/feed expose `attachments: [{ position, path, mimeType, sizeBytes }]`; internal upload IDs are never exposed. Coordinates must be inside India. `isAnonymous` is optional — when omitted, the user's `defaultAnonymous` profile setting is used. **Input caps (§6):** `description` ≤ 2000 chars, `category` ≤ 40 chars (bounded free text — deliberately not an enum, see §6), `state`/`district` ≤ 80 chars, `pincode` must match `^\d{6}$`; violations return **400**. Rate-limited: **10 posts per minute per user** (§6).

**Sample Success Response:** (the full created post)  
```json
{
  "id": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "imageUrl": "/files/1765127392869-899130489.jpg",
  "attachments": [
    { "position": 0, "path": "/files/1765127392869-899130489.jpg", "mimeType": "image/jpeg", "sizeBytes": 234567 },
    { "position": 1, "path": "/files/1765127392870-899130490.jpg", "mimeType": "image/jpeg", "sizeBytes": 198765 }
  ],
  "description": "Massive pothole...",
  "category": "road",
  "lat": 20.2961,
  "lng": 85.8245,
  "state": "Odisha",
  "district": "Bhubaneswar",
  "pincode": "751001",
  "status": "active",
  "isAnonymous": false,
  "createdAt": "2025-12-08T10:15:00Z"
}
```
**Authorization:** User (KYC verified)  

#### 7.6.1.1 Check for Possible Duplicate Issues

**Endpoint:** `GET /posts/duplicates?lat={lat}&lng={lng}&category={category}&description={description}`

Returns up to five nearby active reports in the same category from the last 30 days. Matching combines approximate proximity and description-token overlap. Anonymous candidates use the same public location/identity sanitizer as the feed. The response includes an advisory `duplicateScore` (0–100), never exact distance. This endpoint does **not** block submission; citizens decide whether their issue is already represented.

#### 7.6.1.2 Reconcile a Report Submission

**Endpoint:** `GET /posts/submissions/:clientRequestId`

**Authorization:** Authenticated user

Use this endpoint after a timeout, app restart or connection interruption to determine whether a report submitted with the same UUID v4 `clientRequestId` already committed. The lookup is scoped to the authenticated user. It returns `{ "found": false }` when no report exists, or `{ "found": true, "post": ... }` with the original report passed through the public privacy serializer. Invalid identifiers return **400**. The endpoint never exposes another user's report, even if they happen to know its request ID.

**Sample request:**
```http
GET /posts/submissions/550e8400-e29b-41d4-a716-446655440000
```

**Not found:**
```json
{ "found": false }
```

#### 7.6.2 List Posts  
**Endpoint:** `/posts`  
**Method:** `GET`  
**Description:** Retrieve paginated list of posts (public feed).  
**Query Parameters:**  
- `offset` (default: 0)  
- `limit` (default: 20, max 100)  
- `state` (optional)  
- `district` (optional)  
- `sort` (optional: `recent`, default)  

**Sample Request:**  
```http
GET /posts?offset=0&limit=20&state=Odisha
```
**Sample Success Response:** (a raw array — no envelope)  
```json
[
  {
    "id": "d5e9f121-773d-40b9-8c70-5fef533d608d",
    "description": "Massive pothole...",
    "category": "road",
    "lat": 20.2961,
    "lng": 85.8245,
    "state": "Odisha",
    "district": "Bhubaneswar",
    "isAnonymous": false,
    "createdAt": "2025-12-08T10:15:00Z",
    "user": {
      "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
      "displayName": "Shakti",
      "avatarPath": "/files/1765127392869-899130489.png"
    },
    "_count": { "votes": 15, "comments": 3 }
  }
]
```
**Notes:** Only posts with `status: "active"` are returned. For `isAnonymous` posts, `user` and `userId` are `null`. `limit` / `offset` must be non-negative integers and `limit` ≤ 100 — malformed or out-of-range values return **400** (the same rule applies to every list endpoint, §6).  
**Authorization:** None (public)  

#### 7.6.2.1 Following Feed
**Endpoint:** `/posts/following`
**Method:** `GET`
**Description:** Retrieve active reports published by accounts followed by the authenticated caller. Uses the same pagination limits and public post serializer as the main feed, including anonymous-author masking and approximate public coordinates.
**Query Parameters:** `offset` (default 0), `limit` (default 20, max 100).
**Authorization:** Bearer token required. An account that follows nobody receives an empty array.

#### 7.6.2.2 Member Profile Reports
**Endpoint:** `/posts/user/{userId}`
**Method:** `GET`
**Description:** Retrieve active reports published by one member, newest first. Applies the same private-profile visibility and symmetric block rules as the profile endpoint. Anonymous reports keep their public author and location privacy protections.
**Query Parameters:** `offset` (default 0), `limit` (default 20, max 100).
**Authorization:** Optional. The owner may view their own private-profile reports; other callers must be permitted by profile visibility.

#### 7.6.3 Get Specific Post  
**Endpoint:** `/posts/{postId}`  
**Method:** `GET`  
**Description:** Retrieve a single post by ID. Applies the **same visibility rule as the feed (§7.6.2)**: only posts with `status: "active"` exist for this endpoint — removed posts return **404** for every caller (including their author and staff).  
**Path Parameters:** `postId` (UUID)  
**Sample Success Response:** (single post, same shape as list items)  
```json
{
  "id": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "description": "Massive pothole...",
  "category": "road",
  "lat": 20.2961,
  "lng": 85.8245,
  "state": "Odisha",
  "district": "Bhubaneswar",
  "isAnonymous": false,
  "createdAt": "2025-12-08T10:15:00Z",
  "user": {
    "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "displayName": "Shakti",
    "avatarPath": "/files/1765127392869-899130489.png"
  },
  "_count": { "votes": 15, "comments": 3 },
  "govtStatus": null,
  "govtNote": null
}
```
**Authorization:** None (public)  

#### 7.6.4 Delete Own Post
**Endpoint:** `/posts/{postId}`
**Method:** `DELETE`
**Description:** Soft-delete an active post owned by the authenticated user. The post is removed from the public feed and detail endpoint; its underlying row remains for report/audit references.
**Success:** `200` with `{ success: true, id, status: "deleted" }`. Missing, inactive or non-owned posts return `404`.
**Authorization:** Post owner

---

### 7.7 Voting  

#### 7.7.1 Vote on Post  
**Endpoint:** `/votes/{postId}`  
**Method:** `POST`  
**Description:** Upvote (+1) or downvote (-1) a post.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `postId` (UUID)  
**Request Body:**  
```json
{
  "vote": 1
}
```
**Sample Success Response:**  
```json
{
  "postId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "score": 16
}
```
**Notes:** `score` is the net total (+1 per upvote, −1 per downvote). Re-voting updates your previous vote. Voting on a `postId` that does not exist returns **404** `{"error":"Post not found"}` (Phase 2: previously a 500 via FK violation).
**Authorization:** User (KYC verified)  

---

### 7.8 Comments  

#### 7.8.1 Add Comment  
**Endpoint:** `/comments/{postId}`  
**Method:** `POST`  
**Description:** Add a comment to a post.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `postId` (UUID)  
**Request Body:**  
```json
{
  "text": "I pass this road daily, super risky!",
  "clientRequestId": "550e8400-e29b-41d4-a716-446655440000"
}
```
`clientRequestId` is optional for backwards compatibility. Mobile clients should send a UUID v4 and reuse it for retries of the same comment. Replaying the same key and payload returns the original comment; reusing the key with a different post or text returns `409`. The key is scoped to the authenticated user.

**Sample Success Response:** (the created comment record)  
```json
{
  "id": "comment_123",
  "postId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "text": "I pass this road daily, super risky!",
  "status": "active",
  "createdAt": "2025-12-08T10:20:00Z"
}
```
**Authorization:** User (KYC verified)  

#### 7.8.2 Reconcile Comment Submission
**Endpoint:** `/comments/submissions/{clientRequestId}`
**Method:** `GET`
**Description:** Check whether the authenticated user's comment request already committed after an interrupted response.
**Success:** `200` with `{ "committed": boolean, "commentId": string | null }`. Invalid request IDs return `400`. The lookup is scoped to the authenticated user.
**Authorization:** User

#### 7.8.3 View Comments for Post
**Endpoint:** `/comments/post/{postId}`  
**Method:** `GET`  
**Description:** Retrieve all comments for a specific post.  
**Path Parameters:** `postId` (UUID)  
**Query Parameters:** `limit` (default **50**, max 100), `offset` (default 0) — malformed/out-of-range → **400** (§6).

**Sample Success Response:** (a raw array of comment records)  
```json
[
  {
    "id": "comment_123",
    "postId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
    "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "text": "I pass this road daily, super risky!",
    "status": "active",
    "createdAt": "2025-12-08T10:20:00Z",
    "user": {
      "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
      "displayName": "Shakti",
      "username": "shakti_01",
      "avatarPath": "/files/1765127392869-899130489.png"
    }
  }
]
```
**Authorization:** None (public)  

#### 7.8.3 Delete Own Comment
**Endpoint:** `/comments/{commentId}`
**Method:** `DELETE`
**Description:** Soft-delete an active comment owned by the authenticated user. The comment is excluded from subsequent comment lists; the row remains for report/audit references. Comments on a deleted post are also hidden.
**Success:** `200` with `{ success: true, id, status: "removed" }`. Missing, inactive or non-owned comments return `404`.
**Authorization:** Comment owner

---

### 7.9 Follow System  

#### 7.9.1 Follow a User  
**Endpoint:** `/follow/{userId}`  
**Method:** `POST`  
**Description:** Follow another user.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:** (the created follow record)  
```json
{
  "followerId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
  "followingId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "createdAt": "2025-12-08T10:30:00Z"
}
```
**Notes:** Cannot follow yourself; blocked users cannot follow each other.  
**Authorization:** User (KYC verified)  

#### 7.9.2 Unfollow a User  
**Endpoint:** `/follow/{userId}`  
**Method:** `DELETE`  
**Description:** Unfollow a previously followed user.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:**  
```json
{
  "success": true,
  "unfollowed": true
}
```
**Authorization:** User  

#### 7.9.3 List My Followers  
**Endpoint:** `/follow/followers/me`  
**Method:** `GET`  
**Description:** Retrieve list of users who follow the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:** `limit` (default **50**, max 100), `offset` (default 0) — malformed/out-of-range → **400** (§6).

**Sample Success Response:** (a raw array of user objects)  
```json
[
  {
    "id": "4e91b81e-a282-46da-a4e4-e7eeab503248",
    "displayName": "Another User",
    "username": "user2",
    "avatarPath": "/files/1765127392869-899130490.png",
    "createdAt": "2025-12-07T09:00:00Z"
  }
]
```
**Authorization:** User  

#### 7.9.4 List Users I Follow  
**Endpoint:** `/follow/following/me`  
**Method:** `GET`  
**Description:** Retrieve list of users the authenticated user follows.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:** `limit` (default **50**, max 100), `offset` (default 0) — malformed/out-of-range → **400** (§6).

**Sample Success Response:** (a raw array of user objects)  
```json
[
  {
    "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "displayName": "Shakti",
    "username": "shakti_01",
    "avatarPath": "/files/1765127392869-899130489.png",
    "createdAt": "2025-12-07T10:00:00Z"
  }
]
```
**Authorization:** User  

---

### 7.10 Blocking  

#### 7.10.1 Block User  
**Endpoint:** `/users/block/{userId}`  
**Method:** `POST`  
**Description:** Block another user.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:** (the created block record)  
```json
{
  "blockerId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
  "blockedId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "createdAt": "2025-12-07T11:00:00Z"
}
```
**Authorization:** User  

#### 7.10.2 Unblock User  
**Endpoint:** `/users/block/{userId}`  
**Method:** `DELETE`  
**Description:** Unblock a previously blocked user.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:**  
```json
{
  "success": true,
  "unblocked": true
}
```
**Authorization:** User  

#### 7.10.3 List Blocked Users  
**Endpoint:** `/users/blocked`  
**Method:** `GET`  
**Description:** Retrieve list of users blocked by the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:** `limit` (default **100**, max 100), `offset` (default 0) — malformed/out-of-range → **400** (§6).

**Sample Success Response:** (a raw array of user objects)  
```json
[
  {
    "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "displayName": "Shakti",
    "username": "shakti_01"
  }
]
```
**Authorization:** User  

**Block policy:** A block in either direction prevents new follows and conversations, comments on the other user's posts, access to the other user's public profile and E2EE public keys, and notification fan-out between the pair. Blocked profile/key lookups return 404 so the relationship is not disclosed. Existing conversation history is not deleted by blocking.

---

### 7.11 Notifications  

#### 7.11.1 List Notifications  
**Endpoint:** `/notifications`  
**Method:** `GET`  
**Description:** Retrieve paginated notifications for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:**  
- `offset` (default: 0)  
- `limit` (default: 50)  
- `unreadOnly` (boolean, default: false)  

**Sample Success Response:** (a raw array of notification records)  
```json
[
  {
    "id": "notif_123",
    "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "type": "comment",
    "title": "New Comment",
    "body": "Shakti commented on your post.",
    "data": { "postId": "d5e9f121-773d-40b9-8c70-5fef533d608d" },
    "isRead": false,
    "createdAt": "2025-12-08T10:25:00Z"
  }
]
```
**Authorization:** User  

#### 7.11.2 Notification Count  
**Endpoint:** `/notifications/count`  
**Method:** `GET`  
**Description:** Get total and unread notification counts.  
**Headers:** `Authorization: Bearer <token>`  
**Sample Success Response:**  
```json
{
  "unread": 3
}
```
**Authorization:** User  

#### 7.11.3 Mark Notifications as Read  
**Endpoint:** `/notifications/mark-read`  
**Method:** `POST`  
**Description:** Mark specific notifications as read.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "ids": ["notif_123", "notif_456"]
}
```
**Sample Success Response:**  
```json
{
  "updated": 2
}
```
**Notes:** With no `ids`, all unread notifications for the user are marked read. When supplied, `ids` must be a non-empty array of at most **500** strings (each 1–128 characters); duplicates are collapsed. Rate-limited: **120 mark-read requests per minute per user** (§6).

**Authorization:** User  

---

### 7.12 End-to-End Encrypted Chat (DMs)  

#### 7.12.1 Create Conversation  
**Endpoint:** `/chat/conversations`  
**Method:** `POST`  
**Description:** Start a new E2E encrypted conversation with another user.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b"
}
```
**Sample Success Response:** (the conversation record — an existing one is returned if already present)  
```json
{
  "id": "77848c42-95c1-406c-8e38-6c76971fc0d6",
  "createdAt": "2025-12-08T10:30:00Z",
  "updatedAt": "2025-12-08T10:30:00Z",
  "participants": [
    { "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "user": { "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "displayName": "Shakti" } },
    { "userId": "4e91b81e-a282-46da-a4e4-e7eeab503248", "user": { "id": "4e91b81e-a282-46da-a4e4-e7eeab503248", "displayName": "Another User" } }
  ]
}
```
**Notes:** A block in **either direction** between the two users returns **403** `Conversation not allowed due to block between users` — including when the conversation already exists, so a blocked pair cannot resume a thread here.  
**Authorization:** User (KYC verified)  

#### 7.12.2 List Conversations  
**Endpoint:** `/chat/conversations`  
**Method:** `GET`  
**Description:** Retrieve all conversations for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:** `limit` (default **50**, max 100), `offset` (default 0) — malformed/out-of-range → **400** (§6).

**Sample Success Response:** (a raw array — one entry per conversation)  
```json
[
  {
    "id": "77848c42-95c1-406c-8e38-6c76971fc0d6",
    "otherUser": {
      "id": "4e91b81e-a282-46da-a4e4-e7eeab503248",
      "displayName": "Another User"
    },
    "lastMessage": {
      "id": "msg_abc",
      "conversationId": "77848c42-95c1-406c-8e38-6c76971fc0d6",
      "senderId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
      "type": "text",
      "ciphertext": "ENCRYPTED_META_JSON",
      "createdAt": "2025-12-08T10:35:00Z"
    },
    "updatedAt": "2025-12-08T10:35:00Z"
  }
]
```
**Notes:** Sorted by most recent activity. `unreadCount` is not computed server-side.  
**Authorization:** User  

#### 7.12.3 List Messages  
**Endpoint:** `/chat/conversations/{conversationId}/messages`  
**Method:** `GET`  
**Description:** Retrieve messages in a conversation.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `conversationId` (UUID)  
**Query Parameters:**  
- `limit` (default: 50)  
- `offset` (default: 0)  

**Sample Success Response:** (a raw array, oldest first)  
```json
[
  {
    "id": "msg_abc",
    "conversationId": "77848c42-95c1-406c-8e38-6c76971fc0d6",
    "senderId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "type": "text",
    "ciphertext": "ENCRYPTED_META_JSON",
    "mediaUrl": null,
    "mediaMimeType": null,
    "mediaSizeBytes": null,
    "createdAt": "2025-12-08T10:35:00Z",
    "sender": { "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b", "displayName": "Shakti" }
  }
]
```
**Notes:** Only conversation participants may read messages (403 otherwise).  
**Authorization:** User  

#### 7.12.4 Send Message  
**Endpoint:** `/chat/conversations/{conversationId}/messages`  
**Method:** `POST`  
**Description:** Send an encrypted message (text, image, file) in a conversation.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `conversationId` (UUID)  
**Request Body:**  
```json
{
  "type": "image",
  "ciphertext": "ENCRYPTED_META_JSON",
  "mediaUrl": "/files/1765127392869-899130489.png",
  "mediaMimeType": "image/png",
  "mediaSizeBytes": 234567,
  "clientRequestId": "550e8400-e29b-41d4-a716-446655440000"
}
```
`clientRequestId` is optional for backwards compatibility. Clients should send a UUID v4 and reuse it with the exact same encrypted payload for retries. Replaying the same key and payload returns the original message without repeating notification fan-out; reusing the key with different content or conversation metadata returns `409`. The key is scoped to the sender.

**Sample Success Response:** (the full created message record)  
```json
{
  "id": "msg_xyz",
  "conversationId": "77848c42-95c1-406c-8e38-6c76971fc0d6",
  "senderId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "type": "image",
  "ciphertext": "ENCRYPTED_META_JSON",
  "mediaUrl": "/files/1765127392869-899130489.png",
  "mediaMimeType": "image/png",
  "mediaSizeBytes": 234567,
  "createdAt": "2025-12-08T10:40:00Z"
}
```
**Notes:** `ciphertext` is required and capped at **64 KB**; `type` must be one of `text` | `image` | `file` | `audio` | `video`; `mediaUrl`, when present, must be a `/files/<name>` path produced by the upload endpoint **by the sender** (absolute URLs, `..` and uploads owned by someone else are refused with **400** — upload chat attachments with `?visibility=private`). A block in either direction between sender and any participant returns **403** and nothing is stored. Other participants are notified in real time over WebSocket / MQTT.  
**Authorization:** User  

#### 7.12.5 Get Conversation Mute State
**Endpoint:** `/chat/conversations/{conversationId}/mute`
**Method:** `GET`
**Description:** Read the authenticated participant's mute state for this conversation.
**Success:** `200` with `{ muted: boolean, mutedUntil: ISO-8601 | null }`. An indefinite mute returns `mutedUntil: null`; an expired timed mute returns `muted: false`. Non-participants receive `404`.
**Authorization:** Conversation participant

#### 7.12.6 Mute Conversation
**Endpoint:** `/chat/conversations/{conversationId}/mute`
**Method:** `POST`
**Request Body:** Omit `mutedUntil` or set it to `null` for an indefinite mute; supply a future ISO-8601 timestamp for a timed mute.
```json
{ "mutedUntil": "2027-01-01T00:00:00.000Z" }
```
**Success:** `200` with `{ muted: true, conversationId, mutedUntil, createdAt }`. Invalid or past dates return `400`; non-participants receive `404`. Repeating the request updates the existing mute.
**Notes:** Muting suppresses future DM notification rows and push events for this participant only. It does not block message delivery or hide messages in the conversation.
**Authorization:** Conversation participant

#### 7.12.7 Unmute Conversation
**Endpoint:** `/chat/conversations/{conversationId}/mute`
**Method:** `DELETE`
**Success:** `200` with `{ success: true, muted: false }`. Non-participants receive `404`.
**Authorization:** Conversation participant

#### 7.12.8 Reconcile Chat Message Submission
**Endpoint:** `/chat/conversations/{conversationId}/messages/submissions/{clientRequestId}`
**Method:** `GET`
**Description:** Check whether the authenticated sender's message request already committed after an interrupted response.
**Success:** `200` with `{ "committed": boolean, "messageId": string | null }`. Invalid request IDs return `400`; callers who are not conversation participants receive `403`. The lookup is scoped to the authenticated sender and conversation.
**Authorization:** Conversation participant

---

### 7.13 Public Key Management (E2EE)  

#### 7.13.1 Upload Public Key  
**Endpoint:** `/users/keys`  
**Method:** `POST`  
**Description:** Upload a public key for E2E encrypted messaging.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "publicKey": "BASE64_OR_PEM",
  "algorithm": "x25519",
  "deviceId": "android-01"
}
```
**Sample Success Response:** (the created key record)  
```json
{
  "id": "key_123",
  "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "publicKey": "BASE64_OR_PEM",
  "algorithm": "x25519",
  "deviceId": "android-01",
  "isActive": true,
  "createdAt": "2025-12-08T10:45:00Z"
}
```
**Notes:** Uploading a new key with the same `deviceId` deactivates the previous one.  
**Authorization:** User  

#### 7.13.2 Get My Keys  
**Endpoint:** `/users/keys/me`  
**Method:** `GET`  
**Description:** Retrieve public keys for the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:** `limit` (default **50**, max 100), `offset` (default 0) — malformed/out-of-range → **400** (§6).

**Sample Success Response:** (a raw array of active key records)  
```json
[
  {
    "id": "key_123",
    "userId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "publicKey": "BASE64_OR_PEM",
    "algorithm": "x25519",
    "deviceId": "android-01",
    "isActive": true,
    "createdAt": "2025-12-08T10:45:00Z"
  }
]
```
**Authorization:** User  

#### 7.13.3 Get User Keys  
**Endpoint:** `/users/keys/{userId}`  
**Method:** `GET`  
**Description:** Retrieve public keys for another user (for E2E message encryption).  
**Path Parameters:** `userId` (UUID)  
**Sample Success Response:** (a raw array of active key records — same shape as 7.13.2)  
```json
[
  {
    "id": "key_456",
    "userId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
    "publicKey": "BASE64_OR_PEM",
    "algorithm": "x25519",
    "deviceId": "ios-02",
    "isActive": true,
    "createdAt": "2025-12-07T15:00:00Z"
  }
]
```
**Notes:** Active key records only. Keys are profile-derived data: for a target whose `profileVisibility` is `private`, keys are returned **only** to the owner and to staff — every other caller (including anonymous) receives **403** `{ "error": "Private profile" }`, and an unknown user id is **404** (§7.3.4). Public accounts remain readable so E2EE bootstrap (§8.5) is unchanged.  
**Authorization:** None for public profiles / User (own or staff access to private profiles)  

---

### 7.14 File Storage  

#### 7.14.1 Upload File  
**Endpoint:** `/storage/upload`  
**Method:** `POST`  
**Description:** Upload a file (image, document, encrypted blob). Every upload is classified at creation time and stored under a generated name in `uploads/public/` or `uploads/private/` (§9.11).  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: multipart/form-data`  
**Query Parameters:**  
- `visibility` — `public` or `private`. **Defaults to `private`** when omitted (fail-safe: an undeclared upload is never world-readable). Public post images and avatars MUST be uploaded with `?visibility=public`; chat attachments must be uploaded `private`.
- `uploadRequestId` — optional UUID v4 idempotency key. Reuse the same key when retrying the same multipart upload after a timeout or lost response. The key is scoped to the authenticated owner and bound to the verified file bytes plus visibility. An identical retry returns the original upload row/path with `replayed: true`; reusing the key with different content or visibility returns **409**. Concurrent identical requests converge on the same upload.

**Form Data:**  
- `file` (binary file, max 10 MB)  

**Sample Success Response:**  
```json
{
  "uploadId": "<upload-row-id>",
  "path": "/files/1765127392869-899130489.pdf",
  "visibility": "private",
  "originalName": "document.pdf",
  "size": 123456,
  "mimeType": "application/pdf"
}
```
**Notes:** `uploadId` is the opaque `Upload` row identifier used by private evidence attachment endpoints. Use the returned `path` as `imageUrl` when creating posts (public uploads only), as `avatarPath` on `PATCH /users/me` (public uploads only) or as `mediaUrl` when sending chat messages (your own uploads only). When a public image is sanitised, the response also contains `originalUploadId` and `originalPath` for the preserved private original; use `originalUploadId` when attaching the original as private evidence.
**Validation:** only `image/jpeg`, `image/png`, `image/webp`, `image/gif` and `application/pdf` are accepted. The declared MIME type, the filename extension **and the actual file bytes** (magic-number sniffing) must all agree — anything else (including a `.txt` or a renamed/mismatched file) returns **415** and the rejected file is deleted from disk. An unknown `visibility` value returns **400** (also deleted). `mimeType` in the response is the *verified* content type. The stored extension is derived from the verified content.  
**Status Codes:** `200` success · `400` missing file / invalid `visibility` or `uploadRequestId` · `401` missing or invalid token · `409` idempotency key reused for different content · `415` disallowed or mismatched content · `429` rate limited (sensitive limiter).
**Authorization:** User  

#### 7.14.2 Get File  
**Endpoint:** `/files/{filename}`  
**Method:** `GET`  
**Description:** Retrieve a file by its generated storage name. Delivery is controlled by the upload's recorded visibility — there is **no** static directory and no directory listing (§9.11).  
**Path Parameters:** `filename` (string — generated name only: `[A-Za-z0-9][A-Za-z0-9._-]*`, max 127 chars)  
**Sample Response:** Binary file data with appropriate `Content-Type` and `Content-Disposition` headers.  
**Access policy (database-backed — the requester's path is never trusted):**  
- **Public upload** — served to everyone, `Cache-Control: public, max-age=86400`.  
- **Private upload** — served only to its owner, or to participants of *every* conversation that references it (and only while no block exists between them and the other participants). Responses carry `Cache-Control: private, no-store` and `Vary: Authorization` — restricted files are never publicly cached.  
- **No upload record** (unclassified/legacy file) — never served.  
- **Bad credentials** — `401` for every request, verified *before* the file lookup, so a bad token can never be used to probe which files exist.  
- **Denied or missing** — an identical JSON `404 {"error":"Not found"}` whether the file is private, unclassified or nonexistent: probing reveals nothing.  
- Every response carries `X-Content-Type-Options: nosniff`; images are served `inline`, PDFs `attachment`. Traversal, encoded traversal and absolute paths are refused with `400`.  
**Status Codes:** `200` success · `400` malformed name · `401` invalid credentials · `404` not found / not authorized (uniform).  
**Authorization:** None (public uploads) · Owner or authorized conversation participant (private uploads) 

---

### 7.15 Moderation  

#### 7.15.1 Report Content  
**Endpoint:** `/moderation/report`  
**Method:** `POST`  
**Description:** Report a post, comment, or user for moderation.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "targetType": "post",
  "targetId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "reasonCode": "spam",
  "reasonText": "Just testing moderation"
}
```
**Sample Success Response:** (the report record itself)
```json
{
  "id": "fb5174cf-09f9-4dc7-98ae-b8929acd61bd",
  "targetType": "post",
  "targetId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
  "reasonCode": "spam",
  "reasonText": "Just testing moderation",
  "status": "pending",
  "createdAt": "2025-12-08T11:00:00Z"

}
```
**Notes (Phase 2):**
- **Validation:** `targetType` must be `post`/`comment`/`user`, `reasonCode` must match `^[A-Za-z0-9_-]{1,40}$` (machine-readable slug), `reasonText` is optional and capped at 1000 chars — anything else is **400**.
- **Target existence (PRIV-03):** a `targetId` that names no row (including malformed ids) is **404** — no orphan rows can enter the queue.
- **One report per reporter per target (DB-04):** a unique index enforces it; a duplicate or concurrent retry answers **200 with the existing record** (idempotent — never an error, never a second row).
- Rate-limited: **10 reports per minute per user** (§6).

**Authorization:** User  

#### 7.15.2 View the Moderation Queue
**Endpoint:** `/moderation/reports`
**Method:** `GET`
**Description:** Retrieve pending and under-review moderation reports (for moderators).
**Headers:** `Authorization: Bearer <token>`
**Query Parameters:** `limit` (default **50**, max 100), `offset` (default 0) — malformed or out-of-range values are rejected with **400** (§6).

**Sample Success Response:** (a raw array of report records)
```json
[
  {
    "id": "fb5174cf-09f9-4dc7-98ae-b8929acd61bd",
    "targetType": "post",
    "targetId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
    "reasonCode": "spam",
    "reasonText": "Just testing moderation",

    "status": "pending",
    "createdAt": "2025-12-08T11:00:00Z",
    "reporter": { "id": "4e91b81e-a282-46da-a4e4-e7eeab503248", "displayName": "Another User" }
  }
]
```
**Notes:** Returns `pending` and `under_review` reports, oldest first, paginated with `limit`/`offset` (default 50, max 100 per page). Resolved reports leave the active queue.

**Authorization:** Moderator

#### 7.15.3 Start Report Review

**Endpoint:** `/moderation/reports/{reportId}/review`
**Method:** `POST`
**Description:** Move a pending report into the active review stage without applying a moderation decision.
**Headers:** `Authorization: Bearer <token>`
**Path Parameters:** `reportId` (UUID)
**Request Body:** Empty JSON object `{}`.
**Sample Success Response:**
```json
{
  "id": "fb5174cf-09f9-4dc7-98ae-b8929acd61bd",
  "status": "under_review"
}
```
**Notes:** Only moderators and admins may start review. The transition uses a compare-and-set from `pending` to `under_review`; repeated requests are idempotent and do not send duplicate notifications. The reporter receives an in-app/push update and a realtime invalidation. A report already resolved cannot be reopened.

**Authorization:** Moderator or Admin

#### 7.15.4 Resolve Report
**Endpoint:** `/moderation/reports/{reportId}/resolve`
**Method:** `POST`
**Description:** Resolve a moderation report with an action.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `reportId` (UUID)  
**Request Body:**  
```json
{
  "action": "remove_post",
  "note": "Testing removal"
}
```
**Notes:** Allowed actions are enforced **per reported target type**: `post` → `approve_post` | `remove_post`; `comment` → `remove_comment`; `user` → `ban_user`. Any other combination returns **400**. A report may be resolved from either `pending` or `under_review`. The report, target update and audit row are applied in **one transaction** with a claim-first guard: re-resolving an already-handled report returns **409** `Report has already been resolved`, and two moderators racing on the same report produce exactly one success and one 409. If the reported target row no longer exists the transaction rolls back and the report retains its prior status. The reporter receives the final decision via notification.
**Sample Success Response:**  
```json
{
  "report": {
    "id": "fb5174cf-09f9-4dc7-98ae-b8929acd61bd",
    "targetType": "post",
    "targetId": "d5e9f121-773d-40b9-8c70-5fef533d608d",
    "status": "action_taken",
    "createdAt": "2025-12-08T11:00:00Z"
  },
  "targetUpdated": { "id": "d5e9f121-773d-40b9-8c70-5fef533d608d", "status": "removed" }
}
```
**Authorization:** Moderator

#### 7.15.5 Reporter Report History

**Endpoints:**
- `GET /moderation/my-reports` returns the authenticated reporter's latest 100 reports.
- `GET /moderation/my-reports/{reportId}` returns one report only when it belongs to the authenticated reporter.

Both responses include the current `status`, `actionTaken`, `createdAt`, and `handledAt` fields. The reporter sees `pending`, `under_review`, and `action_taken` (shown in the app as Resolved). The reporter receives an update when review begins and when a final moderation decision is recorded.

**Authorization:** Authenticated reporter

---

### 7.16 Government Panel  

#### 7.16.1 List Posts (Govt View)  
**Endpoint:** `/govt/posts`  
**Method:** `GET`  
**Description:** Retrieve posts filtered by government jurisdiction (state/district).  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:**  
- `state` (optional)  
- `district` (optional)  
- `status` (optional: moderation status — `active` (default), `removed`)  
- `govtStatus` (optional: `acknowledged`, `in_progress`, `resolved`, `rejected`)  
- `offset` (default: 0)  
- `limit` (default: 50)  

**Sample Success Response:** (a raw array of post records, same shape as §7.6.2 with `_count`)  
```json
[
  {
    "id": "2d1061e3-01fb-4ba2-8ba7-b99c585ac934",
    "description": "Massive pothole...",
    "category": "road",
    "lat": 20.2961,
    "lng": 85.8245,
    "state": "Odisha",
    "district": "Bhubaneswar",
    "status": "active",
    "createdAt": "2025-12-08T10:15:00Z",
    "govtStatus": null,
    "govtNote": null,
    "_count": { "votes": 15, "comments": 3 }
  }
]
```
**Notes:** Pagination uses `offset` / `limit` (default 50, max 100 — malformed or out-of-range values return **400**, §6). `status` filters the moderation status (default `active`); `govtStatus` filters the government workflow status.  
**Jurisdiction (server-enforced):** every `govt` user must have an admin-assigned jurisdiction (`govtState`, optional `govtDistrict` — see §7.18.3). The assignment is loaded from the database and applied as a filter **regardless of the query parameters** — client `state` / `district` params may only narrow within the assignment, never widen it:
- No assignment → **403** `No government jurisdiction assigned`
- `state` outside the assignment → **403** `Requested state is outside your assigned jurisdiction`
- `district` outside an assigned district → **403** `Requested district is outside your assigned jurisdiction`

**Normalization:** assignment and comparison use the same normalization — values are trimmed and internal whitespace is collapsed, and comparisons are **case-insensitive** (`?state=ODISHA` ≡ `Odisha`, `?district=%20bhubaneswar%20` ≡ `Bhubaneswar`; query filters are matched case-insensitively against stored post values too). Normalization never widens authorization: a case variant of a state/district **outside** the assignment is still **403**. This repository contains no canonical geographic dataset, so the strategy is consistent case-insensitive comparison (not canonical-name mapping); display values are stored as typed (trimmed) and never rewritten.  
`admin` accounts are unrestricted (parameters behave as plain filters, as before).  
**Authorization:** Govt  

#### 7.16.2 Update Post Status (Govt)  
**Endpoint:** `/govt/posts/{postId}/status`  
**Method:** `POST`  
**Description:** Update government resolution status and add official note.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `postId` (UUID)  
**Request Body:**  
```json
{
  "govtStatus": "in_progress",
  "govtNote": "Work order issued."
}
```
**Notes:** Allowed values for `govtStatus`: `acknowledged` | `in_progress` | `resolved` | `rejected`. The target post must lie inside the requester's assigned jurisdiction — otherwise **403** `Post is outside your assigned jurisdiction` (admins may update any post; a non-existent post returns 404). Rate-limited: **60 status changes per minute per user** (§6).

**Sample Success Response:** (the full updated post)  
```json
{
  "id": "2d1061e3-01fb-4ba2-8ba7-b99c585ac934",
  "govtStatus": "in_progress",
  "govtNote": "Work order issued.",
  "govtStatusUpdatedAt": "2025-12-08T11:10:00Z"
}
```
**Authorization:** Govt  

---

### 7.17 Support Ticket System  

#### 7.17.1 Create Ticket  
**Endpoint:** `/support/tickets`  
**Method:** `POST`  
**Description:** Create a new support ticket.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Request Body:**  
```json
{
  "subject": "Issue with KYC",
  "category": "kyc",
  "message": "My KYC is stuck."
}
```
**Notes:** `subject` 5–200 chars, `message` 2–5000 chars, `category` ≤ 40 chars (bounded free text — deliberately not an enum, see §6); violations return **400**. Rate-limited: **60 requests per minute per IP** on `/support/*` (§6).

**Sample Success Response:** (the full created ticket, including its messages array)  
```json
{
  "id": "b3c404d2-936d-41aa-af9f-904a26245737",
  "userId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
  "subject": "Issue with KYC",
  "category": "kyc",
  "status": "open",
  "priority": "normal",
  "createdAt": "2025-12-08T11:15:00Z",
  "messages": [
    {
      "id": "msg_1",
      "senderId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
      "text": "My KYC is stuck.",
      "internal": false,
      "sentAt": "2025-12-08T11:15:00Z"
    }
  ]
}
```
**Notes:** `subject` must be at least 5 characters.  
**Authorization:** User  

#### 7.17.2 My Tickets  
**Endpoint:** `/support/tickets`  
**Method:** `GET`  
**Description:** Retrieve tickets created by the authenticated user.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:** `limit` (default **20**, max 100), `offset` (default 0) — malformed/out-of-range → **400** (§6).

**Sample Success Response:** (a raw array of ticket records, each with its `messages` array)  
```json
[
  {
    "id": "b3c404d2-936d-41aa-af9f-904a26245737",
    "userId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
    "subject": "Issue with KYC",
    "category": "kyc",
    "status": "open",
    "priority": "normal",
    "createdAt": "2025-12-08T11:15:00Z",
    "updatedAt": "2025-12-08T11:15:00Z",
    "messages": []
  }
]
```
**Notes:** Returns the caller's tickets, newest first, paginated with `limit`/`offset` (default **20**, max 100; §6). Messages marked `internal: true` (staff-only notes) are **never** included for ordinary users — only `support` / `moderator` / `admin` see them (same rule as §7.17.3).

**Authorization:** User  

#### 7.17.3 View Ticket  
**Endpoint:** `/support/tickets/{ticketId}`  
**Method:** `GET`  
**Description:** Retrieve details and messages of a specific ticket.  
**Headers:** `Authorization: Bearer <token>`  
**Path Parameters:** `ticketId` (UUID)  
**Sample Success Response:** (the full ticket, including `user`, `assignedTo` and `messages` with `sender`)  
```json
{
  "id": "b3c404d2-936d-41aa-af9f-904a26245737",
  "userId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
  "subject": "Issue with KYC",
  "category": "kyc",
  "status": "open",
  "assignedToId": null,
  "createdAt": "2025-12-08T11:15:00Z",
  "user": { "id": "4e91b81e-a282-46da-a4e4-e7eeab503248", "displayName": "Another User" },
  "assignedTo": null,
  "messages": [
    {
      "id": "msg_1",
      "senderId": "4e91b81e-a282-46da-a4e4-e7eeab503248",
      "text": "My KYC is stuck.",
      "internal": false,
      "createdAt": "2025-12-08T11:15:00Z",
      "sender": { "id": "4e91b81e-a282-46da-a4e4-e7eeab503248", "displayName": "Another User", "role": "user" }
    }
  ]
}
```
**Notes:** Non-staff callers see only their own tickets (403 otherwise) and internal messages are filtered out. Staff ticket payloads intentionally omit the requester's phone number; use the ticket conversation for follow-up. Staff replies and internal notes are recorded in the privileged audit log without copying message text into the audit reason.
**Authorization:** User (own tickets) or Support  

#### 7.17.4 Reply to Ticket  
**Endpoint:** `/support/tickets/{ticketId}/messages`  
**Method:** `POST`  
**Description:** Add a message to a support ticket.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `ticketId` (UUID)  
**Request Body:**  
```json
{
  "text": "Any update please?"
}
```
**Sample Success Response:** (the created message record)  
```json
{
  "id": "msg_2",
  "ticketId": "b3c404d2-936d-41aa-af9f-904a26245737",
  "senderId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "text": "Any update please?",
  "internal": false,
  "createdAt": "2025-12-08T11:20:00Z"
}
```
**Authorization:** User (own tickets) or Support  

#### 7.17.5 Staff List Tickets  
**Endpoint:** `/support/staff/tickets`  
**Method:** `GET`  
**Description:** Retrieve all tickets (support staff view).  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:**  
- `status` (optional)  
- `unassignedOnly` (boolean)  
- `offset` (default: 0)  
- `limit` (default: 50)  

**Sample Success Response:** Same as 7.17.2 but includes all tickets.  
**Authorization:** Support  

#### 7.17.6 Assign Ticket  
**Endpoint:** `/support/tickets/{ticketId}/assign`  
**Method:** `POST`  
**Description:** Assign a ticket to a support staff member.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `ticketId` (UUID)  
**Request Body:**  
```json
{
  "assignedToId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b"
}
```
**Sample Success Response:** (the full updated ticket)  
```json
{
  "id": "b3c404d2-936d-41aa-af9f-904a26245737",
  "assignedToId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "status": "in_progress"
}
```
**Notes:** `assignedToId` is optional — when omitted, the ticket is assigned to the caller. Assigning always sets `status` to `in_progress`.  
**Authorization:** Support  

#### 7.17.7 Set Ticket Status  
**Endpoint:** `/support/tickets/{ticketId}/status`  
**Method:** `POST`  
**Description:** Update ticket status.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `ticketId` (UUID)  
**Request Body:**  
```json
{
  "status": "resolved"
}
```
**Notes:** Allowed statuses: `open` | `in_progress` | `escalated` | `resolved` | `closed`.  
**Sample Success Response:** (the full updated ticket)  
```json
{
  "id": "b3c404d2-936d-41aa-af9f-904a26245737",
  "status": "resolved"
}
```
**Authorization:** Support  

#### 7.17.8 Add Internal Note  
**Endpoint:** `/support/tickets/{ticketId}/internal-note`  
**Method:** `POST`  
**Description:** Add an internal note (visible only to support staff).  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `ticketId` (UUID)  
**Request Body:**  
```json
{
  "text": "User reported abuse, escalate if repeats."
}
```
**Sample Success Response:** (the created internal note)  
```json
{
  "id": "note_123",
  "ticketId": "b3c404d2-936d-41aa-af9f-904a26245737",
  "senderId": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "text": "User reported abuse, escalate if repeats.",
  "internal": true,
  "createdAt": "2025-12-08T11:25:00Z"
}
```
**Authorization:** Support  

---

### 7.18 Admin Panel  

#### 7.18.1 List Users  
**Endpoint:** `/admin/users`  
**Method:** `GET`  
**Description:** Retrieve all users with pagination and filtering.  
**Headers:** `Authorization: Bearer <token>`  
**Query Parameters:**  
- `role` (optional)  
- `status` (optional: `active`, `disabled`, `banned`, `suspended`, `deleted`)  
- `q` (optional: search phone / username / display name)  
- `offset` (default: 0)  
- `limit` (default: 50)  

**Sample Success Response:** (a raw array of user records — no envelope)  
```json
[
  {
    "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
    "phone": "9999999999",
    "username": "shakti_01",
    "displayName": "Shakti",
    "role": "user",
    "status": "active",
    "createdAt": "2025-12-01T12:00:00Z"
  }
]
```
**Notes:** Pagination uses `offset` (default 0) and `limit` (default 50, max 100 — malformed or out-of-range values return **400**, §6); `q` searches phone, username and display name.  
**Authorization:** Admin  

#### 7.18.2 Set User Role  
**Endpoint:** `/admin/users/{userId}/role`  
**Method:** `POST`  
**Description:** Set the user's single role.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `userId` (UUID)  
**Request Body:**  
```json
{
  "role": "moderator"
}
```
**Notes:** Allowed roles: `user` | `support` | `moderator` | `govt` | `admin` (lowercase).  
**Sample Success Response:** (the full updated user record)  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "phone": "9999999999",
  "role": "moderator",
  "status": "active"
}
```
**Authorization:** Admin  

#### 7.18.3 Set User Status  
**Endpoint:** `/admin/users/{userId}/status`  
**Method:** `POST`  
**Description:** Update user account status (active, disabled, banned).  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `userId` (UUID)  
**Request Body:**  
```json
{
  "status": "banned"
}
```
**Notes:** Allowed statuses: `active` | `banned` | `suspended` | `disabled` | `deleted`. A `suspended` user is explicitly blocked by the normal authentication middleware (403 `Account suspended`) and cannot obtain a token via login.  
**Sample Success Response:** (the full updated user record)  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "phone": "9999999999",
  "role": "user",
  "status": "banned"
}
```
**Authorization:** Admin  

#### 7.18.4 Set Govt Jurisdiction  
**Endpoint:** `/admin/users/{userId}/jurisdiction`  
**Method:** `POST`  
**Description:** Assign (or clear) the server-side jurisdiction of a `govt` user. This is the authoritative scope used by `/govt/*` (§7.16) — govt users can never self-assign.  
**Headers:** `Authorization: Bearer <token>`, `Content-Type: application/json`  
**Path Parameters:** `userId` (UUID — must have `role: "govt"`)  
**Request Body:**  
```json
{
  "govtState": "Odisha",
  "govtDistrict": "Bhubaneswar"
}
```
- `govtState` — required as a key; a non-empty string assigns, `null` / `""` clears.  
- `govtDistrict` — optional; requires `govtState` to be set.  

**Normalization:** assigned values are stored trimmed with internal whitespace collapsed (e.g. `"  odisha  "` → `"odisha"`); later `/govt/*` comparisons are case- and whitespace-insensitive on both sides, so assignment and query/post values agree regardless of casing (see §7.16.1).  

**Errors:** `400` (missing `govtState` key, district without state, target not a govt user, value > 100 chars), `404` (unknown user), `403` (non-admin caller).  
**Sample Success Response:**  
```json
{
  "id": "a0c27eec-8b4f-42ed-9369-22f21b99bc2b",
  "role": "govt",
  "govtState": "Odisha",
  "govtDistrict": "Bhubaneswar"
}
```
**Authorization:** Admin  

---

### 7.19 Device Push Tokens

#### 7.19.1 Register Device

**Endpoint:** `/devices/register`

**Method:** `POST`

**Description:** Register (or update) a device for the authenticated user. The `deviceId` is a client-chosen free-form id (1–128 chars).

**Request Body:**
```json
{
  "deviceId": "android-01",
  "clientId": "android:abcdef",
  "deviceLabel": "My phone",
  "capabilities": { "mqtt": true, "ws": true, "canKeepWs": true }
}
```

**Notes:** Ownership is enforced by the write itself. A device id owned by another account returns **403** and is never overwritten; an unknown id is created; re-registering your own id is idempotent. Raw FCM tokens are never returned in device responses.

#### 7.19.2 Unregister Device

**Endpoint:** `/devices/unregister`

**Method:** `POST`

**Request Body:** `{ "deviceId": "android-01" }`

Marks the caller's device disconnected and clears any registered FCM token. Attempts to unregister another user's device are harmless no-ops.

#### 7.19.3 Register FCM Push Token

**Endpoint:** `/devices/push-token`

**Method:** `POST`

**Request Body:**
```json
{ "deviceId": "android-01", "pushToken": "<FCM registration token>", "platform": "android" }
```

The device must already be registered to the authenticated user. `platform` is `android`, `ios`, or `web`. A token already assigned to another device returns **409**. The raw token is stored on the owner-scoped device row and is never returned by device-registration responses.

#### 7.19.4 Unregister FCM Push Token

**Endpoint:** `/devices/push-token/unregister`

**Method:** `POST`

**Request Body:** `{ "deviceId": "android-01" }`

Clears the FCM token for the caller's own device without disconnecting the WebSocket device registration.

**Authorization:** User

### 7.20 WhatsApp Admin (internal)  

- `GET /whatsapp/admin/status` — connection status  
- `POST /whatsapp/admin/reset` — reset the WhatsApp session  
- `GET /whatsapp/admin/qr` — fetch the QR code for pairing  

**Authorization:** Admin (all three)  

---

### 7.21 WebSocket Server  

A separate WebSocket server (`ws-server.js`, default port `4001`) delivers real-time notifications. **Authentication uses short-lived, single-use tickets — JWT query-string authentication (`?token=`) is rejected and there is deliberately no fallback** (close code `4001` / `ticket_required`; see §3.4 for the full protocol):

1. Fetch a ticket: `POST /users/ws-ticket` with `Authorization: Bearer <JWT>` → `{ "ticket": "<32-char base64url>", "expiresIn": 30 }`.
2. Connect with the ticket:  

```text
ws://host:4001?ticket=<ticket>
```

Tickets expire after **30 seconds**, are **single-use** (redeemed atomically in Redis) and a **fresh ticket is required for every connection**. Connecting with `?token=<JWT>` or with no ticket is refused with close code `4001` — JWTs never appear in URLs, logs or proxies.

After a successful handshake the server checks the account status from the database, then forwards any Redis message published on channel `user:<userId>` to that user's open sockets. Clients may send `{ "type": "ping" }` and will receive `{ "type": "pong" }`.  

### 7.22 Offline Delta Sync

**Endpoint:** `GET /sync?cursor=<opaque-cursor>&limit=50`
**Authorization:** Authenticated user. `limit` is capped at 100.

The response returns independently paginated changes for `posts`, `comments`, `notifications`, and the caller's `profile`, plus a versioned opaque cursor. Each resource has its own timestamp/ID checkpoint so high-volume notifications cannot starve post or comment changes. The first request starts with a 30-day lookback; clients should perform a normal feed/profile bootstrap as needed, then persist the returned cursor.

Clients must upsert returned records by ID. Removed posts and comments arrive as tombstones (`deleted: true`) so offline caches can remove them. The server is authoritative: this endpoint is pull-only and does not accept queued offline writes. Clients should submit mutations online and resolve conflicts using the latest server response. A malformed or unsupported cursor returns `400`.

### 7.23 Voice-first Reporting and Human Transcript Confirmation

Audio is uploaded only as a **private** file (`POST /storage/upload?visibility=private`). Supported audio types are verified by magic bytes. The caller then submits `POST /voice/transcriptions` with `{ uploadId, language: "od"|"hi"|"en", consent: true }`. When `OPENAI_API_KEY` is configured, the backend uses the current `gpt-transcribe` file transcription model. The machine transcript is stored as `needs_confirmation`; the reporter can edit and confirm it with `POST /voice/transcriptions/:id/confirm`. A confirmed voice submission may be attached to exactly one issue through `POST /posts` using `voiceSubmissionId`. The audio remains private and the public post serializer never exposes its voice-submission reference.

The provider does not supply a calibrated confidence score in this workflow, so the API does not invent one. Human confirmation is mandatory. Hindi and English language hints are sent to the provider; Odia is left to provider language detection because its exact accepted language-code hint is not confirmed in the current API language-code list. Without `OPENAI_API_KEY`, voice transcription is safely disabled and returns `503`. Audio retention is currently manual; do not enable production voice uploads until the organisation approves an audio-retention period and the associated privacy notice.

Configuration: `OPENAI_API_KEY`, `VOICE_TRANSCRIPTION_MODEL` (default `gpt-transcribe`), and `VOICE_TRANSCRIPTION_TIMEOUT_MS` (default 45000). Provider documentation: https://developers.openai.com/api/docs/guides/speech-to-text

### 7.24 Durable Notification Delivery Outbox

Notification rows and their outbox jobs are created in one PostgreSQL transaction. API workers claim jobs with `FOR UPDATE SKIP LOCKED`, publish Redis/WebSocket and configured FCM/MQTT fallbacks, and retry transient failures with bounded exponential backoff. Jobs stop after `NOTIFICATION_OUTBOX_MAX_ATTEMPTS` (default 8) and move to a dead-letter state for administrator review. Delivery is **at-least-once**, so clients must deduplicate notification events by notification ID.

- `GET /admin/notification-outbox/dead?limit=50&offset=0` — inspect dead-letter metadata (no payloads or device tokens).
- `POST /admin/notification-outbox/:id/retry` — explicitly requeue a dead job; the action is written to the privileged audit log.

Worker tuning: `NOTIFICATION_OUTBOX_BATCH_SIZE` (default 20), `NOTIFICATION_OUTBOX_POLL_MS` (default 1000), and `NOTIFICATION_OUTBOX_MAX_ATTEMPTS` (default 8), and `NOTIFICATION_OUTBOX_DELIVERY_TIMEOUT_MS` (default 15000). The worker runs in each API process; PostgreSQL row locking prevents two replicas from owning the same job concurrently.

---

## 8. Key Workflow Explanations  

### 8.1 OTP-Based Authentication Flow  
1. User provides phone number via `/auth/request-otp`.  
2. System sends SMS OTP (simulated in development).  
3. User submits OTP via `/auth/verify-otp`.  
4. System returns JWT token for authenticated requests.  

### Native Push Delivery (FCM)

When no WebSocket is connected, the notification service attempts FCM HTTP v1 delivery to the user's registered device tokens. If FCM is not configured, no native token exists, or FCM delivery fails, the existing MQTT fallback remains available. Configure `FCM_SERVICE_ACCOUNT_JSON` with a minified service-account JSON value; it is optional and must never be committed. The backend removes tokens that FCM reports as unregistered. The Flutter client must separately integrate Firebase Messaging and register its current token with `POST /devices/push-token`.

### 8.2 Account Disable & Re-enable  
- User can disable account via `/users/me/disable`.  
- To re-enable, user must request OTP via `/auth/enable-request-otp` and verify via `/auth/enable-verify`.  
- Disabled accounts cannot log in or perform actions.  

### 8.3 Anonymous Posting Logic  
- User profile has `defaultAnonymous` setting.  
- When creating a post, the `isAnonymous` field overrides the default.  
- Anonymous posts hide user identity in public feeds (`user` and `userId` are `null`) but are visible to moderators and government roles.  

### 8.4 Geo-Tagged Post Requirements  
All posts require:  
- `lat`, `lng` (coordinates)  
- `state`, `district`, `pincode` (location metadata)  
- Used for filtering, government jurisdiction mapping, and heatmaps.  

### 8.5 E2EE Messaging Flow (High-Level)  
1. Users upload public keys via `/users/keys`.  
2. To start chat, retrieve recipient's keys via `/users/keys/{userId}` (403 if the recipient's profile is `private` and you are neither the owner nor staff — §7.13.3).  
3. Encrypt message locally using recipient's public key.  
4. Send encrypted ciphertext via `/chat/conversations/{id}/messages`.  
5. Recipient decrypts locally using private key.  
- Server never sees plaintext messages.  

### 8.6 Moderation & Escalation Flow  
1. Users report content via `/moderation/report`.  
2. Moderators review pending reports via `/moderation/reports`.  
3. Moderator resolves with an action valid for the target type (`approve_post` / `remove_post` for posts, `remove_comment` for comments, `ban_user` for users) via `/moderation/reports/{id}/resolve` — applied atomically; a second resolve of the same report returns **409**.  
4. Repeated violations may escalate to admin review.  

### 8.7 Government Issue Resolution Workflow  
1. Govt officials view posts in their assigned jurisdiction via `/govt/posts`; administrators can manage across jurisdictions.
2. Record evidence-backed delivery with `POST /govt/posts/{id}/events` using `eventType=delivery_recorded`, an owned private upload, authority name, delivery channel and reference.
3. Record `acknowledged`, then `assigned`, then `action_reported` events in order. The API serializes event writes on the parent issue and refuses missing or duplicate prerequisites.
4. Record `resolution_reported` only after an action is recorded, attaching an owned private evidence upload. A moderator/admin who did not report the resolution can retrieve that private evidence through `GET /govt/posts/{id}/events/{eventId}/evidence` and independently verify it through `POST /govt/posts/{id}/events/verify-resolution`.
5. The public summary status follows a one-way state machine: `none → acknowledged → in_progress → pending_verification → resolved`. Rejection is permitted from non-terminal states only and requires a reason. Resolved and rejected cases cannot be reopened through the status endpoint.
6. The status summary endpoint (`POST /govt/posts/{id}/status`) cannot bypass event evidence: acknowledgement requires an acknowledgement event, in-progress requires assignment and action events, pending_verification requires a resolution report, and resolved requires independent verification. The verification transaction updates the summary status and writes the privileged audit record atomically.
7. A case with evidence-backed delivery but no acknowledgement may record `no_response_recorded` only after seven full days. Acknowledgement and no-response are mutually exclusive.
8. Every case event is append-only. Status transitions are concurrency-safe and audited. After commit, the reporter and voters are notified; notification delivery failure never rolls back the case transition.

### 8.8 Support Ticket Escalation Workflow  
1. User creates ticket via `/support/tickets`.  
2. Support staff assigns ticket via `/support/tickets/{id}/assign`.  
3. Internal notes added via `/support/tickets/{id}/internal-note` for tracking.  
4. Status updated (`open` → `pending` → `resolved` → `closed`).  
5. Complex issues escalated to admin via internal notes.  

### 8.9 Admin Role Management  
- Admins can view all users via `/admin/users`.  
- Add/remove roles via `/admin/users/{id}/role`.  
- Modify user status (`active`, `disabled`, `banned`) via `/admin/users/{id}/status`.  
- Role changes are logged and require admin privileges.
- Privileged role, account-status and government-jurisdiction changes, organisation verification, KYC appeal decisions, support-ticket assignment/status changes, government status changes and moderation decisions create structured audit records in the same transaction as the mutation.
- Each audit record captures the actor, actor role, source module, request correlation ID, target, action, reason and safe before/after snapshots. Raw identity-document hashes and government note contents are not copied into audit snapshots.
- Admin-only audit search: `GET /admin/audit-log?sourceModule=admin&targetType=user&targetId=<uuid>&actorId=<uuid>&limit=50&offset=0`. Filters are optional; the response includes paginated `items` and `pagination.total`.

---

## 9. Production Deployment & Operations  

### 9.1 Building the Docker Image  

```bash
docker build -t fixmyindia-backend:latest .
```

- **Multi-stage build:** the `deps` stage runs `npm ci --omit=dev` straight from `package-lock.json`, the `prisma` stage runs `prisma generate` **at build time** (no database needed — the generated client is copied into the final image), and the `runner` stage contains only production dependencies plus `src/`, `ws-server.js`, `prisma/` and `prisma.config.ts`.
- The final image runs as a **non-root** `app` user, declares `NODE_ENV=production`, exposes `4000` (API) and `4001` (WebSocket), and ships a `HEALTHCHECK` that probes **the API's liveness endpoint**, `GET /healthz` on `$PORT` (default `4000`), by default — a 404/500 or a refused connection fails the probe, it is never treated as healthy.
- That default matches the image's `CMD ["node","src/server.js"]`. The **WebSocket entrypoint has no `/healthz`** (it answers 404 on every path except `GET /metrics`), so a container running `node ws-server.js` selects its own probe with `HEALTHCHECK_PATH` / `HEALTHCHECK_PORT`. `docker-compose.yml` goes further and declares an explicit, **service-specific `healthcheck:` for `api`, `ws`, `postgres`, `redis` and `mosquitto`**, which overrides the image default entirely (§9.5).
- `.dockerignore` keeps `.env`, secrets, `uploads/`, `node_modules/`, tests and git metadata out of the build context; CI additionally asserts that no `/app/.env` exists inside the built image.
- CI builds this image on every push and runs the production config smoke tests described in §9.5 — a change that breaks production boot fails the pipeline before it can reach a server.

### 9.2 Deploying the Production Stack (`docker-compose.yml`)  

```bash
# 1. Configure — copy the template and fill in EVERY required value.
cp .env.example .env
#    Generate secrets: openssl rand -hex 32 (JWT_SECRET, KYC_DOC_HMAC_KEY)
#    URL-safe infra passwords: openssl rand -base64 24 | tr '+/' '-_'
#    Production CORS: CORS_ORIGINS=https://app.yourdomain.example

# 2. Create the MQTT password file once (git-ignored, never committed):
docker run --rm -v "$PWD/deploy/mosquitto:/mosquitto/config" eclipse-mosquitto:2 \
  mosquitto_passwd -b /mosquitto/config/passwd app '<same value as MQTT_PASSWORD>'

# 3. Apply database migrations (see §9.4):
docker compose run --rm api npx prisma migrate deploy

# 4. Build and start:
docker compose up -d --build

# 5. Verify:
docker compose ps                 # all services healthy / running
curl -fsS http://localhost:4000/readyz   # {"status":"ready",...}
docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q api)"   # healthy
docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q ws)"     # healthy
```

**Stack:** `postgres` (16-alpine, `pgdata` volume), `redis` (7-alpine, `redisdata`, `requirepass` + AOF), `mosquitto` (password file, anonymous access refused), `api` (HTTP API), `ws` (WebSocket server, same image, `node ws-server.js`). `api` and `ws` wait for healthy Postgres/Redis before starting.

**Health checks are service-specific** (they override the image's default `HEALTHCHECK`):

| Service | Probe | Why |
|---------|-------|-----|
| `api` | `GET http://127.0.0.1:$PORT/healthz` | The API's real liveness endpoint; never touches a dependency |
| `ws` | `GET http://127.0.0.1:$WS_PORT/metrics` | ws-server has **no** `/healthz` (404) — probing it would report a healthy node as unhealthy forever. `/metrics` is served by the WS process's own HTTP server, so it is a genuine process-health signal and adds **no** new public endpoint |
| `postgres` | `pg_isready` | readiness of the server itself |
| `redis` | `redis-cli … ping` | authenticated round trip |
| `mosquitto` | authenticated `mosquitto_pub` (QoS 1) through the local listener | fails when the broker is down **or** rejects credentials |

`mosquitto` is intentionally **not** a startup condition for `api`/`ws` (`depends_on: service_started`, never `service_healthy`): MQTT is an optional push fallback, so a broker outage must not block startup or take the API out of rotation — `/readyz` reports it as `checks.mqtt: "degraded"` instead (§9.5). There is no dependency cycle: `postgres`/`redis`/`mosquitto` depend on nothing.

**What is deliberately NOT exposed:** Postgres, Redis and MQTT publish **no host ports** — they are reachable only on the compose network. Only `${PORT:-4000}` (API) and `${WS_PORT:-4001}` (WebSocket) are published. Every secret is required via `${VAR:?}`: compose refuses to render with a missing value (CI verifies both the refusal and a clean render), and the application itself `FATAL`s at boot on missing/weak secrets — there is no path that starts with defaults.

**`OTP_STORE` is not set by compose on purpose:** production defaults to the Redis backend (§2.2), which is what the stack requires. Never set `OTP_STORE=memory` here — the API refuses to boot.

**Development stack:** `docker-compose.dev.yml` (convenient defaults, dev-only ports/credentials — never use it for production).

### 9.3 Persistent Data & Uploads  

| Volume | Mount | Contents | Why persistent |
|--------|-------|----------|----------------|
| `pgdata` | `postgres:/var/lib/postgresql/data` | Database | All application data |
| `redisdata` | `redis:/data` | Redis AOF | Notification stream/resume state |
| `uploads` | `api:/app/uploads` | Uploaded files — split into `public/` and `private/` (avatars, post images, chat media; **KYC documents are never written to disk** — they stay in memory, §7.3.x) | Files must survive container replacement — the container filesystem is ephemeral |
| `wa-auth` | `api:/app/wa-auth` | WhatsApp session state | Session must survive restarts |
| `mosquitto-data` | `mosquitto:/mosquitto/data` | Broker persistence | Retained messages |

- Uploaded files are served **read-only under access control** from `GET /files/<name>` — there is no static directory and no directory listing (§7.14.2, §9.11). The `uploads` volume is owned by the non-root `app` user (set up in the Dockerfile); at boot the app enforces `public/` = `0755` (files `0644`) and `private/` = `0700` (files `0600`), so restricted files are not readable by other local users even if the HTTP layer were bypassed.
- **Never** bind-mount a host directory that is world-readable for uploads, and never commit `uploads/` to git (it is `.dockerignore`ed and `.gitignore`d).
- Deleting and recreating the `api` container loses nothing (verified: file bytes **and** permissions survive recreation — §9.11); deleting the **volumes** (`docker compose down -v`) destroys data — that is only ever intentional with a backup in hand (§9.8).

### 9.4 Database Migration Procedure  

Migrations live in `prisma/migrations/` and are applied with **`migrate deploy`** (never `migrate dev` against production — that tool is for development and can reset data).

```bash
# Before every release — see which migrations are pending:
docker compose run --rm api npx prisma migrate status

# Apply pending migrations:
docker compose run --rm api npx prisma migrate deploy

# Or from a workstation against an explicit database:
DATABASE_URL='postgresql://…' npx prisma migrate deploy
```

**Release order:** back up (§9.8) → `migrate deploy` → deploy the new image. Migrations in this repository are additive-first (new columns/tables with defaults), so the previous image keeps working during the rollout; avoid destructive migrations until the old version is fully retired.

**CI enforcement:** every pipeline run runs `prisma generate`, `prisma validate`, `migrate deploy` and `migrate status` against an isolated test database — a schema change without its migration file, or an invalid schema, fails the build.

### 9.5 Health Checks & Monitoring  

| Endpoint | Semantics | Used by |
|----------|-----------|---------|
| `GET /healthz` | **Liveness** — process is up and serving (`{status:'ok', uptime, nodeId}`). No dependencies. | Docker `HEALTHCHECK`, restart decisions |
| `GET /readyz` | **Readiness** — runs `SELECT 1` against Postgres **and** a bounded Redis ping, and reports the MQTT push-fallback state as `checks.mqtt` (`ok` / `degraded`). Returns **200** only when **database** and **redis** are `ok`, else **503** with per-check detail (`{"database":"ok","redis":"error"}`). MQTT is a *fallback*, so a dead broker is reported as `degraded` and deliberately does **not** gate readiness — a degraded notification path must not become a full outage. | Load balancer / orchestrator traffic gating |
| `GET /metrics` | Prometheus metrics. Served by **both** processes: the API on its own port, and the WebSocket node on its WS port (it owns a small HTTP server that also accepts the WebSocket upgrade; every other path on that port answers **404**). | Scraping |

Metrics relevant to Phase 2 M3 (all label values are bounded at the call site, so no label can grow an unbounded number of series):

| Series | Labels | Meaning |
|--------|--------|---------|
| `auth_otp_total` | `kind` (`login`,`enable`), `result` (`issued`,`throttled`,`store_unavailable`,`sent`,`fallback`,`failed`) | OTP issue + delivery outcomes; `failed` is the honest-delivery signal |
| `auth_login_total` | `result` (`success`,`invalid`,`expired`,`locked`,`blocked`,`store_unavailable`,`error`) | `POST /auth/verify-otp` outcomes |
| `rate_limit_decisions_total` | `limiter` (the 17 documented names), `verdict` (`allowed`,`throttled`,`fail_closed`) | One sample per decision; `fail_closed` is a subset of `throttled` and is the Redis-outage alarm |
| `file_access_total` | `result` (`allowed`,`denied`,`error`) | Exactly one sample per `GET /files/<name>` request |
| `ws_handshake_total` | `outcome` (`accepted`,`refused`,`aborted`), `code` (close code or `none`) | Handshake verdicts, scraped from the WS port |
| `notify_failures_total` | `stage` (`create`,`publish`,`registry`,`mqtt`) | Fan-out failures, pre-registered at `0` |
| `redis_up` | `client` (`main`,`sub`,`fail-fast`) | `1` while that client's socket is ready |
| `mqtt_up` | — | `1` while the push-fallback broker is connected |

Import `docs/dashboards/phase2-observability.json` into Grafana (one panel per series family) and point it at both scrape targets.

- **`http_requests_total` / `http_request_duration_seconds` are labelled by the registered route template** — `path="/auth/request-otp"`, `path="/auth/:id"` — never by the URL the client sent. Anything the router did not match (404s, unknown paths, query strings, traversal attempts) collapses into the single `path="unmatched"` series, and `method` / `status` are bounded to known values (`other` otherwise). Endpoint-level observability is preserved; attacker-controlled input can no longer create time series.
- The exposition itself is validated by `test/metrics.exposition.unit.test.js`: `# HELP` and `# TYPE` exactly once per metric family, all samples after their metadata, and label values/help text escaped per the Prometheus text format (no parser dependency is required — the repository has none, and none was added).
- Compose declares a **service-specific healthcheck for every service**: `api` → `GET /healthz`, `ws` → `GET /metrics` on its own port (ws-server has no `/healthz` and must never be judged healthy from a 404), `postgres` → `pg_isready`, `redis` → `redis-cli ping`, `mosquitto` → an authenticated QoS-1 publish through the local listener. `api`/`ws` start only after Postgres and Redis are healthy; `mosquitto` deliberately uses `service_started` so a broker outage never blocks them (§9.2).
- Wire your LB to remove an instance whose `/readyz` is 503 — in this design a 503 usually means **Redis is down**, and fail-closed behaviour (§9.9) makes the instance deny sensitive traffic until it recovers.
- The WebSocket server logs `listening on ws://…` at boot; its connection/ticket refusals are logged as structured warnings **without** ever printing ticket or token values.
- WebSocket shutdown is bounded: `close(1001)` → 2 s drain → `terminate()` stragglers → close the HTTP surface → Redis → Prisma → exit `0`, with an unref'd **10 s backstop** that exits `1`. Exit code `1` therefore means "the drain did not complete", never a normal shutdown.

### 9.6 MQTT Broker Security  

- `deploy/mosquitto.conf` runs with `allow_anonymous false` and `password_file /mosquitto/config/passwd` — anonymous publish/subscribe is refused.
- The broker publishes **no host port**; clients reach it only as `mosquitto:1883` on the compose network (`MQTT_URL` is set accordingly for `api`/`ws`).
- Create the credential file once (never commit it — `deploy/mosquitto/passwd` is git-ignored):
  ```bash
  docker run --rm -v "$PWD/deploy/mosquitto:/mosquitto/config" eclipse-mosquitto:2 \
    mosquitto_passwd -b /mosquitto/config/passwd app '<MQTT_PASSWORD from .env>'
  ```
- The application authenticates with `MQTT_USERNAME` / `MQTT_PASSWORD`; URL-embedded credentials are never logged (the logger redacts URLs). Set `MQTT_REJECT_UNAUTHORIZED=true` (default) so TLS certificates are verified when `MQTT_URL` is `mqtts://`.
- MQTT is a **push fallback** only — the broker being down never crashes the API (connection errors are logged, not fatal), and real-time delivery primarily flows through WebSockets.

### 9.7 PostgreSQL & Redis Configuration  

**PostgreSQL**
- No host port is published; `api`/`ws` connect over the compose network as `postgresql://$POSTGRES_USER:$POSTGRES_PASSWORD@postgres:5432/$POSTGRES_DB`.
- Credentials come only from `.env` (`POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB`) — keep `POSTGRES_PASSWORD` URL-safe (no `@ : /` or spaces) and store it in your secret manager.
- Data lives in the `pgdata` volume; `pg_isready` healthcheck gates application start.

**Redis**
- Always password-protected: started as `redis-server --appendonly yes --requirepass $REDIS_PASSWORD`; the app receives the password through `REDIS_URL=redis://:$REDIS_PASSWORD@redis:6379`.
- No host port is published; even an accidentally exposed port would still require the password.
- AOF persistence (`appendonly yes`, `redisdata` volume) keeps the notification stream across restarts.
- Redis is **load-bearing for security controls**: OTP storage, all rate limiters, WebSocket tickets, per-IP handshake counters, and WS fan-out. Treat a Redis outage as a security-relevant incident, not a cosmetic one (§9.9).

### 9.8 Backups & Restore  

**Database (nightly, on the host or a cron container):**
```bash
# Dump (custom format — compressed, restorable):
docker compose exec -T postgres pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB" \
  > "backup_pg_$(date +%F_%H%M).dump"

# Restore into a fresh database (maintenance window):
docker compose exec -T postgres pg_restore --clean --if-exists \
  -U "$POSTGRES_USER" -d "$POSTGRES_DB" < backup_pg_2026-01-01_0200.dump
```

**Uploads & WhatsApp session (same schedule):**
```bash
docker compose exec -T api tar czf - -C /app/uploads . \
  > "backup_uploads_$(date +%F_%H%M).tar.gz"
# restore: extract into the volume, e.g.
# docker compose exec -T api tar xzf - -C /app/uploads < backup_uploads_….tar.gz
```

**Uploads ⇄ database consistency:** a file is only served when the `Upload` row in the database authorizes it (§9.11), so the uploads tarball and the database dump must be restored **as a pair** from the same point in time — restoring files without their rows fails safe (those files 404 until re-classified with `scripts/backfill-uploads.js`), and rows without files also 404. When restoring the tarball, keep the original permissions (`tar` preserves them): `private/` must stay `0700` and its files `0600`; if they were lost, re-apply with `chmod -R go-rwx uploads/private && find uploads/private -type f -exec chmod 600 {} +`.

**Secrets:** back up `JWT_SECRET`, `KYC_DOC_HMAC_KEY` (+ `_PREVIOUS` during rotation) and `OTP_HMAC_KEY` in your **secret manager**, separately from data backups:
- Losing `KYC_DOC_HMAC_KEY` breaks duplicate-document matching for every row hashed with it (§2.3).
- Rotating `JWT_SECRET` invalidates all sessions (plan a maintenance window).
- Losing `.env` means compose will refuse to start (by design, §9.2) until values are restored.

**Verify restores** into a scratch database regularly (`prisma migrate status` against the restored copy) — an untested backup is not a backup.

### 9.9 Fail-Closed Behaviour When Redis Is Down  

Production never silently degrades to weaker, per-process security state. What you will observe:

| Symptom | Cause | Behaviour |
|---------|-------|-----------|
| `POST /auth/*-otp` → **503** | OTP store unreachable/stalled (bounded ~1.5 s) | No code issued; no fallback to process memory |
| Any rate-limited route → **429** | Rate-limit store unreachable | Counter reported over budget (deny, don't throw) |
| `POST /users/ws-ticket` → **503** | Ticket cannot be stored (bounded 1 s) | No unverifiable ticket issued |
| WebSocket handshake refused | Ticket verification unavailable / per-IP counter unavailable | Connection closed — never trusted unverified |
| `/readyz` → **503** (`"redis":"error"`) | Redis ping failed | LB should pull the instance |

When Redis recovers, everything resumes automatically (clients reconnect; there is no manual reset). **Deliberate trade-off:** during an outage logins that need a new OTP fail with 503 rather than becoming inconsistent across replicas — availability yields to correctness.

### 9.10 Troubleshooting  

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| Container exits immediately; log shows `[config] FATAL: …` | Missing/weak production secret (e.g. `KYC_DOC_HMAC_KEY`, `CORS_ORIGINS`), `OTP_STORE=memory`, or a localhost/`*` origin | The message names the variable — set it per §2.2 and restart |
| `docker compose` errors `… is required` | A `${VAR:?}` value missing from `.env` | Fill `.env` from `.env.example`; compose refuses to start without it (by design) |
| `/auth/request-otp` → **429** with `Retry-After` | Same phone number requested again within 30 s (per-number throttle) | Wait the indicated seconds; the previous code still works |
| `/auth/*-otp` → **503** | Redis down/unreachable, or OTP store stalled | `docker compose ps redis`, `docker compose logs redis`; check `REDIS_URL`/`REDIS_PASSWORD` |
| Unexpected **429** on rate-limited routes | (a) Real limit reached — see §6 limits; (b) Redis down → fail-closed deny | Check `/readyz` — `"redis":"error"` means (b) |
| `/readyz` → 503 with `"database":"error"` | Postgres down or wrong credentials | `docker compose ps postgres`, `docker compose logs postgres`, verify `POSTGRES_*` in `.env` |
| WS closes with `4001` `ticket_required` / `no_ticket` | Client connected with `?token=` or no ticket (JWT query auth was removed) | Fetch `POST /users/ws-ticket` and connect with `?ticket=…` (§3.4) |
| WS handshake **403** | Browser Origin not in `CORS_ORIGINS` | Add the exact origin (scheme + host, no path) to `CORS_ORIGINS` for **both** `api` and `ws` |
| WS `4001` despite a valid ticket | Ticket expired (30 s), already used, or account status changed | Fetch a fresh ticket per connection; suspended/banned users are refused by design |
| Users logged out everywhere after deploy | `JWT_SECRET` changed | Restore the previous secret, or accept the global logout as intended rotation |
| Duplicate KYC document no longer detected | `KYC_DOC_HMAC_KEY` changed or lost | Restore the key (or set `KYC_DOC_HMAC_KEY_PREVIOUS` during planned rotation, §2.3) |
| `prisma migrate status` reports pending migrations | Migration files not applied to this database | `docker compose run --rm api npx prisma migrate deploy` (§9.4) |
| Uploads 404 after container recreation | Files were written to the container filesystem instead of the `uploads` volume | Use the compose stack (named volume, §9.3); restore from the uploads backup |
| `npm audit` fails in CI | A new high/critical advisory landed | Review it; bump the dependency (or add an `overrides` entry as done for `effect`) — CI refuses to ship known high/critical CVEs |
| `port is already allocated` | Another process uses 4000/4001 | Set `PORT` / `WS_PORT` in `.env` |
| `docker-compose` MQTT auth errors | `deploy/mosquitto/passwd` missing or password mismatch | Recreate the password file (§9.6) with the current `MQTT_PASSWORD` |
| Integration suite prints `integration tests SKIPPED` | `TEST_DATABASE_URL` missing/unreachable (CI misconfiguration) | CI treats this as a **failure**, never a pass — fix the runner configuration |
| Legacy post image / avatar returns **404** after upgrade | The `Upload` row for that file was never created (backfill not run, or the file is an unreferenced orphan) | Run `scripts/backfill-uploads.js` (§9.12); orphans are reported and must be reviewed/re-uploaded manually |
| A former private chat attachment is now **public** | Someone uploaded it with `visibility=public`, or the backfill misclassified it | Check `Upload.visibility` in the DB; fix with `UPDATE "Upload" SET visibility='private' WHERE …` and move the file into `uploads/private/` |

---

### 9.11 File Storage & Access Control  

**Layout** (all URLs stay `/files/<name>` — no directory ever appears in a URL):

```text
uploads/
├── public/    0755, files 0644   # world-readable media: post images, avatars
├── private/   0700, files 0600   # restricted: chat attachments, undeclared uploads
└── <name>     legacy root files  # written before the split; served only after the
                                  # backfill (§9.12) classifies + moves them
```

**Classification — the `Upload` table is the single source of truth.** Every `POST /storage/upload` creates one row (`storageName`, `visibility`, `ownerId`, verified `mimeType`, `sizeBytes`); the directory a file sits in is physical separation, not the authorization decision. `visibility` is declared per upload and **defaults to `private`** — an upload whose intended visibility was never declared is never world-readable. KYC/identity documents are processed in memory and are **never written to `uploads/`**, so they can never have a `/files/` URL at all.

**Delivery policy** (`GET /files/<name>` — `src/modules/storage/fileRoutes.js`, which replaced the old `express.static(uploads/)` mount):

1. The name is validated against the generated-name charset (`[A-Za-z0-9][A-Za-z0-9._-]*`, no `..`, no separators, ≤127 chars) and the resolved realpath must stay inside `uploads/` — traversal, encoded traversal, null bytes, dot-files, symlinks escaping the root and absolute paths are refused with **400**.
2. Credentials in `Authorization` are verified **before** any file lookup: an invalid token answers **401 for every request**, so a bad token can never probe which files exist.
3. Authorization is computed from the database, never from the requester's path:
   - **public** row → served to everyone;
   - **private** row → served to the owner, or to a participant of *every* conversation that references the file, and only while no block exists between the requester and the other participants (suspended/banned/disabled/deleted accounts are refused);
   - **no row** → **404** (unclassified files are never exposed, even if the bytes exist on disk).
4. Every denial — nonexistent, unclassified, unauthorized — is the identical `404 {"error":"Not found"}`: probing reveals nothing. All errors are JSON (no HTML, no directory listing, no alternate route: `/files`, `/files/`, sub-paths and non-GET methods all end in the same 404).
5. Headers: `X-Content-Type-Options: nosniff` on every response; `Content-Type` from the MIME recorded at upload time (never from the request); images `inline`, PDFs `attachment`; **public** → `Cache-Control: public, max-age=86400`; **private** → `Cache-Control: private, no-store` + `Vary: Authorization` (restricted files are never publicly cached); every denial is `no-store`.
6. Access decisions for restricted files are logged (`name`, `userId`, decision only) — never file contents, tokens, document data or filesystem paths.

**Reference-time validation** (defense in depth — a stored reference must be valid when it is written):

- `POST /posts` → `imageUrl` must be a `/files/<name>` path whose upload exists and is **public** (the feed is world-readable) — otherwise **400**.
- `PATCH /users/me` → `avatarPath` likewise must reference a **public** upload (`null` clears) — otherwise **400**.
- `POST /chat/conversations/{id}/messages` → `mediaUrl` must reference an upload **owned by the sender** — otherwise **400** (a message can never pull someone else's file into a conversation's authorization set).

**Signed URLs are not used.** Authorization is evaluated on every request instead, so there is no permanent or transferable link for restricted files: a private URL is only ever a file *name*, and every fetch re-checks the database.

**Volume & permissions:** the compose stack mounts the named volume `uploads:/app/uploads`; the container runs as the non-root `app` user, and the app re-asserts `0755`/`0700` (and file `0644`/`0600`) at boot. Container recreation preserves both bytes and modes (verified in the Phase 1 closure smoke tests). Never bind-mount a world-readable host directory for uploads (§9.3).

**Verification checklist after a change:**

```bash
# public post image → 200 without auth, nosniff present
curl -si http://localhost:4000/files/<public-name> | head -3
# private chat attachment → 404 without auth, 200 with the participant's token
curl -si http://localhost:4000/files/<private-name> | head -3
curl -si -H "Authorization: Bearer $TOKEN" http://localhost:4000/files/<private-name> | head -3
# traversal / static bypass → 400 or 404, never bytes
curl -si --path-as-is "http://localhost:4000/files/../package.json" | head -3
```

---

### 9.12 Upgrade Procedure for Existing Installs (file-access hardening)

Existing installations predate the public/private split: every file sits in `uploads/` (root) and the database has **no** `Upload` rows. The upgrade classifies them with `scripts/backfill-uploads.js`. Backward compatibility is preserved for legitimate public media (post images, avatars) and **no previously private file is made public**.

**Procedure** (brief downtime; volumes are untouched — never use `docker compose down -v`):

```bash
# 1. Backup first (§9.8) — database AND uploads as a pair.
docker compose exec -T postgres pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB" > backup_pg.dump
docker compose exec -T api tar czf - -C /app/uploads . > backup_uploads.tar.gz

# 2. Stop the old stack (keeps volumes) and fetch the new image.
docker compose down
docker compose pull && docker compose build

# 3. Apply the schema change (adds the Upload table — additive, §9.4).
docker compose run --rm api npx prisma migrate deploy

# 4. Classify + move legacy files. The DRY RUN is the default (read-only):
#    review its report, then execute with the two safety gates. (--apply
#    alone is refused with exit 2; the environment is also checked.)
docker compose run --rm api node scripts/backfill-uploads.js
docker compose run --rm api node scripts/backfill-uploads.js --apply --confirm

# 5. Start the new stack.
docker compose up -d

# 6. Verify (§9.11 checklist): a known public post image returns 200
#    anonymously; a known chat attachment returns 404 anonymously and 200
#    for its participants; /readyz is green.
```

**What the backfill does** (idempotent — safe to re-run):

- Referenced by ≥1 chat message → `visibility='private'`; referenced only by posts/avatars → `visibility='public'`.
- `ownerId` = the single unique owner among post authors / avatar owners / message senders; ambiguous or missing → `null` (access is then granted only through conversation participation, never invented).
- Moves each referenced file from `uploads/` into `uploads/public/` or `uploads/private/` and fixes its mode (`0644` / `0600`). Restricted evidence is moved **byte-intact** — private files are never rewritten.
- **Public evidence is sanitised before it is published** (same sanitizer as new uploads, §9.11): EXIF/GPS, PNG text chunks, WebP EXIF/XMP and GIF comment/XMP extensions are stripped, and the ORIGINAL is preserved first at `uploads/private/<name>.orig<ext>` (mode `0600`) with a matching PRIVATE `Upload` row. Content is verified against the extension — a `.jpg` holding PNG bytes is never moved — and anything that cannot be published safely (PDFs, whose public publication is restricted, and malformed images) is reported for manual review and gets **no row** (fail closed: 404).
- No clobber, no guessing: the destination is checked before every rename; one failing file never stops the run; a failure is either rolled back with the restore verified by read-back, or reported CRITICAL with every retained copy listed (the preserved original is never lost); an interrupted run resumes on the next run, and a publish killed between publication and source cleanup is finished automatically when — and only when — every byte proves that history. A name found in two directories without provable history is reported as `duplicate_copies` for manual review, never auto-merged.
- Files that nothing references (**orphans**) are only **listed**: they get no row and are therefore never served (404) — access permissions are never invented from missing metadata. Review them and re-upload or classify manually if they are legitimate.
- Rows that already exist and **agree** with the classification are kept (the file is verified, its mode fixed); rows that **disagree** (`row_conflict:visibility|owner|mime|size`) are reported and left untouched.

**Until the backfill runs, legacy files are deliberately not served** (fail-safe 404 — an unclassified file has no proven visibility). This is why step 4 is part of the upgrade, not optional. **Rolling back to the previous image** restores the old `express.static` behaviour — the entire `uploads/` directory becomes world-readable again; prefer rolling forward, and remove any `Upload` rows you no longer want the new code to enforce only if you also accept that exposure.

### 9.13 Running the Processes with PM2 (bare metal, without Docker)

PM2 is the supported process manager for hosts that run the two services
directly instead of through Docker: it gives a supervised restart policy,
clustered workers, `pm2 save` / `pm2 startup` across reboots and a single log
stream. **It is deliberately not a dependency of this repository:**

- the Docker image starts `node src/server.js` / `node ws-server.js` itself
  (the container's `CMD`, with `restart: unless-stopped` providing the
  supervision) and must not carry a process manager it never uses — putting
  `pm2` in `dependencies` would install it into every production image through
  `npm ci --omit=dev`;
- PM2 belongs to the **host's** runtime, not the application's, so the
  lockfile stays free of it. `ecosystem.config.cjs` *is* copied into the image
  (harmless — it is never executed there).

**Supported version: PM2 7.x** (`7.1.4` at the time of writing). Install it
globally on the host — this is the whole installation step:

```bash
# Clean environment: Node.js 22 LTS, then
npm install -g pm2@7
pm2 --version        # 7.1.4 — any 7.x is supported
```

Full procedure from a clean machine:

```bash
# 1. Code + production dependencies (lockfile-exact)
git clone <repository-url> fixmyindia-backend && cd fixmyindia-backend
npm ci

# 2. Configuration — copy the template and fill in EVERY required value (§2),
#    then export it into the shell that starts PM2 (the app reads process.env):
cp .env.example .env && ${EDITOR:-nano} .env
set -a && . ./.env && set +a

# 3. Schema
npx prisma migrate deploy

# 4. Start BOTH services — note --env production (see below)
npm run start:pm2            # == pm2 start ecosystem.config.cjs --env production

# 5. Verify
pm2 list                     # fixmyindia-api and fixmyindia-ws: online
curl -fsS http://127.0.0.1:4000/healthz
curl -fsS http://127.0.0.1:4000/readyz     # {"status":"ready",...}
curl -fsS http://127.0.0.1:4001/metrics | head -5   # ws node serves /metrics

# 6. Survive reboots
pm2 save
sudo pm2 startup             # run the systemd unit it prints, once

# 7. Day-2 operations
pm2 logs                     # both services
pm2 reload fixmyindia-api    # zero-downtime restart (kill_timeout/listen_timeout)
npm run stop:pm2             # pm2 stop ecosystem.config.cjs
```

**`--env production` is not optional.** `ecosystem.config.cjs` defines two
environments per app — `env` (`NODE_ENV=development`) and `env_production`
(`NODE_ENV=production`) — and PM2 merges `env` unless the flag is given. A bare
`pm2 start ecosystem.config.cjs` therefore boots the API in **development**
mode: looser config validation and a debug log level on a production host.
`npm run start:pm2` passes the flag explicitly so the script and the file's own
documented usage (`pm2 start ecosystem.config.cjs --env production`) cannot
drift apart; the pairing is asserted by `test/pm2.config.unit.test.js`.

**Configuration syntax** is checked three ways: `node --check
ecosystem.config.cjs` (every CI run), the structural assertions in
`test/pm2.config.unit.test.js` (two apps, `exec_mode: cluster`,
`env_production.NODE_ENV === 'production'`, bounded restarts, and the
documented command matching the script), and `npx pm2@7.1.4 --version`
verifying the supported major on a clean machine. An actual supervised
`pm2 start … --env production` run plus `pm2 startup` needs a host with
systemd — recorded as a limitation in `PHASE_2_IMPLEMENTATION_LOG.md`,
not claimed as executed.

### 9.14 M3 Review Remediation — Record of the Five Findings

Independent review of milestone M3 raised five findings. Every one was
**reproduced against the actual implementation first**, then fixed and
regression-tested. Full problem/root-cause/files/fix/test/result/
limitation detail lives in `PHASE_2_IMPLEMENTATION_LOG.md` ("M3 review
remediation") and `PHASE_2_IMPLEMENTATION_CHECKLIST.md`; the short form:

| # | Problem (reproduced) | Fix | Regression test | Result |
|---|---|---|---|---|
| 1 | Shared image `HEALTHCHECK` probed `GET /healthz` on `$PORT` — the `ws` container serves only `GET /metrics` (404 elsewhere), so it could never be healthy | Parameterised image probe (`HEALTHCHECK_PATH`/`HEALTHCHECK_PORT`, 2xx-only) + **service-specific** `healthcheck:` per service in both compose files: api → `/healthz`, ws → `/metrics` on `$WS_PORT` (existing endpoint, no new public surface) | `test/compose.healthcheck.unit.test.js` — each probe executed for real (200→0, 404→1, refused→1); CI waits for both containers `healthy` | 5/5 compose services `healthy` in a local stack |
| 2 | Raw request path used as the `path` label — **500 unknown paths produced 504 distinct label values** | Label by **registered route template**, else the fixed `unmatched`; `method`/`status` bounded | `test/metrics.exposition.unit.test.js` — 500 distinct unknown paths over real HTTP add exactly one label | 504 → **2** labels (`/ping`, `unmatched`); no raw path ever appears |
| 3 | `# TYPE` emitted per label combination with **0 `# HELP`**; unescaped `\`/newline split sample lines | Family-grouped `render()` (one `# HELP` + one `# TYPE`, then samples), spec escaping, documented `HELP_TEXT` for all 18 families, empty registry → empty string | same file, with a strict in-test structural parser (**no new dependency** — the repository has none) | `# TYPE` 504→**1**, `# HELP` 0→**1**, 0 unparseable lines |
| 4 | Compose declared healthchecks only for postgres/redis (RES-04 had been deferred) | Service-specific healthcheck for **every** service; mosquitto = authenticated QoS-1 `mosquitto_pub` via `$$VAR` (no literal secret); MQTT stays `service_started` so an outage never gates api/ws; no cycles, no internal ports published | `test/compose.healthcheck.unit.test.js` + CI rendered-config assertions | broker stopped → api/ws stay `healthy`, `/readyz` reports `mqtt:"degraded"` |
| 5 | `start:pm2` ran PM2 that was declared nowhere, and without `--env production` (would boot dev mode) | Documented global install `npm install -g pm2@7` (supported major 7.x) in §9.13 with a clean-environment procedure; **not** a package dependency; `--env production` in the script; explicit `NODE_ENV` for both apps | `test/pm2.config.unit.test.js` | 5/5 pass; `npx pm2@7.1.4 --version` → 7.1.4 |

**Verification for this remediation:** unit **315/315**, full suite
**500/500** (no test skipped), Postman lint OK, `prisma validate` +
`migrate status` clean, `npm audit --audit-level=high` → 0
vulnerabilities, `git diff --check` clean, production image built, local
Compose stack 5/5 `healthy`, `docker compose config` renders with the
full variable set and refuses without it. **Remaining limitation:**
applying the healthchecks/PM2 procedure to the Roxy deployment itself is
deployment-owner scope — no server was accessed or modified.

---

**Documentation End**  
*This API documentation is maintained by the FixMyIndia Platform Team. For inquiries, contact: api-support@fixmyindia.in*
## Organisation and initiative API (initial release)

The initiative module adds a first NGO action workflow. All endpoints use the existing bearer-token authentication. Organisation submission and initiative authoring require a KYC-verified user. A submitted organisation remains `pending` until an administrator verifies it.

- `POST /initiatives/organizations` — submit organisation profile, service geography and focus areas for review.
- `GET /initiatives/organizations/me` — list organisations where the caller is a member.
- `GET /admin/organizations?verificationStatus=pending` — administrator review queue (`pending`, `verified`, `rejected`, or `all`).
- `POST /admin/organizations/:id/verification` — administrator verifies or rejects an organisation; accepts `{ "status": "verified"|"rejected", "note": "..." }`.
- `POST /initiatives` — create a draft or published initiative for a verified organisation owned/administered by the caller.
- `GET /initiatives` and `GET /initiatives/:id` — public discovery of published initiatives from verified organisations.
- `PATCH /initiatives/:id/status` — organisation owner/admin changes initiative lifecycle (`draft`, `published`, `paused`, `completed`, `cancelled`). Completed and cancelled are terminal states.
- `POST /initiatives/:id/issues/:postId` and `DELETE /initiatives/:id/issues/:postId` — link/unlink an active civic issue. The relationship is many-to-many.
- `GET /initiatives/:id/issues` — public active issues linked to a published initiative. Anonymous-post identity and location privacy rules are retained.

An initiative marked `completed` is an organisation-reported initiative status only. It does **not** mean any linked civic issue has been independently verified as resolved. Independent outcome verification is a separate review workflow.


### Volunteer participation API

- `POST /initiatives/:id/volunteer-applications` — KYC-verified citizen applies to a published initiative with optional `{ "message": "..." }`. Duplicate applications return `409`.
- `GET /initiatives/volunteer-applications/me` — list the caller's applications and initiative summaries.
- `GET /initiatives/:id/volunteer-applications` — verified organisation owners/admins view applicants for their initiative.
- `PATCH /initiatives/:id/volunteer-applications/:applicationId` — organisation owner/admin reviews an application using `{ "status": "approved"|"rejected"|"completed", "note": "..." }`. Completion is an organisation-recorded participation status, not independent verification of initiative outcomes.
- `PATCH /initiatives/:id/volunteer-applications/:applicationId/withdraw` — applicant withdraws an applied or approved application.

Volunteer application lifecycle: `applied → approved|rejected|withdrawn`; `approved → completed|withdrawn`. Rejected, withdrawn and completed applications are terminal. Applications do not grant organisation membership.


### Initiative milestones and private progress evidence

Verified organisation owners/admins can create and update milestones for draft, published or paused initiatives. Milestone status transitions are `planned` → `in_progress` → `completed` (a planned milestone may also be marked completed). A completed milestone is an organisation-reported completion only; it is not an independently verified outcome.

- `GET /initiatives/:id/milestones` — public progress for a published initiative; includes evidence counts, never private file identifiers or URLs.
- `POST /initiatives/:id/milestones` — create `{ title, description?, targetDate? }`.
- `PATCH /initiatives/:id/milestones/:milestoneId` — update milestone fields/status.
- `POST /initiatives/:id/milestones/:milestoneId/evidence` — attach `{ uploadId }` for an upload owned by the caller with `visibility=private`. Upload through `POST /storage/upload?visibility=private` first.
- `GET /initiatives/:id/milestones/:milestoneId/evidence` — organisation managers only; returns evidence metadata and private `/files/:name` paths.

Evidence files remain private and are not published by attaching them to a milestone. The uploader receives `uploadId` from the storage upload response; use that ID in the attachment request.


### Independent initiative outcome verification

An organisation may request an independent review only after a milestone is marked completed and at least one private evidence upload is attached. Each request creates a separate immutable review record; it does not itself verify the outcome. A new request is allowed after a reviewer rejects a request or asks for more evidence, while a partial unique database index prevents two simultaneous pending requests for the same milestone. The public status endpoint returns the latest review attempt, while the moderator queue preserves each pending attempt and earlier decisions remain in the audit history. Moderators (including admins) can review the queue and decide `verified`, `rejected`, or `needs_more_evidence`. A reviewer who belongs to the initiative organisation is excluded from the queue and blocked from making a decision.

- `POST /initiatives/:id/milestones/:milestoneId/verification` — organisation manager requests review (`note?`).
- `GET /initiatives/:id/milestones/:milestoneId/verification` — public verification status for a published initiative.
- `GET /initiatives/verification/queue` — moderator review queue, including authorised private evidence paths.
- `PATCH /initiatives/verification/:verificationId` — moderator decision (`status`, `note?`).

While a request is pending, an active moderator/admin who is not an organisation member can access the linked private evidence using its existing `/files/:name` URL. That access expires automatically when the request is no longer pending. Only an independent `verified` decision counts as an independently verified outcome; organisation-reported completion remains a separate state.


### Evidence-backed initiative contribution attribution

Initiative owners/admins may publish contribution claims using the roles `initiated_by`, `funded_by`, `facilitated_by`, `executed_by`, and `supported_by`. Contributor types currently supported are `organization`, `business`, and `government`. A linked organisation must already be verified. Its managers, not the initiative owner, can independently `confirmed` or `disputed` the claim. Unlinked business/government attributions remain explicitly `claimed`; the platform does not imply partner consent. Individual names are not accepted by this first version, avoiding public attribution of a person without a consent workflow.

- `GET /initiatives/:id/contributions` — public claims for a published initiative; exposes status and evidence count only.
- `POST /initiatives/:id/contributions` — initiative manager creates `{ contributorType, contributorName, contributorOrganizationId?, role, description? }`.
- `POST /initiatives/:id/contributions/:contributionId/evidence` — attach an owned private upload using `{ uploadId }`.
- `GET /initiatives/:id/contributions/:contributionId/evidence` — initiative or named contributor organisation managers may inspect evidence metadata and private file paths.
- `PATCH /initiatives/:id/contributions/:contributionId/response` — linked contributor organisation manager responds with `{ status: "confirmed" | "disputed", note? }`.

Evidence files remain private. Active managers of either the initiative organisation or linked contributor organisation may access attached evidence through `/files/:name`. A claim is never presented as confirmed until the named linked organisation responds; business/government claims without a linked organisation remain labelled as claimed.


### Government delivery and accountability timeline

The legacy `govtStatus` field remains a compatibility summary and is not proof of delivery or independently verified resolution. The append-only government event timeline records distinct actions. Government users may record delivery only with an owned private evidence upload, authority name, delivery channel, and reference. Acknowledgement requires delivery; assignment requires acknowledgement; action reporting requires assignment; resolution reporting requires an action. `no_response_recorded` requires delivery evidence, no acknowledgement, and at least seven elapsed days. This records the absence of an acknowledgement at that point in time, not a permanent claim that the authority never responded.

- `GET /govt/posts/:id/events` — public, paginated timeline for an active issue; private evidence identifiers and files are never returned.
- `POST /govt/posts/:id/events` — jurisdiction-scoped government event (`delivery_recorded`, `acknowledged`, `assigned`, `action_reported`, `resolution_reported`, or `no_response_recorded`). Both delivery and resolution reports require an owned private evidence upload (`uploadId`); delivery additionally requires `authorityName`, `channel`, and `reference`.
- `GET /govt/posts/:id/events/:eventId/evidence` — moderator/admin-only private resolution evidence path; the subsequent `/files/:name` request re-checks reviewer permission.
- `POST /govt/posts/:id/events/verify-resolution` — moderator/admin independent verification after a government `resolution_reported` event with attached private evidence, using `{ note }`. The same actor cannot verify their own resolution report and duplicate verification is blocked.

Private delivery and resolution evidence is readable by its uploader and active moderators/admins reviewing the case. The platform records that an authorised government user reported delivery and attached evidence; it does not itself submit complaints to government agencies or certify external delivery independently.
