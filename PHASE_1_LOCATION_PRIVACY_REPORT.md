# PHASE_1_LOCATION_PRIVACY_REPORT.md

## FixMyIndia — Anonymous Report Location Privacy Remediation

**Branch:** `feat/gap-closure-production-readiness` (HEAD `688f64d`, unchanged — **nothing committed**)
**Status:** implemented and verified — **awaiting independent review**
**Scope:** privacy remediation of anonymous-report coordinates only. No schema, migration, KYC, NGO/initiative/volunteer, Phase 2 M4 or `PHASE_2_IMPLEMENTATION_LOG.md` change.

---

## 0. Summary

Every response surface in the backend previously returned the **stored** `lat` / `lng` / `pincode` of an anonymous post to any reader who could reach it — the public feed, the public detail endpoint, the create response, the government queue, the government status response and the moderator resolve response all carried the precise point of an anonymous report.

After this change:

| Audience | Identity | Location of an anonymous post |
|---|---|---|
| Public (feed, detail, create) | masked | **2-dp approximation**, no pincode |
| Government **queue** (`GET /govt/posts`) | masked | **2-dp approximation**, no pincode |
| Government **status update** (`POST /govt/posts/:id/status`) — any audience, admin included | masked | **2-dp approximation**, no pincode **(final correction 3)** |
| Moderator resolve | masked | **2-dp approximation**, no pincode |
| Refusal / error / validation bodies | n/a | **no coordinates at all** |
| **Author** of their own report (`GET /posts/:id`) | masked | **exact** — the only exact-coordinate response left |
| NGO responder | — | **not possible** — see §9 |
| Moderator / admin (browsing, moderating or acting) | masked | **approximate** |

The database is never written to by any of this: coordinates are read, copied, rounded in the copy, and the copy is serialised. The stored row keeps its original values byte-for-byte (LOC-13).

**Final corrections (see `PHASE_1_LOCATION_PRIVACY_CORRECTIONS_REPORT.md`):** the two open items this report originally flagged — the government status response (§11) and EXIF GPS in uploaded photographs (§10.4) — plus administrator exact-coordinate access (§10.6) have since been **resolved**: the status response is now approximate for every audience, `exactLocation()` has zero call sites, and public uploads are stripped of EXIF/sensitive metadata while the original evidence is retained owner-only.

---

## 1. Original exposure inventory

### 1.1 Data model

`prisma/schema.prisma` → `model Post` (unchanged by this task):

```
lat           Float      // exact WGS84 latitude, 4 dp as submitted
lng           Float      // exact WGS84 longitude, 4 dp as submitted
pincode       String?    // 6-digit Indian PIN — a small-area identifier
state         String     // broad geography
district      String     // broad geography
isAnonymous   Boolean
```

There is **no** separate "public location", "approximate location" or privacy column, and none was added (§10).

### 1.2 Location-exposure inventory (BEFORE)

Every row below returned the **exact** stored coordinates of an anonymous post.

| # | Surface | Route / event | Audience | Location fields returned before | Applied after |
|---|---|---|---|---|---|
| 1 | Public feed | `GET /posts` | world | `lat`, `lng`, `pincode` exact | `publicPostView` |
| 2 | Post detail | `GET /posts/:id` | world | `lat`, `lng`, `pincode` exact | `publicPostView` / `ownerPostView` |
| 3 | Post creation | `POST /posts` | author | `lat`, `lng`, `pincode` exact | `publicPostView` |
| 4 | Government queue | `GET /govt/posts` | govt + jurisdiction | `lat`, `lng`, `pincode` exact | `publicPostView` |
| 5 | Government status update | `POST /govt/posts/:id/status` | govt + jurisdiction | `lat`, `lng`, `pincode` exact | `publicPostView` **(final correction 3 — was `exactLocation(publicPost(...))`)** |
| 6 | Moderator resolve | `POST /moderation/reports/:id/resolve` | moderator | `targetUpdated.lat/lng/pincode` exact | `publicPostView` |
| 7 | Notifications | `notifications.data` | post owner | `postId`, `govtStatus`, `govtNote`, `deepLink` — **no coordinates** | unchanged |
| 8 | MQTT push | `user/<id>/inbox` | post owner | same as (7) — **no coordinates** | unchanged |
| 9 | WebSocket | `ws-server.js` | connected client | **no post payload at all** (`lat`/`lng`/`pincode` refs: 0) | unchanged |
| 10 | Comment write | `POST /comments/:postId` | commenter | `select: { id, userId, description }` — no coordinate columns | unchanged |
| 11 | Comment list | `GET /comments/post/:postId` | public | comment rows only — no post object | unchanged |
| 12 | Vote | `POST /votes/:postId` | voter | `select: { id }`; response `{ postId, score }` | unchanged |
| 13 | Moderation queue | `GET /moderation/reports` | moderator | `Report` rows + reporter/handledBy — **no post include** | unchanged |
| 14 | Search / map API | — | — | **does not exist** | n/a |
| 15 | Export / download report | — | — | **does not exist** (only `Content-Disposition` for uploaded files) | n/a |
| 16 | NGO discovery / initiative / linked issue | — | — | **modules do not exist** (§9) | n/a |
| 17 | Raw SQL over posts | — | — | none (`$queryRaw` only `SELECT 1` health check) | n/a |

