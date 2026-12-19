const TRANSITIONS = Object.freeze({
  planned: Object.freeze(['in_progress', 'completed']),
  in_progress: Object.freeze(['completed']),
  completed: Object.freeze([])
});
function canTransitionMilestoneStatus(current, next) {
  return Object.prototype.hasOwnProperty.call(TRANSITIONS, current) && TRANSITIONS[current].includes(next);
}
module.exports = { TRANSITIONS, canTransitionMilestoneStatus };
