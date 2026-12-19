# PHASE_1_LOCATION_PRIVACY_CORRECTIONS_REPORT.md

## FixMyIndia — Final Location-Privacy Corrections (admin, evidence EXIF, govt status)

**Branch:** `feat/gap-closure-production-readiness` (HEAD `688f64d`, unchanged — **nothing committed**)
**Status:** implemented and verified — **awaiting independent review**
**Scope:** the three final corrections from review — (1) administrators must not receive exact coordinates automatically, (2) public evidence images must not leak EXIF/sensitive metadata while the original evidence is preserved, (3) government status-update responses must be approximate — plus cross-surface re-inspection, the §5 verification battery, and this report.
**Not touched:** `PHASE_2_IMPLEMENTATION_LOG.md` (its uncommitted M4 edit is pre-existing and untouched), KYC, NGO/initiative/volunteer, Phase 2 M4 code, `prisma/schema.prisma`, `prisma/migrations/**`, production config/secrets, Roxy.

---

## 0. Acceptance criteria — honest status

| # | Milestone gate | Status | Evidence |
|---|---|---|---|
| 1 | Administrators do **not** automatically receive exact coordinates | ✅ met | ADM-2, ADM-3, GSR-1 (admin reads the 2-dp approximation from status, listing, feed, detail; ADM-1 proves management access itself is unchanged) |
| 2 | Public evidence images cannot expose original GPS | ✅ met for **every upload made after this change** · ⚠ **pre-existing public uploads are not yet remediated** — the backfill is documented (§4.3) and deliberately **not executed** in this task | EXIF-1/2/3 (JPEG/PNG/WebP bytes), EXIF-4 (public URL never returns the original), EXIF-6 (failure publishes nothing) |
| 3 | Original evidence safely retained | ✅ met | EXIF-4 (owner-only, byte-identical, `private, no-store`), EXIF-5 (0600 on disk + private Upload row), EXIF-6 |
| 4 | Government status responses approximate | ✅ met | LOC-10, GSR-1…GSR-4 (responder **and** admin; transaction/notification/non-anon compatibility intact) |
| 5 | Existing anonymity / auth / jurisdiction protections still pass | ✅ met | LOC 17/17 · anonymous-privacy 24/24 · security 60/60 · m2.abuse 31/31 · unit 315/315 · **full suite 560/560** (§6) |

**No requirement was found unsafely implementable.** The one honest partial is gate 2 for *pre-existing* public images: they were uploaded before this change and remain world-readable with whatever metadata they carry until the documented backfill (§4.3) is run by a reviewer. Nothing was destructively transformed in this task.

---

## 1. Correction 1 — administrators do not get exact coordinates automatically

**Before:** `POST /govt/posts/:id/status` returned `exactLocation(publicPost(post))` — the raw stored point. An admin passes `govtOnly` (roles include `ADMIN`) and `isPostInJurisdiction` returns `true` for admins (`req.govtJurisdiction = null`, unrestricted by design), so **any administrator could read the exact coordinates of any anonymous report simply by performing a status update**, with no separate operational authorisation.

**After:** the route serves `publicPostView(post)` for **every** audience. The admin's unrestricted jurisdiction is retained — but only as **management** authority.

| Aspect | Before | After |
|---|---|---|
| Admin status-update response | exact `20.2961 / 85.8245 / "751001"` | `20.3 / 85.82 / null` (ADM-2) |
| Admin govt-queue row | exact | `20.3 / 85.82 / null` (ADM-2) |
| Admin: feed / detail / status / listing sweep | — | all approximate, identity masked (ADM-3) |
| Admin management ops (any-queue list, cross-state update, `/admin/users` role + jurisdiction) | unchanged | **unchanged** (ADM-1) — the fix weakens nothing |
| Non-admin caller | refused where refused before | refused identically (ADM-5) |

**Design decisions, explicit:**
- `govtOnly` and `isPostInJurisdiction` were **deliberately not modified**: they gate *who may act*, and admin bypass there is pre-existing management semantics. They are not location permissions, and the header comment in `govt.routes.js` now says so.
- **No new permission and no unrestricted endpoint were added.** If a separate audited admin location permission is ever genuinely needed, the required architecture is documented in §7 — it was not faked through an existing surface.
- Admin access to unrelated govt management operations is untouched (ADM-1 asserts list-any-jurisdiction, cross-state status update, role/jurisdiction administration, user listing, and a non-admin control).

