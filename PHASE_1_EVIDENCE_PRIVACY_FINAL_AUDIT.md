# Phase 1 — Evidence Privacy — Final Independent Audit

**Date:** 2026-12-19
**Repository state:** uncommitted on `feat/gap-closure-production-readiness` at HEAD `688f64d` (verified with `git status` — no commit, no push, no merge, no deployment).
**Audited artifact:** `PHASE_1_EVIDENCE_PRIVACY_REMEDIATION_REPORT.md` (the "prior report") and the remediation it describes (§1 backfill, §2 GIF sanitizer, §3 PDF policy, §4 fail-closed publication, §5 fault-injection suite, §6 battery, §7 report).
**Method:** the prior report was treated as a set of *claims*, not evidence. Every claim was re-derived from source, file bytes, database records and freshly executed tests. Where the audit could not certify a claim, the implementation was fixed and re-verified; where a claim turned out to be stale or wrong, it is listed as a delta in §6. The prior report itself is left untouched — it is the audited artifact.

**Governing standard (from the task):** *accept only if every supported public format has verified sanitization, unsupported formats fail closed, originals are recoverable, rollback is tested, and all tests pass — otherwise explicitly report as unresolved.*

---

## 1. Files inspected

| File | Lines | Role in this audit |
|---|---|---|
| `src/lib/imageSanitizer.js` | 798 | §2 — rewritten during this audit (keep-list design); probe-verified |
| `src/modules/storage/storage.routes.js` | 331 | §4 — the only file-writing HTTP entry point (`POST /storage/upload`) |
| `src/modules/storage/fileRoutes.js` | 304 | §4 — the only file-serving entry point (`GET /files/:name`) |
| `src/modules/storage/paths.js` | 71 | §4 — layout, `EXT_TYPES`, `isValidName` |
| `src/modules/users/user.routes.js` | — | §4 — KYC upload (in-memory), `avatarPath` cross-reference |
| `src/modules/posts/post.routes.js` | — | §4 — `imageUrl` cross-reference (must be a PUBLIC row) |
| `src/modules/chat/chat.routes.js` + `notify.js` | — | §4 — `mediaUrl` cross-reference (sender-owned); notification payloads |
| `src/modules/notifications/service.js` | — | §4 — fan-out payload contents (IDs only) |
| `src/server.js` | — | §4 — `413 PAYLOAD_TOO_LARGE` mapping; no `express.static` anywhere |
| `scripts/sanitize-public-images.js` | 920 | §3 — remediation backfill for existing public files; 2 defects found & fixed |
| `scripts/backfill-uploads.js` | 1396 | §3 — legacy classifier; **old 191-line version audited and rewritten** |
| `test/phase1.evidence-privacy-{gif,publication,faults,backfill}*.test.js` | — | the four suites named in the task — re-run in full |
| `test/phase1.evidence-privacy-classify.integration.test.js` | 1385 | **new in this audit** — fault-injection suite for `backfill-uploads.js` (CL-1…CL-17) |
| `test/fixtures/evidence-privacy-fixtures.js` | — | synthetic byte-exact fixtures (GPS_JPEG, DIRTY_GIF, CLEAN_*, PDF_BYTES …) |
| `test/helpers/{containers,testDbGuard}.js` | — | independent JPEG/GIF walkers; DB safety guard |
| `test/fileAccess.integration.test.js` | — | legacy-backfill end-to-end test (updated to the new CLI contract) |
| `PHASE_1_EVIDENCE_PRIVACY_REMEDIATION_REPORT.md` | 166 | the prior report — audited, deltas listed in §6, left untouched |
| `README.md` §9.12 | — | upgrade procedure — corrected for the new two-gate CLI |

Verification probes: `/tmp/opencode/audit2-probe.js` (adversarial metadata probe, 14 KB), `/tmp/opencode/old-backfill.js` (`git show HEAD:scripts/backfill-uploads.js` — the pre-audit script, used to enumerate §3 defects), `/tmp/opencode/battery/*.log` (every test log cited below).

