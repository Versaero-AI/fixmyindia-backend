const TRANSITIONS = Object.freeze({
  applied: Object.freeze(['approved', 'rejected', 'withdrawn']),
  approved: Object.freeze(['completed', 'withdrawn']),
  rejected: Object.freeze([]),
  withdrawn: Object.freeze([]),
  completed: Object.freeze([])
});
function canTransitionVolunteerStatus(current, next) {
  return Object.prototype.hasOwnProperty.call(TRANSITIONS, current) && TRANSITIONS[current].includes(next);
}
module.exports = { TRANSITIONS, canTransitionVolunteerStatus };
