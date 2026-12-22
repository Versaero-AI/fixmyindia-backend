ALTER TABLE "Organization"
  ADD COLUMN "tagline" TEXT,
  ADD COLUMN "avatarPath" TEXT,
  ADD COLUMN "coverPath" TEXT;

CREATE TABLE "OrganizationPost" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "createdById" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "media" JSONB NOT NULL DEFAULT '[]',
  "status" TEXT NOT NULL DEFAULT 'published',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OrganizationPost_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "OrganizationPost_organizationId_status_createdAt_idx" ON "OrganizationPost"("organizationId", "status", "createdAt");
CREATE INDEX "OrganizationPost_createdById_createdAt_idx" ON "OrganizationPost"("createdById", "createdAt");
ALTER TABLE "OrganizationPost" ADD CONSTRAINT "OrganizationPost_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OrganizationPost" ADD CONSTRAINT "OrganizationPost_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "OrganizationFollow" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "followerId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrganizationFollow_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OrganizationFollow_organizationId_followerId_key" ON "OrganizationFollow"("organizationId", "followerId");
CREATE INDEX "OrganizationFollow_followerId_createdAt_idx" ON "OrganizationFollow"("followerId", "createdAt");
CREATE INDEX "OrganizationFollow_organizationId_createdAt_idx" ON "OrganizationFollow"("organizationId", "createdAt");
ALTER TABLE "OrganizationFollow" ADD CONSTRAINT "OrganizationFollow_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OrganizationFollow" ADD CONSTRAINT "OrganizationFollow_followerId_fkey" FOREIGN KEY ("followerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
