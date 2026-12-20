# Phase 1 — Final Verification and Production Upload Inventory

**Repository:** `/home/shakti/Desktop/fixmyindia-backend` · **Branch:** `feat/gap-closure-production-readiness` · **Date:** 2026-12-19
**Method:** independent re-verification from source, file bytes and freshly executed tests. Previous implementation reports were treated as claims, not evidence. Everything not verifiable from this machine without touching production is marked **UNKNOWN**.
**Boundaries honored:** no commit/push/merge/deploy; no connection to Roxy or any production server; no upload file was modified, moved, renamed, deleted or reprocessed; no secret values printed (environment variables are referenced by name only); both backfill scripts were run **dry-run only**, never with apply flags.

---

## 1. Executive summary

| # | Question | Answer |
|---|---|---|
| Q1 | Is the new upload sanitisation implementation actually working? | **Yes.** The keep-list sanitizer (`src/lib/imageSanitizer.js`) re-walks and verifies its own output; an adversarial metadata probe against current code reports **0 leaks**; the upload route fails closed on every error path. Confirmed by code inspection + fresh test runs (§3, §4). |
| Q2 | Are all public upload paths protected? | **Yes.** There is exactly one file-writing route (`POST /storage/upload`), its allow-list is 4 image types + PDF, images are sanitised before publication, public PDFs are refused `415`, and no other code path in `src/` writes files or creates `Upload` rows. |
| Q3 | Are existing files still potentially exposed? | **On this machine: no — there are no existing files** (`uploads/` is empty, §6). In any deployment that still has pre-split public files: **yes, potentially** — they are served as-is until the (proven but deliberately unexecuted) backfill runs. Production state: **UNKNOWN** (no production access). |
| Q4 | Where are existing files actually stored? | Local filesystem only. Mechanism: Docker **named volume `uploads` mounted at `/app/uploads`** (production compose) — no S3/object store anywhere in code or config. Physical host/path of production storage: **UNKNOWN** (not in repository configuration). |
| Q5 | Can we identify the production upload storage without accessing production? | **Mechanism yes, location no.** The repository documents *how* production stores uploads (named volume, README §9.3) but never *where* (no host, no path, no endpoint). Marked UNKNOWN rather than guessed. |
| Q6 | Is the backfill script safe enough for a future controlled remediation? | **Yes, with the documented controls** — dry-run default, two-gate `--apply --confirm`, loopback-only environment guard, preserve-first originals, verified rollback, idempotent/resumable, fault-injection tested. Final test confirmation in §4. |

Headline numbers: probe `TOTAL LEAKS: 0`; static checks clean (`prisma validate` 0, `node --check` 26/26, `git diff --check` 0); test battery results in §4.

---

## 2. Repository state (Task 1)

- **Branch:** `feat/gap-closure-production-readiness`
- **HEAD:** `688f64d8f446c7f503bc1f30b665805ec6082a7d` — *"feat(phase2-m4): scale — indexes, pool bounds, fan-out batching, WS socket index, cursor pagination, block check N+1 fix"*, committed 2026-12-17 22:07 (reflog). **No new commits** during this or the previous audit session; `git stash list` empty.
- **No commit, push, merge or deployment was performed** — HEAD and reflog prove nothing was recorded; no deploy command was run.

> **Historical snapshot — not current status:** the counts and file lists in this section were captured during this verification session, *before* the closure session recorded in `PHASE_1_CLOSURE_REPORT.md`. That session subsequently modified `src/modules/storage/paths.js` (the R-1 fix, documented in §9.1 below), bringing the tree to **11 modified** files as of the closure report's §9 "Git status at close", and later sessions added further untracked files (e.g. `PHASE_1_PRODUCTION_INVENTORY_RUNBOOK.md`). The figures below remain accurate **for their snapshot date only** — current status comes from `git status`, never from this section.

**Modified (10):**

