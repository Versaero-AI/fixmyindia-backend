'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../src/modules/comments/comment.routes.js'), 'utf8');
test('comment listing restores the authenticated caller like state for comments and replies', () => {
  assert.match(source, /router\.get\('\/post\/:postId', optionalAuth/);
  assert.match(source, /likes: req\.user\?\.id \? \{ where: \{ userId: req\.user\.id \}/);
  assert.match(source, /likedByMe: Boolean\(likes\?\.length\)/);
  assert.match(source, /likedByMe: Boolean\(replyLikes\?\.length\)/);
  assert.match(source, /likeCount: comment\._count\.likes/);
  assert.match(source, /likeCount: reply\._count\.likes/);
});