---

## 2. Correction 3 — government status-update responses are approximate

**Before:** `POST /govt/posts/:id/status` → `exactLocation(publicPost(post))` (the last exact-coordinate call site in the codebase).

**After:** `res.json(publicPostView(post))` — the same 2-dp approximation every other surface serves, for responder, administrator and anyone else who can reach the route. `exactLocation` now has **zero call sites** in `src/` (verified by grep: only comments mention it); it stays exported, unchanged, as the documented seam for a future audited field-response capability (§7).

**What is deliberately untouched:**
- **Transaction boundaries:** the `prisma.$transaction([post.update, notification.create])` block is byte-identical — status change and owner notification still commit together (DB-01).
- **Notification semantics:** same `govt_update` row, same message, same `data: { postId, govtStatus, govtNote }` — which carries no coordinates (GSR-1 asserts the payload scans clean and that the **owner**, never the responder, is the notified party).
- **Non-anonymous compatibility:** a named post still returns exact `lat/lng/pincode` and `userId` — the correction narrows anonymous responses only (GSR-2).
- **Request semantics:** invalid `govtStatus` → 400 with no write; omitted optional `govtNote` → `null` in response, row and notification alike (GSR-4).
- **Authorisation:** out-of-jurisdiction 403, unassigned 403, citizen 403, moderator 403, unauthenticated 401 — refusal bodies coordinate-free, no notification, no mutation (GSR-3, ADM-5, LOC-11).

---

## 3. Correction 2 — public evidence images: EXIF stripped, original retained

### 3.1 Investigation (before any code)

- Storage: `uploads/public/` (world-readable via `GET /files/:name`) vs `uploads/private/` (owner/participant permission path in `fileRoutes.js`/`paths.js`); `validateUpload` sniffs **magic bytes only** — a structurally broken image passes validation today.
- No image library exists in `deps`/`node_modules` (no `sharp`, `jimp`, `jpeg-js`, `pngjs`, `exifr`) — **inspected before installing anything; decision: no new dependency.** Node v26 provides `zlib.crc32` for PNG chunk CRCs; Pillow/ImageMagick were used **only** for dev-time fixture generation and independent verification, never at test runtime.
- Existing public uploads: pre-correction files may carry EXIF; **no destructive bulk transform was run** — backfill plan in §4.3.
- Existing suites (`test/fileAccess.integration.test.js` etc.) and their invariants were mapped first; they stay green (§6).

### 3.2 Implementation — `src/lib/imageSanitizer.js` (hand-rolled, lossless segment/chunk stripper)

| Format | Removed | Kept | Verified on real bytes |
|---|---|---|---|
| JPEG | APP1 (EXIF/XMP), APP13 (IPTC), COM, APP2-MPF (embedded thumbnail) | SOI/EOI, APP0, APP2-ICC (colour fidelity), APP14, scan data | input APP1 spans bytes 20–271; `concat(input[0..20], input[271..])` **equals** the output exactly; SOF 64×48 preserved |
| PNG | `eXIf`, `tEXt`, `zTXt`, `iTXt` | `IHDR` + `IDAT` (pixels) byte-equal, `IEND`, colour chunks; kept chunk CRCs untouched | `IHDR/eXIf/IDAT/IEND` → `IHDR/IDAT/IEND` |
| WebP | `EXIF`, `XMP ` chunks; VP8X feature flags `0x08`/`0x04` cleared | `VP8X` header (canvas size), `VP8L` byte-equal | `VP8X/VP8L/EXIF` → `VP8X/VP8L` |
| GIF | no EXIF carrier in the format | everything | n/a |
| PDF | **out of scope** — limitation (§8) | — | — |

API: `isSanitizableImage(mime)`, `sanitizeImage(buffer, mime)`, `needsSanitization(buffer, mime)`.
- **Fail-closed:** any structural walk that cannot complete returns `{ ok:false, reason }` (`truncated`, `missing_eoi`, …) — the caller must not publish (EXIF-6: a 60-byte-truncated JPEG that passes magic-sniff is refused with `415 image_sanitization_failed:truncated`, zero files, zero rows).
- **Lossless:** clean input → `{ ok:true, changed:false }` with **byte-identical** output; EXIF-7 proves the pre-existing passthrough behaviour is preserved (single row, no `.orig` copy, response shape unchanged).
- **Idempotent:** sanitising sanitised bytes changes nothing.
- Dev-verified against real decoders (`identify -verbose`, PIL): `gps.jpg` 929B→678B (byte-identical to a clean JPEG), `gps.png` 393B→140B, `gps.webp` 312B→62B; every output decodes with **zero EXIF**.

