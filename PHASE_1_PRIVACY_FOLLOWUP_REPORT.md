# Phase 1 Follow-up — Government Status Response Privacy

**Scope:** remaining anonymous-author disclosure in `POST /govt/posts/:id/status`
(audit finding S-6, the leak reported in `PHASE_1_PRIVACY_FIX_REPORT.md` §6.1)
**Branch:** `feat/gap-closure-production-readiness` @ `688f64d`
**Status:** implemented + HTTP-level regression-tested; **not committed, not pushed** — awaiting independent review.

---

## 1. Root cause

`src/modules/govt/govt.routes.js` (pre-fix, line 173):

```js
const [post] = await prisma.$transaction([
  prisma.post.update({ where: { id: postId }, data: { govtStatus, govtNote, govtStatusUpdatedAt } }),
  prisma.notification.create({ data: { userId: target.userId, ... } })
]);

res.json(post);            // ← FULL raw Post row, including `userId`
```

`prisma.post.update()` is called with **no `select` and no `include`**, so Prisma
returns every column of the `Post` row — including the `userId` foreign key.
The response was serialised straight to the caller.

Consequence: any government user who updated the status of an **anonymous**
issue received that issue's author id, defeating the anonymity guarantee that
the create response, the public feed, the detail endpoint and the government
listing already upheld. The same broken formatting (`res.json(post);  } catch (err) {`
on one line) was repaired while touching the line.

The defect was silent: no pre-existing test asserted this response shape.

## 2. Files changed

| File | Change |
|---|---|
| `src/modules/govt/govt.routes.js` | **Only source change** — `res.json(post)` → `res.json(publicPost(post))` (+ comment, + repaired `catch` formatting) |
| `test/phase1.anonymous-privacy.integration.test.js` | **7 new regression tests** appended; header comment extended; `after()` now cleans up notifications |
| `PHASE_1_PRIVACY_FOLLOWUP_REPORT.md` | **NEW** — this report |

`src/lib/postSanitizer.js` was **reused, not modified**. No other file touched.

**Not touched:** KYC logic, NGO/initiative/volunteer/voice workflows, M4 scale
work, `PHASE_2_IMPLEMENTATION_LOG.md`, migrations, schema, seeds, `main`,
deployment config, production data/secrets.

## 3. Exact response fields protected

### 3.1 What the endpoint returned before the fix

The raw `Post` row (schema `prisma/schema.prisma`, `model Post`):

`id, userId, imageUrl, description, category, lat, lng, state, district,
pincode, status, reasonRemoved, isAnonymous, govtStatus, govtNote,
govtStatusUpdatedAt, createdAt, updatedAt`

### 3.2 Field-by-field author-identity assessment (inspected, not assumed)

| Field | Author-identifying? | Evidence |
|---|---|---|
| **`userId`** | **YES — the disclosure** | direct FK to `User.id` |
| nested `user` | not present (no `include` in the query) | nulled defensively by `publicPost` anyway |
| `phone`, `username`, `email` | absent | not columns of `model Post` |
| `imageUrl` | no | generated as `Date.now() + '-' + random + ext` (`src/modules/storage/storage.routes.js:43`) — no identity content |
| `description`, `category`, `lat/lng/state/district/pincode` | no | issue content (anonymous **location** exposure is a separate, pre-existing item — §6.3) |
| `status`, `govtStatus`, `govtNote`, `govtStatusUpdatedAt`, `createdAt`, `updatedAt`, `reasonRemoved`, `isAnonymous`, `id` | no | issue/workflow state |

**`userId` was the only author-identifying field** — verified against the
schema and the upload filename generator rather than assumed.

### 3.3 After the fix

For an **anonymous** post: `userId → null`, `user → null`, every other field
byte-identical. For a **non-anonymous** post: `publicPost()` returns the row
untouched, so the response is byte-identical to before.

The database row, the transaction (status change + owner notification) and
`target.userId` used for notification routing are all unchanged — only the
serialised response is masked.

## 4. Tests added

Appended to the existing `test/phase1.anonymous-privacy.integration.test.js`
(real `src/server.js` spawned against the isolated `fixmyindia_test` DB; all
cases drive the actual HTTP route, not the helper):

