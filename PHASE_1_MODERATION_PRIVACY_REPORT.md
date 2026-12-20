# Phase 1 Follow-up — Moderation Endpoint Privacy

**Scope:** anonymous-author disclosure in `POST /moderation/reports/:id/resolve`
(audit finding **S-7**, reported in `PHASE_1_PRIVACY_FOLLOWUP_REPORT.md` §7.1)
**Branch:** `feat/gap-closure-production-readiness` @ `688f64d`
**Status:** implemented + HTTP-level regression-tested; **not committed, not pushed** — awaiting independent review.

---

## 1. Root cause

`src/modules/moderation/moderation.routes.js` (pre-fix, lines 193 & 236-239):

```js
let targetUpdated = null;
if (report.targetType === 'post') {
  targetUpdated = await tx.post.update({        // ← no select, no include
    where: { id: report.targetId },
    data: action === 'approve_post'
      ? { status: 'active', reasonRemoved: null }
      : { status: 'removed', reasonRemoved: note || 'Removed by moderator' }
  });
}
...
res.json({ report: outcome.report, targetUpdated: outcome.targetUpdated });  // ← raw row
```

`tx.post.update()` is called with **no `select` and no `include`**, so Prisma
returns every column of the `Post` row — including the `userId` foreign key —
and the handler serialised it straight to the caller.

Consequence: any user holding the `MODERATOR` role who approved or removed a
reported **anonymous** issue received that issue's author id. This was the
last remaining raw-`Post` response path in the codebase (see §5): the create
response, feed, detail, government listing and government status update were
already masked.

The defect was silent — no pre-existing test asserted this response shape
(`test/security.integration.test.js:1299` only checks `targetUpdated.status`).

## 2. Exact files changed

| File | Change |
|---|---|
| `src/modules/moderation/moderation.routes.js` | **Only source change** — import `publicPost`; gate the sanitiser on `report.targetType === 'post'`; 11-line explanatory comment |
| `test/phase1.anonymous-privacy.integration.test.js` | **6 new tests** + `reporter`/`mod` fixtures + `makeReport()`/`makeAnonPostFixture()`/`resolve()` helpers + report/audit-row cleanup |
| `PHASE_1_MODERATION_PRIVACY_REPORT.md` | **NEW** — this report |

`src/lib/postSanitizer.js` was **reused, not modified** (no defect found).

**Not touched:** KYC, NGO/initiative/volunteer/voice workflows, M4 scale work,
`PHASE_2_IMPLEMENTATION_LOG.md`, Prisma schema, migrations, production
config, `main`, Roxy.

## 3. Before / after response behaviour

### 3.1 Anonymous post report — BEFORE (the leak)

```jsonc
{
  "report": { "id": "…", "reporterId": "<reporter>", "targetType": "post",
              "targetId": "…", "status": "action_taken", "handledById": "…",
              "actionTaken": "approve_post", "reasonCode": "spam", … },
  "targetUpdated": {
    "id": "…",
    "userId": "d3f0…",          // ← THE AUTHOR'S ID, in clear
    "isAnonymous": true,        // ← contradicts itself
    "imageUrl": "…", "description": "…", "category": "road",
    "lat": 20.2961, "lng": 85.8245, "state": "Odisha", "district": "Bhubaneswar",
    "pincode": null, "status": "active", "reasonRemoved": null,
    "govtStatus": "none", "govtNote": null, "govtStatusUpdatedAt": null,
    "createdAt": "…", "updatedAt": "…"
  }
}
```

### 3.2 Anonymous post report — AFTER

```jsonc
{
  "report": { … identical … },
  "targetUpdated": {
    "id": "…",
    "userId": null,             // ← masked
    "user": null,               // ← nested author nulled defensively
    "isAnonymous": true,
    … every other field byte-identical …
  }
}
```

### 3.3 Non-anonymous post report — UNCHANGED

