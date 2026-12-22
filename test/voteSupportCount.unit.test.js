'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = relative => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');

 test('vote endpoint returns the count of positive support votes, not total vote records', () => {
  const source = read('src/modules/votes/vote.routes.js');
  assert.match(source, /tx\.postVote\.count\(\{\s*where:\s*\{\s*postId,\s*voteType:\s*1\s*\}\s*\}\)/);
  assert.match(source, /return res\.json\(\{ postId, score: result\.score, upvotes: result\.upvotes, downvotes: result\.downvotes, myVote: result\.myVote, voteCount: result\.upvotes \}\)/);
  assert.match(source, /postVote\.upsert\(/, 'repeat votes update one user vote rather than creating duplicates');
  assert.match(source, /if \(!\[1, -1\]\.includes\(vote\)\)/);
});

test('feed support count is aggregated from positive votes and exposes only the caller vote', () => {
  const source = read('src/modules/posts/post.routes.js');
  assert.match(source, /prisma\.postVote\.groupBy\(/);
  assert.match(source, /voteType:\s*1/);
  assert.match(source, /voteType:\s*-1/);
  assert.match(source, /downvoteCountByPost\.get\(post\.id\) \?\? 0/);
  assert.match(source, /_count:\s*\{\s*_all:\s*true\s*\}/);
  assert.match(source, /\.\.\.\(req\.user \? \{ myVote: votes\?\.\[0\]\?\.voteType \?\? null \} : \{\}\)/);
  assert.match(source, /router\.get\('\/',\s*optionalAuth/);
});

test('vote realtime invalidation contains no voter identity or vote payload', () => {
  const source = read('src/modules/votes/vote.routes.js');
  const eventStart = source.indexOf("type: 'domain_invalidation'");
  assert.notEqual(eventStart, -1);
  const event = source.slice(eventStart, source.indexOf('});', eventStart));
  assert.match(event, /domain: 'post'/);
  assert.match(event, /action: 'vote_changed'/);
  assert.match(event, /postId/);
  assert.doesNotMatch(event, /userId|voteType|score|voteCount/);
});

test('detail and duplicate-report responses use positive support counts too', () => {
  const source = read('src/modules/posts/post.routes.js');
  const duplicateRoute = source.slice(source.indexOf("router.get('/duplicates'"), source.indexOf("router.get('/user/:userId'"));
  assert.match(duplicateRoute, /prisma\.postVote\.groupBy\(/);
  assert.match(duplicateRoute, /supportCountByPost\.get\(post\.id\) \?\? 0/);
  const detailRoute = source.slice(source.indexOf("router.get('/:id', optionalAuth"));
  assert.match(detailRoute, /prisma\.postVote\.count\(\{ where: \{ postId: post\.id, voteType: 1 \} \}\)/);
  assert.match(detailRoute, /myVote: votes\?\.\[0\]\?\.voteType \?\? null/);
});
