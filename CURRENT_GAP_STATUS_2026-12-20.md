# FixMyIndia Current Gap Status

**Assessment date:** 20 December 2026 (updated after full backend/mobile regression and deployment)
**Scope:** Backend and Flutter mobile repository review after the initiative contribution workflow work.

This document supersedes older gap notes where later commits have already implemented the feature. It is not a claim that the product is release-ready. Manual device QA, external credentials, production operational checks, and the final APK remain separate gates.

## Verified feature work completed

### Initiative and organisation management

- Organisation registration, KYC gating, admin verification, and verified organisation membership.
- Owner/admin initiative workspace and initiative detail management.
- Milestones, volunteer applications, lifecycle transitions, and independent outcome review.
- Contribution attribution by role and contributor type.
- Partner organisation contribution confirmation/dispute, including one-time response enforcement.
- Incoming partner claims inbox, verified organisation directory lookup, and partner selection in the Flutter contribution form.
- Private contribution evidence upload, listing, and authorised retrieval.
- Partner response notifications to initiative owner organisation managers, and claim notifications to partner managers.
- Flutter notification taps route to the relevant partner inbox or initiative management screen.

### Platform capabilities already represented in source and tests

- Notification outbox worker with bounded retries and dead-letter handling.
- Voice transcription flow with explicit consent, private audio upload ownership, and user confirmation before transcript submission.
- Versioned sync cursor and paginated delta resource endpoints on the backend.
- Private upload response identifiers and private evidence access controls.

These capabilities are implemented at the tested backend/API level. They should not be interpreted as proof that every device, offline, provider, or production configuration has been manually validated.

## Remaining release gates

1. **Mobile offline behaviour:** The nearby public feed now has a bounded, location-scoped on-device cache and a clearly labelled stale-data fallback. Citizens can save and restore report drafts, including the photo, coordinates, client request ID and uploaded evidence path. Report creation and evidence upload are idempotent. Comment and chat-message creation accept stable UUID v4 request IDs, bind those IDs to payload hashes, recover concurrent unique-index winners, and avoid duplicate notification fan-out. A bounded durable mobile outbox now persists pending comment and chat actions across process death, scoped by account and destination. Comment text is stored in app-private support storage; chat stores the exact encrypted ciphertext and decrypts it only when restoring the conversation composer. Restored comment and chat actions now check authenticated, owner-scoped submission status endpoints and clear only after the server confirms commitment. Missing results remain available for user-initiated retry; failed lookups are treated as ambiguous. Automatic background replay, remaining mutation coverage, broader offline screen integration and conflict handling remain open. The outbox now replaces its file with a single atomic rename instead of deleting the previous file first. The comments sheet now falls back to account-scoped, post-filtered cached comments when its online request fails. The mobile has a separate delta-sync client and an account-scoped, bounded local resource store for posts, comments, notifications and profile data. Each delta page and its cursor are committed together in one atomic local-file replacement; rows are upserted by ID and server tombstones remove cached records. Sync runs after authenticated app startup and on resume, with overlapping runs suppressed. Inbox notifications, the comments sheet and the nearby feed can use cached delta data as offline fallbacks while keeping direct API responses authoritative when online. The feed filters fallback rows by the selected state and district; following-only results remain online-only. The profile screen shows the account-scoped cached profile as a read-only fallback when offline. Offline value is still not integrated in every screen.
2. **Push delivery configuration:** Confirm production Firebase service-account credentials, Android app registration/configuration, token lifecycle, and real-device push delivery. Unit tests cover provider behaviour and the safe-disabled case; they do not prove live Firebase delivery. Current checks found no FCM service-account variable on Roxy and no Android `google-services.json` in the mobile checkout.
3. **Private evidence device QA:** Exercise upload, listing, preview, access denial, and expired-session handling on physical Android devices, including large images and weak connectivity. No physical Android device or configured emulator is currently attached to the development host.
4. **Operational deployment verification:** Confirm deployed commit, migration status, service health, WhatsApp connection, Redis, and WebSocket health after each release. Never infer deployment success from a successful Git push.
5. **Full mobile regression:** Run analyzer and full Flutter tests after each feature batch, then complete manual navigation/accessibility checks on target Android versions.
6. **Release build:** APK/AAB generation, signing, install/upgrade tests, and store readiness remain intentionally deferred until feature packs and UI polish are complete.

## Latest test evidence recorded

- Backend unit suite after report, upload, comment and chat-message idempotency plus support transition compare-and-set coverage: 514 passed, 0 failed.
- Full backend integration suite (`initiatives`, `security`, `kycAppeal`, `fileAccess`, `privilegedAudit`): 80 passed, 0 failed. The upload-reference failure was caused by a stale generated Prisma client; regenerating the client fixed the local test environment. No application/test assertion was weakened.
- Complete backend `npm test` suite after submission reconciliation: 854 passed, 0 failed.
- Full Flutter test suite after pending comment/chat reconciliation and delta feed fallback: 48 passed, 0 failed (latest run).
- Full Flutter analyzer: 0 errors; 173 informational style/SDK notices remain across the repository. `flutter analyze` exits non-zero because the current analyzer treats info-level findings as a non-clean result.

## Latest submission reliability work

