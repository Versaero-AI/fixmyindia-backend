CREATE TABLE "InitiativeMilestone" (
  "id" TEXT NOT NULL,
  "initiativeId" TEXT NOT NULL,
  "createdById" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "status" TEXT NOT NULL DEFAULT 'planned',
  "targetDate" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "InitiativeMilestone_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "InitiativeMilestoneEvidence" (
  "id" TEXT NOT NULL,
  "milestoneId" TEXT NOT NULL,
  "uploadId" TEXT NOT NULL,
  "uploadedById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InitiativeMilestoneEvidence_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "InitiativeMilestone_initiativeId_status_createdAt_idx" ON "InitiativeMilestone"("initiativeId", "status", "createdAt");
CREATE UNIQUE INDEX "InitiativeMilestoneEvidence_milestoneId_uploadId_key" ON "InitiativeMilestoneEvidence"("milestoneId", "uploadId");
CREATE INDEX "InitiativeMilestoneEvidence_milestoneId_createdAt_idx" ON "InitiativeMilestoneEvidence"("milestoneId", "createdAt");
ALTER TABLE "InitiativeMilestone" ADD CONSTRAINT "InitiativeMilestone_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InitiativeMilestone" ADD CONSTRAINT "InitiativeMilestone_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InitiativeMilestoneEvidence" ADD CONSTRAINT "InitiativeMilestoneEvidence_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "InitiativeMilestone"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InitiativeMilestoneEvidence" ADD CONSTRAINT "InitiativeMilestoneEvidence_uploadId_fkey" FOREIGN KEY ("uploadId") REFERENCES "Upload"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InitiativeMilestoneEvidence" ADD CONSTRAINT "InitiativeMilestoneEvidence_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
