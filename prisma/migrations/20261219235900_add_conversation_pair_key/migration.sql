-- Enforce one canonical direct conversation per unordered user pair.
-- Existing duplicate pairs are retained for message-history integrity; only
-- the oldest 1:1 conversation is designated canonical. Group conversations
-- (more than two participants) keep pairKey NULL and are unaffected.

ALTER TABLE "Conversation"
ADD COLUMN "pairKey" TEXT;

WITH participant_pairs AS (
  SELECT
    "conversationId",
    COUNT(DISTINCT "userId") AS participant_count,
    MIN("userId" COLLATE "C") AS user_low,
    MAX("userId" COLLATE "C") AS user_high
  FROM "ConversationParticipant"
  GROUP BY "conversationId"
),
ranked_pairs AS (
  SELECT
    c."id",
    p.user_low,
    p.user_high,
    ROW_NUMBER() OVER (
      PARTITION BY p.user_low, p.user_high
      ORDER BY c."createdAt" ASC, c."id" ASC
    ) AS pair_rank
  FROM "Conversation" c
  JOIN participant_pairs p ON p."conversationId" = c."id"
  WHERE p.participant_count = 2
)
UPDATE "Conversation" c
SET "pairKey" = r.user_low || ':' || r.user_high
FROM ranked_pairs r
WHERE r."id" = c."id"
  AND r.pair_rank = 1;

CREATE UNIQUE INDEX "Conversation_pairKey_key"
ON "Conversation"("pairKey");
