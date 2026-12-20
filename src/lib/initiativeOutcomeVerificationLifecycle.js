const TERMINAL = Object.freeze(['verified', 'rejected']);
const ALLOWED_DECISIONS = Object.freeze(['verified', 'rejected', 'needs_more_evidence']);
function canReviewOutcomeVerification(current, next) {
  return current === 'pending' && ALLOWED_DECISIONS.includes(next);
}
function canRequestOutcomeVerification(existingStatuses) {
  return Array.isArray(existingStatuses) && !existingStatuses.includes('pending') && !existingStatuses.includes('verified');
}
function isOutcomeVerified(status) {
  return status === 'verified';
}
module.exports = { TERMINAL, ALLOWED_DECISIONS, canReviewOutcomeVerification, canRequestOutcomeVerification, isOutcomeVerified };
