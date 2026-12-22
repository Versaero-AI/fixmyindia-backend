ALTER TABLE "Upload" ADD COLUMN "storageProvider" TEXT NOT NULL DEFAULT 'local';
ALTER TABLE "Upload" ADD COLUMN "remoteUrl" TEXT;
ALTER TABLE "Upload" ADD COLUMN "remoteFileId" TEXT;
CREATE UNIQUE INDEX "Upload_remoteFileId_key" ON "Upload"("remoteFileId");
