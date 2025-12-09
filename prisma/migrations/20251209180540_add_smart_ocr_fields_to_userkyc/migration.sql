/*
  Warnings:

  - A unique constraint covering the columns `[docType,docHash]` on the table `UserKyc` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "UserKyc" ADD COLUMN     "addressSummary" TEXT,
ADD COLUMN     "dob" TIMESTAMP(3),
ADD COLUMN     "docMeta" JSONB,
ADD COLUMN     "maskedDocNumber" TEXT,
ADD COLUMN     "reviewedAt" TIMESTAMP(3),
ADD COLUMN     "reviewedById" TEXT;

-- CreateIndex
CREATE INDEX "UserKyc_docType_idx" ON "UserKyc"("docType");

-- CreateIndex
CREATE INDEX "UserKyc_status_idx" ON "UserKyc"("status");

-- CreateIndex
CREATE UNIQUE INDEX "UserKyc_docType_docHash_key" ON "UserKyc"("docType", "docHash");

-- AddForeignKey
ALTER TABLE "UserKyc" ADD CONSTRAINT "UserKyc_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
