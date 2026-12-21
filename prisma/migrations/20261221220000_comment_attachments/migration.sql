CREATE TABLE "CommentAttachment" (
  "id" TEXT NOT NULL,
  "commentId" TEXT NOT NULL,
  "uploadId" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CommentAttachment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CommentAttachment_commentId_uploadId_key" ON "CommentAttachment"("commentId", "uploadId");
CREATE UNIQUE INDEX "CommentAttachment_commentId_position_key" ON "CommentAttachment"("commentId", "position");
CREATE INDEX "CommentAttachment_uploadId_idx" ON "CommentAttachment"("uploadId");
ALTER TABLE "CommentAttachment" ADD CONSTRAINT "CommentAttachment_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "Comment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CommentAttachment" ADD CONSTRAINT "CommentAttachment_uploadId_fkey" FOREIGN KEY ("uploadId") REFERENCES "Upload"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
