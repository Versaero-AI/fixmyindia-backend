-- AlterTable
ALTER TABLE "UserKyc" ADD COLUMN     "aadhaarLast4" TEXT,
ADD COLUMN     "method" TEXT NOT NULL DEFAULT 'smart_ocr',
ADD COLUMN     "nameOnDoc" TEXT,
ADD COLUMN     "provider" TEXT DEFAULT 'cashfree',
ADD COLUMN     "providerVerificationId" TEXT;
