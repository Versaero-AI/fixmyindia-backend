const EVENT_TYPES = Object.freeze(['delivery_recorded', 'acknowledged', 'assigned', 'action_reported', 'resolution_reported', 'no_response_recorded', 'verified_resolved']);
const DAY_MS = 24 * 60 * 60 * 1000;

const GOVERNMENT_STATUSES = Object.freeze(['none', 'acknowledged', 'in_progress', 'pending_verification', 'resolved', 'rejected']);
const STATUS_TRANSITIONS = Object.freeze({
  none: Object.freeze(['acknowledged', 'rejected']),
  acknowledged: Object.freeze(['in_progress', 'rejected']),
  in_progress: Object.freeze(['pending_verification', 'rejected']),
  pending_verification: Object.freeze(['in_progress', 'resolved', 'rejected']),
  resolved: Object.freeze([]),
  rejected: Object.freeze([]),
});

function canTransitionGovernmentStatus(currentStatus, nextStatus, events, note) {
  const current = currentStatus || 'none';
  if (!GOVERNMENT_STATUSES.includes(current) || !GOVERNMENT_STATUSES.includes(nextStatus)) {
    return { ok: false, error: 'Unknown government case status' };
  }
  if (current === nextStatus) return { ok: true, unchanged: true };
  if (!STATUS_TRANSITIONS[current].includes(nextStatus)) {
    return { ok: false, error: `Government case cannot move from ${current} to ${nextStatus}` };
  }
  const has = type => events.some(event => event.eventType === type);
  if (nextStatus === 'acknowledged' && !has('acknowledged')) {
    return { ok: false, error: 'Evidence-backed delivery and acknowledgement are required before this status' };
  }
  if (nextStatus === 'in_progress' && (!has('assigned') || !has('action_reported'))) {
    return { ok: false, error: 'An assignment and recorded action are required before work can be marked in progress' };
  }
  if (nextStatus === 'pending_verification' && !has('resolution_reported')) {
    return { ok: false, error: 'A government-reported resolution is required before independent verification' };
  }
  if (nextStatus === 'resolved' && !has('verified_resolved')) {
    return { ok: false, error: 'An independently verified resolution is required before this case can be resolved' };
  }
  if (nextStatus === 'rejected' && (!note || !String(note).trim())) {
    return { ok: false, error: 'A reason is required when rejecting a case' };
  }
  return { ok: true, unchanged: false };
}

function canCreateGovernmentCaseEvent(next, events, now = new Date()) {
  const has = type => events.some(event => event.eventType === type);
  if (next === 'delivery_recorded') return !has('delivery_recorded');
  if (next === 'acknowledged') return has('delivery_recorded') && !has('acknowledged') && !has('no_response_recorded');
  if (next === 'assigned') return has('acknowledged');
  if (next === 'action_reported') return has('assigned');
  if (next === 'resolution_reported') return has('action_reported');
  if (next === 'no_response_recorded') {
    const delivery = events.find(event => event.eventType === 'delivery_recorded');
    return Boolean(delivery && !has('acknowledged') && !has('no_response_recorded') && now.getTime() - new Date(delivery.createdAt).getTime() >= 7 * DAY_MS);
  }
  return false;
}
function canIndependentlyVerifyResolution(event, reviewerId, alreadyVerified) {
  return Boolean(event && event.eventType === 'resolution_reported' && event.actorId !== reviewerId && !alreadyVerified);
}
module.exports = { EVENT_TYPES, DAY_MS, GOVERNMENT_STATUSES, canTransitionGovernmentStatus, canCreateGovernmentCaseEvent, canIndependentlyVerifyResolution };
