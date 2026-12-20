-- Preserve all historical review attempts while allowing a new request after
-- rejected / needs_more_evidence. A partial unique index permits only one
-- outstanding request per milestone, including under concurrent submissions.
DROP INDEX "InitiativeOutcomeVerification_milestoneId_key";
CREATE INDEX "InitiativeOutcomeVerification_milestoneId_status_createdAt_idx"
  ON "InitiativeOutcomeVerification"("milestoneId", "status", "createdAt");
CREATE UNIQUE INDEX "InitiativeOutcomeVerification_one_pending_per_milestone"
  ON "InitiativeOutcomeVerification"("milestoneId") WHERE "status" = 'pending';
