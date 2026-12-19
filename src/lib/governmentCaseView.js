// Public case timeline deliberately excludes operational delivery references,
// channels, authority contacts and free-text notes. Those belong to the
// authenticated government workflow, not an anonymous issue lookup.
function publicGovernmentCaseEventView(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return event;
  const view = {};
  for (const field of ['id', 'eventType', 'createdAt', 'reviewedAt']) {
    if (Object.prototype.hasOwnProperty.call(event, field)) view[field] = event[field];
  }
  return view;
}

module.exports = { publicGovernmentCaseEventView };
