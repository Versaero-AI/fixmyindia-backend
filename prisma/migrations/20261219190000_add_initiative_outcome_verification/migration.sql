CREATE TABLE "InitiativeOutcomeVerification" (
  "id" TEXT NOT NULL,
  "milestoneId" TEXT NOT NULL,
  "requestedById" TEXT NOT NULL,
  "reviewedById" TEXT,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "requestNote" TEXT,
  "reviewNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedAt" TIMESTAMP(3),
  CONSTRAINT "InitiativeOutcomeVerification_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InitiativeOutcomeVerification_milestoneId_key" ON "InitiativeOutcomeVerification"("milestoneId");
CREATE INDEX "InitiativeOutcomeVerification_status_createdAt_idx" ON "InitiativeOutcomeVerification"("status", "createdAt");
ALTER TABLE "InitiativeOutcomeVerification" ADD CONSTRAINT "InitiativeOutcomeVerification_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "InitiativeMilestone"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InitiativeOutcomeVerification" ADD CONSTRAINT "InitiativeOutcomeVerification_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InitiativeOutcomeVerification" ADD CONSTRAINT "InitiativeOutcomeVerification_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