**Key conclusion from the inventory:** there is exactly **one** coordinate-bearing data structure (the `Post` row) and **six** HTTP responses that serialised it. Notifications, MQTT, WebSocket, comments, votes and the moderation list never carried coordinates, so no asynchronous or nested surface needed remediation. There is no `post:` nested include anywhere in `src/`, so no nested-post leak existed to fix — this was verified rather than assumed.

---

## 2. Access-control rules applied

### A. Public — approximate

`publicPostView(post)` = `approximateLocation(publicPost(post))`

- `lat` / `lng` → rounded to **2 decimal places**, deterministically.
- `pincode` → `null` (a PIN code covers a small area and would re-narrow what rounding blurred).
- `state`, `district` preserved (broad geography stays useful for discovery and mapping).
- Identity masking from `publicPost()` is applied first and independently (§4).
- Non-anonymous posts are returned **untouched** — no consent rule in the codebase requires stricter treatment, so unrelated behaviour is not silently changed.

Applied to: `POST /posts` (LOC-1), `GET /posts` (LOC-2), `GET /posts/:id` for non-owners (LOC-3), `GET /govt/posts` (LOC-4), `POST /moderation/reports/:id/resolve` (LOC-5).

### B. Citizen author — exact, for their own report

`GET /posts/:id` now runs `optionalAuth` and branches:

```js
const isOwner = !!(req.user && req.user.id === post.userId);
res.json(isOwner ? ownerPostView(post) : publicPostView(post));
```

- Ownership comes **exclusively** from the verified JWT (`req.user.id`). No query parameter, body field or header is consulted (LOC-9 proves query spoofing has no effect; LOC-1 proves a body `userId` is ignored on create).
- `optionalAuth` can only **grant**: no token, a malformed token or a banned account all degrade to the ordinary anonymous view, so public reads are bit-for-bit unchanged.
- `ownerPostView` still runs `publicPost()` — the owner gets their own coordinates but the payload still carries no `userId` / `user`, so owning a post is not re-derivable from the response (LOC-7).

### C. Government responder — APPROXIMATE (final correction 3)

**Resolved decision:** `POST /govt/posts/:id/status` serves `publicPostView(post)` — the same 2-dp approximation as every other surface — for **every** audience: in-jurisdiction responder, administrator, anyone. The operational transaction is untouched (status, note, `govtStatusUpdatedAt`, owner notification all commit exactly as before); only the response payload is serialised.

All four existing gates remain in place and unmodified — they now decide **who may act**, not who may see coordinates:

1. `authRequired` — authentication succeeded;
2. `govtWriteLimiter` → `govtOnly` — the account holds the `GOVT` (or `ADMIN`) role;
3. `isPostInJurisdiction(...)` — the DB-assigned `govtState`/`govtDistrict` covers this post (client params can never widen it);
4. the endpoint is the **operational-response** action on that specific issue.

`resolveGovtScope` on the listing and `isPostInJurisdiction` on the status route are byte-identical to before. `exactLocation()` now has **zero call sites** and is kept exported only as the documented seam for a future, separately authorised and audited field-response capability (see §11 and the corrections report §7).