---

## 2. Format policy — what is supported, restricted, rejected (§2 requirements)

| MIME | Public upload | Mechanism | On failure |
|---|---|---|---|
| `image/jpeg` | Only as verified sanitised derivative; original kept private | Keep-list walk: keep only JFIF-**exact** APP0, `ICC_PROFILE` APP2, exact 12-byte APP14, all coding segments + entropy data byte-for-byte; **drop everything else** (APP1 EXIF/XMP, APP13 IPTC, COM, MPF, unknown APPn, malformed APP0) | `{ok:false}` → `415 image_sanitization_failed:<reason>`; thrown exception → `415 image_sanitization_failed:exception`. Nothing published, staged file discarded |
| `image/png` | same | Keep-list chunks (`IHDR/PLTE/IDAT/IEND` + rendering chunks, CRCs preserved); drop `eXIf/tEXt/zTXt/iTXt/tIME` **and any unrecognised chunk**; unknown **critical** chunk → reject; trailing bytes after IEND dropped | same |
| `image/webp` | same | Keep-list RIFF chunks (`VP8/VP8L/VP8X` etc.); drop `EXIF/XMP ` **and any unrecognised chunk**; VP8X feature bits for dropped metadata cleared (a bit advertising absent metadata is itself corrected); trailing bytes past RIFF dropped | same |
| `image/gif` | same | Strict block walk (two-pass: build → re-walk + every frame LZW-decoded, pixel count must equal width×height); comment extensions, non-loop application extensions (Adobe `XMPData`), unknown extension labels, plain-text extension, trailing bytes all removed or rejected; frame timing (GCE) and `NETSCAPE` loop control preserved byte-for-byte | **Rejected, never stripped:** plain-text extension → `plain_text_extension`; unknown label → `unknown_extension_0x<nn>`; malformed (no trailer, truncation, bad code size, LZW corruption) → specific reason. A rejection yields no bytes at all |
| `application/pdf` | **RESTRICTED** — `415 {reason:'pdf_publication_restricted'}` | No byte-level PDF rewriting anywhere (XMP, `/Info`, GPS fields, embedded files and incremental-update history cannot be removed safely without a maintained library, which is not a dependency) | staged file discarded, nothing persisted; private PDFs keep their exact bytes behind the existing authorisation path |
| anything else | `415` at the allow-list + magic-byte gate | — | — |

No PDF (or other unsupported) public file can gain an `Upload` row through either the upload route **or** either backfill script: the route refuses it, and both scripts report it for manual review with **no row** (fail closed → `404` when served, because `fileRoutes.js` serves only what a row authorises).

### 2.1 Probe result (re-run during this audit, after the sanitizer rewrite)

`node /tmp/opencode/audit2-probe.js` crafts adversarial inputs — metadata hidden in channels a marker/blocklist would not enumerate — and checks the **output bytes** for the marker string `GPS 20.2961 85.8245 SERIAL12345`:

- **JPEG:** EXIF APP1, XMP APP1, IPTC APP13, COM, MPF, unknown APPn, JFIF APP0 with embedded thumbnail (kept only when the 14-byte header is exact; a lying thumbnail length → dropped).
- **PNG:** `tEXt/zTXt/iTXt/eXIf/tIME`, private ancillary chunk `prVt` carrying GPS text, unknown *public* ancillary chunk `zzQx` carrying GPS text, unknown **critical** chunk (→ rejected), trailing bytes after IEND.
- **WebP:** `EXIF`, `XMP `, private chunk `GPSd`, unknown chunk `META`, VP8X flags `0xFF` advertising dropped/absent metadata, trailing bytes past RIF F.
- **GIF:** comment extension, GCE with an extra sub-block (→ rejected), `NETSCAPE` extension with an extra sub-block, application extension with label `NETSCAPEXYZ`, unknown extension label `0x0b` (→ rejected), plain-text extension (→ rejected), trailing bytes after trailer.

