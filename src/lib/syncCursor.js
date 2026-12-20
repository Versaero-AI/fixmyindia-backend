'use strict';

const VERSION = 1;
const MAX_CURSOR_LENGTH = 2048;
const INITIAL_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const RESOURCES = ['posts', 'comments', 'notifications', 'profile'];

function emptyCursor(now = Date.now()) {
  const at = new Date(now - INITIAL_LOOKBACK_MS).toISOString();
  return Object.fromEntries(RESOURCES.map((resource) => [resource, { at, id: '' }]));
}

function encodeCursor(cursor) {
  const value = { v: VERSION, ...cursor };
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decodeCursor(raw, now = Date.now()) {
  if (raw === undefined || raw === null || raw === '') return emptyCursor(now);
  if (Array.isArray(raw) || typeof raw !== 'string' || raw.length > MAX_CURSOR_LENGTH) {
    throw new Error('cursor must be a valid versioned sync cursor');
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new Error('cursor must be a valid versioned sync cursor');
  }
  if (!parsed || parsed.v !== VERSION) throw new Error('unsupported sync cursor version');
  const result = {};
  for (const resource of RESOURCES) {
    const item = parsed[resource];
    const at = item && new Date(item.at);
    if (!item || !Number.isFinite(at.getTime()) || at.getTime() > now + 60_000 ||
        typeof item.id !== 'string' || item.id.length > 128) {
      throw new Error('cursor contains an invalid resource position');
    }
    result[resource] = { at: at.toISOString(), id: item.id };
  }
  return result;
}

function advance(cursor, resource, rows, limit, dateField) {
  const page = rows.slice(0, limit);
  const next = { ...cursor };
  if (page.length > 0) {
    const last = page[page.length - 1];
    next[resource] = { at: new Date(last[dateField]).toISOString(), id: last.id };
  }
  return { items: page, cursor: next, hasMore: rows.length > limit };
}

function afterPosition(position, field) {
  const at = new Date(position.at);
  return [
    { [field]: { gt: at } },
    { [field]: at, id: { gt: position.id } },
  ];
}

module.exports = { VERSION, RESOURCES, emptyCursor, encodeCursor, decodeCursor, advance, afterPosition };
