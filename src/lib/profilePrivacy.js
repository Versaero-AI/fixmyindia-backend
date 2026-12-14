// src/lib/profilePrivacy.js
// Shared visibility rule for profile-derived data: the profile page itself,
// follower/following lists and E2EE public keys all reveal information about
// an account, so profileVisibility='private' must gate them identically.
//
// Private profiles are visible only to their owner and to staff
// (moderator/support/admin); every other caller — including anonymous ones —
// receives 403. Public profiles are unchanged.

const STAFF_ROLES = ['moderator', 'support', 'admin'];

/**
 * @param {{id: string, role?: string}|null} viewer authenticated caller (or null)
 * @param {{id: string, profileVisibility?: string}} user  profile being read
 * @returns {boolean} true when the caller may see this profile's data
 */
function canViewProfile(viewer, user) {
  if (!user || user.profileVisibility !== 'private') return true;
  if (!viewer) return false; // anonymous caller
  if (viewer.id === user.id) return true; // owner
  return STAFF_ROLES.includes(String(viewer.role || '').toLowerCase());
}

module.exports = { canViewProfile, STAFF_ROLES };
