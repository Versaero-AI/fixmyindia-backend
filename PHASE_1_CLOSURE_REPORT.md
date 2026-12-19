# Phase 1 — Closure Report

**Repository:** `/home/shakti/Desktop/fixmyindia-backend` · **Branch:** `feat/gap-closure-production-readiness` · **HEAD:** `688f64d8f446c7f503bc1f30b665805ec6082a7d` · **Date:** 2026-12-19
**Scope:** closure of Phase 1 (evidence-privacy remediation + independent verification), local development only. **No Phase 2/Phase 3 work was started.**
**Boundaries honored:** no production access or changes · Roxy not accessed · no commit/push/merge/deploy · all pre-existing uncommitted changes preserved (none discarded, stash untouched) · no credential or personal data printed · no existing upload modified, moved or deleted · no backfill run with apply flags · no security control weakened to make tests pass.

**Decision: CONDITIONALLY CLOSED** — see §8.

---

## 1. Scope of this closure session

| Task | Outcome |
|---|---|
| §1 Finish the full test suite | Done — inspected the in-flight battery, waited for it, collected exact totals; no duplicate runs |
| §2 Reconcile the upload inventory report | Done — `PHASE_1_FINAL_VERIFICATION_AND_UPLOAD_INVENTORY.md` §4 filled from actual logs; independence and UNKNOWN markers enforced |
| §3 Investigate the filesystem permission mismatch | Done — root-caused, **fixed locally** (`src/modules/storage/paths.js`), regression-tested, container-smoke-verified |
| §4 Review upload storage safety | Done — no new defects (§4 below) |
| §5 Final regression verification | Done — targeted 144/144, complete suite once (§5), `prisma validate`, `node --check`, `git diff` inspection |
| §6 Deliverables | This report + the updated inventory report |

---

## 2. Resolved findings

| # | Finding (from the verification inventory) | Resolution | Evidence |
|---|---|---|---|
| **R-1** | **Boot-time permission re-assertion incomplete** (Inventory §9.1): `README.md:1939`/`README.md:2121` claim boot re-asserts `0755`/`0700` **and file** `0644`/`0600`, but `ensureUploadDirs()` (`paths.js`) only mkdir'd with modes — umask-masked and *ignored for existing directories* — chmod'd only `private/`, never touched file modes at boot; the local `uploads/` root had drifted to `0775` | **Code fixed:** `ensureUploadDirs()` now chmods all three dirs (`root 0755`, `public 0755`, `private 0700`) and re-asserts `0644`/`0600` on every regular file directly inside `public/`/`private/` — best-effort, never follows symlinks, never touches unclassified legacy root files (`src/modules/storage/paths.js:40–86`). README wording now matches reality (no doc edit needed) | New suite `test/phase1.storage-permissions.unit.test.js`: **5/5 pass on fixed code; 3/5 FAIL against pre-fix code** (verified by temporarily restoring the HEAD version); local `uploads/` healed `0775→0755`; Docker smoke (below) |
| **R-2** | **Inventory §4 test-results section empty** (placeholder) | Filled from the actual verification logs with per-group counts, exit codes, durations and an independence statement | `/tmp/opencode/verify/summary.txt` + 6 logs; inventory §4 |
| **R-3** | **README's "container recreation preserves bytes and modes" was unverified in this session** | Re-verified directly with a local, throwaway Docker smoke: a named volume seeded with *wrong* modes (`root/public 0770`, `private 0755`, files inverted), then a **fresh container** running the fixed code | Smoke output: `booted as uid 100 | root 0755 public 0755 private 0700` · `pub-file 0644 priv-file 0600` · `bytes intact: true` · volume + containers removed afterwards |
| R-4 (prior phases, re-verified) | All remediation findings carried as "working" from earlier reports | Re-verified independently this session: sanitizer keep-list + two-pass verify (probe **`TOTAL LEAKS: 0`**), single file-write path, public PDF `415`, fail-closed 404s, dual-row transaction + rollback, backfill two-gate CLI | Inventory §3; probe exit 0; dry-runs of both scripts printed `DRY RUN — no filesystem or database changes were made`, exit 0 |

**Permission questions answered (Task 3):**

