# Phase 1 — Anonymous Identity Privacy Remediation Report

**Scope:** findings **S-1** and **S-2** from `FUNCTIONAL_COMPLETENESS_AUDIT.md`
**Branch:** `feat/gap-closure-production-readiness` @ `688f64d`
**Status:** implemented + regression-tested; **not committed, not pushed** — awaiting independent review.

---

## 1. Findings reproduced BEFORE the fix

Both vulnerabilities were confirmed present in the current code before any
change was made (STEP 1 of the task).

### S-1 — `POST /posts` discloses the author of an anonymous post

`src/modules/posts/post.routes.js:116` (pre-fix):

```js
const post = await prisma.post.create({ data: { userId, ... isAnonymous: finalIsAnonymous } });
res.json(post);          // ← raw Prisma row: carries the author's userId
```

- The public feed (`:165-175`) and the detail endpoint (`:211-215`) **did** mask
  anonymous authors (`userId: null, user: null`); the create response did not.
- An anonymous citizen therefore received their own `userId` back in the
  creation response, and anyone able to read that response (proxy log, shared
  device, future API consumer) could link the post to the account.

### S-2 — `GET /govt/posts` discloses the author of an anonymous post

`src/modules/govt/govt.routes.js:95` (pre-fix):

```js
const posts = await prisma.post.findMany({ ... include: { _count: {...} } });
res.json(posts);          // ← raw rows: each carries userId
```

- The government listing had no `user` relation include, but the **scalar
  `userId`** was returned for every post, including anonymous ones — so the
  anonymity guarantee that holds on the public feed did not hold on the
  government panel.

**No pre-existing test covered either response shape** (verified: no test
asserts the `POST /posts` body, and no test creates an anonymous post through
the API), so the defects were silent.

---

## 2. Files changed

| File | Change |
|---|---|
| `src/lib/postSanitizer.js` | **NEW** — shared `publicPost(post)` response sanitiser |
| `src/modules/posts/post.routes.js` | Use the sanitiser on the create response; feed + detail now share it (identical behaviour) |
| `src/modules/govt/govt.routes.js` | Use the sanitiser on the government listing |
| `test/phase1.anonymous-privacy.integration.test.js` | **NEW** — 11 integration tests over the real API server |
| `PHASE_1_PRIVACY_FIX_REPORT.md` | **NEW** — this report |

Untouched: `main`, `PHASE_2_IMPLEMENTATION_LOG.md`, migrations, schema, KYC
logic, M4 work, deployment config, production secrets.

## 3. Exact code changes

### 3.1 New shared sanitiser — `src/lib/postSanitizer.js`

```js
function publicPost(post) {
  if (!post) return post;
  if (!post.isAnonymous) return post;

  const { userId, user, ...rest } = post;
  return { ...rest, user: null, userId: null };
}
```

- Removes **both** identifiers — the scalar `userId` and the nested `user`
  relation (`{id, displayName, username, avatarPath}`).
- Non-anonymous posts are returned **as-is**, so no existing consumer sees a
  shape change.
- Returns a fresh copy for anonymous rows; the Prisma row is never mutated and
  the database record is never touched.
- Both affected routes now share one implementation, so the create response,
  the public feed, the detail endpoint and the government listing cannot drift
  apart again.

### 3.2 `src/modules/posts/post.routes.js`

| Site | Before | After |
|---|---|---|
| `:116` create | `res.json(post)` | `res.json(publicPost(post))` |
| `:165-175` feed | inline anonymous mask | `posts.map(publicPost)` (identical behaviour) |
| `:211-215` detail | inline anonymous mask | `res.json(publicPost(post))` (identical behaviour) |
| `:9` | — | `const { publicPost } = require('../../lib/postSanitizer');` |

### 3.3 `src/modules/govt/govt.routes.js`

| Site | Before | After |
|---|---|---|
| `:95` listing | `res.json(posts)` | `res.json(posts.map(publicPost))` |
| `:7` | — | `const { publicPost } = require('../../lib/postSanitizer');` |

---

## 4. Tests added

New file: `test/phase1.anonymous-privacy.integration.test.js` — **11 tests**.
It spawns the **real** `src/server.js` against the isolated
`fixmyindia_test` database (same guard pattern as the other integration
suites: explicit `TEST_DATABASE_URL` required, unsafe/missing targets hard-fail
at load, only skip case = unreachable PostgreSQL) and exercises the real
handlers over HTTP. Fixtures are created through the API where the response is
under test, and `after()` deletes only rows the run created.

| # | Test | Proves |
|---|---|---|
| 1 | S-1: anonymous creation does not disclose the author id | `userId === null` **and** the author id appears nowhere in the JSON |
| 2 | S-1: anonymous creation does not disclose nested author identity | `user === null`; no `displayName`/`username`/`avatarPath`/`phone`; **DB row unchanged** (`userId` still stored) |
| 3 | S-2: govt listing does not disclose the author id | `userId === null`; author id absent from the row; issue fields + `_count` + `createdAt` preserved |
| 4 | S-2: govt listing does not disclose nested author identity | `user === null`; no display/username/avatar/phone strings |
| 5 | S-2: govt listing keeps author info for non-anonymous posts | `userId === U.author.id` — no compatibility break |
| 6 | compat: non-anonymous creation still returns the author id | compatibility |
| 7 | compat: public feed still masks anonymous, keeps non-anonymous | feed behaviour unchanged |
| 8 | compat: post detail masks anonymous authors — **including for the author themselves** | owner cannot re-identify via detail |
| 9 | compat: anonymous masking does not hide issue content | description/category/location/counts intact |
| 10 | authz: government jurisdiction restrictions remain enforced | out-of-jurisdiction state → 403, unassigned govt → 403, citizen → 403, in-jurisdiction → 200, malformed paging → 400 |
| 11 | authz: masked govt listing still filters by status/govtStatus | masking survives every filter combination |

