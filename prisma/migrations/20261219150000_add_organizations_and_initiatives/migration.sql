CREATE TABLE "Organization" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "registrationNumber" TEXT,
  "website" TEXT,
  "contactEmail" TEXT,
  "contactPhone" TEXT,
  "state" TEXT NOT NULL,
  "district" TEXT,
  "focusAreas" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "verificationStatus" TEXT NOT NULL DEFAULT 'pending',
  "verificationNote" TEXT,
  "ownerId" TEXT NOT NULL,
  "verifiedById" TEXT,
  "verifiedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Organization_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "OrganizationMember" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'representative',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrganizationMember_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Initiative" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "createdById" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "state" TEXT NOT NULL,
  "district" TEXT,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "startDate" TIMESTAMP(3),
  "targetDate" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Initiative_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "InitiativeIssue" (
  "id" TEXT NOT NULL,
  "initiativeId" TEXT NOT NULL,
  "postId" TEXT NOT NULL,
  "linkedById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InitiativeIssue_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Organization_slug_key" ON "Organization"("slug");
CREATE UNIQUE INDEX "Organization_registrationNumber_key" ON "Organization"("registrationNumber");
CREATE INDEX "Organization_verificationStatus_createdAt_idx" ON "Organization"("verificationStatus", "createdAt");
CREATE INDEX "Organization_state_district_idx" ON "Organization"("state", "district");
CREATE UNIQUE INDEX "OrganizationMember_organizationId_userId_key" ON "OrganizationMember"("organizationId", "userId");
CREATE INDEX "OrganizationMember_userId_idx" ON "OrganizationMember"("userId");
CREATE UNIQUE INDEX "Initiative_slug_key" ON "Initiative"("slug");
CREATE INDEX "Initiative_organizationId_status_createdAt_idx" ON "Initiative"("organizationId", "status", "createdAt");
CREATE INDEX "Initiative_status_state_district_idx" ON "Initiative"("status", "state", "district");
CREATE UNIQUE INDEX "InitiativeIssue_initiativeId_postId_key" ON "InitiativeIssue"("initiativeId", "postId");
CREATE INDEX "InitiativeIssue_postId_idx" ON "InitiativeIssue"("postId");
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_verifiedById_fkey" FOREIGN KEY ("verifiedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "OrganizationMember" ADD CONSTRAINT "OrganizationMember_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OrganizationMember" ADD CONSTRAINT "OrganizationMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Initiative" ADD CONSTRAINT "Initiative_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InitiativeIssue" ADD CONSTRAINT "InitiativeIssue_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InitiativeIssue" ADD CONSTRAINT "InitiativeIssue_postId_fkey" FOREIGN KEY ("postId") REFERENCES "Post"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InitiativeIssue" ADD CONSTRAINT "InitiativeIssue_linkedById_fkey" FOREIGN KEY ("linkedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
