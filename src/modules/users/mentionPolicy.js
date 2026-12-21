'use strict';

// The recipient controls who may mention them. "following" means the
// recipient follows the person creating the mention.
function allowsMention(mentionPolicy, recipientFollowsActor = false) {
  if (mentionPolicy === 'everyone') return true;
  if (mentionPolicy === 'following') return recipientFollowsActor === true;
  return false; // includes "nobody" and unknown/legacy values
}

module.exports = { allowsMention };
