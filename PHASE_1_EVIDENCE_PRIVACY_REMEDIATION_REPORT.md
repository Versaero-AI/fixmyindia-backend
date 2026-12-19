# Phase 1 — Evidence Privacy Remediation (Final) — Report

**Branch:** `feat/gap-closure-production-readiness` (HEAD `688f64d`, everything below **uncommitted** — no commit, no push, no merge, no deployment)
**Scope:** §1 backfill script, §2 GIF sanitizer, §3 PDF metadata policy, §4 fail-closed publication proof, §5 fault-injection backfill suite, §6 verification battery, §7 this report.
**Governing standard:** *"No public evidence file should expose sensitive metadata, and no remediation operation should destroy or silently lose original evidence."* Where a format cannot be safely sanitised, its public publication is restricted and the limitation is stated rather than worked around.

---

## 1. Original vulnerabilities

As of the start of this task (after the earlier, separately-reported location-privacy corrections), the following remained:

| # | Vulnerability | Consequence |
|---|---|---|
| V-1 | **Existing public uploads were never remediated.** The upload route sanitises *new* public images, but files uploaded before that change still sit in `uploads/public/` and are served world-readable at `GET /files/<name>` with whatever metadata they were uploaded with. API-level coordinate masking (`src/lib/locationPrivacy.js`) only protects DB columns — the coordinates live *inside* the photograph. | Any pre-existing public evidence image re-identifies the exact incident location, device identity (Make/Model/serial) and capture time, defeating every API rounding rule. |
| V-2 | **GIF was not covered.** `image/gif` was not in the sanitizer's `SANITIZABLE` set, so public GIFs were published byte-as-uploaded: comment extensions (free-form text — GPS strings, serial numbers), Adobe XMP application extensions (`XMPData`), plain-text extensions, and arbitrary trailing bytes after the trailer. GIF has no EXIF at all, so any policy keyed on "EXIF present" would call a dirty GIF *clean*. | Metadata-bearing GIF evidence published verbatim; animation made the format attractive for exactly the evidence that must not leak. |
| V-3 | **PDF publication was unrestricted.** A public PDF was published with its full XMP packet, `/Info` document dictionary (Author, Title, Producer, CreationDate), GPS/identity fields, embedded-file streams, and **incremental-update history** (earlier revisions of an edited document remain recoverable). No maintained PDF library is a dependency, and byte-level string replacement/deletion corrupts cross-reference tables while often leaving metadata reachable in the remaining revisions. | World-readable identity/location data and document history on every public PDF. |
| V-4 | **Sanitizer exceptions were not contained.** `sanitizeImage()` was called unguarded inside the async route handler. A throw would reject the handler (Express 5 forwards it to the global handler → bare 500) and leave the staged file in `uploads/private/` as permanent residue — the fail-closed 415 contract did not hold for the exception path. | Wrong status code, unbounded private-dir residue, no proof the original could not fall through to publication. |
| V-5 | **Oversized uploads answered 500.** Multer's `LIMIT_FILE_SIZE` error carried no HTTP status, so the global handler answered a bare 500 instead of 413. | Incorrect client contract; no explicit "size limit" signal. |
| V-6 | **No fail-closed proof existed.** No test drove sanitizer exceptions, database failures or storage failures through the real handler, and the backfill had no fault-injection coverage. | The privacy claims rested on happy-path tests only. |

## 2. Files changed by this remediation

