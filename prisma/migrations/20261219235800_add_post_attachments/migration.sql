-- Add an ordered, public attachment collection to each issue while
-- retaining Post.imageUrl as the legacy primary-image field.

CREATE TABLE "PostAttachment" (
  "id" TEXT NOT NULL,
  "postId" TEXT NOT NULL,
  "uploadId" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PostAttachment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PostAttachment_postId_uploadId_key"
ON "PostAttachment"("postId", "uploadId");

CREATE UNIQUE INDEX "PostAttachment_postId_position_key"
ON "PostAttachment"("postId", "position");

CREATE INDEX "PostAttachment_uploadId_idx"
ON "PostAttachment"("uploadId");

ALTER TABLE "PostAttachment"
ADD CONSTRAINT "PostAttachment_postId_fkey"
FOREIGN KEY ("postId") REFERENCES "Post"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PostAttachment"
ADD CONSTRAINT "PostAttachment_uploadId_fkey"
FOREIGN KEY ("uploadId") REFERENCES "Upload"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill existing public primary images into the attachment collection.
-- Unclassified legacy paths remain available through Post.imageUrl but are
-- not promoted into the new attachment table.
INSERT INTO "PostAttachment" ("id", "postId", "uploadId", "position")
SELECT gen_random_uuid()::text, p."id", u."id", 0
FROM "Post" p
JOIN "Upload" u
  ON u."storageName" = substring(p."imageUrl" from 8)
 AND u."visibility" = 'public'
ON CONFLICT ("postId", "uploadId") DO NOTHING;
