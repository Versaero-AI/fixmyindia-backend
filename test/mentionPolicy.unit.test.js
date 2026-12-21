'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { allowsMention } = require('../src/modules/users/mentionPolicy');

test('mention policy allows everyone regardless of follow relationship', () => {
  assert.equal(allowsMention('everyone', false), true);
  assert.equal(allowsMention('everyone', true), true);
});

test('following policy only allows people followed by the recipient', () => {
  assert.equal(allowsMention('following', true), true);
  assert.equal(allowsMention('following', false), false);
});

test('nobody and unknown policies deny mentions', () => {
  assert.equal(allowsMention('nobody', true), false);
  assert.equal(allowsMention('unknown', true), false);
  assert.equal(allowsMention(null, true), false);
});
