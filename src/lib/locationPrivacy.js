// src/lib/locationPrivacy.js
// Location-privacy SERIALIZER for Post rows.
//
// Deliberately a separate module from src/lib/postSanitizer.js: author-identity
// masking and location masking are ORTHOGONAL axes. The same anonymous post is
// legitimately served different locations depending on audience:
//
//   audience                          identity      location
//   --------------------------------  ------------  ---------------------
//   public (feed / detail / create)   masked        APPROXIMATE (2 dp)
//   post owner (own report)           masked        EXACT
//   government responder (any route)  masked        APPROXIMATE (2 dp)
//   administrator (any route)         masked        APPROXIMATE (2 dp)
//   NGO responder                     n/a — see §D of PHASE_1_LOCATION_PRIVACY_REPORT.md
//   moderator                         masked        APPROXIMATE
//   non-anonymous post, any audience  unchanged     unchanged
//
// CORRECTION 1 + 3 (final location-privacy corrections)
// -----------------------------------------------------
// No endpoint currently returns exact coordinates to a government responder
// or an administrator: the status-update route (the last exactLocation call
// site) now serves publicPostView() like every other surface. Exact
// coordinates remain reachable ONLY through ownerPostView — the authenticated
// author reading their own report. `exactLocation` stays exported as the
// documented marker for a FUTURE, separately authorised and audited
// field-response capability; it has zero call sites today.
//
// APPROXIMATION RULE (approved policy)
// -----------------------------------
// Round lat/lng to 2 decimal places, deterministically. The same input always
// produces the same output — no random offsets, no per-request jitter — so a
// map pin stays put across refreshes and repeated requests agree.
//
// GEOMETRY (documented, NOT a privacy guarantee)
// ----------------------------------------------
//   0.01° of latitude  ≈ 1.11 km everywhere.
//   0.01° of longitude ≈ 1.11 km × cos(latitude) ≈ 0.90–1.10 km across India
//                       (6.5°N – 35.7°N), i.e. ≈ 1.04 km at 20°N.
//   → one grid cell is roughly 1.1 km × 1.0 km (~1.1 km²).
//   Rounding to the NEAREST grid line places the reported point on a grid
//   intersection, so the true point lies within ±0.005° of it:
//   ≈ ±0.55 km north/south and ±0.52 km east/west at 20°N (≤ ~0.76 km away).
//
// This is a COARSENING of the public representation, not an anonymity
// mechanism. It must never be described as guaranteeing a fixed physical
// privacy radius: see the residual-risk section of
// PHASE_1_LOCATION_PRIVACY_REPORT.md (rare incidents, distinctive landmarks,
// identifying descriptions/photographs, and cross-endpoint correlation all
// survive rounding).
//
// The database is NEVER touched: every function here returns a fresh object
// and leaves the Prisma row (and its exact coordinates) byte-for-byte intact.

const { publicPost } = require('./postSanitizer');

// Approved approximation precision, in decimal places.
const APPROX_DP = 2;

// Deterministic rounding. Plain Math.round — no random or jittered offset —
// so repeated reads of the same row always produce the same coordinates.
function roundTo(value, dp) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value;
  const factor = 10 ** dp;
  return Math.round(value * factor) / factor;
}

/**
 * Location-only view of a post.
 *
 * Anonymous posts: lat/lng reduced to APPROX_DP and the 6-digit pincode
 * removed (a PIN code covers a small area and would materially re-narrow the
 * location that rounding just blurred). `state` and `district` are preserved —
 * broad geography stays useful for discovery and mapping.
 *
 * Non-anonymous posts: returned untouched (existing behaviour preserved).
 *
 * @param {object|null} post a Prisma Post row (or a plain object shaped like one)
 * @returns {object|null} a NEW object; the input is never mutated
 */
function approximateLocation(post) {
  if (!post || !post.isAnonymous) return post;
  return {
    ...post,
    lat: roundTo(post.lat, APPROX_DP),
    lng: roundTo(post.lng, APPROX_DP),
    pincode: null
  };
}

/**
 * Reserved marker: coordinates returned EXACTLY as stored.
 *
 * STATUS (final corrections): ZERO call sites. The government status-update
 * route — the only place this helper was used — now serves `publicPostView()`
 * (correction 3), so administrators and government responders alike read the
 * 2-dp approximation everywhere. The helper is kept exported, deliberately
 * unchanged, as the single documented seam for a FUTURE capability: exact
 * coordinates for an authorised field responder must be added as a separate,
 * explicitly authorised and audited endpoint (role + jurisdiction + per-post
 * operational check + audit logging), never by re-widening a browsing
 * surface. Do not call it from any current route.
 *
 * This helper performs NO authorisation itself. Every future caller MUST
 * have passed authentication, role and jurisdiction (or ownership) checks
 * upstream before it is used.
 *
 * @param {object|null} post a Prisma Post row
 * @returns {object|null} the same row, unchanged
 */
function exactLocation(post) {
  return post;
}

/**
 * Public-audience view: author identity masked (publicPost) AND location
 * approximated (approximateLocation). This is the composition every
 * unauthenticated or merely-citizen-facing post response should use.
 *
 * Non-anonymous posts come back byte-identical to before this module existed.
 *
 * @param {object|null} post a Prisma Post row
 * @returns {object|null} a NEW object; the input is never mutated
 */
function publicPostView(post) {
  return approximateLocation(publicPost(post));
}

/**
 * Owner view: the authenticated author of their own report. Identity is STILL
 * masked (knowing you authored a post must not be re-derivable from the
 * payload, and the existing "owner read is masked too" guarantee stands), but
 * the original coordinates are returned — the owner supplied them.
 *
 * @param {object|null} post a Prisma Post row
 * @returns {object|null} a NEW object; the input is never mutated
 */
function ownerPostView(post) {
  return publicPost(post);
}

module.exports = {
  APPROX_DP,
  approximateLocation,
  exactLocation,
  publicPostView,
  ownerPostView
};