### 3.3 Upload-route integration — `src/modules/storage/storage.routes.js`

For `visibility === 'public'` && `isSanitizableImage(check.mime)`:
1. `sanitizeImage(buffer, mime)` — `!ok` → discard staged file + **415 `image_sanitization_failed:<reason>`**: nothing published, no row, no path handed out.
2. `changed` → original renamed to `uploads/private/<base>.orig<ext>` (**0600**), sanitised bytes written to `uploads/public/<name>` (**0644**), then a `prisma.$transaction` creates the public row (`sizeBytes` = sanitised length) **and** the private `.orig` row (same owner, `sizeBytes` = original length). Any placement failure deletes both files; any row failure deletes the files — a half-published pair is never left addressable.
3. `!changed` → the original move path, byte-identical (single row, no new response fields).
- Response gains `sanitized: true` + `originalPath` **only** on the sanitised path.
- `.orig` keeps a valid extension → correct content-type, matches the storage `NAME_RE`; no new endpoint, no schema change; the name is never referenced by any message, so only the owner's permission path can resolve it (`resolveExistingFile` already resolves rows from `PRIVATE_DIR`).
- Private uploads are untouched (never world-readable to begin with) — EXIF-8.

---

## 4. Existing uploads — exposure findings and backfill plan (documented, NOT executed)

### 4.1 What was investigated
Pre-correction files in `uploads/public/` are served world-readable at `GET /files/:name` and may carry EXIF GPS. The investigation mapped the storage tree, serving routes, `fileAccess` invariants and `scripts/backfill-uploads.js`. **No file was modified, moved or deleted.**

### 4.2 Exposure statement (honest)
Until the backfill runs, **an image uploaded before this change can still expose its original GPS** through its public URL. Gate 2 therefore holds for all new uploads only. This is a documented, reviewable operational step — not silently skipped, and not executed unilaterally because it transforms evidence artefacts in bulk.

### 4.3 Backfill plan (ordered, idempotent, non-destructive)

1. **`node scripts/backfill-uploads.js`** — first: indexes any existing public file that has no `Upload` row, so every public artefact is addressable and tracked.
2. **`node scripts/sanitize-public-images.js`** — **dry-run by default**: prints every public image that *would* be remediated, with before/after sizes, and changes nothing.
3. Review the dry-run listing; then **`node scripts/sanitize-public-images.js --apply`**:
   - **preserves the original bytes first** (never overwrites an existing original; if an unexpected original already exists with different bytes it **aborts to human review**),
   - stages sanitised bytes in `private/` then atomically renames over the public file,
   - **verifies post-write** by re-parsing the result (refuses to leave an unverifiable file in place),
   - **idempotent** (a second run reports no changes) and **never deletes** anything.
4. Rollback = copy the preserved `.orig` bytes back (originals are retained, never destroyed).

The script exists, is syntax-checked, and was **deliberately not executed** in this task (no destructive bulk transforms).

---

## 5. Files changed / added

**Modified (tracked):**

| File | Change |
|---|---|
| `src/modules/govt/govt.routes.js` | status response → `publicPostView` (corrections 1+3); listing comment + `govtOnly` header comment rewritten (admin jurisdiction ≠ location permission) |
| `src/modules/storage/storage.routes.js` | public-image sanitisation block: fail-closed 415, `.orig` retention (0600), dual-row `$transaction`, response fields |
| `src/modules/posts/post.routes.js` | (location-privacy task) create/feed/detail serializers |
| `src/modules/moderation/moderation.routes.js` | (location-privacy task) resolve `targetUpdated` → `publicPostView` |
| `test/security.integration.test.js` | fixture upgrade only — `PNG_BYTES` magic-byte stub → genuine metadata-free 1×1 PNG (every assertion unchanged; §6.2) |
| `test/phase1.location-privacy.integration.test.js` | LOC-10 rewritten to the approximate contract; §C/LOC-4/LOC-8/LOC-11/LOC-12 comments updated |

**Added (untracked):**

