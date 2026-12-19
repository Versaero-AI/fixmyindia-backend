# Phase 1 — Production Upload Inventory Runbook (READ-ONLY)

**Repository:** `/home/shakti/Desktop/fixmyindia-backend` · **Branch:** `feat/gap-closure-production-readiness` · **Prepared:** 2026-12-19
**Purpose:** close unknowns **U-1 … U-4** from `PHASE_1_FINAL_VERIFICATION_AND_UPLOAD_INVENTORY.md` §10 (and collect the deployment-owner answers for **U-6** in §4) and satisfy release blocker **B-1** from `PHASE_1_CLOSURE_REPORT.md` §8, by producing a factual, read-only inventory of production (and, separately, Roxy) upload storage.

> **Status of this document:** it is a *procedure*, not a result. **Nothing in it has been executed.** No production system, database, upload volume or Roxy host was accessed while preparing it. Every command below is intended for the deployment owner (or a delegate they authorize) to run **later, on the target host, with read-only intent**. Any field that the executed inventory does not observe stays **UNKNOWN** — it must never be inferred from local-development facts.

**Hard prohibitions for whoever executes this runbook:**

- ❌ No writes: no `INSERT`/`UPDATE`/`DELETE`/`DDL`, no `prisma migrate`, no file creation/deletion/move/rename/chmod inside the uploads volume.
- ❌ No `scripts/backfill-uploads.js --apply` or `scripts/sanitize-public-images.js --apply` at any point (checkpoint **A3** gates any future apply).
- ❌ No file contents, image pixels, EXIF, or document text may be opened or printed.
- ❌ No credentials, connection strings or interpolated compose config may be printed.
- ❌ No inference: observed ⇒ **CONFIRMED**; not observed ⇒ **UNKNOWN**.

**Legend used throughout** (confirmed facts vs operator inputs vs unknowns):

- **[F] confirmed fact** — established from this repository and re-verified locally during preparation (cited as `file:line` or by the verification note in Provenance).
- **[O] operator input** — a value only the operator/owner can supply; in executable blocks it always appears as a quoted `REPLACE_…` / `PASTE_…` marker that must be edited **before** running. Angle-bracket tokens like `<PROJECT>` appear only in prose/table cells and must likewise never be executed literally — with one deliberate exception: the quoted Q5b cutoff marker `<OWNER_CONFIRMED_SPLIT_TIMESTAMP>` inside the *optional* SQL, which PostgreSQL rejects when unedited (`invalid input syntax for type timestamp`), so it fails closed rather than yielding a guessed date.
- **[U] unknown** — not observed; recorded as UNKNOWN, never guessed.
- **[C] command output** — produced on the target host at execution time; becomes a confirmed fact only once its output is saved as evidence.

---

## 1. Required access and prerequisites

| # | Requirement | Why | Notes |
|---|---|---|---|
| P1 | Shell access to the production host (and to Roxy separately, if in scope) as a user that can `docker compose exec` into the stack | Every read below runs through the already-running containers — no new connections, no new credentials | Deployment-owner scope; this repository's session never had it |
| P2 | Read-only PostgreSQL access: `SELECT` on table `"Upload"` | Record counts, visibility/MIME distribution, cross-reference with disk | Every query runs through the §2.0 template: variables expand **inside** the `postgres` container; `PGOPTIONS="-c default_transaction_read_only=on"` is exported for the `psql` process, so libpq passes `-c default_transaction_read_only=on` to the server at connection start and every transaction in the session is read-only **[F]** — delivery of the variable to the process is shell-verified locally, while enforcement on the real server is proven **only** by the mandatory §2.0 `SHOW default_transaction_read_only` check, which must return `on` or the whole database inventory is UNKNOWN; `ON_ERROR_STOP=1` makes any error a non-zero exit (an error can never masquerade as an empty result). The credential stays inside the container — nothing is typed or echoed |
| P3 | Read-only filesystem access to the uploads volume (via `docker compose exec api` or the volume mountpoint from P5) | File counts, modes, mtime buckets, missing/orphan cross-reference | `find`/`du`/`stat` only — never `cat`, `head`, `identify`, `exiftool` |
| P4 | Backup evidence: last DB dump and last uploads tarball (names + timestamps + sizes), and the date/result of the last restore **test** | §9.8 pair-restore rule; B-1 includes restoration readiness | Filenames and mtimes only; do not print dump contents |
| P5 | Storage identity: `docker volume inspect` output for the uploads volume and confirmation of the deployed compose file / image | Answers U-1 (physical path) and feeds the Roxy questionnaire (§4) | **Never run bare `docker compose config`** — it interpolates and prints environment secrets. Use `docker compose ls` / `docker compose config --services` / `docker volume inspect` only |
| P6 | Byte-identity of the two scripts **inside the target container** versus the reviewed versions (procedure in §2.5) | The **pre-rewrite** script (committed at `688f64d`) applied by default (`const DRY_RUN = process.argv.includes('--dry-run')`); only the **uncommitted** rewrite defaults to dry-run with two gates. Checking the *local* checkout proves nothing about what the container will execute | `sha256sum` comparison per §2.5. If `IDENTITY_OK` is not produced, **both scripts are prohibited — including dry-run**; the inventory then proceeds with §2.1–§2.4, which need no scripts. Apply stays prohibited regardless (A3) |
| P7 | Authorization for this inventory itself (checkpoint **A0**) | Keeps the activity explicitly read-only and in scope | Owner sign-off; timebox; output goes to the owner, not to a public channel |

**Not required and deliberately excluded:** any application-code change, schema change, migration, redeploy, or Phase 2/3 work.

---

## 2. Read-only inspection procedure

Run in order. Each step lists: purpose → command template → **expected output fields**. Save raw output to an operator-local file on the target host; the *report* contains only the fields named below.

### 2.0 Session hygiene (do this first)

```bash
# Which stack is running (project names only — no secrets) [C]:
docker compose ls || echo "compose_projects=UNKNOWN (docker compose failed)"
```

