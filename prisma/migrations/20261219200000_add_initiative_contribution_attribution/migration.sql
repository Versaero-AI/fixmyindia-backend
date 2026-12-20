CREATE TABLE "InitiativeContribution" (
  "id" TEXT NOT NULL,
  "initiativeId" TEXT NOT NULL,
  "contributorOrganizationId" TEXT,
  "contributorName" TEXT NOT NULL,
  "contributorType" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "description" TEXT,
  "status" TEXT NOT NULL DEFAULT 'claimed',
  "createdById" TEXT NOT NULL,
  "respondedById" TEXT,
  "responseNote" TEXT,
  "respondedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "InitiativeContribution_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "InitiativeContributionEvidence" (
  "id" TEXT NOT NULL,
  "contributionId" TEXT NOT NULL,
  "uploadId" TEXT NOT NULL,
  "uploadedById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InitiativeContributionEvidence_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "InitiativeContribution_initiativeId_createdAt_idx" ON "InitiativeContribution"("initiativeId", "createdAt");
CREATE INDEX "InitiativeContribution_contributorOrganizationId_status_idx" ON "InitiativeContribution"("contributorOrganizationId", "status");
CREATE UNIQUE INDEX "InitiativeContributionEvidence_contributionId_uploadId_key" ON "InitiativeContributionEvidence"("contributionId", "uploadId");
CREATE INDEX "InitiativeContributionEvidence_contributionId_createdAt_idx" ON "InitiativeContributionEvidence"("contributionId", "createdAt");
ALTER TABLE "InitiativeContribution" ADD CONSTRAINT "InitiativeContribution_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InitiativeContribution" ADD CONSTRAINT "InitiativeContribution_contributorOrganizationId_fkey" FOREIGN KEY ("contributorOrganizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InitiativeContribution" ADD CONSTRAINT "InitiativeContribution_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InitiativeContribution" ADD CONSTRAINT "InitiativeContribution_respondedById_fkey" FOREIGN KEY ("respondedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "InitiativeContributionEvidence" ADD CONSTRAINT "InitiativeContributionEvidence_contributionId_fkey" FOREIGN KEY ("contributionId") REFERENCES "InitiativeContribution"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InitiativeContributionEvidence" ADD CONSTRAINT "InitiativeContributionEvidence_uploadId_fkey" FOREIGN KEY ("uploadId") REFERENCES "Upload"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InitiativeContributionEvidence" ADD CONSTRAINT "InitiativeContributionEvidence_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
