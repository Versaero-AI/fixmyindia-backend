-- FCM registration tokens are unique per device and optional for legacy clients.
ALTER TABLE "Device"
  ADD COLUMN "pushToken" TEXT,
  ADD COLUMN "pushPlatform" TEXT,
  ADD COLUMN "pushTokenUpdatedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "Device_pushToken_key"
ON "Device"("pushToken");
