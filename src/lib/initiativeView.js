// Public initiative response allowlist. Internal creator identity is not part
// of the public initiative contract; organisation summary and issue counts are.
const INITIATIVE_FIELDS = [
  'id', 'organizationId', 'title', 'slug', 'summary', 'description',
  'state', 'district', 'status', 'startDate', 'targetDate', 'createdAt', 'updatedAt'
];

function publicInitiativeView(initiative) {
  if (!initiative || typeof initiative !== 'object' || Array.isArray(initiative)) return initiative;
  const view = {};
  for (const field of INITIATIVE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(initiative, field)) view[field] = initiative[field];
  }
  if (Object.prototype.hasOwnProperty.call(initiative, 'organization')) view.organization = initiative.organization;
  if (initiative._count && typeof initiative._count === 'object') {
    view._count = { issues: initiative._count.issues };
  }
  return view;
}

module.exports = { publicInitiativeView };