- Report drafts persist a UUID v4 client request identifier and the uploaded public evidence path before post creation.
- `POST /posts` accepts the optional identifier, hashes the canonical report payload, and enforces per-user uniqueness in PostgreSQL. An identical retry returns the original post; reusing the identifier for different content returns 409.
- Concurrent create races recover the unique-index winner. Voice transcript retries are checked against the idempotent post before the one-use transcript is rejected as consumed.
- Added authenticated `GET /posts/submissions/:clientRequestId` so a restored draft can check whether its original post already committed. It returns only the caller's own matching post through the public privacy serializer.
- The mobile submit flow checks this endpoint before re-uploading evidence or creating a post, and clears the local draft if the server confirms the earlier submission.
- Public evidence uploads now accept the same stable UUID v4 as the report submission. The server hashes verified file bytes plus visibility, scopes the unique key to the uploader, replays the original upload response for identical retries, rejects key reuse with different bytes, and recovers concurrent unique-index races.
- The mobile report flow sends the stable report request ID to the public image upload endpoint, closing the lost-upload-response duplicate-file gap.
- Multipart bodies are now staged in an isolated, non-served directory. Startup removes only regular staged files older than 24 hours; committed public/private uploads are outside the cleanup scope.
- Backend unit coverage checks report and upload identifier validation, stable/content-sensitive hashing, owner-scoped upload replay, unique-index race recovery, reconciliation route contract and schema migrations. Mobile tests cover request-ID transmission and both found/not-found reconciliation responses.

## Latest comment and chat reliability work

- `POST /comments/:postId` accepts an optional UUID v4 `clientRequestId`, hashes the post ID and exact comment text, scopes uniqueness to the authenticated user, returns the original comment on identical retries, rejects changed-payload reuse with 409, and recovers concurrent unique-index winners without repeating notifications.
- The Flutter comment composer reuses the same request ID after a failed response and generates a new one if the user changes the comment text.
- `POST /chat/conversations/:id/messages` accepts an optional UUID v4 `clientRequestId`, hashes conversation/type/ciphertext/media metadata, scopes uniqueness to the sender, returns the original message on identical retries, rejects changed-payload reuse with 409, and recovers concurrent unique-index winners without duplicate notification fan-out.
- The Flutter chat composer retains the request ID and exact encrypted ciphertext across retries. The durable mobile outbox now preserves the pending request ID and exact ciphertext across process death; on restore, ciphertext is decrypted into the composer only after the conversation key is available.
- The durable queue is bounded to 100 actions and 256 KB, writes atomically through a temporary file, validates record shape on load, and scopes records to the account and target. It deliberately does not auto-replay arbitrary mutations in the background.
- Restored pending comments and chat messages now call authenticated status lookups keyed by their original request IDs. The comment lookup is scoped to the authenticated author; the chat lookup also checks conversation membership and scopes by sender. Confirmed commits clear only the matching outbox record. Missing results and network errors preserve the action for an explicit, idempotent retry.
- A mobile delta-sync client now consumes the existing `GET /sync` cursor API, keeps its cursor separate from the WebSocket replay cursor, follows independent resource `hasMore` flags, and commits resource changes plus cursor in one atomic store write. The store is scoped by a non-reversible local token fingerprint, bounded to 4 MB and 500 rows per resource, merges by stable ID, and applies server tombstones. Startup/resume integration and notification offline fallback are now connected. Comment/chat pending-write reconciliation is implemented; background mutation replay stays disabled.
- New migrations `20261220130000_add_comment_idempotency` and `20261220140000_add_chat_message_idempotency` are deployed. The latest backend code is deployed to Roxy at `b472418`; Prisma reports 37 migrations applied. The reconciliation endpoints add no schema changes.
- API and WebSocket systemd services are active; local `/readyz` returns HTTP 200 with database and Redis healthy. WhatsApp reconnected after the API restart. MQTT remains degraded because no `MQTT_URL` is configured on Roxy; the optional fallback is therefore disabled. Do not treat readiness HTTP 200 as proof that MQTT push fallback is available.

## Mutation audit findings

- Vote writes use a unique `(postId, userId)` upsert, so retrying the same vote converges to one row and the latest vote value. A post lifecycle check and transaction protect writes against deletion.
- Follow creation uses a unique `(followerId, followingId)` upsert; unfollow uses owner-scoped `deleteMany`. These operations are effect-idempotent, but a delayed follow must not be replayed after a newer unfollow intent.
- Notification mark-read uses owner-scoped `updateMany` to set `isRead=true`, which is monotonic and safe to repeat.
- Device registration is owner-scoped and converges on the existing device row. Push-token updates are owner-scoped; unregister operations clear state and are repeatable.
- Support ticket assignment and status changes now use compare-and-set updates against the previously observed assignment/status inside the same transaction as notification and privileged audit writes. A stale competing transition returns 409 without emitting a notification or audit; repeating an unchanged assignment/status is a no-op.
- These properties are not a licence to replay every queued action. Follow/unfollow ordering and other lifecycle/state transitions need an explicit latest-intent or conflict policy before they enter the durable outbox.

## Next engineering priority

Connect additional screens to the local resource store where offline value is meaningful. Add explicit latest-intent handling for safe state-setting mutations (starting with votes/follows only after UI intent semantics are settled), then audit initiative, support, moderation and KYC transitions for conflicts. Never blindly replay destructive or state-transition mutations. Keep background replay disabled until authentication, account switching, ordering, expiry and server conflict behaviour are covered by tests.