This supersedes the earlier "Design Y" reading recorded in §11 of the first draft of this report: the review conclusion was that *"the government status-update response does not reveal exact coordinates"* is the binding requirement, and any future exact-location need must be a separate, explicitly authorised, audited endpoint — not a browsing/operational write response.

### D. NGO responder — not supported by the architecture

See §9. No NGO route, role, initiative or assignment model exists, so **no** exact-coordinate path was created for NGOs, and none can be created through the existing role allowlist.

### E. Moderators and administrators — approximate

- Moderator resolve serves `publicPostView` (LOC-5). Moderation carries no explicit, auditable per-issue operational need for the precise point.
- There is **no** location-reveal endpoint of any kind — unrestricted or otherwise, and **no admin path to exact coordinates exists anywhere** (final correction 1): an admin reaching the status route through `govtOnly` reads the same 2-dp approximation as everyone else (ADM-2, GSR-1). The admin's unrestricted jurisdiction is retained deliberately as **management** authority — browse any queue, act on any issue (ADM-1) — and is explicitly *not* a location permission.
- Residual (resolved): the earlier note that "an admin can obtain exact coordinates by performing a status update" no longer holds — the status response is approximate for every audience (§11, corrections report).

---

## 3. Files changed

| File | Change |
|---|---|
| `src/lib/locationPrivacy.js` | **NEW** — the dedicated location-privacy serializer (`APPROX_DP`, `roundTo`, `approximateLocation`, `exactLocation`, `publicPostView`, `ownerPostView`) |
| `src/modules/posts/post.routes.js` | create → `publicPostView`; feed → `map(publicPostView)`; detail → `optionalAuth` + owner/public branch; dead `publicPost` import removed |
| `src/modules/govt/govt.routes.js` | listing → `map(publicPostView)`; status → `publicPostView` **(final correction 3 — was `exactLocation(publicPost(...))`)**; imports updated |
| `src/modules/moderation/moderation.routes.js` | resolve `targetUpdated` (post targets only) → `publicPostView` |
| `test/phase1.location-privacy.integration.test.js` | **NEW** — 17 HTTP-level tests (LOC-1 … LOC-17); LOC-10 rewritten for final correction 3 |
| `test/phase1.anonymous-privacy.integration.test.js` | 2 coordinate assertions updated (they encoded the pre-approval behaviour of the create response) + comment |
| `PHASE_1_LOCATION_PRIVACY_REPORT.md` | **NEW** — this document |

**Not changed:** `prisma/schema.prisma`, `prisma/migrations/**`, `PHASE_2_IMPLEMENTATION_LOG.md`, `src/lib/postSanitizer.js`, `src/lib/jurisdiction.js`, `src/middleware/auth.js`, KYC, NGO/initiative/volunteer, Phase 2 M4 code, production configuration.

**Later additions by the final corrections** (full inventory in `PHASE_1_LOCATION_PRIVACY_CORRECTIONS_REPORT.md` §5): `src/lib/imageSanitizer.js` (NEW), the upload-route sanitisation block in `src/modules/storage/storage.routes.js`, `scripts/sanitize-public-images.js` (NEW, not executed), and the three new suites `test/phase1.admin-location.integration.test.js`, `test/phase1.evidence-exif.integration.test.js`, `test/phase1.govt-status-response.integration.test.js`.

---

## 4. Before / after response examples

Fixture: `lat 20.2961`, `lng 85.8245`, `pincode 751001`, `state Odisha`, `district Bhubaneswar`, `isAnonymous true`, author `u_7f3a…`.

### 4.1 `GET /posts` (public feed) — anonymous row

**Before**
```json
{ "id": "p_…", "userId": "u_7f3a…", "user": { "id": "u_7f3a…", "displayName": "…" },
  "lat": 20.2961, "lng": 85.8245, "pincode": "751001",
  "state": "Odisha", "district": "Bhubaneswar", "isAnonymous": true }
```
**After**
```json
{ "id": "p_…", "userId": null, "user": null,
  "lat": 20.3, "lng": 85.82, "pincode": null,
  "state": "Odisha", "district": "Bhubaneswar", "isAnonymous": true }
```

### 4.2 `POST /posts` (create response) — anonymous

**Before:** `lat 20.2961`, `lng 85.8245`, `pincode "751001"`
**After:** `lat 20.3`, `lng 85.82`, `pincode null` — the author reads the originals on demand from `GET /posts/:id` (LOC-7).

