'use strict';

const APPEAL_STATUSES = Object.freeze(['pending', 'approved', 'rejected']);

function canRequestKycAppeal(kycStatus, hasPendingAppeal) {
  return kycStatus === 'rejected' && hasPendingAppeal !== true;
}

function resolveKycAppeal(decision, now = new Date()) {
  if (!['approve', 'reject'].includes(decision)) return null;
  const approved = decision === 'approve';
  return {
    appealStatus: approved ? 'approved' : 'rejected',
    kycStatus: approved ? 'verified' : 'rejected',
    verifiedAt: approved ? now : null,
    rejectionReason: approved ? null : 'manual_review_rejected',
  };
}

module.exports = { APPEAL_STATUSES, canRequestKycAppeal, resolveKycAppeal };
