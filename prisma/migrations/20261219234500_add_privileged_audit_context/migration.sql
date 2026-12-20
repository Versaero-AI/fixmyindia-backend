ALTER TABLE "ModerationAction"
  ADD COLUMN "actorRole" TEXT,
  ADD COLUMN "sourceModule" TEXT,
  ADD COLUMN "requestId" TEXT,
  ADD COLUMN "before" JSONB,
  ADD COLUMN "after" JSONB;

CREATE INDEX "ModerationAction_sourceModule_createdAt_idx"
  ON "ModerationAction"("sourceModule", "createdAt");
CREATE INDEX "ModerationAction_moderatorId_createdAt_idx"
  ON "ModerationAction"("moderatorId", "createdAt");
CREATE INDEX "ModerationAction_requestId_idx"
  ON "ModerationAction"("requestId");
