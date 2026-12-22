// Organisation response allowlist. Staff-only verification notes and reviewer
// identifiers must never be included in ordinary member-facing payloads.
const ORGANIZATION_FIELDS = [
  'id', 'name', 'slug', 'description', 'organizationType', 'registrationNumber', 'website',
  'contactEmail', 'contactPhone', 'state', 'district', 'focusAreas',
  'verificationStatus', 'ownerId', 'createdAt', 'updatedAt'
];

function safeOrganizationView(organization) {
  if (!organization || typeof organization !== 'object' || Array.isArray(organization)) return organization;
  const view = {};
  for (const field of ORGANIZATION_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(organization, field)) view[field] = organization[field];
  }
  if (organization.verificationStatus === 'rejected' && Object.prototype.hasOwnProperty.call(organization, 'verificationNote')) view.verificationNote = organization.verificationNote;
  if (Array.isArray(organization.members)) view.members = organization.members;
  if (Object.prototype.hasOwnProperty.call(organization, '_count')) view._count = organization._count;
  return view;
}

module.exports = { safeOrganizationView };
