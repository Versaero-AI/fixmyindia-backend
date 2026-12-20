ALTER TABLE "KycAppeal" ADD COLUMN "pendingKey" TEXT;

UPDATE "KycAppeal"
SET "pendingKey" = "kycId"
WHERE "status" = 'pending';

CREATE UNIQUE INDEX "KycAppeal_pendingKey_key"
ON "KycAppeal"("pendingKey");

DROP INDEX "KycAppeal_one_pending_per_kyc";

ALTER TABLE "KycAppeal"
ADD CONSTRAINT "KycAppeal_pendingKey_matches_kycId"
CHECK ("status" <> 'pending' OR "pendingKey" = "kycId");