```
 M PHASE_2_IMPLEMENTATION_LOG.md      (pre-existing edit from an earlier session — not touched by this audit)
 M README.md                          (§9.12 upgrade procedure, earlier session)
 M scripts/backfill-uploads.js        (legacy classifier rewrite, earlier session)
 M src/modules/govt/govt.routes.js    (earlier privacy phases)
 M src/modules/moderation/moderation.routes.js
 M src/modules/posts/post.routes.js
 M src/modules/storage/storage.routes.js
 M src/server.js                      (413 mapping)
 M test/fileAccess.integration.test.js (legacy-backfill test updated to the new CLI contract)
 M test/security.integration.test.js
```

**Untracked (expected — the Phase 1 work product):** `scripts/sanitize-public-images.js`, `src/lib/imageSanitizer.js`, `src/lib/locationPrivacy.js`, `src/lib/postSanitizer.js`, `test/fixtures/`, `test/helpers/containers.js`, 10 `test/phase1.*.test.js` suites, and the report/audit Markdown files (`PHASE_1_*`, `FUNCTIONAL_COMPLETENESS_AUDIT.md`).

**Unexpected changes: none.** The working-tree set is exactly the accumulated Phase 1/Phase 2 documentation-and-test work described by the earlier sessions; no stray edits, no lockfiles, no `.env` change (`.env` is git-ignored and was never printed).

---

## 3. Actual implementation findings (Task 2)

### 3.1 The sanitizer — `src/lib/imageSanitizer.js` (798 lines)

Design (read in full): **keep-list, not drop-list** — only explicitly-safe regions survive; anything unrecognised is dropped (ancillary) or the file is rejected (structurally unknown); every format **re-walks its own output** and must be a fixed point before anything is returned as publishable (lines 30–40).

| Format | Keep / drop / reject (line refs) | Verified behaviour |
|---|---|---|
| **JPEG** | `jpegSegmentKept()` lines 150–170: keep only exact JFIF APP0 (length must equal 14 + 3·x·y thumbnail bytes), APP2 `ICC_PROFILE`, exact 12-byte APP14 Adobe, coding segments; **drop** COM, APP1 (EXIF/XMP), APP13, all other APPn, everything after EOI (walkJpeg lines 175–275); **reject** reserved/unknown marker codes (line 220). Two-pass verify lines 277–293 | Entropy scan data copied byte-for-byte (lossless); unknown marker → `{ok:false}` → route answers 415, publishes nothing |
| **PNG** | Tables lines 110–120: drop `eXIf/tEXt/zTXt/iTXt/tIME` **and every unlisted ancillary chunk**; keep-list = IHDR/PLTE/IDAT/IEND + rendering chunks byte-for-byte with original CRCs; **reject** unknown *critical* chunks (line 349), IHDR/PLTE/IEND violations, trailing bytes dropped (line 367). Two-pass lines 371–385 | A private `prVt`/unknown `zzQx` chunk carrying GPS text is dropped (probe); a decoder cannot skip an unknown critical chunk → rejected, never "repaired" |
| **WebP** | Tables lines 123–135: keep `VP8/VP8L/VP8X/ALPH/ANIM/ANMF/ICCP/CICP/CGAC`; drop `EXIF`, `XMP ` and **every unknown RIFF chunk**; VP8X flags recomputed so they advertise exactly what remains (lines 442–451), reserved bits cleared; bytes past the declared RIFF size dropped; two-pass + byte-stability lines 460–480 | An `GPSd`/`META` chunk or a VP8X byte lying about dropped metadata cannot survive |
| **GIF** | Strict block walk lines 593–723: comment (0xFE) and non-loop application extensions dropped (Adobe `XMPData` lives here); NETSCAPE/ANIMEXTS kept only in canonical 6-byte form — extra sub-blocks **rebuilt away** (lines 653–663); full 11-byte app-id compared (line 642, so `NETSCAPEXYZ` never passes); **reject** plain-text extension (line 674), unknown extension labels (line 677), non-canonical GCE (line 626); trailing bytes after trailer dropped (line 715). Every frame's LZW stream is decoded and must yield exactly width×height pixels — in input **and** output (`gifLzwPixelCount` lines 516–585, called at 701; output re-walk lines 737–742) | Malformed/truncated/corrupt GIFs are rejected with a named reason — no bytes published; animation, frame delay and loop control preserved byte-for-byte |
| **PDF** | Not handled here by design (lines 95–102): byte-safe XMP//Info/incremental-update removal needs a maintained library the repo does not have | Public publication restricted at the route (below); private PDFs unaffected |

