const EVENT_TYPES = Object.freeze(['delivery_recorded', 'acknowledged', 'assigned', 'action_reported', 'resolution_reported', 'no_response_recorded', 'verified_resolved']);
const DAY_MS = 24 * 60 * 60 * 1000;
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
module.exports = { EVENT_TYPES, DAY_MS, canCreateGovernmentCaseEvent, canIndependentlyVerifyResolution };
