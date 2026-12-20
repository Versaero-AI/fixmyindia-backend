const TRANSITIONS = Object.freeze({
  draft: Object.freeze(['published', 'cancelled']),
  published: Object.freeze(['paused', 'completed', 'cancelled']),
  paused: Object.freeze(['published', 'completed', 'cancelled']),
  completed: Object.freeze([]),
  cancelled: Object.freeze([])
});

function canTransitionInitiativeStatus(current, next) {
  return Boolean(TRANSITIONS[current] && TRANSITIONS[current].includes(next));
}

module.exports = { TRANSITIONS, canTransitionInitiativeStatus };