`dispatch()` (751–764) returns `{ok:false, reason:'unsupported_mime'}` for anything else — fail closed.

**Independent probe (re-run this session):** `node /tmp/opencode/audit2-probe.js` → **`TOTAL LEAKS: 0`** (exit 0). It crafts adversarial inputs per format (GPS marker hidden in unknown PNG/WebP chunks, lying VP8X flags, foreign app-extension labels, trailing bytes, JFIF thumbnail tricks) and greps the *output bytes* for the marker; allowed regions (ICC, exact JFIF/Adobe, frame timing) are asserted to survive.

### 3.2 The upload route — `src/modules/storage/storage.routes.js` (331 lines)

- **Auth + rate limit:** `POST /upload` requires `authRequired` (line 77); `/storage` is behind `sensitiveLimiter` (`src/server.js:139`).
- **Fail-safe default visibility:** undeclared visibility = `private` (lines 26–34) — an upload is never world-readable by accident.
- **Staging:** multer disk-storage writes into `uploads/private/` first (lines 38–47); declared MIME must be on the allow-list (lines 57–64), then `validateUpload()` re-checks extension **and magic-byte content** against the claim (`src/lib/fileType.js:67–88`; sniffing lines 30–60). The stored extension is rewritten to the *verified* content's extension (lines 139–152).
- **Public PDF restriction:** lines 127–133 → `415 {reason:'pdf_publication_restricted'}`, staged file discarded, nothing persisted.
- **Sanitisation before publication:** lines 183–217 — for public images, `sanitizeImage()` is called inside try/catch; **an exception behaves exactly like `{ok:false}`** (lines 193–200): staged file discarded, `415 image_sanitization_failed:exception`, and it can never fall through to the placement branch that would move unsanitised bytes into `public/`.
- **Original preservation:** when bytes changed, the original is renamed to `uploads/private/<name>.orig<ext>` and chmod `0600`; the sanitised derivative is written to `public/` at `0644`; any placement failure discards **both** files (lines 224–254) so a half-published pair is never addressable.
- **Database transaction:** both rows (public derivative + private original) are created in one `$transaction` (lines 263–282); on row failure both rows are deleted and both files discarded (lines 294–309). The row — never the path — is what later authorises reads.
- **Size limit:** multer 10 MB (line 52); `MulterError/LIMIT_FILE_SIZE` mapped to `413 PAYLOAD_TOO_LARGE` (`src/server.js:170–173`), partial file removed by multer, nothing published.
- **Response:** `originalPath` is disclosed only to the uploader (lines 320–327) — the sole disclosure site, never persisted or re-emitted (grep across `src/`).

### 3.3 Serving — `src/modules/storage/fileRoutes.js` (304 lines)

- Name validated before any path join (lines 181–183); `realpath` containment inside the uploads root defeats symlink escape (lines 88–108).
- **Classification only from the `Upload` row** (line 193): no row → 404 even if bytes exist (lines 202–205); private → owner or participant of *every* referencing conversation with no block in either direction and a fresh account-status check (lines 114–147, 212–227).
- Credentials verified **before** any file lookup (lines 152–173) → 401 cannot become an existence oracle; every denial is one identical 404 (lines 229–238).
- Headers: `nosniff`, Content-Type from the **recorded** MIME (never the requester), `public, max-age=86400` vs `private, no-store` + `Vary: Authorization` (lines 254–275); all denials are `no-store` (lines 75–81).
- **No `express.static` anywhere** (grep of `src/`): the only byte-stream is `fileRoutes.js:285`.

### 3.4 Can any path publish an unsanitised file? — No

