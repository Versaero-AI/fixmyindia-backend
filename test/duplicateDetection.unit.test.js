const test = require('node:test');
const assert = require('node:assert/strict');
const {
  haversineMeters,
  tokenSimilarity,
  rankDuplicateCandidates,
} = require('../src/lib/duplicateDetection');

test('haversine distance returns zero for identical points and a sane nearby distance', () => {
  assert.equal(haversineMeters(20, 85, 20, 85), 0);
  const meters = haversineMeters(20, 85, 20.001, 85);
  assert.ok(meters > 100 && meters < 120);
});

test('token similarity is case-insensitive and ignores common words', () => {
  assert.equal(tokenSimilarity('Broken road near market', 'BROKEN ROAD at market'), 1);
  assert.equal(tokenSimilarity('water pipe leak', 'street light outage'), 0);
});

test('duplicate ranking requires same category and proximity or strong description overlap', () => {
  const candidates = [
    { id: 'near', category: 'Road damage', description: 'Large pothole near the market', lat: 20.0001, lng: 85, createdAt: new Date() },
    { id: 'similar', category: 'Road damage', description: 'Large pothole near market entrance', lat: 20.002, lng: 85, createdAt: new Date() },
    { id: 'wrong-category', category: 'Street lights', description: 'Large pothole near market', lat: 20.0001, lng: 85, createdAt: new Date() },
    { id: 'far', category: 'Road damage', description: 'Large pothole near the market', lat: 20.02, lng: 85, createdAt: new Date() },
  ];
  const result = rankDuplicateCandidates(candidates, {
    lat: 20,
    lng: 85,
    category: 'road damage',
    description: 'Large pothole near market entrance',
  });
  assert.deepEqual(result.map(item => item.post.id), ['near', 'similar']);
  assert.ok(result.every(item => item.score >= 40));
  assert.equal('distanceMeters' in result[0], false);
});

test('duplicate candidates are capped and remain advisory results', () => {
  const posts = Array.from({ length: 20 }, (_, index) => ({
    id: String(index),
    category: 'Waste',
    description: 'Garbage pile near bus stop',
    lat: 20,
    lng: 85,
    createdAt: new Date(Date.now() - index * 1000),
  }));
  assert.equal(rankDuplicateCandidates(posts, {
    lat: 20, lng: 85, category: 'Waste', description: 'Garbage pile'
  }).length, 5);
});