### 4.3 `GET /posts/:id` — anonymous, three audiences

| Reader | Before | After |
|---|---|---|
| Anonymous | `20.2961 / 85.8245 / "751001"` | `20.3 / 85.82 / null` |
| Another citizen | `20.2961 / 85.8245 / "751001"` | `20.3 / 85.82 / null` |
| Moderator, admin, govt (public detail) | `20.2961 / 85.8245 / "751001"` | `20.3 / 85.82 / null` |
| **The author** | `20.2961 / 85.8245 / "751001"` | **`20.2961 / 85.8245 / "751001"`** (identity still `null`) |

### 4.4 `GET /govt/posts` (queue) — anonymous row

**Before:** `lat 20.2961`, `lng 85.8245`, `pincode "751001"`
**After:** `lat 20.3`, `lng 85.82`, `pincode null` — description, category, status, `govtStatus`, `_count`, `createdAt` and jurisdiction filtering all unchanged.

### 4.5 `POST /govt/posts/:id/status` (operational) — anonymous, in-jurisdiction

**Before:** `lat 20.2961`, `lng 85.8245`, `pincode "751001"`
**After (final correction 3):** `lat 20.3`, `lng 85.82`, `pincode null` — for **every** audience, responder and administrator alike; `userId` / `user` remain `null` (identity masking unaffected). `govtStatus`, `govtNote`, `govtStatusUpdatedAt` and the owner notification are unchanged — only the coordinates are coarsened. Non-anonymous posts stay exact (§4.7). See §11.

### 4.6 `POST /moderation/reports/:id/resolve` — anonymous target

**Before:** `targetUpdated.lat 20.2961`, `…lng 85.8245`, `…pincode "751001"`
**After:** `targetUpdated.lat 20.3`, `…lng 85.82`, `…pincode null`; `actionTaken`, `status`, `reasonRemoved`, the audit row and the stored author are untouched.

### 4.7 Non-anonymous post — every surface

`lat 20.2961`, `lng 85.8245`, `pincode "751001"`, `userId "u_7f3a…"` — **byte-identical before and after** on create, feed, detail, govt queue, govt status and moderation resolve.

### 4.8 Refusals and errors

`403` out-of-jurisdiction, `403` citizen/unassigned/moderator, `401` unauthenticated, `404` unknown post, `400` missing fields / outside India / invalid pincode / bad paging — **all contain no coordinate value and no pincode** (LOC-11, LOC-17).

---

## 5. Approximation method and its limitations

### 5.1 The rule

```js
const APPROX_DP = 2;

function roundTo(value, dp) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value;
  const factor = 10 ** dp;
  return Math.round(value * factor) / factor;
}
```

- **Deterministic.** Plain `Math.round` — no random offset, no jitter, no per-request salt. The same row always yields the same published point (LOC-14: six consecutive public reads, all `20.3 / 85.82 / null`).
- **Non-mutating.** The function returns a fresh object; the Prisma row is spread, never written (LOC-13: raw row identical to the creation baseline before and after 6 further public reads).
- **Not a privacy claim.** This is a **coarsening of the public representation**, not an anonymity mechanism.

### 5.2 Spatial precision (documented, not a guarantee)

| Quantity | Value |
|---|---|
| Latitude step | 0.01° = **1.113 km** everywhere |
| Longitude step at 20°N | 0.01° = 1.113 × cos 20° ≈ **1.046 km** |
| Longitude step across India (6.55°N–35.67°N) | 0.01° ≈ **0.90 – 1.10 km** |
| Published-point error, north/south | ±0.005° ≈ **±0.557 km** (constant) |
| Published-point error, east/west at 20°N | ±0.005° ≈ **±0.523 km** |
| Published-point error, east/west across India | ±0.005° ≈ **±0.45 – 0.55 km** |
| Worst-case distance from published point | **≤ ≈0.79 km** (≈0.76 km at 20°N) |
| Uncertainty region | a rectangle **centred on the published point**, ±0.005° per axis ≈ **1.16 km²** at 20°N |

**What this must never be described as:** a fixed physical privacy radius. The bound above is the geometric distance between a stored point and its rounded value — it says nothing about whether a person can be identified from the published data. An observer always knows the true point lies inside that ~1 km² rectangle, so the effective public precision is **~1 km², not "protected to 500 m"**.