- `grep upload.create` across `src/` + `scripts/`: rows are created only by `storage.routes.js` (the sanitising route) and the two operator backfill scripts (gated, §8); tests create fixture rows only.
- `grep writeFile|promises.rename` across `src/`: **only `storage.routes.js`.**
- Allow-list is exactly 4 images + PDF (`fileType.js:9–15`); images → sanitised, PDF → 415 for public; therefore **every public upload passes through sanitisation or is refused**.
- Reference endpoints cannot smuggle a private/unsanitised file into a public surface: `avatarPath` and `imageUrl` must resolve to an `Upload` row with `visibility='public'` (`user.routes.js:316–327`, `post.routes.js:63–74`); `mediaUrl` must reference an upload **the sender owns** (`chat.routes.js:289–306`). Notifications/WebSocket carry IDs only (`chat/notify.js:23–27`).
- KYC documents are **never written to disk** — in-memory multer (`user.routes.js:21`), validated (`480–492`), forwarded to the provider.

**Bypasses / incomplete guarantees found:** none at the code level. The residual exposures are *existing-file* exposures (§7), not route bypasses.

### 3.5 Recovery after interrupted processing

- A crash between file placement and row creation leaves bytes **without a row** → 404 (fail closed); residue is listed by the backfill scripts as orphans (`sanitize-public-images.js:275` `orphaned_staging_file`; `backfill-uploads.js` orphan bucket) — **listed, never auto-deleted**.
- Both scripts resume: existing original re-verified byte-for-byte and reused (`backfill-uploads.js:714/725`, `sanitize-public-images.js:483–491`); missing row repaired from verified bytes (`sanitize-public-images.js:447` `repairRow`, `backfill-uploads.js:800` `create-row`); an interrupted publish is auto-finished only when every byte proves the history (`backfill-uploads.js:828` `finish-publish`).
- Race guards: `source_changed_since_plan` / `target_appeared_concurrently` (`backfill-uploads.js:780–782`) turn concurrent modification into a clean per-file failure.

### 3.6 Schema

`prisma/schema.prisma:455–465` — `Upload { storageName @unique, visibility, ownerId?, mimeType, sizeBytes }`; comment block (447–453) states the row is the sole authorisation source. `npx prisma validate` → **valid (exit 0)**.

---

## 4. Independent test results (Task 3)

**Database separation (verified without printing values):** `.env` provides only `DATABASE_URL` (database name `fixmyindia`); `TEST_DATABASE_URL` is **not** in `.env` — it is injected per command as `postgresql://…@localhost:5432/fixmyindia_test`. The two differ (different database names; `test/helpers/testDbGuard.js:63–67` additionally *refuses* to run if they were equal, line 20–24 refuses if unset, line 49–54 requires "test" in the name, line 57–61 loopback-only). Integration suites therefore cannot fall back to the dev database.

Command pattern (serial, guarded):

```bash
TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test \
  node --test --test-concurrency=1 <files…>
```

**All results below are INDEPENDENT** — freshly executed by this verification session (2026-12-19) from the current working tree, not copied from any previous report. Logs: `/tmp/opencode/verify/` (one per group + `summary.txt`).

**Battery:** `bash /tmp/opencode/verify/run-battery.sh` — five serial groups, each `node --test --test-concurrency=1 <files…>` with `TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test` exported (test DB differs from the dev `DATABASE_URL` database `fixmyindia`; `testDbGuard` refuses equality/non-test targets).

| # | Group (command scope) | tests | pass | fail | skip | cancelled | exit | duration | log |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `evidence_privacy` — 5 `test/phase1.evidence-privacy-*` files (gif, publication, faults, backfill, classify) | 70 | 70 | 0 | 0 | 0 | **0** | 127.95 s | `evidence_privacy.log` |
| 2 | `location_privacy` — `phase1.location-privacy` + `phase1.admin-location` + `phase1.govt-status-response` | 27 | 27 | 0 | 0 | 0 | **0** | 100.65 s | `location_privacy.log` |
| 3 | `anonymous_privacy` — `phase1.anonymous-privacy.integration` | 24 | 24 | 0 | 0 | 0 | **0** | 33.87 s | `anonymous_privacy.log` |
| 4 | `fileaccess_security` — `fileAccess.integration` + `security.integration` | 72 | 72 | 0 | 0 | 0 | **0** | 99.59 s | `fileaccess_security.log` |
| 5 | `full_suite` — `test/*.test.js` (every suite, serial) | **630** | **630** | **0** | **0** | **0** | **0** | 610.96 s | `full_suite.log` |

