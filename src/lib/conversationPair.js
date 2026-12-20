function canonicalConversationPair(firstUserId, secondUserId) {
  if (typeof firstUserId !== 'string' || typeof secondUserId !== 'string') return null;
  const first = firstUserId.trim();
  const second = secondUserId.trim();
  if (!first || !second || first === second) return null;
  const [left, right] = [first, second].sort();
  return left + ':' + right;
}

module.exports = { canonicalConversationPair };