**Why deterministic rather than random:** random offsets would (a) make a map pin jump between refreshes, (b) break client-side de-duplication and clustering, and (c) be *averagable* — an attacker issuing many requests to the same post could recover the centre of the jitter distribution. Determinism removes that averaging vector at the cost of never varying the published point. Both properties are asserted: LOC-14 (identical across repeats), LOC-1 (rounding actually applied).

**No existing better method was found.** The repository has no locality-level approximation helper, no geohash, no grid library and no prior art to adopt — `locationPrivacy.js` is the first. The only pre-existing location code is `isInsideIndia()` (input validation) and `LIMITS.pincode` (format validation).

---

## 6. Exact-coordinate access rules (summary)

Exact coordinates of an anonymous post are returned by exactly **one** call site:

| # | Route | Gate chain | Serializer |
|---|---|---|---|
| 1 | `GET /posts/:id` | `optionalAuth` → `req.user.id === post.userId` (ownership from the token only) | `ownerPostView` |

**Final correction 1 + 3:** the former second call site — `POST /govt/posts/:id/status` with `exactLocation(publicPost(...))` — has been removed. `exactLocation()` has **zero call sites** in `src/`; it stays exported, deliberately unchanged, as the single documented seam for a *future* capability: exact coordinates for an authorised field responder must be added as a separate, explicitly authorised and audited endpoint (role + jurisdiction + per-post operational check + audit logging), never by re-widening an existing response. Do not call it from any current route.

Everything else — public feed, public detail for non-owners, create response, government queue, government status update (any audience), moderator resolve, refusals, errors — is approximate or coordinate-free.

---

## 7. Tests added and exact results

### 7.1 New suite — `test/phase1.location-privacy.integration.test.js` (17 tests, HTTP-level, real server, isolated DB)

| Test | Requirement covered |
|---|---|
| LOC-1 | §A create response approximated · non-anon unchanged · body `userId` ignored |
| LOC-2 | §A public feed approximated · non-anon exact |
| LOC-3 | §A public detail approximated · geography/content/map fields preserved |
| LOC-4 | §A government queue approximated · counts + jurisdiction preserved |
| LOC-5 | §E moderator resolve approximated · audit row + stored author untouched |
| LOC-6 | §A sweep of **every** public surface for nested objects, alternate coordinate names and pincode aliases |
| LOC-7 | §B author reads exact for own report · identity still masked |
| LOC-8 | §A/C citizen, anonymous, moderator, admin **and govt on the public detail** all approximate |
| LOC-9 | §B client-supplied `userId`/`owner`/`asUser`/`isOwner` params cannot bypass ownership |
| LOC-10 | §C in-jurisdiction govt status workflow succeeds (status, note, timestamp, notification, DB intact) while the response stays **APPROXIMATE** — identity still masked **(rewritten for final correction 3)** |
| LOC-11 | §C out-of-jurisdiction / unassigned / citizen / other citizen / moderator / unauthenticated all refused, refusal bodies coordinate-free, no mutation |
| LOC-12 | §D no NGO route, no NGO role can be provisioned, no shortcut yields exact |
| LOC-13 | integrity — DB coordinates identical to the creation baseline after every public read |
| LOC-14 | determinism — 6 repeated public reads all identical, no jitter |
| LOC-15 | compatibility — non-anon unchanged, anonymity masking intact, jurisdiction intact, content usable |
| LOC-16 | **negative control** — raw row WOULD leak; served responses do not |
| LOC-17 | **negative control** — 404 / 400 / 400 / 400 / 400 bodies carry no coordinates |

`assertNoExact()` walks the **entire payload at any depth** and fails on: any numeric value equal to `20.2961` or `85.8245` **under any key name**; any string containing `20.2961`, `85.8245` or `751001`; and any coordinate-shaped value under a coordinate-ish key (`lat|lng|lon|coord|geo|point|location`). `assertNoCoordinateAliases()` additionally fails if any field other than `lat`/`lng` holds a coordinate-shaped number — so renaming a field to `latitude`, `coordinates[0]` or `geo.point` cannot evade the assertions.

### 7.2 Exact results (real command output)

