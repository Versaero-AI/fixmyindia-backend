ALTER TABLE "Conversation"
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'accepted',
  ADD COLUMN "requestedById" TEXT;

CREATE INDEX "Conversation_status_updatedAt_idx"
  ON "Conversation"("status", "updatedAt");