**The canonical read-only query template** — copy-paste as-is; only the final single-quoted SQL string is ever edited. Variables (`$POSTGRES_USER`, `$POSTGRES_DB`) expand **inside the container** (the outer single quotes prevent host expansion; `sh -c` runs with the container's environment; `_` sets `$0` so the SQL arrives as `$1` verbatim, quotes intact). `PGOPTIONS="-c default_transaction_read_only=on"` is exported for the `psql` process itself: libpq reads `PGOPTIONS` when it opens the connection and sends `-c default_transaction_read_only=on` to the server, which applies it as a session GUC — so every transaction in that session is read-only. (The earlier `--set=default_transaction_read_only=on` form was **wrong**: `psql --set` only defines a *psql variable*, never a server GUC, and provided no read-only protection — that is exactly why this document now uses `PGOPTIONS`.) `-v ON_ERROR_STOP=1` turns any SQL error into a non-zero exit. This template is **shell/template-validated only** — no server was contacted while preparing it; server-side enforcement is established solely by the `SHOW` check immediately below, run on the real target host:

```bash
docker compose exec -T postgres sh -c \
  'PGOPTIONS="-c default_transaction_read_only=on" exec psql -X -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"' \
  _ 'SELECT visibility, count(*) FROM "Upload" GROUP BY visibility;'
```

Confirm the guard is active **before trusting any result** (same template, unchanged mechanism):

```bash
docker compose exec -T postgres sh -c \
  'PGOPTIONS="-c default_transaction_read_only=on" exec psql -X -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"' \
  _ 'SHOW default_transaction_read_only;'
```

**Required result:** the `SHOW` above must print exactly `on`. If it prints anything else (`off`, an empty line, a banner, or the command exits non-zero), **stop immediately and do not run §2.1–§2.3**: the session is then not confirmed read-only, so record `default_transaction_read_only=UNKNOWN` and treat the **entire database inventory as UNKNOWN [U]** until a corrected invocation returns `on`. Never record `on` without having seen `on` printed by this exact command on the target host.

**Expected fields:** compose project name(s) from `docker compose ls` **[C]**; `default_transaction_read_only` → exactly `on` **[C]** — anything else halts the database inventory as above **[U]**. The fixture tests exercise a stubbed `docker` with **no database at all**: they verify only that these command templates carry the `PGOPTIONS` mechanism and fail closed — they do **not** prove that any live PostgreSQL server is read-only; only the target-host `SHOW` result above does. Do **not** define a `PSQL=…` shell variable: a variable's contents are never re-expanded by the shell, so `\$POSTGRES_USER` inside it would reach `psql` as a literal string (verified locally — see Provenance).

### 2.1 Database record counts by visibility and MIME type

Run each statement through the §2.0 template (paste it as the final single-quoted argument):

```sql
-- Q1: totals by visibility
SELECT visibility, count(*), coalesce(sum("sizeBytes"), 0)
FROM "Upload" GROUP BY visibility ORDER BY visibility;

-- Q2: distribution by visibility × MIME
SELECT visibility, "mimeType", count(*), coalesce(sum("sizeBytes"), 0)
FROM "Upload" GROUP BY visibility, "mimeType" ORDER BY 1, 2;

-- Q3: sanity totals
SELECT count(*), min("createdAt"), max("createdAt") FROM "Upload";
```

**Expected output fields:** `visibility` ∈ {`public`,`private`} + record count + byte sum per row (Q1); `visibility, mimeType, count, bytes` per row (Q2); `total_records, earliest_created, latest_created` (Q3). **Counts only — no `storageName`, no `ownerId` values.** A non-zero exit or any stderr from the §2.0 template means the query did not run: record that count as **UNKNOWN [U]**, never `0` (`ON_ERROR_STOP=1` guarantees a failed statement cannot return an empty-but-successful result).

### 2.2 Public PDF records and legacy-suspect records

```sql
-- Q4: public PDFs — these are exposure (the route now refuses 415, so any
--     row here predates the hardening or was backfilled)
SELECT count(*), coalesce(sum("sizeBytes"), 0)
FROM "Upload" WHERE visibility = 'public' AND "mimeType" = 'application/pdf';

-- Q5a: legacy indicator (owner could not be derived) — indicator only
SELECT count(*) FROM "Upload" WHERE "ownerId" IS NULL;
```

**Q5b — OPTIONAL historical cutoff, and only with an owner-confirmed date [O]:**

```sql
-- Run ONLY if the deployment owner has supplied the VERIFIED date on which
-- the §9.12 split/backfill actually ran on THIS host. There is no default
-- and no derivation: replace the marker with the owner's ISO timestamp.
-- If no verified date exists, do NOT run this query — record
-- pre_split_row_count = UNKNOWN [U] and move on. Never guess a cutoff.
SELECT count(*) FROM "Upload"
WHERE "createdAt" < '<OWNER_CONFIRMED_SPLIT_TIMESTAMP>';
```

The marker fails closed: executed unedited, PostgreSQL rejects it with `invalid input syntax for type timestamp`, so a wrong answer is impossible — but the correct handling is to obtain the date from the owner or record UNKNOWN.

**Expected output fields:** `public_pdf_count, public_pdf_bytes` (interpretation: `0` = none; `>0` = legacy exposure requiring remediation planning); `null_owner_count`; `pre_split_row_count` (**[U] UNKNOWN unless Q5b ran with an owner-confirmed date [O]**).

> Legacy *files* are identified by **location** (files directly in `uploads/` root, §2.4), not by DB shape — a row alone cannot prove a file is legacy. Q5a/Q5b are triage input only.

### 2.3 Missing files (row without bytes) and orphaned files (bytes without row)

Design notes **[F]**: `Upload.storageName` is `@unique` (`prisma/schema.prisma:457`) and is the exact basename the row expects on disk, so the deterministic join key is **storageName ↔ file basename**. The comparison is against the **union of all three directories** (location-agnostic on purpose: physical location decides *classification*, this check only decides *existence* — placement is the backfill's job). Line-based lists are safe only because **both sides are validated against `NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/` (`paths.js:26`)** before the join; anything else — blank or unexpected `psql` lines, wrong first character, illegal charset, over-long name, duplicate basename on either side — makes the mapping undecidable and is reported as INCOMPLETE. Raw lines come from the container (`find`, BusyBox has **no `-printf`** — verified on the shipped image), all sorting/aggregation runs on the host with `LC_ALL=C`. **Lists stay in an operator-local temp dir; only aggregate counts enter the report.**

**Pipeline-failure rules for this block [F]:**

- Run it in **bash** on the host (`set -o pipefail` is a bash/ksh feature — the host is GNU bash 5.2). With `pipefail`, a failed command anywhere in a host pipeline (e.g. `comm … | wc -l`) is no longer hidden by `wc`'s exit status.
- The container's shell is BusyBox `sh`, which has **no `pipefail`**: a `find … | wc -l` pipeline inside the container exits 0 even when `find` failed (verified on the shipped image: `find /missing … | wc -l` → `pipeline_rc=0` with output `0`, while the bare `find` exits `1` with stderr). Therefore **no pipeline runs inside the container in this block** — every container command writes its output to a host file, and its exit status and stderr are captured separately and checked before the number is read.

```bash
set -u
set -o pipefail    # host bash: a failure anywhere in a pipeline below (comm|wc, uniq|wc, tr|wc) is NOT hidden by `wc`
INV_DIR="$(mktemp -d)"; echo "operator-local lists: $INV_DIR"   # host-side; NEVER inside the uploads volume
fail=0

incomplete() {   # single exit path: on INCOMPLETE every reported field is UNKNOWN, never 0, never COMPLETE
  echo "RECONCILIATION=INCOMPLETE reason:$1"
  echo "rows_missing_file_count=UNKNOWN orphan_file_count=UNKNOWN"
  echo "legacy_root_file_count=UNKNOWN public_file_count=UNKNOWN private_file_count=UNKNOWN staging_residue_count=UNKNOWN"
  exit 1    # §2.4 may still run; these metrics stay UNKNOWN [U]
}

# 1) DB side — storageName list, via the §2.0 read-only template. psql's own
#    exit status is captured directly ($? of the exec, not of a pipeline):
docker compose exec -T postgres sh -c \
  'PGOPTIONS="-c default_transaction_read_only=on" exec psql -X -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"' \
  _ 'SELECT "storageName" FROM "Upload"' > "$INV_DIR/db_names.txt" 2> "$INV_DIR/db_err.txt"
db_rc=$?

# 2) Disk side — full paths (one find -print line per file), captured the same way:
docker compose exec -T api sh -c 'find /app/uploads -type f -print' \
  > "$INV_DIR/disk_paths.txt" 2> "$INV_DIR/disk_err.txt"
disk_rc=$?

# 3) Symlink list — output is captured FIRST and counted on the host, so a
#    failed `find` cannot be masked by `wc` (no pipeline in the container):
docker compose exec -T api sh -c 'find /app/uploads -type l -print' \
  > "$INV_DIR/symlinks.txt" 2> "$INV_DIR/sym_err.txt"
sym_rc=$?
symlinks_n=$(wc -l < "$INV_DIR/symlinks.txt")

# 4) FAIL CLOSED on the three captures — any failure ⇒ INCOMPLETE:
[ "$db_rc"   -eq 0 ] || fail="$fail,db_query"
[ "$disk_rc" -eq 0 ] || fail="$fail,disk_traversal"
[ "$sym_rc"  -eq 0 ] || fail="$fail,symlink_count"
[ -s "$INV_DIR/db_err.txt"   ] && fail="$fail,db_stderr"
[ -s "$INV_DIR/disk_err.txt" ] && fail="$fail,disk_stderr"   # e.g. Permission denied / No such file or directory
[ -s "$INV_DIR/sym_err.txt"  ] && fail="$fail,sym_stderr"
case "$symlinks_n" in
  (*[!0-9]*|'') fail="$fail,symlinks_nonnumeric" ;;   # unreadable/empty capture: a count cannot be established
  (*[1-9]*)    fail="$fail,symlinks_present" ;;       # ANY symlink is an anomaly — the app never creates them
esac
[ "$fail" = "0" ] || incomplete "${fail#0,}"

# 5) Malformed-path guard: a filename containing a newline is split into two
#    lines by `find -print` and would silently corrupt the join. Count the
#    files twice — NUL-terminated (-print0, supported by BusyBox find) vs
#    newline-terminated (-print) — and require the counts to agree. The NUL
#    count is taken on the host from the raw bytes (tr -cd '\0' | wc -c):
docker compose exec -T api sh -c 'find /app/uploads -type f -print0' \
  > "$INV_DIR/disk_paths0.bin" 2> "$INV_DIR/disk0_err.txt"
p0_rc=$?
nul_n=$(tr -cd '\0' < "$INV_DIR/disk_paths0.bin" | wc -c)
line_n=$(wc -l < "$INV_DIR/disk_paths.txt")
if [ "$p0_rc" -ne 0 ] || [ -s "$INV_DIR/disk0_err.txt" ] || [ "$nul_n" -ne "$line_n" ]; then
  incomplete "malformed_paths p0_rc=$p0_rc nul_count=$nul_n line_count=$line_n"
fi

# 6) Basename extraction (no contents read) + deterministic C-locale sort:
sed 's|.*/||' "$INV_DIR/disk_paths.txt" > "$INV_DIR/disk_names.txt" || incomplete "sed_basename"
LC_ALL=C sort -o "$INV_DIR/db_names.txt"   "$INV_DIR/db_names.txt"   || incomplete "sort_db"
LC_ALL=C sort -o "$INV_DIR/disk_names.txt" "$INV_DIR/disk_names.txt" || incomplete "sort_disk"

# 7) Validate BOTH sides against the full safe-filename rule
#    NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/ (paths.js:26), then check
#    for duplicates. A blank/unexpected psql line, a wrong first character, an
#    illegal character, an over-long name or a duplicate on EITHER side makes
#    the join undecidable → INCOMPLETE (values are never silently dropped).
#    The reason line carries counts only — no filenames:
name_bad() { awk 'length($0) < 1 || length($0) > 127 || $0 !~ /^[A-Za-z0-9][A-Za-z0-9._-]*$/ { n++ } END { print n + 0 }' "$1"; }
bad_db=$(name_bad "$INV_DIR/db_names.txt")      || incomplete "name_check_db"
bad_disk=$(name_bad "$INV_DIR/disk_names.txt")  || incomplete "name_check_disk"
dup_db=$(LC_ALL=C uniq -d "$INV_DIR/db_names.txt"   | wc -l) || incomplete "dup_db"
dup_disk=$(LC_ALL=C uniq -d "$INV_DIR/disk_names.txt" | wc -l) || incomplete "dup_disk"
if [ "$bad_db" -ne 0 ] || [ "$bad_disk" -ne 0 ] || [ "$dup_db" -ne 0 ] || [ "$dup_disk" -ne 0 ]; then
  incomplete "invalid_or_duplicate_names bad_db=$bad_db bad_disk=$bad_disk db_dups=$dup_db disk_dups=$dup_disk"
fi

# 8) Aggregate counts ONLY (set difference of two sorted, duplicate-free,
#    C-locale lists; pipefail propagates a comm failure):
rows_missing_file_count=$(LC_ALL=C comm -13 "$INV_DIR/disk_names.txt" "$INV_DIR/db_names.txt" | wc -l) || incomplete "comm_missing"
orphan_file_count=$(LC_ALL=C comm -23 "$INV_DIR/disk_names.txt" "$INV_DIR/db_names.txt" | wc -l)         || incomplete "comm_orphan"

# 9) Per-directory cross-check — three INDEPENDENT traversals, each captured
#    with its own exit status and stderr (again: no `find | wc -l` inside the
#    container). The full-tree total must equal root+public+private, or the
#    traversal was incomplete or the layout is not the documented one:
docker compose exec -T api sh -c 'find /app/uploads -maxdepth 1 -type f -print' \
  > "$INV_DIR/root_paths.txt" 2> "$INV_DIR/root_err.txt";  root_rc=$?
docker compose exec -T api sh -c 'find /app/uploads/public  -type f -print' \
  > "$INV_DIR/pub_paths.txt"  2> "$INV_DIR/pub_err.txt";   pub_rc=$?
docker compose exec -T api sh -c 'find /app/uploads/private -type f -print' \
  > "$INV_DIR/priv_paths.txt" 2> "$INV_DIR/priv_err.txt";  priv_rc=$?
[ "$root_rc" -eq 0 ] || fail="$fail,root_traversal"
[ "$pub_rc"  -eq 0 ] || fail="$fail,public_traversal"
[ "$priv_rc" -eq 0 ] || fail="$fail,private_traversal"
[ -s "$INV_DIR/root_err.txt" ] && fail="$fail,root_stderr"
[ -s "$INV_DIR/pub_err.txt"  ] && fail="$fail,public_stderr"
[ -s "$INV_DIR/priv_err.txt" ] && fail="$fail,private_stderr"
[ "$fail" = "0" ] || incomplete "${fail#0,}"
root_n=$(wc -l < "$INV_DIR/root_paths.txt")
pub_n=$(wc -l < "$INV_DIR/pub_paths.txt")
priv_n=$(wc -l < "$INV_DIR/priv_paths.txt")
total_n=$(wc -l < "$INV_DIR/disk_names.txt")
if [ "$total_n" -ne $((root_n + pub_n + priv_n)) ]; then
  incomplete "count_mismatch total=$total_n root=$root_n public=$pub_n private=$priv_n"
fi

# 10) Known staging residue — captured the same way; a failed count is
#     INCOMPLETE, never a silent 0 (listed by the scripts, never auto-deleted):
docker compose exec -T api sh -c 'find /app/uploads/private -type f -name "*.sanitize-tmp" -print' \
  > "$INV_DIR/staging_paths.txt" 2> "$INV_DIR/staging_err.txt"; staging_rc=$?
[ "$staging_rc" -eq 0 ] || fail="$fail,staging_traversal"
[ -s "$INV_DIR/staging_err.txt" ] && fail="$fail,staging_stderr"
[ "$fail" = "0" ] || incomplete "${fail#0,}"
staging_n=$(wc -l < "$INV_DIR/staging_paths.txt")

echo "RECONCILIATION=COMPLETE"
echo "rows_missing_file_count=$rows_missing_file_count orphan_file_count=$orphan_file_count"
echo "legacy_root_file_count=$root_n public_file_count=$pub_n private_file_count=$priv_n staging_residue_count=$staging_n"
# $INV_DIR is kept for the operator's review — it is never uploaded or pasted.
```

**Expected output fields:** `RECONCILIATION=COMPLETE` or `RECONCILIATION=INCOMPLETE` (always followed by `reason:` on the latter); on `COMPLETE`: `rows_missing_file_count`, `orphan_file_count`, `legacy_root_file_count`, `public_file_count`, `private_file_count`, `staging_residue_count`. On `INCOMPLETE`: **all six fields = UNKNOWN [U]** with a `reason:` — a failed command, a non-empty stderr, a symlink, a malformed path (newline in a name), an invalid or duplicate name on either side, or a count mismatch **never** yields a zero count or a "complete inventory". Interpretation on COMPLETE: `rows_missing_file > 0` ⇒ backup/restore mismatch or interrupted write (fail-safe: those URLs already 404); `orphan > 0` ⇒ unclassified bytes (root ⇒ backfill candidates; `public/` ⇒ publish residue; `private/` ⇒ `.orig`/crash residue) — each bucket feeds the dry-run in §2.5, and **nothing is deleted**. Note the deliberate overlap: a `.sanitize-tmp` file with no row counts in **both** `staging_residue_count` and `orphan_file_count` — do not add the buckets together when reconciling against the dry-run counters (A2). Lists in `$INV_DIR` contain only generated names — still operator-local, never pasted into a report.

### 2.4 Physical volume: file counts, sizes, storage path, modes, age mix

All container commands below were checked against the shipped api image (BusyBox 1.38): `find -printf` **does not exist there** (verified: `find: unrecognized: -printf`), so modes/mtimes use `stat -c`, and every count is taken on the **host** from a captured output file — again **no `find | wc -l` pipeline runs inside the container** (BusyBox `sh` has no `pipefail`; verified that `find /missing … | wc -l` exits `0` there) **[F]**. `df -T` is GNU-only → host-side, against the volume mountpoint. Each metric below has its own guard: **command failed or stderr non-empty ⇒ that field is printed as `UNKNOWN`, never as `0`**; run in bash (`set -o pipefail`), so a failed `docker compose exec` is not masked by a later `awk`/`sort`/`uniq` in the same pipeline.

```bash
set -u
set -o pipefail    # host bash: a failed docker/awk/sort/uniq in a pipeline below is not hidden
T="$(mktemp -d)"; echo "operator-local scratch: $T"   # host-side, never inside the uploads volume

# Storage location (answers U-1) — runs on the HOST, no secrets in output.
# PROJECT is operator input [O]: take the project name from `docker compose ls`
# (§2.0) and edit the quoted marker before running — never execute a raw
# <ANGLE-BRACKET> token. An unedited marker makes these commands fail by
# construction (no such volume) → UNKNOWN, which is the correct answer:
PROJECT='REPLACE_WITH_PROJECT_NAME_FROM_COMPOSE_LS'
if docker volume inspect "${PROJECT}_uploads" \
     --format 'mountpoint={{.Mountpoint}} driver={{.Driver}} created={{.CreatedAt}}'; then :; else
  echo "volume_identity=UNKNOWN (docker volume inspect failed — check PROJECT)"
fi
if MP="$(docker volume inspect "${PROJECT}_uploads" --format '{{.Mountpoint}}')" && df -T "$MP"; then :; else
  echo "filesystem_type=UNKNOWN (df -T failed — GNU df required on the host)"
fi

# Counts and sizes — output, stderr and exit status are captured separately
# for every command that feeds a reported field:
if docker compose exec -T api sh -c 'du -sh /app/uploads /app/uploads/public /app/uploads/private' \
     > "$T/du.txt" 2> "$T/du.err" && [ ! -s "$T/du.err" ]; then
  cat "$T/du.txt"                       # raw sizes [C] — no contents, no names
else
  echo "sizes=UNKNOWN (du failed — see the error file; not a zero)"
fi

# One full traversal feeds both total_file_count and the extension
# distribution; if it fails, BOTH fields are UNKNOWN:
if docker compose exec -T api sh -c 'find /app/uploads -type f -print' \
     > "$T/all_paths.txt" 2> "$T/all.err" && [ ! -s "$T/all.err" ]; then
  echo "total_file_count=$(wc -l < "$T/all_paths.txt")"
  # File-type distribution by extension only — the basename is reduced to an
  # extension in the pipeline; the name itself never reaches the report:
  if awk -F/ '{ n=$NF
      if (match(n, /\.[A-Za-z0-9][A-Za-z0-9]*$/)) print tolower(substr(n, RSTART))
      else print "<none>" }' "$T/all_paths.txt" | LC_ALL=C sort | uniq -c | sort -rn; then :; else
    echo "extension_distribution=UNKNOWN (host sort/uniq failed)"
  fi
else
  echo "total_file_count=UNKNOWN (traversal failed — see the error file; not a zero)"
  echo "extension_distribution=UNKNOWN (traversal failed)"
fi

# Permission posture (expect dirs 755/755/700, files 644/600 — matches the
# fixed boot behaviour in src/modules/storage/paths.js):
if docker compose exec -T api sh -c 'stat -c "%a %n" /app/uploads /app/uploads/public /app/uploads/private' \
     > "$T/dirmodes.txt" 2> "$T/dirmodes.err" && [ ! -s "$T/dirmodes.err" ]; then
  cat "$T/dirmodes.txt"
else
  echo "directory_modes=UNKNOWN (stat failed)"
fi
for d in public private; do
  if docker compose exec -T api sh -c "find /app/uploads/$d -type f -exec stat -c '%a' {} +" \
       > "$T/modes_$d.txt" 2> "$T/modes_$d.err" && [ ! -s "$T/modes_$d.err" ]; then
    LC_ALL=C sort "$T/modes_$d.txt" | uniq -c
  else
    echo "mode_distribution[$d]=UNKNOWN (find/stat failed — see the error file; not a zero)"
  fi
done

# Modification-date distribution (YYYY-MM buckets) — legacy-age indicator:
if docker compose exec -T api sh -c 'find /app/uploads -type f -exec stat -c "%y" {} +' \
     > "$T/mtimes.txt" 2> "$T/mtimes.err" && [ ! -s "$T/mtimes.err" ]; then
  cut -c1-7 "$T/mtimes.txt" | LC_ALL=C sort | uniq -c
else
  echo "mtime_distribution=UNKNOWN (find/stat failed — see the error file; not a zero)"
fi
```

**Expected output fields:** `volume_mountpoint`, `volume_driver`, `volume_created`, `filesystem_type` **[C]**; `du` per directory; `total_file_count`; `extension_distribution[]` (ext + count); `mode_distribution[]` (mode + count per directory); `mtime_distribution[]` (YYYY-MM + count). **Any field printed as `UNKNOWN` was not established — it must be carried into the report as UNKNOWN [U], never as `0`.** **No filenames, no contents, no GPS/EXIF anywhere in these fields.** Whether metadata exists in any file is **not asserted** — this runbook never opens a file to check.

### 2.5 Classification dry-run (optional, still read-only) — behind an identity gate

**Gate first (P6): prove which script bytes the target container will execute.** A local `grep` on the checkout proves nothing about the deployed image — only a hash comparison does **[F]**.

```bash
# a) Reviewed versions — hashes of the reviewed working tree on the operator's
#    machine (this repository, post-review) [O]:
sha256sum scripts/backfill-uploads.js scripts/sanitize-public-images.js
REVIEWED_BACKFILL_SHA='PASTE_REVIEWED_SHA256_BACKFILL_HERE'
REVIEWED_SANITIZE_SHA='PASTE_REVIEWED_SHA256_SANITIZE_HERE'

# b) Deployed versions — read from INSIDE the target api container [C]:
docker compose exec -T api sh -c \
  'sha256sum scripts/backfill-uploads.js scripts/sanitize-public-images.js' \
  > deployed_sha.txt 2> deployed_sha.err
deploy_rc=$?
if [ "$deploy_rc" -ne 0 ] || [ -s deployed_sha.err ]; then
  echo "IDENTITY=UNKNOWN (cannot read the container's script files)"
else
  # c) Aggregate verdict only — no file contents are printed; if the awk
  #    comparison itself fails, the verdict is UNKNOWN, never OK:
  awk -v a="$REVIEWED_BACKFILL_SHA" -v b="$REVIEWED_SANITIZE_SHA" '
        $2 == "scripts/backfill-uploads.js"        { bf = ($1 == a) }
        $2 == "scripts/sanitize-public-images.js"  { sn = ($1 == b) }
        END { print (bf && sn) ? "IDENTITY=IDENTITY_OK" : "IDENTITY=FAILED" }' \
      deployed_sha.txt \
    || echo "IDENTITY=UNKNOWN (hash comparison failed)"
fi
```

**Rules:**

- `IDENTITY_OK` → the dry-runs below are permitted (still read-only; still **no `--apply` in this task** — A3 gates any future apply).
- `IDENTITY=FAILED` or `IDENTITY=UNKNOWN` → **both scripts are prohibited, including dry-run.** The inventory continues with §2.1–§2.4, which need no scripts. To establish identity instead, the owner may copy the container's script **out** for review (`docker compose cp api:scripts/backfill-uploads.js ./deployed-backfill-review.js` — a host-side copy; the container and volume are unchanged) and review *that* file; its hash then becomes the reviewed hash.
- **Honest expectation [F]:** the two-gate rewrite is *uncommitted* in this working tree (blocker B-3), so a previously built image will normally report `IDENTITY=FAILED` — meaning §2.5 is off by default until the reviewed version is committed, built and deployed, or the deployed copy is reviewed directly.

Only after `IDENTITY_OK`: dry-runs are the default and read-only (`readdir`/`lstat`/`readFile` + `SELECT` only). Check each exit status — **a failed run is flagged `*_dry_run=FAILED` and no counter from it may be trusted (never a zero)**:

```bash
docker compose exec -T api node scripts/backfill-uploads.js          # DRY RUN (no flags)
[ $? -eq 0 ] || echo "backfill_dry_run=FAILED — no counter from it may be trusted"
docker compose exec -T api node scripts/sanitize-public-images.js    # DRY RUN (no flags)
[ $? -eq 0 ] || echo "sanitize_dry_run=FAILED — no counter from it may be trusted"
```

**Expected output fields (verbatim counters):** backfill → `referenced files, missing files, duplicates (manual), manual review, invalid references, orphans (no ref, no row), stale staging residue, planned move-private, planned publish-clean/-dirty/-dirty-inplace, planned create-row, planned finish-publish, planned verify-placed`; sanitize → `public files inspected, public Upload rows, files on disk, supported images, requiring sanitization, already sanitized` + manual buckets (`unsupported_format`, `invalidMalformed`, `content_mime_mismatch`, `size_mismatch`). First line of each **must** be `DRY RUN — no filesystem or database changes were made`. If either script lacks that line or refuses the two-gate contract, stop — the deployed behaviour does not match the reviewed version (identity-gate mismatch) and no counter from it may be trusted.

*Even safer alternative:* restore the §2.6 backup pair into a **scratch** database/volume on the owner's workstation and run both dry-runs there — `assessEnvironment()` then passes its loopback check naturally and zero production contact is needed for classification planning.

### 2.6 Backup availability and restoration readiness

```bash
# Evidence only — names, timestamps, sizes. Exit status is checked, not
# hidden: no match or no access ⇒ UNKNOWN, never an empty "result":
if ls -l backup_pg_*.dump backup_uploads_*.tar.gz; then :; else
  echo "backup_evidence=UNKNOWN (no matching files here — supply the owner's backup location)"
fi
# file(1) exits 0 EVEN WHEN IT CANNOT OPEN THE FILE (verified locally: file
# 5.45 prints "cannot open … No such file or directory" and returns 0), so
# the output itself is validated — a failure must not become a "result":
if command -v file >/dev/null 2>&1 \
   && db_fmt=$(file backup_pg_*.dump 2>&1) \
   && [ -n "$db_fmt" ] \
   && ! printf '%s\n' "$db_fmt" | grep -qE 'cannot open|No such file'; then
  printf '%s\n' "$db_fmt"     # [C] — must read "PostgreSQL custom database dump"
else
  echo "db_dump_format=UNKNOWN (file(1) unavailable, no dump matched, or unreadable)"
fi
```

`file` is a host utility: if it is not installed, record `db_dump_format` as **UNKNOWN [U]** — do **not** substitute `cat`/`head` on a dump (it is binary and may embed data).

**Expected output fields:** `backup_evidence` and `db_dump_format` (each printed as `UNKNOWN` by the block above when the evidence cannot be established — never as an empty result), `db_dump_latest` (name, mtime, size), `uploads_tarball_latest` (name, mtime, size), `pair_window_gap` (|mtime difference| — §9.8 requires restoring them **as a pair** from the same point in time), `backup_offhost` (yes/no/UNKNOWN), `last_restore_test_date`, `last_restore_test_result` (pass/fail/UNKNOWN). Restoration *readiness* is CONFIRMED only when a restore test into a scratch environment has actually passed; otherwise UNKNOWN.

---

## 3. Output contract: CONFIRMED vs UNKNOWN

- Every field in §2 that was **observed with a saved command output** is **CONFIRMED** and must cite the command.
- Every field that was **not observed** (no access, command failed, owner declined) is **UNKNOWN** — carried forward into `PHASE_1_FINAL_VERIFICATION_AND_UPLOAD_INVENTORY.md` §10 (U-1…U-6) unchanged in wording; only *observed* unknowns get replaced.
- Local-development facts (empty `uploads/` on `sylphy`, full suite **635/635 green tests** after the boot-permission fix — 630/630 before it — probe `TOTAL LEAKS: 0`) are **never** promoted to production facts. They describe new-upload code paths only.
- No statement of the form "production has no exposed metadata" may be written unless §2.2–§2.5 *observed* zero exposure. Otherwise the sentence is "exposure status of existing production files: UNKNOWN".

---

## 4. Deployment-owner questionnaire: does Roxy use the same storage architecture? (U-2, U-6)

The repository documents the **mechanism** (`docker-compose.yml` named volume `uploads` → `/app/uploads`, non-root `app` user) and mentions Roxy exactly once (`README.md:2281`) with **no storage configuration**. Whether Roxy and production share the architecture is therefore UNKNOWN and can only be answered by the deployment owner. Request these answers, each marked CONFIRMED (with the command output that proves it) or UNKNOWN:

| # | Question for the deployment owner | Proof command on the target host |
|---|---|---|
| D1 | Are Roxy and production the same host, or separate machines? | (owner statement) |
| D2 | Which compose file + git SHA/image tag is actually deployed there? | `docker compose ls`; in the deploy checkout: `git -C "$DEPLOY_CHECKOUT" rev-parse HEAD`; image age: `docker image inspect "$API_IMAGE" --format '{{.Created}}'` |
| D3 | Does the stack mount a **named volume** `uploads` at `/app/uploads` (as `docker-compose.yml:126-130` declares)? | `docker compose config --services` + `docker volume inspect "${PROJECT}_uploads"` |
| D4 | Or is it a **bind mount / NFS / other filesystem**? (If so: where?) | `docker inspect "$API_CONTAINER" --format '{{json .Mounts}}'` |
| D5 | Is the process run by Docker (`USER app`, uid 100) or by **PM2** from a checkout (`ecosystem.config.cjs` exists in-repo)? If PM2: which absolute path holds `uploads/`? | `docker exec "$API_CONTAINER" id`, or `pm2 jlist` (paths only) |
| D6 | Was the §9.12 upgrade (public/private split + backfill) ever run there? When, and did the dry-run report get reviewed? | owner's maintenance record; presence of `uploads/public` + `uploads/private` dirs |
| D7 | Are there **legacy root files** today? (Answer comes from §2.3 `legacy_root_file_count`, not from recollection) | §2.3 |
| D8 | Backups: mechanism, last successful DB dump **and** uploads tarball, last restore test (§9.8 pair rule) | §2.6 |
| D9 | Does anything else serve or sync that volume (rsync targets, snapshots, a CDN/object-store proxy)? | owner statement + `crontab -l` / `/etc/cron*` inspection (paths only) |

`$PROJECT`, `$API_IMAGE`, `$API_CONTAINER`, `$DEPLOY_CHECKOUT` are **operator inputs [O]**: set them from `docker compose ls`, `docker image ls`, `docker ps` and the owner's deploy path before use — no raw `<ANGLE-BRACKET>` token is ever executed as-is.

**Interpretation:** D3 answered *yes* on both hosts + D4 *no* ⇒ same architecture as documented (U-2 partially resolved: mechanism confirmed for each host; physical paths still recorded per host from `volume inspect`). Any *no/other* answer ⇒ architecture differs and must be documented before remediation is planned. **Silence on any row ⇒ that row stays UNKNOWN** — no assumption of sameness.

---

## 5. Decision process after inventory

### Case A — no legacy exposure found (all conditions observed, CONFIRMED)

Conditions: `legacy_root_file_count = 0` · `public_pdf_count = 0` · `orphan_file_count = 0` (or only documented `.sanitize-tmp` staging residue) · `rows_missing_file_count = 0` · sanitize dry-run `requiring sanitization = 0` · backfill dry-run `planned * = 0` for every bucket · backup pair present with a passed restore test.

**Then:** U-3/U-4 close as *CONFIRMED-NEGATIVE* (with command citations) and blocker **B-1 is satisfied**. **B-2 is not waived automatically by this result** — even a zero-exposure inventory waives it only through an **explicit, documented owner/reviewer decision** recorded with the evidence table, matching `PHASE_1_CLOSURE_REPORT.md` §8 ("B-2 executed *or* explicitly waived"); until that decision exists, B-2 stays open. With B-1 satisfied and B-2 executed or explicitly waived, the decision can move from **CONDITIONALLY CLOSED → CLOSED** once B-3 (commit) also happens. Record the exact evidence table; do not summarize away the commands.

### Case B — legacy files / public PDFs / unsanitised public images found

**Then:** B-1 is satisfied (inventory complete — that is its job) but **B-2 opens**. Remediation proceeds only through the approval checkpoints in §6, in the documented order: backup pair (§9.8) → `backfill-uploads.js` dry-run reviewed → `sanitize-public-images.js` dry-run reviewed → manual buckets triaged → two-gate execution → both dry-runs re-run until clean → §9.11 verification checklist. Product decision needed for `public_pdf_count > 0` (keep fail-closed 404 vs re-supply through the restricted path). **No step of that sequence is authorized by this runbook.**

### Case C — inventory incomplete or inconclusive

Any access denied, command failed, cross-reference impossible, backups unknown, or owner questionnaire unanswered ⇒ the affected fields remain **UNKNOWN**, U-1…U-4 stay open, blocker **B-1 stays open**, and `PHASE_1_CLOSURE_REPORT.md` remains **CONDITIONALLY CLOSED** exactly as written. Partial results are recorded as partial — a 60 % inventory never rounds up to "no exposure found", and absence of observed legacy files without a completed cross-reference is NOT Case A.

---

## 6. Approval checkpoints before any remediation

| CP | Gate | Approver | Evidence required |
|---|---|---|---|
| **A0** | Authorize this **read-only** inventory (scope + timebox + output destination) | Deployment owner | Signed/dated instruction; saved command outputs |
| **A1** | Backup **pair** exists, is fresh, and a restore test into scratch has passed (§9.8, §2.6) | Deployment owner | `db_dump_latest`, `uploads_tarball_latest`, `last_restore_test_result = pass` |
| **A2** | Both dry-run reports reviewed; every manual bucket triaged; counts in §2 reconciled with dry-run counters | Owner + reviewer (second person) | Dry-run logs with `DRY RUN — no filesystem or database changes were made` header; §2.5 `IDENTITY_OK` output |
| **A3** | **Explicit written authorization to execute** `--apply --confirm` (never implied by A0–A2), maintenance window booked, rollback = §9.8 pair restore | Deployment owner | Authorization message naming the exact commands and window |
| **A4** | Post-remediation verification: §9.11 checklist (public image 200 anonymous; private attachment 404 anonymous / 200 for participants; `/readyz` green), both dry-runs re-run clean, counts re-taken | Owner + reviewer | Post-run outputs; U-table updated with CONFIRMED values |

**Checkpoint rule:** A0 covers reading. A1–A4 are cumulative and none of them is granted by producing this document. `--apply` remains prohibited until A3 exists in writing, and only a script whose bytes passed the §2.5 `IDENTITY_OK` gate may ever be executed.

---

### Provenance

- Prepared locally from repository evidence only: `prisma/schema.prisma:455-466` (Upload fields used by the SQL templates), `docker-compose.yml` (services `postgres`/`api`/`ws`, volume key `uploads` → `uploads:/app/uploads` at line 129, declared at line 202), `README.md` §9.8/§9.11/§9.12 (backup pair, layout, upgrade procedure), `scripts/{backfill-uploads,sanitize-public-images}.js` (dry-run counters, two-gate CLI), `PHASE_1_FINAL_VERIFICATION_AND_UPLOAD_INVENTORY.md` §10 (U-1…U-6), `PHASE_1_CLOSURE_REPORT.md` §8 (B-1…B-3).
- **Commands were validated locally without any database connection or external access:**
  - *Query template:* the `sh -c '… -U "$POSTGRES_USER" … -c "$1"' _ 'SQL'` construction was executed locally — the inner shell expanded its own environment variables and the SQL arrived verbatim with quotes intact; the old `PSQL="… \$POSTGRES_USER …"` pattern was reproduced and shown to reach the client as an unfilled literal (host shells never re-expand a variable's contents). The same construction was additionally exercised inside a throwaway `postgres:16-alpine` container via `docker exec` (container env propagation confirmed; no server was started).
  - *Read-only mechanism (shell/template validation only — no server involved):* `psql --help` inside `postgres:16-alpine` documents `-v, --set=, --variable=NAME=VALUE — set psql variable NAME to VALUE` — a **psql variable**, not a PostgreSQL GUC; that is why the previous `--set=default_transaction_read_only=on` guard was removed as ineffective. The replacement `PGOPTIONS="-c default_transaction_read_only=on" exec psql …` prefix was executed in the `postgres:16-alpine` shell and in the host `dash` and `bash` (`rc=0`; `env` printed `PGOPTIONS=-c default_transaction_read_only=on`), and the full template shape delivered `PGOPTIONS` intact to the exec'd process (`TEMPLATE_ENV_EXIT=0`). These probes prove only that the variable reaches the `psql` process, where libpq passes it to the server at connection start; **no PostgreSQL server was started or contacted**, so nothing here proves a server applied it — the sole server-side evidence is the §2.0 `SHOW default_transaction_read_only` result, which must read `on` on the target host.
  - *Container tooling:* against a **local, volume-less throwaway** of the shipped api image: BusyBox 1.38 `find` rejects `-printf` (`find: unrecognized: -printf`) → all `-printf` usages were replaced with `stat -c`/`find -print | sed`; `find -exec … {} +`, `stat -c '%a'/'%y'`, `sha256sum`, `du`, `sed`, `sort`, `uniq`, `comm`, `awk`, `wc` all confirmed present and functional; `id` → `uid=100(app)`; `postgres:16-alpine` confirmed to ship `/bin/sh` and `psql`. Host side is GNU bash 5.2 + coreutils (running user uid 1000, non-root).
  - *Failure-propagation probes (throwaway containers, /tmp only, no volume mounts; plus host probes):* in the api image, `find /missing … -print | wc -l` printed `0` with `pipeline_rc=0` while the bare `find` exited `1` with stderr — the exact masking defect this revision removes (hence: no pipeline inside any container payload); `find` on an unreadable subdir → `rc=1`, stderr `Permission denied`, partial output; missing start path → `rc=1`, `No such file or directory`; `find -print0` supported (NUL count verified). On the host: GNU `find` reproduces both error codes; `tr -cd '\0' | wc -c` counts NULs (basis of the newline-filename guard); `file` 5.45 **returns 0 even when it cannot open the file** (found by a fixture test — §2.6 now validates the captured output, not just the exit status).
  - *SQL:* every statement was checked field-by-field against `prisma/schema.prisma:455-466` (table `"Upload"`; columns `visibility`, `"mimeType"`, `"sizeBytes"`, `"createdAt"`, `"ownerId"`, `"storageName"` — no other identifiers are referenced); no server was contacted.
  - *Shell syntax gate:* every fenced `bash` block was extracted byte-for-byte to `/tmp/opencode/runbook_tests/blocks/block_N.sh` and run through `bash -n` — **8/8 OK** (the gate caught one real defect during editing — a missing `;;` in the §2.3 `case` — which was fixed before any scenario ran).
  - *Fixture tests — disposable local trees under `/tmp/opencode/runbook_tests/`, `docker` fully stubbed, no containers/DB/network, repository and `uploads/` never written:* `bash /tmp/opencode/runbook_tests/run_fixture_tests.sh` → **PASSED=30 FAILED=0 (30/30)**. §2.3 (19 scenarios): success, missing file, orphan file, duplicate disk basename, duplicate db storageName, invalid disk names (illegal charset + illegal first char), invalid db storageName, blank psql line, unexpected psql output, inaccessible directory (chmod 000), missing `private/` dir, failed container command, symlink present, newline in filename, unexpected layout, per-directory command failure, staging-count failure, failed db query, staging residue. §2.4/§2.5/§2.6/§2.0 (11 scenarios): counts on success; container failure → every metric `UNKNOWN` (never `0`); volume-inspect failure → `UNKNOWN`; identity gate → `FAILED` on unreviewed hashes and `UNKNOWN` on unreadable container; backup evidence → `UNKNOWN` when absent / listed when present; `docker compose ls` failure → `UNKNOWN`; the `PGOPTIONS` read-only safeguard enforced by the stub (both the §2.0 query template and the §2.0 `SHOW` template must carry `PGOPTIONS="-c default_transaction_read_only=on"` and `ON_ERROR_STOP=1`); and a negative regression test that feeds the stub the old ineffective `psql --set=default_transaction_read_only=on` payload and requires `SAFEGUARD FAIL` with a non-zero exit — i.e. the harness now detects the very defect it previously passed. **These scenarios run against a stubbed `docker` with no PostgreSQL server, no container and no network: they validate the runbook's command templates only and are not evidence that any live server is read-only.** Two failures occurred during development and were resolved before this note: the genuine `file`-exit-0 masking defect (fixed in §2.6) and one wrong test expectation (the fixture umask is `002`, yielding `775`/`664` — the runbook's `755`/`700`/`644`/`600` expectation describes the production container, verified separately in the Docker smoke test).
  - *Post-edit audit sweep:* no pipeline remains inside any container `sh -c` payload; no `2>/dev/null` masking; no executable `-printf`; no stale `SPLIT-DATE` / `GATE_OK` / `PSQL=` placeholders; no psql payload uses `--set=default_transaction_read_only` any more (all three use the `PGOPTIONS` mechanism — the old string survives only where this document cites the defect); every host pipeline is covered by `set -o pipefail`.
- **Not established here (target-host only):** the §2.3/§2.4 verdicts against a real volume, `SHOW default_transaction_read_only` returning `on` on a live server (and therefore the read-only state of every §2.1–§2.3 query), container `sha256sum` identity against a real image, and every §2.6/§4 owner answer — all remain **UNKNOWN [U]** until an authorized operator runs this runbook.
- **No external system, production database, upload volume or Roxy host was contacted in preparing this runbook; no migration or backfill of any kind was executed; nothing in it has been run against a target environment.**
