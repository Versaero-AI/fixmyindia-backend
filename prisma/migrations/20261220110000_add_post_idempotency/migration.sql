ALTER TABLE "Post"
  ADD COLUMN "clientRequestId" TEXT,
  ADD COLUMN "clientRequestHash" TEXT;

CREATE UNIQUE INDEX "Post_userId_clientRequestId_key"
  ON "Post"("userId", "clientRequestId");
