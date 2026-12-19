'use strict';

function buildPrivilegedAuditData(req, details) {
  if (!req?.user?.id) throw new TypeError('An authenticated actor is required');
  if (!details?.sourceModule || !details?.targetType || !details?.targetId || !details?.action) {
    throw new TypeError('Audit source, target and action are required');
  }

  const roles = Array.isArray(req.user.roles) ? req.user.roles : [];
  const actorRole = roles.length
    ? roles.map((role) => String(role).toUpperCase()).join(',')
    : (req.user.role ? String(req.user.role).toUpperCase() : 'UNKNOWN');
  const reason = typeof details.reason === 'string' && details.reason.trim()
    ? details.reason.trim()
    : `Privileged action: ${details.action}`;

  return {
    moderatorId: req.user.id,
    actorRole,
    sourceModule: details.sourceModule,
    requestId: typeof req.id === 'string' ? req.id : null,
    targetType: details.targetType,
    targetId: details.targetId,
    action: details.action,
    reason: reason.slice(0, 1000),
    ...(details.before === undefined ? {} : { before: details.before }),
    ...(details.after === undefined ? {} : { after: details.after }),
  };
}

function createPrivilegedAudit(client, req, details) {
  return client.moderationAction.create({
    data: buildPrivilegedAuditData(req, details),
  });
}

module.exports = { buildPrivilegedAuditData, createPrivilegedAudit };