- **Exact full-suite totals:** `tests 630 · suites 49 · pass 630 · fail 0 · cancelled 0 · skipped 0 · todo 0 · duration_ms 610958.604839` (verbatim `ℹ` block at the end of `full_suite.log`). Zero `✖` lines in any log.
- **No hanging, failed, skipped or cancelled tests.** The suite finished normally (610.96 s ≈ the prior independent baseline of 606.53 s); no test timed out and no run was killed. The only "skip" wording anywhere is a test *asserting* the guard refuses to skip (`missing TEST_DATABASE_URL is a HARD FAILURE, never a skip`) — actual `skipped = 0`.
- **Group 4 note:** groups 1–4 are subsets also contained in group 5; they were run separately (before the full suite) as focused evidence. Group 5 ran exactly once in this session — no duplicate full-suite runs.
- Group totals (70+27+24+72 = 193) overlap with the full suite by design and are not additive to 630.

**Independence statement:** these numbers were produced by this session's own commands and logs. Numbers in earlier documents (e.g. `PHASE_1_EVIDENCE_PRIVACY_FINAL_AUDIT.md` reporting 630/630 at 606.53 s, or any OpenCode/agent-session summary) are *previously reported results* and are cited only as historical baselines — they were not reused as evidence here.

**Post-fix note:** the battery above ran **before** the boot-permission fix (`src/modules/storage/paths.js`, Inventory §9.1). After the fix, a targeted storage-suite run passed **144/144** and one complete suite passed **635/635** (630 + 5 new permission-regression tests), exit 0 — exact totals and logs in `PHASE_1_CLOSURE_REPORT.md` §5b–§5d. The 630 vs 635 difference is the new test file only; no pre-existing test changed count.

---

## 5. Upload storage architecture (Task 4)

**Type: local filesystem only.** No object store exists anywhere: `grep -riE '(s3|bucket|minio|aws-sdk|blob|gcs|azure|signed.?url|cloudfront|r2)'` across `src/`, `scripts/`, compose files, `.env.example` and `package.json` returns only unrelated uses of the word "bucket" (metric label buckets, report buckets). `multer.diskStorage` + `fs` are the only mechanisms (`storage.routes.js:38`).

| Aspect | Finding | Evidence |
|---|---|---|
| Storage directory | **Hardcoded relative path** — `<repo>/uploads` in dev, `/app/uploads` in the container. **No environment variable controls storage location** (no `UPLOAD_DIR`, no `S3_*` in `.env`/`.env.example` key names — only `DATABASE_URL`, secrets, MQTT/Redis/OTP/KYC/CORS/PORT variables exist) | `src/modules/storage/paths.js:19–21`; `.env.example` key list |
| Bucket reference | None — N/A for local FS | — |
| Public/private separation | **Yes, both physically and logically:** `uploads/public/` (0755, files 0644) and `uploads/private/` (0700, files 0600); the `Upload.visibility` row is the authoritative decision, directories are defence in depth | `paths.js:20–21, 45–52`; `README.md:2121` |
| Persistent vs ephemeral | **Persistent named volume:** compose mounts `uploads:/app/uploads` with the comment "Uploaded files MUST survive container replacement"; the container filesystem itself is ephemeral (`.dockerignore` excludes `uploads/` from the image) | `docker-compose.yml:126–130, 199–204`; `docker-compose.dev.yml:88–89`; `README.md:1935` |
| Old vs new uploads | **Same mechanism, different directory:** legacy files sit in `uploads/` root and keep working through the root fallback until the backfill moves them; new files go to `public/`/`private/` — same volume, same filesystem, same serving route | `paths.js:7–12`; `fileRoutes.js:88–89` |
| Production storage documented? | **Mechanism yes, location no:** README §9.2/§9.3 document the compose stack and volume; nothing in the repository names a production host, IP, path or endpoint. CI explicitly "never connects to production infrastructure" | `README.md:1869–1935`; `.github/workflows/ci.yml:11, 63–67` |

