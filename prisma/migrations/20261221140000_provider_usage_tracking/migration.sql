CREATE TABLE "ProviderUsageEvent" (
  "id" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "costPaise" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProviderUsageEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ProviderUsageEvent_provider_createdAt_idx" ON "ProviderUsageEvent"("provider", "createdAt");
CREATE INDEX "ProviderUsageEvent_status_createdAt_idx" ON "ProviderUsageEvent"("status", "createdAt");