| File | Change |
|---|---|
| `src/lib/imageSanitizer.js` | **§2** — GIF support added to `SANITIZABLE` and `dispatch()`: strict block walker `walkGif()`, `gifSubBlockEnd()`, `gifConcatSubBlocks()`, strict LZW verifier `gifLzwPixelCount()`, two-pass `sanitizeGif()` (build → re-walk + decode-verify output). Header documents all four formats + the PDF policy. (File also contains the earlier JPEG/PNG/WebP sanitizer from the location-privacy task, already reported.) |
| `src/modules/storage/storage.routes.js` | **§3** — public `application/pdf` uploads are refused with `415 {reason:'pdf_publication_restricted'}` (staged file discarded, nothing persisted); private PDFs unchanged. **§4** — `sanitizeImage()` wrapped in try/catch: an exception behaves exactly like `{ok:false}` → staged file discarded → `415 {reason:'image_sanitization_failed:exception'}`; it can never fall through to the placement branch that would move unsanitised bytes into `public/`. |
| `src/server.js` | **§4** — global error handler maps `MulterError`/`LIMIT_FILE_SIZE` → `413 PAYLOAD_TOO_LARGE` (multer already removes its own partial file; nothing is published). |
| `scripts/sanitize-public-images.js` | **§1** — new backfill (see §4 below). Read-only dry-run default, two-gate `--apply`, preserve-first, stage-verify-replace, verified rollback, CRITICAL retention, idempotent resume, bucketed report. |
| `test/phase1.evidence-privacy-backfill.integration.test.js` | **§5** — 19 tests (BF-1…BF-18 + BF-12b): fault-injected backfill against temp dirs + guarded test DB. |
| `test/phase1.evidence-privacy-publication.integration.test.js` | **§4** — 13 tests (EP-1…EP-13): full publication/failure matrix over real HTTP. |
| `test/phase1.evidence-privacy-faults.unit.test.js` | **§4** — 4 tests (FT-0…FT-3): sanitizer exception, database failure, storage failure through the real handler; FT-0 is a no-fault control. |
| `test/phase1.evidence-privacy-gif.unit.test.js` | **§2** — 12 tests (GIF-1…GIF-12): structural assertions with an **independent** GIF walker and LZW decoder embedded in the test. |
| `test/fixtures/evidence-privacy-fixtures.js` | Synthetic byte-exact fixtures: `GPS_JPEG`, `DIRTY_GIF`, `CLEAN_GIF`, `TRUNC_GIF`, `CLEAN_PNG`, `CLEAN_WEBP`, `BROKEN_JPEG`, `PDF_BYTES`. Generated programmatically and round-trip verified; no real citizen photograph is used. |
| `test/helpers/containers.js` | Independent JPEG APP1 walker + GIF structure parser used by the suites (a wrong claim inside a sanitizer cannot pass an assertion here). |
| `PHASE_1_EVIDENCE_PRIVACY_REMEDIATION_REPORT.md` | This report. |

Not changed: `src/lib/fileType.js` (allow-list unchanged — GIF/PDF were already accepted at gate 1; visibility policy is enforced later), authn/authz code, schema/migrations, `PHASE_2_IMPLEMENTATION_LOG.md` (pre-existing edit, untouched).

## 3. Sanitization / publication policy by MIME type

| MIME | Public uploads | What is removed | What is preserved | On failure |
|---|---|---|---|---|
| `image/jpeg` | Published only as verified sanitised derivative; original kept private | Whole segments: **APP1** (EXIF: GPS, Make/Model, serial, MakerNote, embedded thumbnail, XMP), **APP13** (Photoshop IRB/IPTC), **COM** comments, APP2 **MPF** (multi-picture thumbnail) | APP0/JFIF, APP2 `ICC_PROFILE`, APP14/15 Adobe, all coding segments (DQT/DHT/SOF/DRI/SOS), entropy-coded scan data — **byte-for-byte** (lossless) | `{ok:false}` → `415 image_sanitization_failed:<reason>`; exception → `415 image_sanitization_failed:exception`. Nothing published, staged file discarded |
| `image/png` | same | Chunks `eXIf`, `tEXt`, `zTXt`, `iTXt` | `IHDR/PLTE/IDAT/IEND` + rendering chunks with original bytes **and CRCs** | same |
| `image/webp` | same | RIFF chunks `EXIF`, `XMP ` + the VP8X feature bits advertising them | `VP8/VP8L/VP8X` image chunks byte-for-byte | same |
| `image/gif` | same | Comment extensions (0xFE), **non-loop** application extensions (0xFF — Adobe `XMPData`), trailing bytes after the trailer | Graphic-control extension (frame delay + transparency), `NETSCAPE`/`ANIMEXTS` loop control, colour tables, image descriptors, LZW data — byte-for-byte. Output is **re-walked and every frame LZW-decoded** (pixel count must equal width×height) before publication | **Rejected** (never stripped): plain-text extension (0x01) → `plain_text_extension`; unknown extension label → `unknown_extension_0x<nn>`; malformed (no trailer, truncation, bad code size, LZW corruption) → specific reason. A rejection yields **no bytes at all** |
| `application/pdf` | **RESTRICTED** — `415 {reason:'pdf_publication_restricted'}` | n/a — nothing is published | Private PDFs keep their exact bytes behind the existing authorisation path | n/a |
| anything else | `415` at the allow-list / magic-byte gate (unchanged) | — | — | — |

