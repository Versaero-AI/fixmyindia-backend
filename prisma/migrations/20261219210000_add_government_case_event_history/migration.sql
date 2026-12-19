CREATE TABLE "GovernmentCaseEvent" (
  "id" TEXT NOT NULL,
  "postId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "reviewerId" TEXT,
  "eventType" TEXT NOT NULL,
  "authorityName" TEXT,
  "channel" TEXT,
  "reference" TEXT,
  "note" TEXT,
  "uploadId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedAt" TIMESTAMP(3),
  CONSTRAINT "GovernmentCaseEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "GovernmentCaseEvent_postId_createdAt_idx" ON "GovernmentCaseEvent"("postId", "createdAt");
CREATE INDEX "GovernmentCaseEvent_eventType_createdAt_idx" ON "GovernmentCaseEvent"("eventType", "createdAt");
ALTER TABLE "GovernmentCaseEvent" ADD CONSTRAINT "GovernmentCaseEvent_postId_fkey" FOREIGN KEY ("postId") REFERENCES "Post"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GovernmentCaseEvent" ADD CONSTRAINT "GovernmentCaseEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "GovernmentCaseEvent" ADD CONSTRAINT "GovernmentCaseEvent_reviewerId_fkey" FOREIGN KEY ("reviewerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "GovernmentCaseEvent" ADD CONSTRAINT "GovernmentCaseEvent_uploadId_fkey" FOREIGN KEY ("uploadId") REFERENCES "Upload"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One delivery record, one no-response snapshot and one independent resolution
-- verification per issue. Partial indexes preserve repeatable action updates.
CREATE UNIQUE INDEX "GovernmentCaseEvent_one_delivery_per_post" ON "GovernmentCaseEvent"("postId") WHERE "eventType" = 'delivery_recorded';
CREATE UNIQUE INDEX "GovernmentCaseEvent_one_no_response_per_post" ON "GovernmentCaseEvent"("postId") WHERE "eventType" = 'no_response_recorded';
CREATE UNIQUE INDEX "GovernmentCaseEvent_one_verified_resolution_per_post" ON "GovernmentCaseEvent"("postId") WHERE "eventType" = 'verified_resolved';