| # | Command | tests | pass | fail | skipped | cancelled |
|---|---|---|---|---|---|---|
| 1 | `node --test test/phase1.location-privacy.integration.test.js` | **17** | **17** | 0 | 0 | 0 |
| 2 | `node --test test/phase1.anonymous-privacy.integration.test.js` | **24** | **24** | 0 | 0 | 0 |
| 3 | `node --test test/security.integration.test.js` | **60** | **60** | 0 | 0 | 0 |
| 4 | `node --test test/m2.abuse.integration.test.js` | **31** | **31** | 0 | 0 | 0 |
| 5 | `npm run test:unit` | **315** (41 suites) | **315** | 0 | 0 | 0 |
| 6 | `node --test --test-concurrency=1 test/*.test.js` | **560** (49 suites) | **560** | 0 | 0 | 0 |

All runs used `TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test` (the guarded local test database). Full-suite duration 466.6 s (the previous 541-test run: 367.5 s). No test was reported passed without its final process output confirming completion. No migration, seed, destructive operation or Roxy/production target was touched.

| # | Check | Result |
|---|---|---|
| 7 | `npx prisma validate` | `The schema at prisma/schema.prisma is valid 🚀` |
| 8 | `node --check` on all changed/new `.js` files (14 files) | 0 failures |
| 9 | `git diff --check` | clean (no whitespace errors) |