| # | Test | Required case covered |
|---|---|---|
| 1 | `S-6: govt status update on an anonymous post does not return userId` | no `userId`; author id absent from whole payload; `govtStatus`/`govtNote`/timestamp/id/issue content still returned |
| 2 | `S-6: govt status update on an anonymous post does not return nested author identity` | `user` null; no `displayName`/`username`/`avatarPath`/`phone` anywhere; no alternate id; status+note still correct |
| 3 | `S-6: database still retains the actual post owner after a masked status update` | `userId` still `U.author.id`, `isAnonymous` still true, update committed |
| 4 | `S-6: notification is still created for the ACTUAL post owner` | `govt_update` row for the real owner with matching `postId`/`govtStatus`/`govtNote`; **every** notification in the run went to the owner; the updating govt user got none |
| 5 | `S-6: govt status update on a NON-anonymous post preserves author information` | `userId === U.author.id` retained; status/note/timestamp returned |
| 6 | `authz: status update outside the post jurisdiction remains forbidden` | Kerala govt → 403 with no author id in the body; no mutation on rejection; unassigned govt → 403 |
| 7 | `authz: status update by a non-government user remains forbidden` | citizen → 403 `Govt access only`; unauthenticated → 401; invalid `govtStatus` → 400 |

Supporting changes: header comment documents S-6 coverage; `after()` deletes
notifications for users this run created (children before parents, FK RESTRICT).

**Red/green proof:** the fix was temporarily reverted (backup in
`/tmp/opencode/phase1f-backup/`) and the suite re-run — **16 pass / 2 fail**,
the 2 failures being exactly the privacy assertions
(`userId must be null for an anonymous post`,
`nested user object must be null`), while all 16 compatibility, authorization,
notification and DB tests stayed green. Fix restored (verified byte-identical
to backup) → 18/18. The tests detect the vulnerability and do not over-assert.

## 5. Commands executed and actual results

```
$ node --check src/modules/govt/govt.routes.js
$ node --check test/phase1.anonymous-privacy.integration.test.js
$ node --check src/lib/postSanitizer.js
$ node --check src/modules/posts/post.routes.js
→ SYNTAX OK (all four)

$ TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test \
    node --test test/phase1.anonymous-privacy.integration.test.js   # with fix
→ ℹ tests 18   ℹ pass 18   ℹ fail 0   ℹ skipped 0   (33.1 s)

$ ... same command with the fix temporarily reverted               # red proof
→ ℹ tests 18   ℹ pass 16   ℹ fail 2   ℹ skipped 0
  ✖ S-6: ... does not return userId          → "userId must be null for an anonymous post"
  ✖ S-6: ... does not return nested author identity → "nested user object must be null"

$ TEST_DATABASE_URL=... node --test test/security.integration.test.js
  # government authorization + post privacy regression
→ ℹ tests 60   ℹ pass 60   ℹ fail 0   ℹ skipped 0

$ npm run test:unit
→ ℹ tests 315   ℹ pass 315   ℹ fail 0   ℹ skipped 0   (4.2 s)

$ TEST_DATABASE_URL=... node --test --test-concurrency=1 test/*.test.js   # full suite
→ ℹ tests 518   ℹ suites 49   ℹ pass 518   ℹ fail 0
  ℹ cancelled 0   ℹ skipped 0   ℹ todo 0            (≈ 330 s)

$ npx prisma validate
→ The schema at prisma/schema.prisma is valid 🚀

$ git diff --check
→ clean (exit 0)
```

**No test was skipped** (every suite reports `skipped 0`). No migration, seed
or formatter was run. Tests used only the explicitly configured local test
database `fixmyindia_test` — never production or Roxy.

## 6. Compatibility considerations

- **Non-anonymous status updates are byte-identical** to before
  (`publicPost` returns the row untouched) — asserted by test 5.
- **Anonymous status updates gain `user: null`** (the raw row had no `user`
  key). Additive key with a null value, matching the shape every other Post
  response already has. **Anonymous status updates lose `userId`** (now
  `null`) — the intended security change.
- **Response structure otherwise preserved:** same keys, same order-ish
  (spread copy), same status codes, same `id`/`govtStatus`/`govtNote`/
  `govtStatusUpdatedAt` fields the panel relies on.