Failure matrix (all proven by tests, all fail closed): unsupported MIME → 415 · malformed JPEG/GIF → 415 `image_sanitization_failed:<reason>` · sanitizer exception → 415 `image_sanitization_failed:exception` · empty file → 415 · oversized → 413 `PAYLOAD_TOO_LARGE` · public PDF → 415 `pdf_publication_restricted` · database failure → 500 with both files discarded and **zero** addressable rows · storage failure (public dir unwritable) → 500 with the public directory byte-for-byte unchanged. **In no case does a processing failure leave the original sensitive file public, and private uploads always retain their original bytes behind existing authorisation.**

## 4. Backfill design — `scripts/sanitize-public-images.js` (§1)

**Modes.** Default = **dry run, read-only** (readdir/lstat/readFile + SELECTs only; zero FS/DB modification; safe against any database at any time). `--apply` requires **two gates checked before anything is touched**:

1. `--apply --confirm` — explicit acknowledgement that the dry-run report was reviewed (`--apply` alone → exit 2);
2. `assessEnvironment()` — production-*independent*: `DATABASE_URL` must be set and parseable, its host must be loopback (`localhost`/`127.0.0.1`/`::1`), its database name must not match `/prod/i`, `NODE_ENV` (when set) must not be `production`. **Any** unsafe signal → exit 2 before a single byte or row is written.

Exit codes: `0` ok (dry run always, or apply with no failures) · `1` apply finished with failed/critical files · `2` refused (nothing touched).

