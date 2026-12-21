ALTER TABLE "Post"
  ADD COLUMN "evidenceMetadata" JSONB,
  ADD COLUMN "incidentAddress" TEXT,
  ADD COLUMN "locationSource" TEXT NOT NULL DEFAULT 'gps_captured';
