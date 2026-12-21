// Explicit response allowlist for user-facing account payloads.
// Keep internal jurisdiction, deletion diagnostics and future model fields private.
const USER_FIELDS = [
  'id', 'phone', 'username', 'displayName', 'avatarPath', 'bio',
  'profileVisibility', 'mentionPolicy', 'defaultAnonymous', 'role', 'status', 'createdAt', 'updatedAt'
];

function safeUserView(user) {
  if (!user || typeof user !== 'object' || Array.isArray(user)) return user;
  const view = {};
  for (const field of USER_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(user, field)) view[field] = user[field];
  }
  // /users/me intentionally includes a separately allowlisted KYC view and
  // aggregate counts. Preserve those fields without exposing arbitrary joins.
  if (Object.prototype.hasOwnProperty.call(user, 'kyc')) view.kyc = user.kyc;
  if (Object.prototype.hasOwnProperty.call(user, '_count')) view._count = user._count;
  return view;
}

module.exports = { safeUserView };