`publicPost()` returns a non-anonymous row **untouched**, so `targetUpdated`
is byte-identical to the pre-fix response (`userId` still the author's id).
Asserted by test 4.

### 3.4 Comment and user targets — UNCHANGED (by explicit gate)

The sanitiser is applied only when `report.targetType === 'post'`:

```js
const safeTarget =
  report.targetType === 'post' ? publicPost(outcome.targetUpdated) : outcome.targetUpdated;
```

Comment rows (`userId` = the commenter; comments are not anonymous) and user
rows are passed through exactly as before, so their response behaviour
provably cannot change. (`publicPost` would in fact be a no-op for them —
only `Post` has an `isAnonymous` column — but the explicit gate makes the
intent auditable rather than incidental.)

### 3.5 Preserved unchanged

- the `$transaction` (claim → target update → audit row → report re-read) and
  its atomicity / single-shot 409 claim;
- `moderationAction` audit-row creation (`moderatorId`, `targetType`,
  `targetId`, `action`, `reason`);
- report status updates (`pending → action_taken`, `handledById`, `handledAt`,
  `actionTaken`) and conflict handling;
- approve (`status: 'active'`, `reasonRemoved: null`) and remove
  (`status: 'removed'`, `reasonRemoved: note || 'Removed by moderator'`);
- `requireRole('MODERATOR')`, `authRequired`, the action allowlist (400),
  the P2025 → 404 path, and every error body;
- the database row itself — masking is response-only.

## 4. Tests added

Six tests appended to `test/phase1.anonymous-privacy.integration.test.js`
(real `src/server.js` spawned against the isolated `fixmyindia_test` DB; every
case drives the actual HTTP endpoint with a real moderator JWT).

New fixtures/helpers: `U.reporter` (KYC-verified citizen who files the
reports — deliberately **not** the post author, so `report.reporterId` can
never be mistaken for the author's id), `U.mod` (`role: 'moderator'`),
`makeReport()` (files via the real `POST /moderation/report`),
`makeAnonPostFixture()`, `resolve()`.

| # | Test | Required case covered |
|---|---|---|
| 1 | `S-7: moderator resolve … does not expose the author id` | `userId === null`; author id absent from `targetUpdated`; `user === null`; no `displayName`/`username`/`avatarPath`/`phone`; approve applied; `reasonRemoved` null; **report field set documented** (11 keys, `reporterId` unchanged, no nested `reporter`); `status`/`handledById`/`actionTaken` correct |
| 2 | `S-7: database integrity, moderation action and report status survive` | owner still `U.author.id`; `isAnonymous` still true; `moderationAction` row present with correct `moderatorId`/`targetType`/`targetId`/`reason`; report `action_taken` + `handledById` + `handledAt` + `actionTaken` + `reporterId` |
| 3 | `S-7: remove action … preserves reasonRemoved (masked)` | `status: 'removed'`; `reasonRemoved === note` (response **and** DB); author masked on the remove path; approve clears `reasonRemoved` (default-note path, separate target) |
| 4 | `S-7: non-anonymous post report preserves the author information` | `userId === U.author.id` — no shape change; reporter visibility unchanged |
| 5 | `S-7 negative control: WITHOUT the sanitizer the raw row WOULD leak` | raw DB row **contains** the author id (what the endpoint used to emit); the served response **does not**; DB row still raw after the call |
| 6 | `authz: moderation resolve stays restricted to moderators (and 409/400 preserved)` | citizen → 403; govt → 403; unauthenticated → 401; refusals carry no author id; wrong action → 400; unknown action → 400; re-resolve → 409 with the same body; refused calls do not mutate the report |

**Fixture design note:** DB-04 (`@@unique([reporterId, targetType, targetId])`)
allows **one report per reporter per target, ever**, and an idempotent retry
returns the existing — already resolved — row. Every test that resolves
therefore uses its own target post (first run failed with spurious 409s until
this was fixed).

**Negative-control proof (run, not claimed):** the fix was temporarily removed
from the response (backup in `/tmp/opencode/phase1m-backup/`) and the suite
re-run — **20 pass / 4 fail**, the 4 failures being exactly the privacy
assertions:

```
✖ S-7: moderator resolve … does not expose the author id
    → "userId must be null for an anonymous post"
✖ S-7: database integrity … → "masking applied on this resolve too"
✖ S-7: remove action …     → "userId must be null for an anonymous post"
✖ S-7 negative control     → "the served response must NOT contain the author id"
```

while the non-anonymous compatibility test and the authorization test stayed
green — the assertions detect the leak and do not over-assert. The fix was
restored (verified byte-identical to the backup) → 24/24.

## 5. Commands executed and their outputs (actual)

```
$ node --check src/modules/moderation/moderation.routes.js
$ node --check test/phase1.anonymous-privacy.integration.test.js
$ node --check src/lib/postSanitizer.js src/modules/govt/govt.routes.js \
              src/modules/posts/post.routes.js
→ OK for all five files

$ TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test \
    node --test test/phase1.anonymous-privacy.integration.test.js        # with fix
→ ℹ tests 24  ℹ suites 0  ℹ pass 24  ℹ fail 0
  ℹ cancelled 0  ℹ skipped 0  ℹ todo 0        (33.5 s)

$ ... same command with publicPost() removed from the resolve response      # negative control
→ ℹ tests 24  ℹ pass 20  ℹ fail 4  ℹ cancelled 0  ℹ skipped 0

$ TEST_DATABASE_URL=... node --test test/security.integration.test.js
→ ℹ tests 60  ℹ suites 0  ℹ pass 60  ℹ fail 0
  ℹ cancelled 0  ℹ skipped 0  ℹ todo 0

$ TEST_DATABASE_URL=... node --test test/m2.abuse.integration.test.js
→ ℹ tests 31  ℹ suites 0  ℹ pass 31  ℹ fail 0
  ℹ cancelled 0  ℹ skipped 0  ℹ todo 0

$ npm run test:unit
→ ℹ tests 315  ℹ suites 41  ℹ pass 315  ℹ fail 0
  ℹ cancelled 0  ℹ skipped 0  ℹ todo 0        (4.2 s)

$ TEST_DATABASE_URL=... node --test --test-concurrency=1 test/*.test.js   # full suite
→ ℹ tests 524  ℹ suites 49  ℹ pass 524  ℹ fail 0
  ℹ cancelled 0  ℹ skipped 0  ℹ todo 0            (≈ 340 s)

$ npx prisma validate
→ The schema at prisma/schema.prisma is valid 🚀

$ git diff --check
→ clean (exit 0)
```

### Test totals

| Suite | Tests | Pass | Fail | Skipped | Cancelled |
|---|---|---|---|---|---|
| `phase1.anonymous-privacy.integration.test.js` (with fix) | 24 | 24 | 0 | **0** | 0 |
| `phase1…` (sanitizer removed — negative control) | 24 | 20 | 4 | 0 | 0 |
| `security.integration.test.js` | 60 | 60 | 0 | **0** | 0 |
| `m2.abuse.integration.test.js` | 31 | 31 | 0 | **0** | 0 |
| unit (`npm run test:unit`) | 315 | 315 | 0 | **0** | 0 |
| **full suite** (`--test-concurrency=1`) | **524** | **524** | **0** | **0** | **0** |

**No suite was skipped, cancelled or left unfinished.** No migration, seed or
destructive DB operation was run. Only the explicitly configured local test
database `fixmyindia_test` was used — never production or Roxy.

## 6. Remaining privacy findings

Exhaustive scan (Step 5): **all 10 `Post` read sites in `src/` now route
their response through `publicPost()`**, and there are **no raw-SQL Post
reads** (`$queryRaw`/`$executeRaw` never touch posts).

| Site | Verdict |
|---|---|
| `post.routes.js:122 / :174 / :212` (create, feed, detail) | ✅ masked |
| `govt.routes.js:101 / :180` (listing, status update) | ✅ masked |
| `moderation.routes.js:247` (resolve, post branch) | ✅ **masked now** |
| `moderation.routes.js:193` pre-read | only feeds the response above |
| `comment.routes.js:31` | ✅ `post.userId` used **only** to route the owner notification; never serialised |
| `vote.routes.js:27` | ✅ returns `{ postId, score }` |
| `govt.routes.js:127` | ✅ jurisdiction pre-read, never serialised |
| `post.routes.js:191` / `:150` / `:101` | ✅ covered above |

Moderation response paths, all checked:

- `POST /moderation/report` (`:74`) and its idempotent duplicate (`:85`) —
  raw `Report` row: scalar `reporterId` only, no nested user/post. The
  reporter receives **their own** id back. ✅ unchanged
- `GET /moderation/reports` (`:123`) — nested
  `reporter: { id, phone, displayName }`: **reporter's phone** shown to
  moderators. Not a post-author leak; see §7.
- `POST /moderation/reports/:id/resolve` (`:249`) — report scalars +
  now-sanitised `targetUpdated`. ✅
- All 13 error paths — `{ error: <string> }` only. ✅

**Still open, reported but NOT modified (unrelated endpoints):**

1. **`targetType === 'user'` returns a raw `User` row** (incl. `phone`,
   `username`, `displayName`, `bio`) to the moderator. Left unchanged as
   instructed ("for comment and user targets, do not change response
   behaviour") — but it is a raw author object in a response and deserves a
   policy decision (does a moderator banning an account need the phone number?
   would a redacted shape suffice?).
2. **`targetType === 'comment'` returns a raw `Comment` row** including the
   commenter's `userId`. Comments carry no anonymity guarantee, so this is not
   a privacy regression — recorded for completeness, unchanged.
3. Pre-existing from the audit: **S-3** (no audit trail for admin/support/govt
   mutations), **S-4/S-5** (reporter/ticket-requester phone exposure),
   anonymous **location** (`lat/lng/district/pincode`) still returned on
   feed/detail/govt listing.

## 7. Unaddressed reporter identity concerns

Per privacy-policy rule 4, **nothing about reporter identity was removed or
silently changed**. Documented here for a separate policy decision:

1. **`report.reporterId` in the resolve response** — returned as a scalar
   (no nested `reporter`, therefore no `phone`/`displayName`). It identifies
   the *reporter*, not the anonymous post author, and is asserted unchanged by
   test 1. Rationale for keeping it: the moderator needs to know who raised
   the report (duplicate/spam adjudication, appeal handling).
2. **`reporter.phone` in `GET /moderation/reports`** (`:114-115`) — the
   pending-queue listing embeds `reporter: { id, phone, displayName }`.
   Exposing a **phone number** to every moderator is the strongest remaining
   reporter-identity concern in this module and is *not* covered by any fix
   here. Proposed (not implemented): drop `phone` from the select, keep
   `id` + `displayName`, and let a moderator fetch contact details through a
   separately audited path. **Needs an explicit decision.**
3. **Should moderators ever see an anonymous post's author at all?** This fix
   answers *no for ordinary API responses*. If moderation/legal-hold genuinely
   requires re-identification, the right shape is a separate, explicitly
   privileged, audit-logged reveal endpoint — not a wider `targetUpdated`.
   **Needs an explicit decision.**
4. `handledById` (which moderator acted) is returned in the report — an
   accountability field, not a privacy leak. Unchanged.

## 8. Working-tree status

```
 M PHASE_2_IMPLEMENTATION_LOG.md               ← pre-existing M4 edit; not touched
 M src/modules/moderation/moderation.routes.js ← THIS FIX (+16/-1)
 M src/modules/govt/govt.routes.js             ← Phase 1 S-2/S-6 (unchanged here)
 M src/modules/posts/post.routes.js            ← Phase 1 S-1 (unchanged here)
?? src/lib/postSanitizer.js                    ← reused, unmodified
?? test/phase1.anonymous-privacy.integration.test.js  ← +6 S-7 tests
?? PHASE_1_PRIVACY_FIX_REPORT.md
?? PHASE_1_PRIVACY_FOLLOWUP_REPORT.md
?? PHASE_1_MODERATION_PRIVACY_REPORT.md        ← this report
?? FUNCTIONAL_COMPLETENESS_AUDIT.md
```

Branch `feat/gap-closure-production-readiness` @ `688f64d`; `main` @ `da10a53`
untouched. **Not committed. Not pushed. Nothing deployed.**
