'use strict';

const INDIA_BOUNDS = Object.freeze({
  minLatitude: 6.5546,
  maxLatitude: 35.6745,
  minLongitude: 68.1113,
  maxLongitude: 97.3955,
});

function isInsideIndia(latitude, longitude) {
  return Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= INDIA_BOUNDS.minLatitude &&
    latitude <= INDIA_BOUNDS.maxLatitude &&
    longitude >= INDIA_BOUNDS.minLongitude &&
    longitude <= INDIA_BOUNDS.maxLongitude;
}

function validateEvidenceMetadata(metadata, photoCount, now = Date.now()) {
  if (!Array.isArray(metadata) || metadata.length !== photoCount || metadata.length > 8) {
    return 'evidenceMetadata must contain one capture record per photo';
  }
  for (const item of metadata) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.latitude !== 'number' || typeof item.longitude !== 'number' ||
        !isInsideIndia(item.latitude, item.longitude) ||
        typeof item.gpsAddress !== 'string' || item.gpsAddress.trim().length === 0 ||
        item.gpsAddress.length > 500 ||
        typeof item.capturedAt !== 'string' || !Number.isFinite(Date.parse(item.capturedAt)) ||
        Date.parse(item.capturedAt) > now + 5 * 60 * 1000) {
      return 'Each evidence capture record must contain valid GPS, address and capture time';
    }
  }
  return null;
}

module.exports = { INDIA_BOUNDS, isInsideIndia, validateEvidenceMetadata };
