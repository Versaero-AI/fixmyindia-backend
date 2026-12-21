'use strict';

const crypto = require('node:crypto');

const CLIENT_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidClientRequestId(value) {
  return typeof value === 'string' && CLIENT_REQUEST_ID.test(value);
}

function postRequestHash({
  imageUrl,
  attachments = [],
  description,
  category,
  lat,
  lng,
  state,
  district,
  pincode,
  isAnonymous,
  voiceSubmissionId = null,
  evidenceMetadata = [],
  incidentAddress = "",
  locationSource = "gps_captured",
}) {
  const canonical = JSON.stringify([
    imageUrl,
    [...attachments],
    description,
    category,
    Number(lat),
    Number(lng),
    state || 'Unknown',
    district || 'Unknown',
    pincode || null,
    Boolean(isAnonymous),
    voiceSubmissionId,
    evidenceMetadata,
    incidentAddress,
    locationSource,
  ]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

module.exports = { isValidClientRequestId, postRequestHash };