**Classification (read-only, identical in both modes).** Every public file lands in exactly one bucket and the buckets partition `inspected`:
`stray .orig in public` → `stale staging (orphan → manual, live → not)` → `missing DB record` → `missing file` → `integrity` (not a regular file / unreadable / content-mime mismatch / size mismatch / **existing original's bytes differ**) → `unsupported format` → `ownership` (no owner / original owned by someone else / original row not private) → `invalid/malformed` → `already sanitised` → `requiring sanitisation`. `manual review = inspected − requiring − already`. Reported totals: inspected, public rows, files on disk, supported images, requiring, already, unsupported, invalid/malformed, missing DB records, missing files, ownership inconsistencies, integrity inconsistencies, stale staging, stray originals, estimated changes (files + bytes), manual review — each with a named file list and reason.

**Apply pipeline (per file, only `requiring sanitisation`):**

1. **Preserve first** — original bytes → `uploads/private/<name>.orig<ext>` opened with `O_EXCL` (an original that appeared concurrently can never be clobbered), chmod `0600`, **read back and byte-compared**; then a **PRIVATE** `Upload` row (owner = the public row's owner, visibility `private`, mime, size of the *original*) created and **re-read and verified** (owner/visibility/mime/size). If an original already exists: its bytes are compared against the public bytes *and* its DB record is fully verified — matching pair → resume; different bytes, owner mismatch, non-private row, row-without-file → **abort that file to manual review, change nothing**.
2. **Stage & verify** — sanitised derivative written to `private/<name>.sanitize-tmp` and read back byte-compared **before** anything is published.
3. **Replace** — atomic `rename` over the public file (same filesystem).
4. **Verify publication** — published bytes re-read and hash-compared against the expected derivative, mode re-checked (`0644`), original file + original row re-verified, and the **public row's `sizeBytes` updated to the published size** and re-read (a stale size would break idempotency and leave the record disagreeing with the served file — found by BF-5).
5. **Rollback** — on *any* failure after step 3: original public bytes restored from an in-memory snapshot, then **restored bytes read back and compared** (mode too); the public row's size is restored if it was advanced. Rollback success is **never claimed without that read-back**.
6. **CRITICAL path** — if the restore itself fails: report `CRITICAL`, **delete nothing**, and retain/list every recoverable copy — the private original file + its row, the public file as it stands, and a `.sanitize-failed` copy of the verified derivative (all three asserted to exist by BF-13).

**Idempotency / interruption.** A run that stops after preserving the original is resumed: bytes+row re-verified and reused (never rewritten — BF-5/BF-6 prove identical mtime), or a missing row is repaired from verified bytes (BF-16). Nothing is ever deleted during ordinary remediation: no original, no row, no public file.

**Fault hooks** (injected by the test suite, not by production): `before-preserve`, `after-preserve-file`, `before-preserve-db`, `after-preserve-db`, `before-stage`, `after-stage`, `before-replace`, `after-replace`, `before-rollback`, `after-rollback`, `after-verify`.

## 5. Before/after evidence verification

Fixtures are synthetic and byte-exact (`test/fixtures/evidence-privacy-fixtures.js`); every "after" assertion parses the actual bytes with independent walkers (`test/helpers/containers.js`, the GIF suite's own decoder) — never with the sanitizer's own return claims.

| Property | Before (fixture) | After (what is published / proven) |
|---|---|---|
| JPEG EXIF | 1× APP1; GPS **20.2961 N / 85.8245 E**; Make `FixMySyntheticCam`; Model `SynthTest-0001`; DateTimeOriginal `2026:01:01 12:00:00` | **0 APP1 segments** (independent segment walk), no `Exif\0\0`, no device strings; scan data byte-identical (lossless) — EP-1, BF-2 |
| GIF metadata | 1882 B, 2 comment extensions (incl. `GPS 20.2961 85.8245 SERIAL12345`), Adobe `XMPData` application extension, second comment | 1717 B **byte-equal to the independently-built clean fixture**: 0 comments, 0 plain-text, only `NETSCAPE` loop control, 0 unknown extensions, ends exactly at the trailer, no trailing bytes; `GPS 20.2961`, `SERIAL12345`, `XMPData` unrecoverable — GIF-1…GIF-3, EP-4 |
| Animation preserved | 2 frames, 2 graphic-control (timing) blocks | Both frames **decoded independently** → exactly 32×32 = 1024 pixels each; decoded pixel arrays **identical** to the input's; graphic-control blocks byte-identical — GIF-5, GIF-6 |
| "Clean" control | metadata-free PNG/WebP/GIF | Published **byte-identical** (`changed=false`, no original copy created) — EP-2/3/5, GIF-4 |
| Original evidence | — | Byte-intact at `0600` in `uploads/private/<name>.orig<ext>` with a **PRIVATE** `Upload` row owned by the public row's owner; owner reads byte-identical original (EXIF intact — it is private evidence), intruder → 404, anonymous → identical 404 (no existence oracle) — EP-1/EP-4, BF-3/BF-4 |
| PDF | — | Public → 415, **nothing persisted** (no file, no row); private → 200 with original bytes, owner-only — EP-6, EP-7, BF-15 |
| Backfill result | dirty file public | Public bytes = verified derivative; original preserved + row verified; second run changes nothing (already-sanitised, original mtime unchanged, no duplicate rows) — BF-1…BF-5 |

Detection is **format-native, not EXIF-based**: the dirty GIF contains no EXIF at all and is still detected as dirty, while a clean GIF is not flagged (GIF-7).

## 6. Test commands and actual results (§6 battery)

All test items ran with `TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test` (guarded — the suites refuse any other target). Only completed processes are recorded.

| # | Item | Command (abbrev.) | Exit | Tests | Pass | Fail | Skipped | Duration |
|---|---|---|---|---|---|---|---|---|
| 1 | **New evidence-privacy tests** | `node --test --test-concurrency=1 test/phase1.evidence-privacy-{backfill,publication,faults,gif}*` | **0** | 48 | 48 | 0 | 0 | 96.7 s |
| 2 | EXIF integration | `… test/phase1.evidence-exif.integration.test.js` | **0** | 9 | 9 | 0 | 0 | 33.1 s |
| 3 | Anonymous privacy | `… test/phase1.anonymous-privacy.integration.test.js` | **0** | 24 | 24 | 0 | 0 | 33.8 s |
| 4 | Location privacy | `… test/phase1.location-privacy.integration.test.js` | **0** | 17 | 17 | 0 | 0 | 33.7 s |
| 5 | Admin location | `… test/phase1.admin-location.integration.test.js` | **0** | 6 | 6 | 0 | 0 | 33.5 s |
| 6 | Govt status-response | `… test/phase1.govt-status-response.integration.test.js` | **0** | 4 | 4 | 0 | 0 | 33.2 s |
| 7 | File-access integration | `… test/fileAccess.integration.test.js` | **0** | 12 | 12 | 0 | 0 | 63.9 s |
| 8 | Security | `… test/security.integration.test.js` | **0** | 60 | 60 | 0 | 0 | 34.6 s |
| 9 | M2 abuse (unit + integration) | `… test/m2.abuse.{unit,integration}.test.js` | **0** | 67 | 67 | 0 | 0 | 43.0 s |
| 10 | Unit suite | `npm run test:unit` | **0** | 315 | 315 | 0 | 0 | 4.6 s |
| 11 | Full suite | `node --test --test-concurrency=1 test/*.test.js` | **0** | **608** | 608 | 0 | 0 | 566.6 s |
| 12 | Prisma validate | `npx prisma validate` | **0** | — | schema valid | — | — | 3 s |
| 13 | Syntax checks (changed/new JS) | `node --check` × 21 files | **0** | 21 | 21 | 0 | — | 1 s |
| 14 | Whitespace check | `git diff --check` | **0** | — | clean (no output) | — | — | <1 s |

Item 1 breakdown: **backfill 19/19** (BF-1…BF-18 + BF-12b), **publication 13/13** (EP-1…EP-13), **faults 4/4** (FT-0…FT-3), **GIF 12/12** (GIF-1…GIF-12). Item 11 exceeds the 560 floor by exactly the 48 new tests; item 10 meets its 315 floor. Failures: **0**. Skipped: **0** (FT-3's root-user guard did not trigger — not running as root).

**§5 fault-injection coverage actually exercised:** dry run makes zero changes · first apply publishes the correct derivative (JPEG+GIF) · original intact at 0600 · PRIVATE row with correct owner/visibility/mime/size · repeated apply idempotent (mtime + rows unchanged) · existing original with matching bytes resumed without clobber · existing original with different bytes aborts · missing owner aborts · ownership mismatch aborts · fault before preservation writes nothing · fault before replacement leaves the public file unchanged and the next run resumes · fault during replacement **restores the original bytes, verified by read-back** · fault after the row update restores bytes *and* the size record · fault during rollback reports CRITICAL with all three copies retained and present · malformed images never published · PDFs untouched · interrupted run (original written, row missing) safely resumed with row repaired · `assessEnvironment` refuses remote/prod-name/`NODE_ENV=production`/missing targets · CLI refuses `--apply` without `--confirm` and refuses unsafe environments with exit 2 **before touching `uploads/`**.

## 7. Remaining limitations (stated, not worked around)

1. **PDFs can never be published publicly** until a maintained PDF sanitisation/derivative pipeline exists (§3). The restriction removes only world-readable publication; private PDF evidence is unaffected. This is a deliberate residual limitation, not an oversight.
2. **The backfill has not been executed** against any existing `uploads/` (task boundary §8). Existing public files therefore remain unsanitised until a future, reviewed `--apply` run per §8 below. The dry run itself is safe to run at any time.
3. **Ambiguous GIFs are rejected, not sanitised**: plain-text extensions (rendered as visible text — stripping would change meaning) and unknown extension labels fail the whole file. If such files exist in production, the dry run lists them under *invalid/malformed* for manual handling; they are never rewritten.
4. **Manual-review buckets are never auto-touched**: files with no Upload row (owner unknowable), ownership/size/mime disagreements, malformed containers and unsupported formats are reported for a human decision only.
5. **ICC colour profiles are retained** in JPEGs (APP2 `ICC_PROFILE`) for colour management and are not scanned for descriptive tags inside the profile — accepted residual region, standard practice for evidence delivery.
6. **`--apply` refuses non-local targets by design**: a production run must be executed as a local, non-`production`-labelled database (see §8); the script will not cross that boundary itself.

## 8. Operational instructions for a future reviewed backfill

> These steps are for a **separate, reviewed change** — not part of this task. Nothing below has been executed here.

```bash
# 0. Preconditions
#    - reviewed dry-run report + DB/uploads backup; local shell on the DB host
#    - order matters: classify legacy root files FIRST (files it moves into
#      public/ would otherwise be left unsanitised by a later run):
DATABASE_URL=postgresql://…/<db> node scripts/backfill-uploads.js

# 1. DRY RUN — read-only, safe against any database, zero modifications
DATABASE_URL=postgresql://…/<db> node scripts/sanitize-public-images.js

# 2. REVIEW the printed report: requiring / already / unsupported / invalid /
#    missing rows / missing files / ownership / integrity / stale staging /
#    stray originals / manual review. Resolve or explicitly accept every
#    manual-review entry. Re-run until the classification is understood.

# 3. APPLY — two gates, refused (exit 2) before touching anything if either fails
NODE_ENV=<non-production> DATABASE_URL=postgresql://…/<non-prod-named-db> \
  node scripts/sanitize-public-images.js --apply --confirm

# 4. VERIFY
#    - re-run the DRY RUN: "requiring sanitization" must be 0
#    - spot-check GET /files/<name> bytes (no APP1/comments/XMP) and the
#      private originals: uploads/private/<name>.orig<ext> mode 0600 with a
#      PRIVATE Upload row owned by the public row's owner
#    - exit 0 = clean; exit 1 = inspect the printed failed/CRITICAL lists
#      (CRITICAL files list every retained copy — nothing was deleted)
```

**Interruption & recovery:** the run is safe to stop and re-run at any point. A preserved original is verified (bytes + row) and reused without clobber; a missing row is repaired from verified bytes; a failure before replacement leaves the public file byte-identical; a failure after replacement is rolled back with the restored bytes verified by read-back; if even the restore fails the run reports CRITICAL, deletes nothing, and lists every recoverable copy for a human. The dry run is always safe as a re-check.

## 9. Acceptance statement

**The evidence-privacy milestone is ready for acceptance.** All seven deliverables (§1–§7) are implemented and independently verified: 48 new tests plus the 14-item battery all pass with exit code 0 (608/608 full suite, 0 failures, 0 skips), `prisma validate` is valid, syntax and whitespace checks are clean, and the fail-closed matrix covers every required input and failure class. The two deliberate policy decisions — **PDF publication restricted** (§3) and **ambiguous GIFs rejected** (§2) — are stated as residual limitations in §7 with their rationale, in accordance with the completion standard ("if a format cannot be safely sanitised, restrict its public publication and explain the limitation"). The backfill's execution against real files is explicitly out of scope for this task and documented for a future reviewed run (§8). No original evidence can be destroyed or silently lost by any remediation path implemented here (BF-3/7/12/13 prove preservation, abort, verified rollback and CRITICAL retention respectively).

**Repository state:** uncommitted on `feat/gap-closure-production-readiness` at HEAD `688f64d` — as required. Nothing was committed, pushed, merged to `main`, or deployed; no production server, storage config or migration was touched.