| File | Purpose |
|---|---|
| `src/lib/imageSanitizer.js` | EXIF/metadata stripper (§3.2) |
| `src/lib/locationPrivacy.js` | location serializer (audience table + `exactLocation` reserved-docs updated) |
| `src/lib/postSanitizer.js` | identity masking (location-privacy task) |
| `scripts/sanitize-public-images.js` | backfill remediation script, dry-run default (§4.3) — **not executed** |
| `test/phase1.admin-location.integration.test.js` | ADM-1…ADM-6 (correction 1) |
| `test/phase1.evidence-exif.integration.test.js` | EXIF-1…EXIF-9 (correction 2) |
| `test/phase1.govt-status-response.integration.test.js` | GSR-1…GSR-4 (correction 3) |
| `test/phase1.location-privacy.integration.test.js`, `test/phase1.anonymous-privacy.integration.test.js` | prior location-privacy suites |
| `PHASE_1_LOCATION_PRIVACY_REPORT.md` | updated (§0/§2C/§4.5/§6/§7/§10/§11/§12) for the resolved decision |
| `PHASE_1_LOCATION_PRIVACY_CORRECTIONS_REPORT.md` | this document |

**Explicitly untouched:** `PHASE_2_IMPLEMENTATION_LOG.md` (pre-existing M4 edit), `prisma/schema.prisma`, `prisma/migrations/**`, KYC, NGO/initiative/volunteer, M4 code, production configuration/secrets.

---

## 6. Verification — §5 battery, exact results

All integration runs used `TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test` (guarded local test DB). Each count below is the final `node --test` summary of that exact command; no command was reported passed without its completed output.

### 6.1 Commands, counts, exit codes

| # | Command | tests | pass | fail | skip | cancel | duration | exit |
|---|---|---|---|---|---|---|---|---|
| 1 | `node --test --test-concurrency=1 test/phase1.admin-location.integration.test.js` | 6 | **6** | 0 | 0 | 0 | 33.4 s | **0** |
| 2 | `node --test --test-concurrency=1 test/phase1.evidence-exif.integration.test.js` | 9 | **9** | 0 | 0 | 0 | 33.0 s | **0** |
| 3 | `node --test --test-concurrency=1 test/phase1.govt-status-response.integration.test.js` | 4 | **4** | 0 | 0 | 0 | 33.0 s | **0** |
| 4 | `node --test --test-concurrency=1 test/phase1.location-privacy.integration.test.js` | 17 | **17** | 0 | 0 | 0 | 33.6 s | **0** |
| 5 | `node --test --test-concurrency=1 test/phase1.anonymous-privacy.integration.test.js` | 24 | **24** | 0 | 0 | 0 | 33.5 s | **0** |
| 6 | `node --test --test-concurrency=1 test/security.integration.test.js` | 60 | **60** | 0 | 0 | 0 | 34.4 s | **0** |
| 7 | `node --test --test-concurrency=1 test/m2.abuse.integration.test.js` | 31 | **31** | 0 | 0 | 0 | 40.9 s | **0** |
| 8 | `npm run test:unit` | 315 (41 suites) | **315** | 0 | 0 | 0 | 4.3 s | **0** |
| 9 | `node --test --test-concurrency=1 test/*.test.js` (full) | 560 (49 suites) | **560** | 0 | 0 | 0 | 466.6 s | **0** |
| 10 | `npx prisma validate` | — | `The schema at prisma/schema.prisma is valid 🚀` | — | — | — | — | **0** |
| 11 | `node --check` × 14 changed/new `.js` files | — | 0 failures | — | — | — | — | **0** |
| 12 | `git diff --check` | — | clean | — | — | — | — | **0** |

Representative real output (full suite):

```
ℹ tests 560
ℹ suites 49
ℹ pass 560
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 466603.215079
EXIT=0
```

Baselines: 524 (before the location-privacy task) → 541 (+17 LOC) → **560** (+6 ADM, +9 EXIF, +4 GSR). No existing test was removed, skipped or weakened.

### 6.2 Test-side fixes made during verification (transparency)

None of these weakened an assertion — each corrected a fixture or an assumption in **new/updated** tests, or upgraded a fixture:

1. **ADM:** the fixture reporter needed a verified KYC row (`requireKycVerified` gates `POST /moderation/report`).
2. **ADM-3:** first draft assumed an admin can call moderation resolve — `requireRole('MODERATOR')` compares the literal DB `role`, so admins are (pre-existingly) refused. The test now **asserts that 403** (no side door, refusal leaks nothing, report stays pending) and sweeps the resolve response through the fixture moderator.
3. **ADM-4:** notification lookup now selects by payload (`postId` + `govtStatus`) instead of `findFirst`, which could return an earlier test's notification for the same post.
4. **EXIF:** `U.ownerToken` was never assigned (all uploads 401'd) — set in `before()`; EXIF-2's "fixture carries tEXt" assertion corrected — the PNG fixture carries `IHDR/eXIf/IDAT/IEND`, and the device serial lives **inside** the `eXIf` payload (the assertion now proves that instead).
5. **GSR:** Post requires `description`; `govtStatus` defaults to `"none"` (not `null`) — fixture/assertions corrected.
6. **Security suite fixture upgrade:** `PNG_BYTES` was a magic-byte stub (PNG signature + ASCII) that the pre-sanitisation path accepted on sniffing alone; the test itself is named *"storage upload accepts a genuine PNG"*. It is now a genuine metadata-free 1×1 PNG (`IHDR/IDAT/IEND`, sanitizer reports `changed:false`, byte-identical). **Every assertion in the 60-test suite is unchanged**; `security.unit.test.js`'s own sniff-only copy was left alone.

### 6.3 New-suite coverage map

| Suite | Tests | Covers |
|---|---|---|
| `phase1.admin-location` (ADM-1…6, port 4391) | 6 | admin management unchanged; admin approximate on status+listing; admin-reachable surface sweep; in-jurisdiction responder behaviour + notification; forbidden set; citizens/moderators approximate + DB integrity |
| `phase1.evidence-exif` (EXIF-1…9, port 4392) | 9 | JPEG/PNG/WebP sanitisation on **actual response bytes** (segment/chunk parsers in the test itself); public≠original; owner-only original; 0600 + private row; fail-closed 415 with dir-listing/row-count invariants; clean passthrough; private untouched; post relationship + original can never attach |
| `phase1.govt-status-response` (GSR-1…4, port 4393) | 4 | anonymous status update → approx-only response + owner-notified-not-responder + DB intact; non-anon exact compatibility; forbidden set (no coordinates/notifications/mutations); validation + omitted-note `null` semantics |

Fixtures are **synthetic**: a flat 64×48 canvas with a hand-built EXIF block carrying GPS `20.2961 / 85.8245`, Make `FixMySyntheticCam`, model `SYNTH-TEST-0001`, serial `SERIAL12345`, embedded as base64. **No real citizen photograph was ever used.** (PIL cannot serialise a GPS IFD, so the TIFF was hand-built little-endian and passed through `exif=` — verified by PIL read-back and `identify -verbose` during development.)

---

## 7. Missing capabilities (documented, deliberately NOT implemented)

### 7.1 Audited exact-location field-response endpoint
If field responders ever need the precise point, it must be a **separate, explicitly authorised and audited capability**, never a re-widening of an existing response. Required architecture (for a future review):
- new single-issue route (e.g. `GET /govt/posts/:id/location`) — **not** a serializer change to any existing route;
- `authRequired` → dedicated rate limit → role check → `isPostInJurisdiction` **without** the admin jurisdiction bypass if policy §E (admins approximate) is to hold;
- a per-post operational justification (assignment/dispatch record) — this needs a schema/workflow concept the backend does not have today;
- an audit row per access (who/when/which post), reviewable like moderation actions;
- response contains coordinates only, still masked for identity.
`exactLocation()` remains exported as the single documented seam; it has zero call sites and must not be called from any current route.

### 7.2 Admin location permission
If administrators ever need exact coordinates, it must be a **distinct auditable permission** (per-post grant or access-audit), not a by-product of unrestricted jurisdiction. No such permission, and no broad/unrestricted location endpoint, was added — per the brief, the architecture is documented instead of faked.

---

## 8. Remaining limitations (honest list)

1. **Pre-existing public uploads** may still carry EXIF GPS until the §4.3 backfill runs (documented, not executed).
2. **PDF** uploads: XMP/document metadata is not stripped (PDF out of scope for the image sanitizer).
3. **GIF**: no EXIF carrier exists in the format, but GIF comment/application-extension text is not stripped.
4. **WebP**: the `VP8X` extended header is retained (canvas dimensions); only the EXIF/XMP feature flags and chunks are removed. **JPEG**: ICC colour profile (`APP2`) is retained for fidelity — it can contain descriptive text tags but no GPS; PNG ancillary colour chunks (`gAMA`, `sRGB`, `pHYs`) likewise retained.
5. **Fail-closed rejections:** a structurally unusual-but-valid image the walker cannot parse is refused with 415 rather than published unverified — a deliberate trade-off (refuse > publish unverified). The original is never published on processing failure.
6. **Stripping is lossy for metadata by design** — the preserved `.orig` keeps the evidence complete, owner-only.
7. **Rounding ≠ anonymity** (unchanged): distinctive descriptions, landmarks, photographs and cross-endpoint correlation survive 2-dp coarsening — see `PHASE_1_LOCATION_PRIVACY_REPORT.md` §10.
8. **No deployment-readiness claim** is made; nothing is committed.

---

## 9. §4 cross-surface re-inspection (leak check via alternate shapes / direct file access)

Re-inspected by code reading and re-verified by the HTTP suites; surfaces that do not exist are stated as such rather than claimed as covered.

| Surface | Route/event | Post-shape serialiser | Verified by |
|---|---|---|---|
| Feed | `GET /posts` | `publicPostView` per row | LOC-2, LOC-6 sweep, ADM-3 |
| Detail | `GET /posts/:id` | `optionalAuth` → owner/public branch | LOC-3, LOC-7/8, ADM-3 |
| Create | `POST /posts` | `publicPostView` | LOC-1 |
| Govt listing | `GET /govt/posts` | `map(publicPostView)` | LOC-4, ADM-2 |
| Govt status | `POST /govt/posts/:id/status` | `publicPostView` | LOC-10, GSR-1…4, ADM-2/4 |
| Moderation resolve | `POST /moderation/reports/:id/resolve` | `targetUpdated` → `publicPostView` (post targets) | LOC-5, ADM-3 (via moderator) |
| Evidence public URL | `GET /files/:name` (public dir) | serves the **sanitised derivative** only | EXIF-1…4 (bytes parsed in-test), fileAccess green |
| Evidence original | `GET /files/:name` (`.orig` private row) | owner-only; anonymous/other users get the same 404 as nonexistent | EXIF-4 |
| Direct file access | filesystem | originals 0600 in `uploads/private/`; public 0644 carries no GPS | EXIF-5, fileAccess green in full run |
| Notifications | `notifications.data` | `postId` / `govtStatus` / `govtNote` only — no coordinates | GSR-1, LOC-10 (payload scans) |
| MQTT push | `user/<id>/inbox` | same payload as notifications | prior inventory, unchanged |
| WebSocket | `ws-server.js` | **no post payload at all** (`lat`/`lng` refs: 0) — static inspection; ws suites green in the full run |
| Comments | `GET/POST /comments…` | comment rows only (`select: { id, userId, description }`) — never a post object | code inspection + LOC-6 sweep |
| Votes | `POST /votes/:postId` | `{ postId, score }` only | code inspection |
| Moderation queue | `GET /moderation/reports` | Report rows, no post include | code inspection |
| Admin routes | `/admin/users…` | user administration — **never queries posts** | code inspection + ADM-1 |
| Search | — | **route does not exist** (no `radius`/`bbox`/`nearby`/`st_distance` anywhere in `src/`) | inventory |
| Export / download report | — | **route does not exist** (only `Content-Disposition` for uploaded files) | inventory |
| Raw SQL over posts | — | none (`$queryRaw` only `SELECT 1` health check) | inventory |

**Conclusion:** no alternate-shape or direct-file-access leak was found on any existing surface; exact coordinates of an anonymous post are reachable from exactly one place — the authenticated author reading their own report (`ownerPostView`). Non-existing surfaces are reported as non-existing, not as "covered".

---

## 10. Verification & boundaries

- Worked only on `feat/gap-closure-production-readiness`. HEAD is still `688f64d`; **no commit, no push, no merge, no deploy, no Roxy/production touch.**
- Only the guarded local test database `fixmyindia_test` was used. No migration, seed or destructive operation; the backfill script was **not** executed.
- `PHASE_2_IMPLEMENTATION_LOG.md`, KYC, NGO/initiative/volunteer, M4 code and the Prisma schema were not modified.
- Authentication, `govtOnly`, `resolveGovtScope`, `isPostInJurisdiction`, moderation allowlists and rate limits were not weakened — re-asserted by ADM-5/GSR-3/LOC-11 and the 60-test security + 31-test M2 abuse suites.
- Test commands and their exact counts/exit codes are in §6.1; nothing was reported as passed without completed output.

**Stop after implementation and verification. Awaiting independent review before any commit, push or deployment.**