**Three environments, distinguished honestly:**

1. **Local development on Sylphy** (this machine — `hostname` = `sylphy`): storage = `/home/shakti/Desktop/fixmyindia-backend/uploads` (git-ignored, **empty**, §6); database `fixmyindia` (local). *Verified.*
2. **Roxy development/integration:** referenced only as an ops target — `README.md:2281` ("applying the healthchecks/PM2 procedure to the Roxy deployment itself is deployment-owner scope — no server was accessed or modified"). No storage path, volume or host configuration for Roxy exists in the repository → **storage location UNKNOWN; not accessed.**
3. **Actual production:** the *mechanism* is identifiable (docker compose with the named `uploads` volume at `/app/uploads`, README §9.2/§9.3); the *physical host/path* is **not** identifiable from safe configuration → **UNKNOWN.** Nothing was connected to.

---

## 6. Local upload inventory (Task 5)

Read-only inspection of `/home/shakti/Desktop/fixmyindia-backend/uploads`:

| Metric | Value |
|---|---|
| Total files (incl. hidden, incl. symlinks) | **0** |
| Total size | **0 bytes** (directory overhead 12 K) |
| Structure | `uploads/public/` (mode 0755, empty), `uploads/private/` (mode 0700, empty) — no root files |
| File-type distribution | N/A — no files |
| Public/private distribution | N/A — no files in either |
| Size / modification-date distribution | N/A — no files |
| Legacy-looking uploads (root-level pre-split files) | **None** — zero root files |
| Metadata detection | N/A — nothing to inspect; **no metadata claim is made** |
| Other upload-like directories in the repo | None (`find` for `uploads|upload|media|files` → only `./uploads`) |

**Conclusion:** the local uploads directory is **empty** — not "test data", not production data. (`uploads/` is `.gitignore`d, so it has never contained committed files; directory mtimes reflect test-suite runs today.) Per the task's warning, nothing here is assumed to resemble production; production contents are **UNKNOWN**.

---

## 7. Legacy metadata exposure findings (Task 7 §7)

- **Locally: no exposure possible** — zero files exist (§6), and a file without an `Upload` row is 404 regardless (`fileRoutes.js:202–205`).
- **By design, pre-split public files remain a real exposure *wherever they exist*:** the root fallback (`fileRoutes.js:88–89`) serves a legacy file as soon as it has a public row, byte-for-byte **unsanitised**, until `scripts/backfill-uploads.js` + `scripts/sanitize-public-images.js` are run. This is the acknowledged pending remediation (boundary: not executed here).
- **Whether such files/rows exist in production: UNKNOWN** — requires read-only inspection of the production `Upload` table and volume, which was out of scope and not attempted.
- **New uploads carry no leakable metadata** (probe 0 leaks, §3.1); the only retained regions are documented (ICC/iCCP colour profiles — standard practice, not scanned for descriptive tags).
- The pre-audit sanitizer version's exact initial leak count is **not reproducible** (untracked file, no VCS history) — recorded as an audit-record limitation in `PHASE_1_EVIDENCE_PRIVACY_FINAL_AUDIT.md` §2.1; the current version is probe-verified.

---

## 8. Backfill script safety assessment (Task 6)

Both scripts were read in full (current working-tree versions) and executed **dry-run only**. Neither was ever run with an apply flag in this session.

