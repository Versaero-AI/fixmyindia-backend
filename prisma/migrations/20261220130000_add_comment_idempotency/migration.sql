ALTER TABLE "Comment"
  ADD COLUMN "clientRequestId" TEXT,
  ADD COLUMN "clientRequestHash" TEXT;

CREATE UNIQUE INDEX "Comment_userId_clientRequestId_key"
  ON "Comment"("userId", "clientRequestId");
