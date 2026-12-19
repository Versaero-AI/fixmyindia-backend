const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'at', 'by', 'for', 'from', 'in', 'is', 'near',
  'of', 'on', 'or', 'the', 'to', 'with', 'nearby', 'issue', 'problem',
]);

function normalizeCategory(value) {
  return String(value || '').trim().toLocaleLowerCase('en');
}

function tokens(value) {
  return new Set(
    String(value || '')
      .toLocaleLowerCase('en')
      .normalize('NFKC')
      .match(/[\p{L}\p{N}]+/gu)
      ?.filter(token => token.length > 1 && !STOP_WORDS.has(token)) || [],
  );
}

function tokenSimilarity(left, right) {
  const a = tokens(left);
  const b = tokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const radians = degrees => degrees * Math.PI / 180;
  const dLat = radians(lat2 - lat1);
  const dLng = radians(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Advisory duplicate ranking only. It never blocks a citizen from reporting:
 * the final decision remains theirs. Exact distances are intentionally not
 * returned because anonymous reports may have privacy-approximated locations.
 */
function rankDuplicateCandidates(posts, {
  lat,
  lng,
  category,
  description,
  maxResults = 5,
  radiusMeters = 500,
} = {}) {
  const wantedCategory = normalizeCategory(category);
  const ranked = [];

  for (const post of posts || []) {
    if (!post || normalizeCategory(post.category) !== wantedCategory) continue;
    const distance = haversineMeters(lat, lng, Number(post.lat), Number(post.lng));
    if (!Number.isFinite(distance) || distance > radiusMeters) continue;

    const similarity = tokenSimilarity(description, post.description);
    const score = Math.round((0.55 * (1 - distance / radiusMeters) + 0.45 * similarity) * 100);
    const likelySameIncident = distance <= 60 || (similarity >= 0.2 && score >= 40);
    if (!likelySameIncident) continue;
    ranked.push({ post, score });
  }

  return ranked
    .sort((a, b) => b.score - a.score || new Date(b.post.createdAt) - new Date(a.post.createdAt))
    .slice(0, Math.max(1, Math.min(10, maxResults)));
}

module.exports = { normalizeCategory, tokenSimilarity, haversineMeters, rankDuplicateCandidates };