**Red/green proof (STEP 3):** the fix was temporarily reverted (with backups)
and the suite re-run: **5 failures** with exactly the privacy assertions
(`userId must be null for an anonymous post` ×2, `nested user object must be
null` ×2, `masking survives every filter combination`), while all compatibility
tests stayed green — the tests detect the vulnerability and do not over-assert.
The fix was then restored and the suite returned to 11/11.

---

## 5. Test results (exact commands + actual output)

```
$ npm run test:unit
ℹ tests 315   ℹ pass 315   ℹ fail 0   ℹ skipped 0        (4.2 s)

$ TEST_DATABASE_URL=postgresql://fixmy:fixmy@localhost:5432/fixmyindia_test \
    node --test --test-concurrency=1 test/*.test.js
ℹ tests 511   ℹ suites 49   ℹ pass 511   ℹ fail 0
ℹ cancelled 0   ℹ skipped 0   ℹ todo 0        (331.7 s)

$ node --test test/phase1.anonymous-privacy.integration.test.js   (alone)
ℹ tests 11   ℹ pass 11   ℹ fail 0   ℹ skipped 0        (33.1 s)

$ npx prisma validate          → "The schema at prisma/schema.prisma is valid 🚀"
$ git diff --check             → clean (exit 0)
$ node --check <all 4 touched/new files>   → OK
$ node scripts/lint-postman.js → postman-lint: OK (66 requests, baseUrl variable, all required endpoints present)
```

Full suite is **511** (500 previous + 11 new); no test was skipped and no
pre-existing test regressed.

---

## 6. Remaining privacy risks

### 6.1 NEWLY DISCOVERED — reported, intentionally NOT fixed (out of approved scope)

During STEP 4's review of the affected response paths, a third instance of the
same vulnerability class was found on a route outside the approved S-1/S-2
scope:

> **`src/modules/govt/govt.routes.js:173`** — `POST /govt/posts/:id/status`
> ends with `res.json(post)`, returning the **raw updated post row including
> `userId`** for anonymous posts.

Impact: any government user who updates the status of an anonymous issue learns
that issue's author id. Same class as S-1/S-2, same panel, same fix
(`res.json(publicPost(post))`). Per the task's scope restriction this was
**not** implemented — flagged here for approval, as instructed.

### 6.2 Other reviewed paths — clean (STEP 4 findings)

- **Error responses:** every 400/403/404/500 body in both routes is
  `{error: <string>}` — no author data.
- **Notifications:** the `POST /posts` create path emits **no** notifications
  (verified by inspection), so there is no notification-payload leak from the
  scoped routes. The govt status notification goes to the post owner and
  carries only `postId`/`govtStatus`/`govtNote`.
- **Nested relations:** neither the create response nor the govt listing
  includes a `user` relation; the sanitiser nulls `user` regardless, so a
  future `include` cannot reintroduce the leak silently.
- **Alternate identifiers:** `Post` rows carry no `phone`/`username`/`email`;
  `imageUrl` is a server-generated filename with no identity content.
- **Feed/detail behaviour unchanged** — same masking semantics as before,
  now via the shared helper.

### 6.3 Known, pre-existing (unchanged by this work, from the audit)

- **S-3** no audit trail for admin/support/govt mutations; **S-4/S-5** reporter
  and ticket-requester phone exposure in moderation/support payloads.
- Anonymous **location** (`lat/lng/district/pincode`) is still returned on the
  govt listing and public feed. That is not authorship disclosure, so it is out
  of this phase's scope, but it is a distinct privacy consideration for
  anonymous posts and is recorded here rather than silently ignored.

---

## 7. Compatibility concerns

- **Non-anonymous posts are byte-identical** to before (`publicPost` returns
  the row untouched) — asserted by tests 5, 6, 7, 8 (named-post rows).
- **Anonymous create responses gain `user: null`** (the raw row had no `user`
  key). This is additive — a new key with a null value — and it makes the
  create response consistent with the already-documented feed/detail shape.
  No existing test asserted the create response shape, and the Postman
  collection's create request does not assert on it.
- **Anonymous create/detail/govt responses lose `userId`** (now `null`) — the
  intended security change, consistent with what the feed and detail endpoints
  have always returned.
- **No database, schema, migration, or authorization change.** Jurisdiction
  enforcement, pagination, counts, filtering and all status codes are
  unchanged (asserted by tests 3, 10, 11).
- Postman collection and README were not modified (no contract change for
  non-anonymous posts; the anonymous response now matches the documented
  masking behaviour of the other read endpoints).

---

## 8. Working-tree status

```
 M PHASE_2_IMPLEMENTATION_LOG.md     ← pre-existing M4 edit; not touched by this work
?? FUNCTIONAL_COMPLETENESS_AUDIT.md ← prior audit deliverable
?? PHASE_1_PRIVACY_FIX_REPORT.md     ← this report
?? src/lib/postSanitizer.js
?? test/phase1.anonymous-privacy.integration.test.js
 M src/modules/govt/govt.routes.js
 M src/modules/posts/post.routes.js
```

**Not committed. Not pushed. `main` untouched (`da10a53`). Nothing deployed.**