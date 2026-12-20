-- Stable per-user upload request identifiers prevent duplicate stored files
-- when a multipart upload succeeds but its response is lost in transit.
ALTER TABLE "Upload"
  ADD COLUMN "uploadRequestId" TEXT,
  ADD COLUMN "uploadRequestHash" TEXT;

CREATE UNIQUE INDEX "Upload_ownerId_uploadRequestId_key"
  ON "Upload"("ownerId", "uploadRequestId");
