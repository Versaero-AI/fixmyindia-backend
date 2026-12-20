-- A user may own at most one organisation that is pending or verified.
-- Rejected applications remain eligible for resubmission as a new record.
CREATE UNIQUE INDEX "Organization_one_active_per_owner_key"
ON "Organization" ("ownerId")
WHERE "verificationStatus" IN ('pending', 'verified');
