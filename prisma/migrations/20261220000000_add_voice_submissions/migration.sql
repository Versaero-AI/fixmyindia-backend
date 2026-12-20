CREATE TABLE "VoiceSubmission" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "uploadId" TEXT NOT NULL,
    "requestedLanguage" TEXT NOT NULL,
    "detectedLanguage" TEXT,
    "transcript" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'needs_confirmation',
    "consentedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consentVersion" TEXT NOT NULL DEFAULT 'voice-transcription-v1',
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "VoiceSubmission_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "VoiceSubmission_uploadId_key" ON "VoiceSubmission"("uploadId");
CREATE INDEX "VoiceSubmission_userId_createdAt_idx" ON "VoiceSubmission"("userId", "createdAt");
CREATE INDEX "VoiceSubmission_userId_status_idx" ON "VoiceSubmission"("userId", "status");
ALTER TABLE "VoiceSubmission" ADD CONSTRAINT "VoiceSubmission_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "VoiceSubmission" ADD CONSTRAINT "VoiceSubmission_uploadId_fkey" FOREIGN KEY ("uploadId") REFERENCES "Upload"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Post" ADD COLUMN "voiceSubmissionId" TEXT;
CREATE UNIQUE INDEX "Post_voiceSubmissionId_key" ON "Post"("voiceSubmissionId");
ALTER TABLE "Post" ADD CONSTRAINT "Post_voiceSubmissionId_fkey" FOREIGN KEY ("voiceSubmissionId") REFERENCES "VoiceSubmission"("id") ON DELETE SET NULL ON UPDATE CASCADE;
