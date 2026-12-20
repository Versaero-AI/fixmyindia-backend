-- DB-M1 (Phase 2 finding DB-04): one report per reporter per target, EVER.
--
-- Without this constraint any authenticated user could insert unlimited
-- duplicate rows for the same target (report-queue DoS, wasted moderator
-- attention). The API now treats a duplicate as idempotent (P2002 → the
-- existing row, HTTP 200), so retries never fail and never double-insert.
--
-- Backward compatible: no columns change type, nothing is dropped. Existing
-- duplicate rows are deduplicated FIRST (keep the earliest report per
-- (reporterId, targetType, targetId) — tie-broken by id so the choice is
-- deterministic), otherwise the unique index could not be created.

-- 1) Dedupe: delete every later duplicate, keeping the earliest row.
DELETE FROM "Report" a
USING "Report" b
WHERE a."reporterId" = b."reporterId"
  AND a."targetType" = b."targetType"
  AND a."targetId" = b."targetId"
  AND a."id" <> b."id"
  AND (
    a."createdAt" > b."createdAt"
    OR (a."createdAt" = b."createdAt" AND a."id" > b."id")
  );

-- 2) The constraint itself (name matches Prisma's convention for
--    @@unique([reporterId, targetType, targetId]) so `migrate status` and
--    `migrate dev` stay in sync with the schema).
CREATE UNIQUE INDEX "Report_reporterId_targetType_targetId_key"
  ON "Report"("reporterId", "targetType", "targetId");