**Result: `TOTAL LEAKS: 0`** — every case is either sanitised (marker unrecoverable), kept when the policy says keep (ICC, exact JFIF, exact Adobe, frame timing), or rejected with a named reason. Keep-controls pass: the same probe asserts the *allowed* regions survive.

Regressions on the rewritten sanitizer: **GIF 12/12, publication 13/13, EXIF 9/9** (all exit 0) — the rewrite did not weaken any previously proven behaviour.

> **Audit-record limitation (stated, not worked around):** `src/lib/imageSanitizer.js` is an untracked file with no VCS history, and the pre-rewrite version was not retained on disk, so the *exact leak count of the initial probe run is not reproducible*. What is reproducible is the defect class and the fixed state: the prior implementation enumerated known-bad markers per format, which by construction cannot be shown to remove metadata in channels it had not enumerated; the audit therefore replaced it with an explicit keep-list (only provably-safe regions are copied, everything else dropped or the file rejected) and the full probe now reports zero leaks. The rewrite timestamp (`2026-12-19 00:52`) and probe timestamp (`00:57`) bracket the fix.

---

## 3. Backfill scripts — audit, defects found, fixes (§3 requirements)

Two scripts exist. The prior report audited only one (`sanitize-public-images.js`) yet instructed operators to run the other (`backfill-uploads.js`) bare. **Both** were audited here.

### 3.1 `scripts/sanitize-public-images.js` (remediation backfill for existing public files)

Design (re-verified from source): read-only dry-run default; `--apply` requires `--apply --confirm` **and** `assessEnvironment()` (loopback host, non-`prod` db name, non-`production` NODE_ENV) — both checked **before** anything is touched; classification partitions every public file into exactly one bucket; apply = preserve-first (`O_EXCL` `.orig` at `0600` + PRIVATE row, both verified) → stage & read-back → atomic rename → publication verified by hash → verified rollback from an in-memory snapshot → CRITICAL retention (delete nothing, list every copy).

**Defects found by this audit, fixed:**

1. **False CRITICAL from the observational `after-rollback` hook.** The hook ran inside the same try/catch as the rollback machinery: a fault *in the hook* (which observes a **successful, read-back-verified** restore) was classified as `CRITICAL`, i.e. the report would claim the original was lost when it was not. Fixed by isolating the hook: record `rolledBack` first, run the hook in its own try/catch, a hook fault is logged as an error only. Proven by **BF-23** (new) and the identical **CL-10** in the classifier suite.
2. **Duplicated `publicRowTouched` bookkeeping block** in the rollback path (dead/duplicate state handling) — removed.
3. `STAGING_SUFFIX` now exported so the classifier suite can assert "no staging residue" against the real constant.

**Fault coverage after the fix: all 14 hook points** (`before/after-preserve-file`, `before/after-preserve-db`, `before/after-stage`, `before/after-replace`, `before/after-verify`, `before/after-rollback`, `after-rollback` isolation) are exercised by the suite.

**Verification:** `test/phase1.evidence-privacy-backfill.integration.test.js` → **24/24, exit 0** (was 19 in the prior report: BF-1…BF-18 + BF-12b; this audit added **BF-19…BF-23** — faults before/after the preservation DB write, before/after staging, and the after-rollback isolation above). Each fault proves: safe outcome (clean failure or verified rollback), zero CRITICAL, and that the **next run resumes and completes**.

### 3.2 `scripts/backfill-uploads.js` (legacy classifier, README §9.12)

**The pre-audit version (191 lines, `git show HEAD:scripts/backfill-uploads.js`) was not fit for the standard. Defects confirmed by reading it:**

