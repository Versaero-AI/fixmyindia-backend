# FixMyIndia Current Gap Status

**Assessment date:** 20 December 2026  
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

1. **Mobile offline behaviour:** The nearby public feed now has a bounded, location-scoped on-device cache and a clearly labelled stale-data fallback. Citizens can save and restore report drafts, including the photo, coordinates, client request ID and uploaded evidence path. The backend now makes post creation idempotent per user and request ID. Automatic submission reconciliation after force-close, durable queued writes, retry/idempotency for other mutation types, and conflict handling remain open. Backend delta sync exists, but complete mobile offline-first behaviour must be demonstrated before calling this closed.
2. **Push delivery configuration:** Confirm production Firebase service-account credentials, Android app registration/configuration, token lifecycle, and real-device push delivery. Unit tests cover provider behaviour and the safe-disabled case; they do not prove live Firebase delivery.
3. **Private evidence device QA:** Exercise upload, listing, preview, access denial, and expired-session handling on physical Android devices, including large images and weak connectivity.
4. **Operational deployment verification:** Confirm deployed commit, migration status, service health, WhatsApp connection, Redis, and WebSocket health after each release. Never infer deployment success from a successful Git push.
5. **Full mobile regression:** Run analyzer and full Flutter tests after each feature batch, then complete manual navigation/accessibility checks on target Android versions.
6. **Release build:** APK/AAB generation, signing, install/upgrade tests, and store readiness remain intentionally deferred until feature packs and UI polish are complete.

## Latest test evidence recorded

- Backend unit suite: 496 passed, 0 failed (includes five new post-idempotency tests).
- Initiative integration suite: 3 passed, 0 failed.
- Flutter test suite before the latest offline cache batch: 19 passed, 0 failed.
- Flutter test suite after adding feed-cache and report-draft coverage: 27 passed, 0 failed (four feed-cache tests and three report-draft tests added).
- Full Flutter analyzer after the request-ID changes: 0 errors; informational style and SDK deprecation notices remain (168 info notices across the repository).
- Flutter analyzer: no errors in the touched files; informational SDK deprecation/style notices remain.

## Latest submission reliability work

- Report drafts persist a UUID v4 client request identifier and the uploaded public evidence path before post creation.
- `POST /posts` accepts the optional identifier, hashes the canonical report payload, and enforces per-user uniqueness in PostgreSQL. An identical retry returns the original post; reusing the identifier for different content returns 409.
- Concurrent create races recover the unique-index winner. Voice transcript retries are checked against the idempotent post before the one-use transcript is rejected as consumed.
- Backend unit coverage checks identifier validation, stable/content-sensitive hashing, race-recovery source contract, and schema migration. Mobile coverage checks the request ID is sent and persisted with drafts.

## Next engineering priority

Add a reconciliation endpoint or equivalent lookup so a restored draft can check whether its client request ID already committed before attempting upload or post creation. Then inventory other mutation endpoints for idempotency and lifecycle conflicts before building a durable offline action queue. Never blindly replay destructive or state-transition mutations. Do not add a second sync mechanism until the existing server cursor API and current Flutter persistence layer have been inspected together.
