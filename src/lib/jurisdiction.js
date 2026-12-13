// src/lib/jurisdiction.js
// Server-side government jurisdiction rules for /govt routes.
//
// The assignment stored on the User row (govtState / govtDistrict — set only
// by admins, see POST /admin/users/:id/jurisdiction) is authoritative.
// Client query params may only NARROW the assignment, never widen it, and
// the assignment is applied as a filter even when the client sends nothing.
// Admins are unrestricted.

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
        state: query.state ? String(query.state).trim() : null,
        district: query.district ? String(query.district).trim() : null
      }
    };
  }

  const assignedState =
    jurisdiction && jurisdiction.state ? String(jurisdiction.state).trim() : null;
  const assignedDistrict =
    jurisdiction && jurisdiction.district ? String(jurisdiction.district).trim() : null;

  // Fail closed: a govt account with no assignment may not list anything.
  if (!assignedState) {
    return {
      ok: false,
      status: 403,
      error: 'No government jurisdiction assigned'
    };
  }

  const requestedState = query.state ? String(query.state).trim() : null;
  const requestedDistrict = query.district ? String(query.district).trim() : null;

  // Client params must be subsets of the assignment.
  if (requestedState && requestedState !== assignedState) {
    return {
      ok: false,
      status: 403,
      error: 'Requested state is outside your assigned jurisdiction'
    };
  }
  if (requestedDistrict && assignedDistrict && requestedDistrict !== assignedDistrict) {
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
      state: assignedState,
      district: assignedDistrict || requestedDistrict || null
    }
  };
}

// Is a post inside the requester's jurisdiction? Used by the status-update
// endpoint so govt users cannot act on posts outside their assignment.
// admin → always true.
function isPostInJurisdiction({ isAdmin, jurisdiction, post } = {}) {
  if (isAdmin) return true;
  if (!jurisdiction || !jurisdiction.state) return false; // fail closed

  const assignedState = String(jurisdiction.state).trim();
  const assignedDistrict = jurisdiction.district
    ? String(jurisdiction.district).trim()
    : null;

  if (!post || String(post.state || '').trim() !== assignedState) return false;
  if (assignedDistrict && String(post.district || '').trim() !== assignedDistrict) {
    return false;
  }
  return true;
}

module.exports = { resolveGovtScope, isPostInJurisdiction };