| Property | `scripts/sanitize-public-images.js` (920 lines) | `scripts/backfill-uploads.js` (1396 lines) |
|---|---|---|
| **Dry-run default** | Yes — dry run is default and read-only (header lines 21–23; only `--apply` switches mode, line 858) | Yes — `--dry-run` is the default and *overrides* `--apply` if both are given (lines 1333–1335, "the safe direction") |
| **Explicit confirmation** | `--apply` alone refuses with exit 2 before touching anything (lines 861–867) | Same two-line refusal, exit 2 (lines 1339–1344) |
| **Environment safeguards** | `assessEnvironment()` (lines 156–184): `DATABASE_URL` must be set and parse, **host must be loopback**, db name must not match `/prod/i`, `NODE_ENV` must not be `production` → any failure exits 2 *before* writes (lines 869–875) | Imports and applies the same `assessEnvironment` (line 175, 1346–1352) |
| **Existing original-file handling** | `O_EXCL` create (line 523); existing original only reused after byte-comparison **and** full row verification (`verifyOriginalFile` 483–491, `verifyOrigRow`); differing bytes/owner/mime/size → manual review, change nothing (`original_bytes_differ` 491 area; `backfill:552`) | Same discipline: `verifyOrigFile` (714), `verifyOrigRow` (725), `original_bytes_differ` → manual (552), `original_row_not_private`/`original_owner_mismatch`/`original_size_mismatch` buckets |
| **Missing database-record recovery** | `repairRow` mode: row missing but original verified → row repaired from verified bytes (line 447; BF-16 test) | `create-row` op: file correctly placed, row absent → row created (line 800) |
| **Rollback after partial writes** | On any failure after replacement: original bytes restored from snapshot, **restored bytes read back and compared** (lines 669–676 `restoredSha256`/`verifiedAgainstSnapshot`); restore failure → `CRITICAL`, delete nothing, list every retained copy (lines 689+, 841–848) | Same: verified rollback recorded at line 1177 (`rolledBack` with `restoredSha256`); `critical` bucket retains copies (details line 269) |
| **Idempotency** | Re-run: already-sanitised files are no-ops (mtime preserved — BF-5); originals never rewritten | `verify-placed` op (line 786): correct placement + consistent row → mode fix only, no hooks, no writes; second run of a finished job changes nothing (CL-7, CL-17 idempotence assertions) |
| **Malformed / unsupported file** | Bucketed to manual review, **never touched**: `unsupported_format` (318), `invalidMalformed` (352), `content_mime_mismatch` (329), `size_mismatch` (337); no row invented, nothing published | `unsupported_extension` (419), `public_invalid_malformed` (495), `row_conflict:*` (460–472), `duplicate_copies` (402 area) — all manual, all change-nothing; public PDF gets **no row** (fail closed → 404) |
| **Fault-injection coverage** | 24 tests BF-1…BF-23 (all 14 hook points, verified rollback, CRITICAL retention, CLI gates) | 17 tests CL-1…CL-17 (16 forward hooks, kill-window `finish-publish`, no-clobber, idempotence) — see §4 for run results |

**Verdict:** both scripts implement the required safety contract in code. Two independent residual caveats for a future run: (a) the **operator must review the dry-run report** (the gates enforce the flag, not the judgement); (b) `assessEnvironment` only recognises loopback targets — a production remediation therefore needs the documented local-shell procedure (README §9.12), not a tunnelled shortcut.

---

## 9. Confirmed issues

1. **Boot-time permission re-assertion was incomplete — RESOLVED in the closure session** (was: `README.md:1939`/`README.md:2121` claim "at boot the app enforces/re-asserts `0755`/`0700` (and file `0644`/`0600`)", but `ensureUploadDirs()` (`src/modules/storage/paths.js:45–52`) only mkdir'd with modes — masked by umask and *ignored for existing directories* — and chmod'd **only `private/`**; file modes were set only at write time (`storage.routes.js:232–248`) and never re-asserted at boot; the local `uploads/` root had drifted to `0775`). **Fix (this session):** `ensureUploadDirs()` now chmods all three directories (`root 0755`, `public 0755`, `private 0700`) and re-asserts `0644`/`0600` on every regular file directly inside `public/`/`private/` — best-effort, never following symlinks, never touching unclassified legacy root files (`src/modules/storage/paths.js:40–86`). **Evidence:** new regression suite `test/phase1.storage-permissions.unit.test.js` (5 tests — passes 5/5 on the fix, **3/5 fail against the pre-fix code**); local Docker smoke with a seeded wrong-mode volume + the fixed code: fresh container boots to `0755/0755/0700`, files `0644/0600`, bytes intact, ownership `100(app):101(app)` throughout; local uploads root healed `0775 → 0755`. README wording now matches actual behaviour (no README change needed). Severity was Low (defence in depth — the HTTP layer is the access control); no production/Roxy permissions were touched.
2. **Legacy remediation is still pending** — both scripts are proven but deliberately unexecuted against real data; any pre-split public files in a deployment remain unsanitised (§7). Not a defect — an outstanding, documented action.
3. **Stale operator instructions in the prior report** — `PHASE_1_EVIDENCE_PRIVACY_REMEDIATION_REPORT.md` §8 still shows the *old* bare `node scripts/backfill-uploads.js` invocation (the pre-rewrite script defaulted to apply — `git show HEAD:scripts/backfill-uploads.js` line 44 `const DRY_RUN = process.argv.includes('--dry-run')`). README §9.12 was corrected to the two-gate CLI; the prior report itself is intentionally left unedited as the audited artifact. **Do not follow its §8 verbatim.**

