CREATE TABLE "VolunteerApplication" (
  "id" TEXT NOT NULL,
  "initiativeId" TEXT NOT NULL,
  "applicantId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'applied',
  "message" TEXT,
  "reviewNote" TEXT,
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VolunteerApplication_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "VolunteerApplication_initiativeId_applicantId_key" ON "VolunteerApplication"("initiativeId", "applicantId");
CREATE INDEX "VolunteerApplication_applicantId_status_createdAt_idx" ON "VolunteerApplication"("applicantId", "status", "createdAt");
CREATE INDEX "VolunteerApplication_initiativeId_status_createdAt_idx" ON "VolunteerApplication"("initiativeId", "status", "createdAt");
ALTER TABLE "VolunteerApplication" ADD CONSTRAINT "VolunteerApplication_initiativeId_fkey" FOREIGN KEY ("initiativeId") REFERENCES "Initiative"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "VolunteerApplication" ADD CONSTRAINT "VolunteerApplication_applicantId_fkey" FOREIGN KEY ("applicantId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VolunteerApplication" ADD CONSTRAINT "VolunteerApplication_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