- **Actual directory permissions after startup:** `uploads/ 0755`, `uploads/public/ 0755`, `uploads/private/ 0700` — now *enforced* at every boot (previously only `private/` was).
- **Actual file permissions:** written as `0644` (public) / `0600` (private, incl. preserved `.orig` files) at upload time (`storage.routes.js:232–248`) **and now re-asserted at boot** inside `public/`/`private/`. Legacy root files: untouched by boot (unclassified by design).
- **Survive container restarts?** Yes — named volume persists bytes **and** modes (inode metadata); confirmed live: two sequential containers over one volume, second container observed the first's files byte-identical, and boot repaired the deliberately-tampered modes.
- **Are existing directories corrected on startup?** **Now yes** for all three dirs + contained files (previously: only `private/`'s dir mode). Best-effort (a foreign-owned file or exotic FS never blocks boot).
- **Ownership / container-user security issue?** **No.** Dockerfile: `chown -R app:app /app` + `USER app` (uid 100, gid 101); named volume inherits `app` ownership on first use — smoke confirmed every volume file/dir is `100:101`, so the process is owner and `chmod` works; `private/ 0700` then excludes every other local account inside the container. Residual risk is operator-side only and already documented: never bind-mount a world-readable host dir (README §9.11), restore the tarball with modes (README §9.8 — boot now heals dirs/files anyway).

---

## 3. Remaining findings

| # | Finding | Severity | Status / required action |
|---|---|---|---|
| **F-1** | **Legacy remediation not executed** — pre-split public files (if any exist in a deployment) are still served byte-for-byte unsanitised until `scripts/backfill-uploads.js` + `scripts/sanitize-public-images.js` run with `--apply --confirm`. Locally moot (`uploads/` empty); production state UNKNOWN (U-3) | **Medium** (conditional: only where legacy files exist) | Deliberately out of Phase 1 execution scope (scripts proven by 41 fault/idempotence tests + dry-runs, never applied). Action: production read-only inventory first (U-3), then controlled remediation per inventory §11.1 |
| **F-2** | **Stale operator instructions** in `PHASE_1_EVIDENCE_PRIVACY_REMEDIATION_REPORT.md` §8 (old bare `node scripts/backfill-uploads.js` invocation from before the two-gate rewrite) | **Low** (documentation) | The file is intentionally preserved unedited as an audited artifact; README §9.12 carries the correct two-gate procedure. Do not follow that §8 verbatim |
| **F-3** | Pre-audit `imageSanitizer.js` original bytes not reproducible (untracked file, no commit) — the *initial* leak count cannot be re-derived; only the current version is probe-verified | **Low** (audit-record limitation) | Commit the Phase 1 work product (U-5); retroactively unresolvable |
| **F-4** | All Phase 1 work product is **uncommitted** (11 modified + 24 untracked paths) — state is provable only from this session's logs, not from VCS | **Low** (process) | Commit after review — explicitly **not** done here (no-commit rule) |

No other findings. Task 4's storage-safety review (§4) produced **no new defects**.

---

## 4. Upload storage safety review (Task 4)

| Property | Verdict | Key evidence |
|---|---|---|
| Public/private separation | **Holds** — physical split `uploads/public` (0755/0644) vs `uploads/private` (0700/0600); the `Upload.visibility` row is the authoritative decision, directories are defence in depth (now enforced at boot, R-1) | `paths.js:19–21,40–86`; `README §9.11` |
| File retrieval authorisation | **Holds** — single byte-stream (`fileRoutes.js:285`), no `express.static`; credentials verified *before* lookup (401 ≠ oracle); classification only from the DB row; no row → 404; private → owner/participant-of-all-conversations + no-block + fresh account status; every denial an identical 404; `nosniff`, recorded MIME, `public, max-age=86400` vs `private, no-store` + `Vary: Authorization` | `fileRoutes.js:75–275` |
| Sanitisation on all public paths | **Holds** — exactly one file-writing route (`POST /storage/upload`, auth + rate-limited, default visibility `private`); allow-list = 4 images + PDF; images sanitised fail-closed (exception ≡ reject); public PDF → `415 pdf_publication_restricted`; no other `writeFile`/`upload.create` in `src/`; probe `TOTAL LEAKS: 0` | `storage.routes.js:77–331`; `fileType.js:9–15`; grep across `src/` |
| Missing database record | **Fails closed** — bytes without a row are 404; scripts list orphans/stale staging as *manual review*, never auto-delete; resume paths re-create rows only from byte-verified originals (`repairRow`, `create-row`) | `fileRoutes.js:202–205`; `sanitize-public-images.js:447`; `backfill-uploads.js:800` |
| Backfill dry-run/confirm safeguards | **Holds** — dry-run is the default and read-only (overrides `--apply`); `--apply` alone refuses exit 2; `assessEnvironment()` requires loopback `DATABASE_URL`, non-prod db name, non-production `NODE_ENV`; both scripts executed dry-run only this session → `DRY RUN — no filesystem or database changes were made`, exit 0, zero files touched | `backfill-uploads.js:1333–1352`; `sanitize-public-images.js:156–184,858–875` |
| Recovery from partial processing | **Holds** — dual-row `$transaction` with file+row rollback on failure; placement failure discards both files; originals preserved `O_EXCL` + byte-verified; kill-window `finish-publish` resumes only when bytes prove the history; verified rollback (`restoredSha256`/`verifiedAgainstSnapshot`); race guards (`source_changed_since_plan`, `target_appeared_concurrently`); idempotence proven (BF-5, CL-7/CL-17) | `storage.routes.js:224–309`; `backfill-uploads.js:780–845,1177`; 41 fault-injection tests green |

**Verdict:** no backfill apply operations were run; no upload file was modified; the safety contract holds in code and under test.

---

## 5. Complete independent test results

All results were produced **in this session** from the current working tree — never copied from prior reports. Logs: `/tmp/opencode/verify/`. Command pattern (serial, guarded; `TEST_DATABASE_URL=…/fixmyindia_test`, provably different from the dev DB `fixmyindia`; `testDbGuard` refuses unset/equal/non-test/remote targets):

```bash
TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test \
  node --test --test-concurrency=1 <files…>
```

### 5a. Pre-fix verification battery (background job, one full-suite run)

| Group | tests | pass | fail | skip | cancelled | exit | duration | log |
|---|---|---|---|---|---|---|---|---|
| evidence_privacy (5 files) | 70 | 70 | 0 | 0 | 0 | 0 | 127.95 s | `evidence_privacy.log` |
| location_privacy (3 files) | 27 | 27 | 0 | 0 | 0 | 0 | 100.65 s | `location_privacy.log` |
| anonymous_privacy (1 file) | 24 | 24 | 0 | 0 | 0 | 0 | 33.87 s | `anonymous_privacy.log` |
| fileaccess_security (2 files) | 72 | 72 | 0 | 0 | 0 | 0 | 99.59 s | `fileaccess_security.log` |
| **full_suite** (`test/*.test.js`) | **630** | **630** | **0** | **0** | **0** | **0** | 610.96 s | `full_suite.log` |

Verbatim tail of `full_suite.log`: `tests 630 · suites 49 · pass 630 · fail 0 · cancelled 0 · skipped 0 · todo 0 · duration_ms 610958.604839`. No `✖` line in any log; no hang (duration ≈ prior 606.53 s baseline); the in-flight process was inspected before anything else and **no duplicate full-suite run was launched**.

### 5b. Regression test for R-1 (permission fix)

- `test/phase1.storage-permissions.unit.test.js` — **5/5 pass** on fixed code (exit 0, 132 ms).
- Against the **pre-fix** code (HEAD version temporarily restored, then the fix restored): **3/5 fail** (`wrong dirs corrected`, `wrong file modes corrected`, `idempotency`) — proving the suite detects the original defect, not just the new behaviour. Uploads state after: `755/755/700`, zero sentinel residue.

### 5c. Post-fix targeted run (storage-affecting suites, serial)

`phase1.storage-permissions` + `fileAccess` + `security` + `phase1.evidence-exif` + `phase1.evidence-privacy-{publication,faults,backfill,classify}` → **tests 144 · pass 144 · fail 0 · cancelled 0 · skipped 0 · todo 0 · exit 0 · 262.87 s** (`postfix_targeted.log`).

### 5d. Post-fix complete suite (the single post-fix full run)

`TEST_DATABASE_URL=…/fixmyindia_test node --test --test-concurrency=1 test/*.test.js` → **exit code 0** (background job `sh_28cede026001rQ749pzNqQYoNX`, started 11:42, finished 11:52 — one run only, no duplicates; the in-flight pre-fix run was inspected and waited for before any other work).

| tests | suites | pass | fail | cancelled | skipped | todo | duration | `✖` lines | exit |
|---|---|---|---|---|---|---|---|---|---|
| **635** | 49 | **635** | **0** | **0** | **0** | **0** | 600.25 s (`600251.832546` ms) | **0** | **0** |

Verbatim `ℹ` block from `/tmp/opencode/verify/postfix_full_suite.log`: `tests 635 · suites 49 · pass 635 · fail 0 · cancelled 0 · skipped 0 · todo 0 · duration_ms 600251.832546`. **635 = 630 (pre-fix baseline) + 5 (new `phase1.storage-permissions` regression tests)** — exactly the expected delta; no pre-existing test changed count, failed, was skipped or cancelled, and **no test was hidden, skipped or weakened** to obtain the green result.

### 5e. Static / independent checks

| Check | Result |
|---|---|
| Adversarial metadata probe `node /tmp/opencode/audit2-probe.js` | **`TOTAL LEAKS: 0`**, exit 0 |
| `npx prisma validate` | valid 🚀, exit 0 |
| `node --check` over every changed/untracked JS | **26/26**, 0 failures |
| `git diff --check` (whitespace/conflict markers) | exit 0 |
| Backfill scripts, default (no flags), against test DB | both: `DRY RUN — no filesystem or database changes were made`, exit 0, `uploads/` still 0 files |
| Local Docker permission smoke (throwaway volume, image `phase1-closure` + fixed `paths.js` bind-mounted ro) | tampered volume → fresh container boots to `0755/0755/0700`, files `0644/0600`, `bytes intact: true`, owner `100(app):101(app)`; volume removed |

---

## 6. Confirmed privacy guarantees

1. **No public file carries leakable metadata** — keep-list sanitizer (JPEG/PNG/WebP/GIF), two-pass self-verification, fail-closed on anything unrecognised; adversarial probe: **0 leaks** (`src/lib/imageSanitizer.js`).
2. **There is exactly one publication path** — `POST /storage/upload`; no other code in `src/` writes uploads or creates `Upload` rows; images only (4-type allow-list + magic-byte agreement), public PDF refused `415`.
3. **Existing files are authorised per-request from the DB** — no row ⇒ 404; private ⇒ owner/conversation-participant + block + status checks; identical 404 for every denial; credentials checked before lookup (no existence oracle); no `express.static`, no directory listing, no signed URLs.
4. **Restricted data never widens by accident** — default visibility `private`; private responses `no-store` + `Vary: Authorization`; KYC never touches disk; notifications/WebSocket carry IDs only.
5. **Originals are preserved private** — sanitised derivative published at `0644`, original retained at `0600` with a private row; publication is transactional with verified rollback, so a crash never yields a half-published pair.
6. **Directory modes are now enforced at every boot** (R-1) — `0755/0755/0700` + `0644/0600`, best-effort, symlink-safe; even a bypassed HTTP layer leaves `private/` unreadable to other local users.
7. **Test/automation cannot touch real data** — `testDbGuard` hard-fails without an explicit recognisable loopback test DB; backfill scripts default to read-only dry-run and refuse `--apply` without `--confirm` and a loopback target.
8. **Local `uploads/` is empty** (0 files) — a fact about *this machine only*, not evidence about any deployment.

---

## 7. Production storage unknowns (unchanged — none were guessed)

| # | Unknown | What would resolve it |
|---|---|---|
| U-1 | Physical host/path of production upload storage (mechanism only is known: named volume `uploads` → `/app/uploads`) | Deployment-owner documentation or read-only look at the production compose config |
| U-2 | Roxy storage layout (mentioned once in `README.md:2281`, no config in repo) | Deployment owner — **not accessed, not guessed** |
| U-3 | Whether production DB/volume holds legacy public rows, PDFs or unsanitised images | Read-only `SELECT` on production `Upload` + volume file count |
| U-4 | Contents/backup currency of the production `uploads` volume | Production-side read-only inventory |
| U-5 | Pre-audit sanitizer original bytes (initial leak count unreproducible) | None retroactively; commit future work (F-4) |
| U-6 | Whether Roxy/production runs this exact compose stack | Deployment-owner confirmation |

**No claim of zero production metadata exposure is made anywhere in these reports** — only that *new* uploads cannot carry it and that *this machine* has no files.

---

## 8. Explicit release blockers and decision

**Release blockers (must clear before the Phase 1 privacy sign-off can be extended to *existing* production files):**

1. **B-1 — Production inventory (U-3/U-4):** read-only `Upload`-table query + volume file count. Until it runs, the exposure status of existing production files is UNKNOWN. *(New-upload path: no blocker.)*
2. **B-2 — Controlled remediation (F-1):** if B-1 finds legacy/public-unsanitised files, run the proven scripts dry-run → review → `--apply --confirm` per README §9.12 (out of Phase 1 scope by design).
3. **B-3 — Commit the work product (F-4):** the entire Phase 1 state (sanitizer, scripts, tests, reports, this fix) is uncommitted; review and commit so the phase becomes provable from VCS. *(Excluded from this session by the no-commit rule.)*

**No code-level blocker:** the sanitisation implementation, access control, backfill safeguards and (now) boot-time permission enforcement are all verified green — full suite **630/630 pre-fix** and **635/635 post-fix (exit 0)**, probe 0 leaks, static checks clean.

### Decision: **CONDITIONALLY CLOSED**

**Why not CLOSED:** two conditions outside this session's authority remain open by design — the production inventory (B-1) and the legacy remediation (B-2); plus the uncommitted state (B-3) means the phase's evidence rests on session logs rather than VCS.
**Why not NOT CLOSED:** every in-scope finding is resolved (R-1 fixed with regression coverage; R-2/R-3 cleared), every independently runnable test passes — **1,607 passing test executions across nine runs** (pre-fix battery 70+27+24+72+630, the deliberate pre-fix regression demonstration, fixed regression 5/5, post-fix targeted 144, post-fix full 635) with **zero unexpected failures, skips or cancels** (the only failing run was the intentional 3-fail demonstration against the old code, §5b) — the storage-safety review found no new defects, and every production fact that could not be verified is explicitly marked UNKNOWN rather than assumed.

**Conditions to convert to CLOSED:** B-1 executed (even if its answer is "no legacy files"), B-2 executed *or* explicitly waived, B-3 committed. F-2/F-4 are non-blocking process items.

---

## 9. Session integrity record

- **Modified files this session:** `src/modules/storage/paths.js` (the R-1 fix, +40/−6) · `PHASE_1_FINAL_VERIFICATION_AND_UPLOAD_INVENTORY.md` (§4 filled, §9.1/§11.3 updated) · **created** `test/phase1.storage-permissions.unit.test.js` (5 tests) · **created** `PHASE_1_CLOSURE_REPORT.md`. Nothing else was edited; all 10 pre-existing modified files remain exactly as found plus this fix.
- **Git status at close:** `feat/gap-closure-production-readiness` @ `688f64d` — 11 modified (`paths.js` added by this session) + 27 untracked (26 expected Phase 1 artifacts + this report); **no commit, push, merge, stash or deploy**; `.env` never printed.
- **Test totals:** pre-fix full suite **630/630** (plus group runs 70+27+24+72, all exit 0); post-fix targeted **144/144** (exit 0, 262.87 s); post-fix full suite **635/635, fail 0, cancelled 0, skipped 0, todo 0, exit 0, 600.25 s**; permission regression 5/5 (and 3/5 fail on pre-fix code); probe leaks **0**; `node --check` **26/26**; `prisma validate` OK; `git diff --check` exit 0.
- **Data safety:** 0 files in local `uploads/` before and after; Docker smoke used a throwaway volume (created and removed); both backfill scripts run dry-run only; test DB ≠ dev DB throughout.