No other issue was confirmed. Everything else checked in §3 held under inspection.

---

## 10. Unknowns and information still needed

| # | Unknown | Why it can't be resolved here | What would resolve it |
|---|---|---|---|
| U-1 | Physical location of production upload storage (host/path) | Not present in any repository configuration; production access forbidden | Deployment-owner documentation or a read-only look at the production host's compose config |
| U-2 | Roxy's storage layout | README mentions Roxy only as an ops scope note; no config exists in the repo | Ask the deployment owner; do not guess |
| U-3 | Whether the production DB/volume contains legacy public rows (incl. PDFs) or unsanitised images | Requires read-only production DB/volume inspection — out of scope | A read-only `SELECT` on the production `Upload` table + a dry-run of the backfill against a production *copy* |
| U-4 | Contents/backup currency of the production `uploads` volume | Same as U-3 | Production-side inventory (read-only) |
| U-5 | Pre-audit `imageSanitizer.js` original bytes (to reproduce the initial leak count) | Untracked file, no commit, not retained on disk | None retroactively; fix = commit future changes so state is provable |
| U-6 | Whether the Roxy/production deployment runs this exact compose stack | Not verifiable from the repo | Deployment-owner confirmation |

---

## 11. Recommended next actions

1. **Controlled legacy remediation (when authorised):** back up DB + uploads as a pair (README §9.8), run both scripts **dry-run first** against the real target, review every manual-review bucket, then execute with the two gates (`--apply --confirm`) from a local shell per README §9.12. Order: classify (`backfill-uploads.js`) first, then sanitise (`sanitize-public-images.js`), re-run both dry-runs until clean.
2. **Read-only production inventory first** (U-3/U-4): a single `SELECT storageName, visibility, mimeType, sizeBytes, "createdAt" FROM "Upload";` plus a file count of the volume answers "are existing files exposed?" without touching anything.
3. **README §9.3 wording/code mismatch (Confirmed Issue 1) — RESOLVED in the closure session** by implementing the documented re-assertion in `ensureUploadDirs()` plus regression tests (see §9.1); no wording change was needed.
4. **Keep the test guardrails in CI** — `testDbGuard` + `TEST_DATABASE_URL` separation is what makes accidental dev/prod writes impossible; do not weaken it.
5. **Commit the Phase 1 work product** when reviewed (10 modified + untracked files *as of this report's §2 snapshot* — 11 after the closure session's R-1 fix per §9.1, more since; see the snapshot label in §2) so the sanitizer/backfill state becomes provable from VCS (addresses U-5 for the future).

---

### Verification provenance

- Probe: `node /tmp/opencode/audit2-probe.js` → `TOTAL LEAKS: 0` (exit 0)
- `npx prisma validate` → valid (exit 0) · `node --check` × 26 changed/untracked JS → 0 failures · `git diff --check` → exit 0
- Test battery: exact commands, counts and exit codes in §4; logs in `/tmp/opencode/verify/`
- Git: branch/HEAD/status/reflog captured in §2; no commit/push/merge/deploy; stash empty
- Secrets: environment variables referenced by name only; no `.env` value printed; no external connection attempted
