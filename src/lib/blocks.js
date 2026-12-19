'use strict';

async function hasBlockBetween(client, userAId, userBId) {
  if (!userAId || !userBId || userAId === userBId) return false;
  const block = await client.block.findFirst({
    where: {
      OR: [
        { blockerId: userAId, blockedId: userBId },
        { blockerId: userBId, blockedId: userAId },
      ],
    },
    select: { id: true },
  });
  return Boolean(block);
}

async function filterBlockedRecipients(client, actorId, recipients = []) {
  const unique = Array.from(new Set(recipients)).filter((id) => id && id !== actorId);
  if (!actorId || unique.length === 0) return unique;

  const blocks = await client.block.findMany({
    where: {
      OR: [
        { blockerId: actorId, blockedId: { in: unique } },
        { blockerId: { in: unique }, blockedId: actorId },
      ],
    },
    select: { blockerId: true, blockedId: true },
  });
  const blocked = new Set();
  for (const row of blocks) {
    blocked.add(row.blockerId === actorId ? row.blockedId : row.blockerId);
  }
  return unique.filter((id) => !blocked.has(id));
}

async function filterMutedRecipients(client, conversationId, recipients = [], now = new Date()) {
  const unique = Array.from(new Set(recipients)).filter(Boolean);
  if (!conversationId || unique.length === 0) return unique;

  const mutes = await client.conversationMute.findMany({
    where: {
      conversationId,
      userId: { in: unique },
      OR: [{ mutedUntil: null }, { mutedUntil: { gt: now } }],
    },
    select: { userId: true },
  });
  const muted = new Set(mutes.map((row) => row.userId));
  return unique.filter((id) => !muted.has(id));
}

module.exports = { hasBlockBetween, filterBlockedRecipients, filterMutedRecipients };
