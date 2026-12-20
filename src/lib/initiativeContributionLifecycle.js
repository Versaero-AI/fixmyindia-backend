const ROLES = Object.freeze(['initiated_by', 'funded_by', 'facilitated_by', 'executed_by', 'supported_by']);
const TYPES = Object.freeze(['organization', 'business', 'government']);
const RESPONSES = Object.freeze(['confirmed', 'disputed']);
function canRespondToContribution(current, next, hasLinkedOrganization) {
  return current === 'claimed' && hasLinkedOrganization === true && RESPONSES.includes(next);
}
module.exports = { ROLES, TYPES, RESPONSES, canRespondToContribution };