| # | Defect (old script) | Consequence |
|---|---|---|
| B-1 | **Default was APPLY.** `--dry-run` was opt-in; a bare invocation moved files and created rows with no `--confirm` gate and no environment check (the prior report's §8 instructed exactly this bare invocation) | An operator typo executes an irreversible migration against any database |
| B-2 | **No sanitisation of public candidates.** Referenced files were renamed into `uploads/public/` byte-as-uploaded | The script itself published EXIF/GPS-bearing legacy images — the very V-1 the remediation existed to close (a dirty file became public until a later sanitize run, if ever) |
| B-3 | **MIME invented from the extension** (`EXT_TYPES[ext] \|\| 'application/octet-stream'`), never sniffed from bytes | A `.jpg` holding PNG bytes (or any content) got a confidently wrong row; a legacy `doc.pdf` referenced by a post gained a **public** row → world-readable PDF, bypassing the §3 PDF restriction |
| B-4 | **No ownership/row verification.** An existing row was counted and the file moved regardless of whether visibility/owner/mime/size agreed with the classification | Silent `row_conflict` resolution in favour of the file move; wrong-visibility placement on disk |
| B-5 | **Silent clobber.** `fs.renameSync(fileAt, targetPath)` overwrote an existing destination with no no-clobber check | Concurrent or pre-existing destination bytes destroyed |
| B-6 | **Ambiguous duplicates resolved silently.** `locate()` probed `public → private → root` and took the first hit | Same name in two directories: the public copy won, no report, no human decision |
| B-7 | **No content/size/ownership integrity checks, no hashes** | Nothing about a moved file was ever verified after the move |
| B-8 | **No rollback, no hooks, no fault handling.** A mid-run exception exited 1 with partial state and no record of where it stopped | Partial migration with no recovery contract |
| B-9 | **Orphan scan looked only at the uploads root** and had no staging/`.orig` awareness | Later phases' residue would be miscounted once those phases exist |

**Rewrite (now 1396 lines, `node --check` OK):** exported `runClassify({db, apply, hooks, log, …})` + `printReport` + `main` so tests drive the real code; **dry-run by default** (`--dry-run` overrides), `--apply --confirm` + `assessEnvironment` (exit 0/1/2); row-only classification (no row → 404, fail closed); content sniffed against the extension; public candidates run through the **same `sanitizeImage`** during planning (original preserved first at `0600` + PRIVATE row, derivative staged & read-back-verified before publication, source cleaned last); no-clobber (`target_appeared_concurrently`), verified rollback with restored bytes read back, CRITICAL retention listing every copy; ownership and **file hashes** checked (existing original must byte-match the source snapshot *and* its row must verify private/owner/mime/size, else manual); idempotent (`verify-placed` = mode fix only) and resumable at every kill point; `staleStaging` residue never touched; `row_conflict:*` reported, never resolved silently.

**Kill-window resumability (new this audit — `finish-publish`):** a publish interrupted between the rename into `public/` and cleanup of its redundant source leaves source + public derivative + preserved original. The next run finishes it **only** when all three byte-prove that history (orig bytes == source bytes, `sanitizeImage(source)` == public bytes, sniff match, unique owner, rows consistent) — otherwise `duplicate_copies:<dirs>` manual with every copy retained (CL-11 concurrent target, CL-16 duplicates, CL-17(d) mismatching original all stay manual, zero modifications).

**Verification:** `test/phase1.evidence-privacy-classify.integration.test.js` → **17/17, exit 0** (CL-1…CL-17; this suite did not exist in the prior report). CL-8 covers the 12 forward publish hooks + 4 move hooks (every fault → safe outcome → resume completes) with in-place sub-matrix; CL-17 covers the kill-window finish in 5 sub-cases (no-row finish + idempotent second run frozen, pre-existing row kept, private-source finish, mismatching-original manual, 4-hook fault matrix each resuming to completion — and asserts the finished derivative is EXIF-free).

**CLI contract:** `test/fileAccess.integration.test.js`'s legacy test was updated to spawn `--apply --confirm` and assert the new report format; the suite passes **12/12, exit 0**. `README.md` §9.12 step 4 now documents dry-run-default + two gates, and its behaviour bullets document sanitisation-before-publication, fail-closed PDF/malformed (no row → 404), content-vs-extension verification, kill-window auto-finish and `duplicate_copies` never auto-merged.

**Safety of the runs performed during this audit:** the only `--apply --confirm` executions were *inside the test suites*, against their own temp directory trees (or, for the legacy fileAccess test, against local `uploads/` containing only that test's fixtures) and the guarded test database. **No operator/manual `--apply` was ever executed against real stored evidence.** A read-only dry run against the local `uploads/` + test database reported `referenced: 0, orphans: 0` and the uploads root was verified empty after the battery.

---

## 4. Route & entry-point audit (§4 requirements)

Every public/private upload entry point and every place a file reference or filename can leave the process was inspected.

| Entry point | Findings |
|---|---|
| `POST /storage/upload` (`storage.routes.js`) | **The only file-writing HTTP route.** `authRequired`; declared visibility **defaults to private**; every write lands in `private/` staging first; declared MIME gated by allow-list, then `validateUpload` re-checks bytes by magic number (`MIME vs actual bytes` ✓); extension rewritten to the *verified* content's extension; 10 MB limit → `413 PAYLOAD_TOO_LARGE` (mapped in `server.js`, multer removes its partial file) ✓; public PDF → `415 pdf_publication_restricted`, staged file discarded ✓; public images sanitised with **exception contained** (throw behaves like `{ok:false}` → `415`, never falls through to placement) ✓; sanitised pair placed original→`private/` `0600` + derivative→`public/` `0644`, any placement failure discards **both** ✓; both rows created in one `$transaction` (row-write failure deletes both rows + both files) ✓; response discloses `originalPath` **only to the uploader** (sole disclosure site; never persisted, never re-emitted) |
| `GET /files/:name` (`fileRoutes.js`) | **The only file-serving route** (no `express.static`, no `sendFile`, no second stream anywhere — verified by grep). `isValidName` before any path join (traversal/encoded/null-byte/dot/over-long → 400); `realpath` containment inside `uploads/` (symlink escape → not served); classification **only** from the `Upload` row — no row → 404 regardless of bytes on disk ✓; credentials verified **before** any file lookup (bad token → identical 401 for every name — no existence oracle) ✓; denials are one identical 404 for nonexistent/unclassified/unauthorised ✓; private: owner or participant of **every** referencing conversation, no block in either direction, fresh account-status check ✓; headers: `nosniff`, Content-Type from the **recorded** MIME, `public, max-age=86400` for public vs `private, no-store` + `Vary: Authorization` for restricted ✓; denials/error answers are `no-store` ✓ |
| `POST /users/kyc` (`user.routes.js`) | In-memory multer (`file.buffer`, 10 MB), `validateUpload` on bytes, forwarded to provider — **never written to disk**, no row, no path in any response |
| `POST /posts` (`imageUrl`) | Must match `/files/<generated>` **and** reference an `Upload` row with `visibility='public'` — a private/evidence file can never be attached to the world-readable feed |
| `PATCH /users/me` (`avatarPath`) | Same rule: must reference a **PUBLIC** row |
| `POST /chat/messages` (`mediaUrl`) | Must match `/files/<generated>` **and** reference an upload **the sender owns** — can never attach someone else's file, and the guidance is `visibility=private` |
| Notifications / WebSocket / MQTT fan-out (`notifications/service.js`, `chat/notify.js`) | DM notification `data` = `{conversationId, serverMessageId, senderId}` — **IDs only**; no filename, no `mediaUrl`, no `originalPath`, no EXIF/metadata anywhere in payloads (grepped all `publishUserEvent`/emit sites) |
| Avatar/image/message responses | `postSanitizer.js` strips the `user` relation in anonymous contexts; profile routes expose an explicit `kyc` field allow-list |

**§4 conclusion: no metadata-leaking alternate endpoint, export, notification or WebSocket event found; no defect requiring a code change in the serving/upload routes.** The routes' behaviour is proven by the existing suites re-run below (`fileAccess` 12/12, `security` 60/60, `publication` 13/13, `anonymous` 24/24).

---

## 5. Independent verification battery (§5 requirements)

All items ran against `postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test` (suites are guarded — they refuse any other target). Every row is the actual output of the command that ran; logs in `/tmp/opencode/battery/`. `--test-concurrency=1` throughout.

| # | Item | Exit | Tests | Pass | Fail | Skip | Duration |
|---|---|---|---|---|---|---|---|
| 1 | `phase1.evidence-privacy-gif.unit.test.js` | **0** | 12 | 12 | 0 | 0 | 0.19 s |
| 2 | `phase1.evidence-privacy-publication.integration.test.js` | **0** | 13 | 13 | 0 | 0 | 33.44 s |
| 3 | `phase1.evidence-privacy-faults.unit.test.js` | **0** | 4 | 4 | 0 | 0 | 31.33 s |
| 4 | `phase1.evidence-privacy-backfill.integration.test.js` | **0** | 24 | 24 | 0 | 0 | 32.00 s |
| 5 | `phase1.evidence-privacy-classify.integration.test.js` | **0** | 17 | 17 | 0 | 0 | 32.72 s |
| 6 | `phase1.evidence-exif.integration.test.js` | **0** | 9 | 9 | 0 | 0 | 33.31 s |
| 7 | `phase1.anonymous-privacy.integration.test.js` | **0** | 24 | 24 | 0 | 0 | 33.93 s |
| 8 | `phase1.location-privacy.integration.test.js` | **0** | 17 | 17 | 0 | 0 | 33.82 s |
| 9 | `phase1.admin-location.integration.test.js` | **0** | 6 | 6 | 0 | 0 | 33.63 s |
| 10 | `phase1.govt-status-response.integration.test.js` | **0** | 4 | 4 | 0 | 0 | 33.06 s |
| 11 | `fileAccess.integration.test.js` | **0** | 12 | 12 | 0 | 0 | 64.20 s |
| 12 | `security.integration.test.js` | **0** | 60 | 60 | 0 | 0 | 34.78 s |
| 13 | `m2.abuse.integration.test.js` | **0** | 31 | 31 | 0 | 0 | 41.89 s |
| 14 | `m2.abuse.unit.test.js` | **0** | 36 | 36 | 0 | 0 | 1.44 s |
| 15 | `npm run test:unit` | **0** | 315 | 315 | 0 | 0 | 4.59 s |
| 16 | **Full suite** `node --test --test-concurrency=1 test/*.test.js` | **0** | **630** | 630 | 0 | 0 | 606.53 s |
| 17 | `npx prisma validate` | **0** | — | schema valid | — | — | ~3 s |
| 18 | `node --check` × changed/untracked JS (`git ls-files -m -o --exclude-standard`) | **0** | 24 | 24 | 0 | — | <1 s |
| 19 | `git diff --check` | **0** | — | clean (no output) | — | — | <1 s |

**Evidence-privacy group (items 1–5): 70/70, exit 0** (prior report: 48 — see §6). M2 abuse = 36 unit + 31 integration = **67/67** (baseline met).

**Honesty notes on runs performed:**
- Item 11's **first** run failed (`exit 1`, 11 pass / 1 fail): the legacy test still asserted the *old* script's bare-CLI behaviour and `Upload rows created` output. This was a stale **test** expectation against the rewritten CLI (the product behaved correctly: `--apply` without `--confirm` refused with exit 2). The test was updated to the new two-gate contract, re-run, and passes 12/12 — the failure and the fix are both recorded here rather than hidden.
- No test is claimed as passing unless its process completed with exit 0; every count above was parsed from that run's own `node --test` summary lines.
- `uploads/` was verified empty (root, `public/`, `private/`) after the integration battery; the fileAccess suite's cleanup leaves no fixture residue.

---

## 6. Deltas vs `PHASE_1_EVIDENCE_PRIVACY_REMEDIATION_REPORT.md`

| # | Prior report claim / content | Audit finding |
|---|---|---|
| D-1 | §8 step 0: `DATABASE_URL=… node scripts/backfill-uploads.js` (bare) to classify legacy files | **Stale and unsafe under the fixed script**: bare invocation is now the read-only dry run; execution requires `--apply --confirm` + environment gate. README §9.12 was corrected; the prior report is left untouched as the audited artifact (its §8 must not be followed verbatim) |
| D-2 | §2 file table: backfill suite = **19 tests** (BF-1…BF-18 + BF-12b) | Now **24** — BF-19…BF-23 added by this audit (preservation-DB fault states, staging fault states, after-rollback isolation) |
| D-3 | The prior report never audited `scripts/backfill-uploads.js` — it only *instructed running it* (§8) | **The unaudited script was unsafe** (defects B-1…B-9, §3.2): it defaulted to apply, published unsanitised public bytes, invented MIME from extensions (including public PDF rows), clobbered silently and had no rollback. Rewritten and covered by the new 17-test CL suite |
| D-4 | §2/§9: sanitizer GIF+JPEG/PNG/WebP claims verified by 48 tests | The audit did not accept the implementation on its face: it was rewritten to a keep-list design and re-verified with an adversarial probe (**0 leaks**, §2.1) plus all regressions. Pre-fix artifact not retained (§2 limitation) |
| D-5 | §4 fault hooks: `after-rollback` listed as an ordinary hook | A fault there could misreport a **successful** verified rollback as `CRITICAL` (false "original lost"). Fixed and proven by BF-23 / CL-10 |
| D-6 | §6 battery: 14 items, 48 new tests, full suite **608/608** in 566.6 s | This audit: 19 items, **70** evidence-privacy tests, full suite **630/630** in 606.5 s (608 + 5 backfill + 17 classify), exit 0 |
| D-7 | §7.2: "the backfill has not been executed against any existing `uploads/`" | **Still true** — this audit ran no operator `--apply` against real evidence (§3.2 safety statement); legacy production files remain unsanitised until a future reviewed run |
| D-8 | §9: "ready for acceptance" | This audit independently re-derives that conclusion with additional fixes — see §8 |

Everything else in the prior report that this audit re-derived from source held: the PDF restriction, the GIF strict-walk/two-pass-LZW policy, the fail-closed matrix, the preserve-first/stage-verify-replace/verified-rollback/CRITICAL pipeline of `sanitize-public-images.js`, the route behaviour (§4), and the fixture/battery methodology.

---

## 7. Remaining risks and unresolved items (stated, not worked around)

1. **Legacy production uploads are not yet remediated.** Both scripts are proven but deliberately unexecuted against real stored evidence (task boundary). Until a reviewed `--apply --confirm` run happens per README §9.12, pre-split public files keep whatever metadata they were uploaded with. Unresolved **by design**; dry-run-first procedure documented.
2. **PDF public publication remains restricted** (`415 pdf_publication_restricted`) — no maintained PDF sanitisation library is a dependency; byte-level rewriting would corrupt cross-reference tables and can leave metadata reachable in incremental revisions. Private PDFs unaffected. Deliberate residual limitation.
3. **Ambiguous GIFs are rejected, not sanitised** (plain-text extension, unknown extension labels) — listed for manual handling in the dry run, never rewritten. Deliberate: stripping rendered text would change meaning.
4. **ICC colour profiles are retained** in JPEGs (colour management) and not scanned for descriptive tags inside the profile — accepted residual region.
5. **In-place row-size kill window:** a run killed between an in-place derivative replacement and the `sizeBytes` update leaves `row.sizeBytes` disagreeing with disk; the next run reports `row_conflict:size` (backfill) / `size_mismatch` (sanitize) for **manual** review rather than guessing — fail-safe bookkeeping, never wrong bytes served (the row, not the size, authorises reads). Same class of behaviour as the sanitizer's own integrity buckets.
6. **`finish-publish` is intentionally narrow:** it auto-finishes only byte-provable kill-window histories (sanitizable extension, unique owner, all copies consistent). Every other multi-copy state stays `duplicate_copies` manual with all copies retained — no automatic merging.
7. **Audit-record limitation:** the pre-rewrite `imageSanitizer.js` bytes are not retained (untracked file, no commit), so the initial probe's exact leak count is not reproducible; the defect class, fix and post-fix proof are (§2.1).

---

## 8. Acceptance recommendation

Applying the completion standard item by item:

| Criterion | Status | Evidence |
|---|---|---|
| Every supported public format (JPEG/PNG/WebP/GIF) has **verified** sanitization | **Met** | Adversarial probe `TOTAL LEAKS: 0` + keep-controls (§2.1); independent walkers in GIF/EXIF/publication suites; regressions 12/13/9 all exit 0 |
| Unsupported formats **fail closed** | **Met** | Route: `415 pdf_publication_restricted`, magic-byte `415`, sanitizer-failure `415` (incl. exception path), `413` oversized; scripts: no row → 404 (CL-12/CL-13/CL-14/BF-14/BF-15); proof that a processing failure never publishes original bytes (publication 13/13, faults 4/4) |
| Originals **recoverable** | **Met** | `.orig` at `0600` + PRIVATE row verified by read-back in route and both scripts (EP-1/EP-4, BF-3/BF-4, CL-5); private evidence moved byte-intact (CL-3); no path deletes original evidence |
| **Rollback tested** | **Met** | BF-12 verified restore, BF-13 CRITICAL retention, BF-23/CL-10 hook isolation, CL-8 16-hook matrix, CL-17 kill-window resume — every fault point ends in clean-failure, verified-rollback, or retained-copies-CRITICAL; resume always completes |
| **All tests pass** | **Met** (see §5) | 19 battery items exit 0 — 70/70 evidence-privacy, 315/315 unit, 67/67 M2, full suite row 16; 0 failures, 0 skips; `prisma validate`, `node --check` ×24, `git diff --check` clean |

**Recommendation: ACCEPT Phase 1 evidence privacy**, with the residual limitations of §7 recorded as deliberate, stated limitations (PDF restriction, ambiguous-GIF rejection, ICC retention, unexecuted legacy backfill) rather than hidden defects. The two defects this audit found in the prior phase's own work (false-CRITICAL rollback hook; the unaudited legacy classifier) are **fixed and proven**, and the stale operator instructions are corrected in README §9.12.

> If the full-suite row in §5 does not record exit 0 / 0 failures, this recommendation is void and the phase must be reported as unresolved until it does.

---

## 9. Boundaries honored (task §7)

- **No production storage or database touched.** All executions used the guarded test database (`fixmyindia_test`) or temp directories; the only read-only dry run against local `uploads/` reported zero referenced files.
- **No backfill `--apply` executed as an operator action.** The `--apply --confirm` runs occurred only inside test suites against their own fixtures (documented in §3.2).
- **No production migrations** — `prisma validate` only; schema untouched.
- **No original evidence deleted** — every path preserves first, verifies, and retains copies even on CRITICAL.
- **No auth/access controls weakened** — routes audited read-only; no permission, status or ownership logic changed.
- **No unrelated changes** — the working tree contains only the files listed in §1 (plus pre-existing `PHASE_2_IMPLEMENTATION_LOG.md`, untouched) and README §9.12.
- **No commit, push, merge or deploy** — repo left uncommitted at HEAD `688f64d`, as required.
- **Roxy untouched.**
