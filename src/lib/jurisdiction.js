// src/lib/jurisdiction.js
// Server-side government jurisdiction rules for /govt routes.
//
// The assignment stored on the User row (govtState / govtDistrict — set only
// by admins, see POST /admin/users/:id/jurisdiction) is authoritative.
// Client query params may only NARROW the assignment, never widen it, and
// the assignment is applied as a filter even when the client sends nothing.
// Admins are unrestricted.
//
// Normalization (review finding): assignment and comparison use the same
// normalization — trim, collapse internal whitespace, and case-fold for
// comparisons — so " odisha ", "ODISHA" and "Odisha" are the same state.
// Filters are additionally matched case-insensitively in the query layer.

// Storage/filter form: trim + collapse internal whitespace (case preserved
// as typed — the query layer matches case-insensitively).
function cleanPlace(value) {
  if (value == null) return null;
  const s = String(value).trim().replace(/\s+/g, ' ');
  return s === '' ? null : s;
}

// Comparison form: cleanPlace + lowercase.
function normalizePlace(value) {
  const cleaned = cleanPlace(value);
  return cleaned === null ? null : cleaned.toLowerCase();
}

// resolution = resolveGovtScope({ isAdmin, jurisdiction, query })
//   isAdmin      — requester holds the ADMIN role
//   jurisdiction — { state, district } loaded from the DB for govt users
//                  (null/undefined only when isAdmin)
//   query        — { state?, district? } raw client query params
//
// Returns:
//   { ok: false, status, error }               — reject (403)
//   { ok: true, filters: { state, district } } — filters to apply; values
//         null mean "no constraint" (admin with no params)
function resolveGovtScope({ isAdmin, jurisdiction, query = {} } = {}) {
  if (isAdmin) {
    return {
      ok: true,
      filters: {
        state: cleanPlace(query.state),
        district: cleanPlace(query.district)
      }
    };
  }

  const assignedStateKey = normalizePlace(jurisdiction && jurisdiction.state);
  const assignedDistrictKey = normalizePlace(jurisdiction && jurisdiction.district);

  // Fail closed: a govt account with no assignment may not list anything.
  if (!assignedStateKey) {
    return {
      ok: false,
      status: 403,
      error: 'No government jurisdiction assigned'
    };
  }

  const requestedStateKey = normalizePlace(query.state);
  const requestedDistrictKey = normalizePlace(query.district);

  // Client params must be subsets of the assignment (normalized comparison).
  if (requestedStateKey && requestedStateKey !== assignedStateKey) {
    return {
      ok: false,
      status: 403,
      error: 'Requested state is outside your assigned jurisdiction'
    };
  }
  if (requestedDistrictKey && assignedDistrictKey && requestedDistrictKey !== assignedDistrictKey) {
    return {
      ok: false,
      status: 403,
      error: 'Requested district is outside your assigned jurisdiction'
    };
  }

  // Always scope by the assignment. A state-wide user (no district assigned)
  // may additionally narrow to any district inside their state.
  return {
    ok: true,
    filters: {
      state: cleanPlace(jurisdiction.state),
      district:
        cleanPlace(jurisdiction.district) || cleanPlace(query.district) || null
    }
  };
}

// Is a post inside the requester's jurisdiction? Used by the status-update
// endpoint so govt users cannot act on posts outside their assignment.
// admin → always true. Comparisons are normalized (case/whitespace).
function isPostInJurisdiction({ isAdmin, jurisdiction, post } = {}) {
  if (isAdmin) return true;
  const assignedStateKey = normalizePlace(jurisdiction && jurisdiction.state);
  if (!assignedStateKey) return false; // fail closed

  const assignedDistrictKey = normalizePlace(jurisdiction && jurisdiction.district);
  const postStateKey = normalizePlace(post && post.state);

  if (postStateKey !== assignedStateKey) return false;
  if (assignedDistrictKey) {
    if (normalizePlace(post && post.district) !== assignedDistrictKey) return false;
  }
  return true;
}

module.exports = { cleanPlace, normalizePlace, resolveGovtScope, isPostInJurisdiction };
