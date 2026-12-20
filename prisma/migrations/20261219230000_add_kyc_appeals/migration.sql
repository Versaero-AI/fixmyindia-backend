CREATE TABLE "KycAppeal" (
    "id" TEXT NOT NULL,
    "kycId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reviewNote" TEXT,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "KycAppeal_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "KycAppeal_status_createdAt_idx" ON "KycAppeal"("status", "createdAt");
CREATE INDEX "KycAppeal_userId_status_createdAt_idx" ON "KycAppeal"("userId", "status", "createdAt");
CREATE INDEX "KycAppeal_kycId_status_createdAt_idx" ON "KycAppeal"("kycId", "status", "createdAt");

CREATE UNIQUE INDEX "KycAppeal_one_pending_per_kyc"
    ON "KycAppeal"("kycId")
    WHERE "status" = 'pending';

ALTER TABLE "KycAppeal"
    ADD CONSTRAINT "KycAppeal_kycId_fkey"
    FOREIGN KEY ("kycId") REFERENCES "UserKyc"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "KycAppeal"
    ADD CONSTRAINT "KycAppeal_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "KycAppeal"
    ADD CONSTRAINT "KycAppeal_reviewedById_fkey"
    FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
