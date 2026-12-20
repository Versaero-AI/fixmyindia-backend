ALTER TABLE "Message"
  ADD COLUMN "clientRequestId" TEXT,
  ADD COLUMN "clientRequestHash" TEXT;

CREATE UNIQUE INDEX "Message_senderId_clientRequestId_key"
  ON "Message"("senderId", "clientRequestId");