- **No change** to: the `$transaction` (DB-01), notification content or
  recipient, `authRequired`/`govtWriteLimiter`/`govtOnly` ordering,
  jurisdiction resolution, `boundedText`/`govtStatus` validation, error bodies,
  rate limits, the database, schema or migrations.
- **No change** to the public feed or post-detail behaviour (their call sites
  were not modified in this follow-up).
- Postman collection / README not modified: no contract change for
  non-anonymous posts; the anonymous response now matches the documented
  masking behaviour of the other read endpoints.

## 7. Remaining privacy findings

### 7.1 NEW FINDING — reported, NOT fixed (out of scope, per instruction)

Exhaustive scan of every response path in the government module plus a
repo-wide search for raw `Post` rows found **one further instance of the same
class on a different, privileged route**:

> **`src/modules/moderation/moderation.routes.js:192 → :237`**
> `POST /moderation/reports/:id/resolve` (role `MODERATOR`) returns
> `targetUpdated` — when `targetType === 'post'` this is the **full raw
> `Post` row including `userId`**, so a moderator resolving a report on an
> anonymous post receives the author's id. The same response also returns the
> raw `Report` row including `reporterId` (the reporter's account id).

Not implemented here because the instruction forbids expanding scope to
unrelated endpoints without documenting the finding separately. Same one-line
fix shape (`publicPost(targetUpdated)` for the post branch), but it needs its
own scope decision — moderator-side author visibility may be an intentional
moderation capability, which is a policy call, not a mechanical one.

### 7.2 Government module — exhaustive scan: CLEAN

The module contains exactly **two** routes; every response path was checked:

| Path | Response | Verdict |
|---|---|---|
| `GET /govt/posts` (`:101`) | `posts.map(publicPost)` | ✅ masked (Phase 1) |
| `POST /govt/posts/:id/status` (`:180`) | `publicPost(post)` | ✅ **masked now** |
| 9 error paths (`:22,:63,:69,:104,:119,:123,:132,:184,:187`) | `{ error: <string> }` | ✅ no author data |
| `target` pre-read (`:127`, `select: id,userId,state,district`) | never serialised | ✅ jurisdiction check only |

### 7.3 Other Post response paths — checked, clean

- `post.routes.js` create/feed/detail → all `publicPost` (Phase 1) ✅
- `comment.routes.js:31` selects `post.userId` **only** to route the owner
  notification; the response is the comment row, never the post row ✅
- `vote.routes.js:54` returns `{ postId, score }` ✅

### 7.4 Known, pre-existing (unchanged, from the audit)

- **S-3** no audit trail for admin/support/govt mutations; **S-4/S-5**
  reporter and ticket-requester phone exposure in moderation/support payloads.
- Anonymous **location** (`lat/lng/district/pincode`) is still returned on the
  feed, detail and govt listing. Not authorship disclosure, but a distinct
  privacy consideration for anonymous posts.

## 8. Tests skipped and why

**None.** Every suite reported `skipped 0`:

- `phase1.anonymous-privacy.integration.test.js` — 18/18 executed
- `security.integration.test.js` — 60/60 executed
- unit suite — 315/315 executed
- full suite — 518/518 executed, 0 skipped

The Phase 1 suite's only skip mechanism is an unreachable PostgreSQL (hard
fail at load for missing/unsafe `TEST_DATABASE_URL`); the local test database
was reachable, so nothing was skipped.

## 9. Working-tree status

```
 M PHASE_2_IMPLEMENTATION_LOG.md     ← pre-existing M4 edit; not touched by this work
 M src/modules/govt/govt.routes.js   (+18/-2, includes the Phase 1 S-2 hunk)
 M src/modules/posts/post.routes.js  ← Phase 1 S-1 change (unchanged here)
?? src/lib/postSanitizer.js          ← Phase 1 (reused, unmodified)
?? test/phase1.anonymous-privacy.integration.test.js  ← Phase 1 + 7 S-6 tests
?? PHASE_1_PRIVACY_FIX_REPORT.md     ← Phase 1 deliverable
?? PHASE_1_PRIVACY_FOLLOWUP_REPORT.md                ← this report
?? FUNCTIONAL_COMPLETENESS_AUDIT.md  ← prior audit deliverable
```

Branch `feat/gap-closure-production-readiness` @ `688f64d`; `main` @ `da10a53`
untouched. **Not committed. Not pushed. Nothing deployed.**