Baselines: full suite **524** before this location-privacy task → **541** after the 17-test LOC suite → **560** after the three final-correction suites (6 ADM + 9 EXIF + 4 GSR), i.e. no existing test was removed, skipped or weakened. (One fixture was *upgraded*, not weakened: the security suite's `PNG_BYTES` magic-byte stub became a genuine metadata-free 1×1 PNG so the new public-image sanitisation layer sees a real container — every assertion in that suite is unchanged; details in the corrections report §6.)

---

## 8. Negative-control results

### 8.1 In-suite controls (always run)

- **LOC-16** asserts the raw Prisma row *does* carry `20.2961 / 85.8245 / "751001"` and that `JSON.stringify(rawRow)` contains `20.2961`, while the identical row served over HTTP by detail, feed and the government queue contains neither the coordinate nor the pincode. The delta between the two assertions **is** the serializer's work: `assert.notEqual(raw.lat, served.lat)`.
- **LOC-17** proves error paths carry nothing: a `404` detail, three `400` creates (missing fields, outside India, invalid pincode) and a `400` bad-paging response are all scanned for the exact coordinate values and the pincode.

### 8.2 Red proof (serializer temporarily bypassed)

`approximateLocation()` was temporarily replaced with `return post;` and the suite re-run, then the original file restored from a backup (`node --check` re-verified, `RED-PROOF` marker confirmed absent).

```
ℹ tests 17
ℹ pass 4
ℹ fail 13
ℹ cancelled 0
ℹ skipped 0
```

**13 of 17 failed**, including:

```
LOC-1  AssertionError: anonymous create response carries the 2-dp latitude
LOC-2  AssertionError: feed serves the 2-dp latitude
LOC-3  AssertionError: detail serves the 2-dp latitude
LOC-6  AssertionError: public feed row must not carry exact coordinates:
LOC-8  AssertionError: anonymous caller: sees the 2-dp latitude
LOC-14 AssertionError: the approximation is deterministic — no random offset, no per-request jitter
LOC-16 AssertionError: CONTROL FAIL: detail served the raw coordinates — the serializer was bypassed
```

The **4 that still passed** are exactly the ones that legitimately expect exact coordinates or none at all: LOC-7 (owner), LOC-10 (operational govt), LOC-11 (refusals), LOC-17 (error bodies). This is the desired shape — the controls are not vacuously green.

> **Note (final corrections):** this red proof is the historical run from the first pass, when LOC-10 still expected exact coordinates. LOC-10 has since been rewritten to expect the **approximation** (correction 3), so under the same bypass it would now fail as well — i.e. the current suite is strictly *more* sensitive to a serializer bypass, not less. The current battery and counts are in `PHASE_1_LOCATION_PRIVACY_CORRECTIONS_REPORT.md`.

---

## 9. Access-control capabilities the architecture does not support

### 9.1 NGO responder access (policy §D) — **unsupportable**

The brief's NGO conditions cannot be evaluated because **the backend has no NGO concept at all**:

| Required condition | Reality in this repository |
|---|---|
| "NGO is verified and active" | no NGO model, no verification state |
| "legitimate relationship through an existing initiative, assignment or authorised workflow" | no `initiative`, no `assignment`, no `volunteer` module — `src/modules/` contains only admin, auth, chat, comments, devices, follow, govt, moderation, notifications, posts, storage, support, users, votes, whatsapp |
| "authenticated user is an authorised representative/member of that NGO" | no membership relation; `POST /admin/users/:id/role` allowlist is `['user','support','moderator','govt','admin']` — **no `ngo` role exists and cannot be provisioned** (LOC-12 asserts a `400 Invalid role` and that the target's role is unchanged) |
| "within the existing permission model" | there is no NGO permission to be within |

Per the brief's own instruction — *"If the existing backend cannot establish responder-level authorisation, do not expose exact coordinates through that route. Document the missing capability for a separate product decision"* — **no NGO exact-coordinate path was created**. LOC-12 instead asserts that exact coordinates remain unreachable through every route that exists, and that no permission shortcut can be introduced through the role endpoint.

**Product decision required (separate from this remediation):** if NGO responders are ever to receive exact coordinates, the platform first needs an NGO entity with verification state, a membership model, and an issue-relationship (assignment or initiative link) — each of which is a schema and workflow change, not a serializer change.

### 9.2 Other capabilities absent by design

- **No spatial query API.** The feed accepts only `state`, `district`, `sort`, `limit`, `offset`; the government queue only `state`, `district`, `status`, `govtStatus`, `limit`, `offset`. There is no `radius`, `bbox`, `nearby`, `geojson` or `st_distance` anywhere in `src/`, so coordinates cannot be recovered by binary-searching filters (§10.3).
- **No export, download-report or map-tile endpoint.**
- **No coordinate-bearing asynchronous event.** Notifications and MQTT carry `postId` / `govtStatus` / `govtNote` / `deepLink` only; `ws-server.js` carries no post payload at all.

---

## 10. Residual risks

**Rounding alone does not provide anonymity.** The following survive the 2-dp coarsening and are documented rather than "fixed", because each would require removing useful evidence or a separate policy decision:

1. **Rare incidents.** A single damaged stretch of road in a small village, given `district` + a short description, is identifiable irrespective of a 1 km² uncertainty box. The coarsening narrows the pin, it does not remove the signal.
2. **Distinctive landmarks.** "Collapsed footbridge over the canal near the school" locates the issue exactly; the coordinates were never the identifying datum.
3. **Descriptions and photographs.** Free-text descriptions and uploaded images are retained unchanged (deliberately — evidence value). A photograph of a sign board, shop frontage or house number re-identifies the location independently of any coordinate field.
4. **EXIF GPS in uploaded photographs — RESOLVED for new uploads (final correction 2).** Public uploads are now passed through `src/lib/imageSanitizer.js`, which strips EXIF (GPS, device make/model/serial), IPTC/COM, MPF embedded thumbnails and PNG metadata chunks; a processing failure publishes **nothing** (415 fail-closed), and the original evidence is retained owner-only in `uploads/private/` (0600) with its own private `Upload` row — the public URL can never retrieve the unprocessed original. **Remaining exposure:** public images uploaded *before* this change still carry their metadata until the documented backfill (`scripts/sanitize-public-images.js`, dry-run by default — deliberately NOT executed in this task) is run; PDF XMP and GIF comment metadata are out of scope (limitations in the corrections report §8).
5. **Cross-endpoint correlation.** All public surfaces now return the *same* approximation, so correlating feed vs. detail vs. queue yields no extra precision — but the approximation itself is correlatable across posts: two anonymous reports published at `20.30 / 85.82` are known to be within ~1 km of each other.
6. **Admin authority — location part RESOLVED (final correction 1).** `isPostInJurisdiction` still returns `true` for admins (pre-existing, unrestricted-by-design behaviour), so an admin retains full MANAGEMENT access — any queue, any issue (ADM-1) — but the status response is now approximate for admins too (ADM-2/ADM-3), so that authority no longer yields coordinates. The unrestricted jurisdiction was deliberately kept: narrowing it would weaken unrelated management operations, and it was never a location permission.
7. **Owner-side exposure.** The author can read their own exact coordinates by design (§B). A compromised or coerced owner account, a shared device, or a screenshot of the owner view exposes the precise point. This is inherent to granting the author access to data they supplied.
8. **Authorised-responder exposure — RESOLVED (final correction 3).** No government account can obtain exact coordinates of an anonymous post through any current route: the status response (the former exact path) is approximate for every audience. The set of exact-coordinate readers is now exactly one: the author reading their own report. A future field-response capability would reintroduce responder exposure as a separate, explicitly authorised and audited endpoint (corrections report §7) — it does not exist today.
9. **Grid-intersection tell.** Because values are always multiples of `0.01`, an observer can trivially confirm a value is rounded and compute the exact ±0.005° bounds. This is expected and is not itself a weakness, but it means no consumer can mistake the published point for a measured one.

Explicitly **not** claimed anywhere in code or tests: that the rounding guarantees any fixed privacy radius.

---

## 11. RESOLVED — the government status response (final correction 3)

> **Status: decided and implemented.** This section previously presented two conflicting readings (Design Y vs Design Z) and asked for a review decision. The review conclusion was: **the status-update response must be approximate.** This section is kept for the record; the corrections report carries the verification.

The brief contained two requirements that cannot both hold with the two government endpoints that exist in this repository:

- **§2C** — *"A government user may access exact coordinates only when … the endpoint is intended for operational response"*, and **§5 Government access** — *"Authorised government responder within jurisdiction **can access exact coordinates** through the intended operational workflow."*
- **§5 Public privacy** — *"Government public-facing listing does not reveal exact coordinates"* **and** *"Government status-update response does not reveal exact coordinates."*

`GET /govt/posts` (queue) and `POST /govt/posts/:id/status` are the **only** government routes.

**Decision (Design Z reading, implemented):** the status response is approximate for every audience — responder, administrator, anyone — and `exactLocation()` has **zero call sites**. The operational transaction (status, note, timestamp, owner notification) and all four authorisation gates are untouched; only the response payload is serialised through `publicPostView()`.

| Requirement | Status |
|---|---|
| §5 listing does not reveal exact | ✅ (LOC-4, ADM-2) |
| §5 status-update does not reveal exact | ✅ **(LOC-10, GSR-1, ADM-2/ADM-4)** |
| §2C / §5 govt responder can reach exact | ❌ by design today — exact location for responders is a **missing capability**, documented for a future separately authorised + audited endpoint (corrections report §7), not faked through an existing surface |
| Exact granted only by a deliberate, audited per-issue action | ✅ no per-issue exact grant exists at all; the only exact reader is the author (§B) |
| "Do not add a … location-reveal endpoint" | ✅ no new endpoint |

**What a future exact-location capability would require** (not implemented here): a separate endpoint (e.g. `GET /govt/posts/:id/location`) gated by `authRequired` + role + `isPostInJurisdiction` **without** the admin jurisdiction bypass if policy §E is to hold, plus per-post operational justification and audit logging — an *endpoint* change with its own review, never a re-widening of an existing response.

---

## 12. Verification & boundaries

- Worked only on `feat/gap-closure-production-readiness`. HEAD is still `688f64d`; **no commit, no push, no merge, no deploy.**
- Only the guarded local test database `fixmyindia_test` was used. No migration, seed, destructive operation, Roxy or production target.
- `PHASE_2_IMPLEMENTATION_LOG.md` (pre-existing uncommitted edit), KYC, NGO/initiative/volunteer, Phase 2 M4 code and `prisma/schema.prisma` were not modified.
- Authentication, `govtOnly`, `resolveGovtScope`, `isPostInJurisdiction`, moderation allowlists and rate limits were not weakened — re-asserted in LOC-11 and LOC-15 and re-covered by the 60-test security suite and 31-test M2 abuse suite.
- The three final corrections (admin approximate, EXIF sanitisation + original retention, status response approximate) and their verification battery are documented separately in **`PHASE_1_LOCATION_PRIVACY_CORRECTIONS_REPORT.md`**; this report's §0/§2C/§4.5/§6/§7/§10/§11 have been updated to match the resolved decision.
- No deployment-readiness claim is made.

**Stop after implementation and verification. Awaiting independent review before any commit, push or deployment.**
