// scripts/lint-postman.js — CI-able lint for the Postman collection
// (Phase 2 finding API-10).
//
// Asserts:
//   1. the collection defines a `baseUrl` variable;
//   2. EVERY request has a URL;
//   3. every URL is a string or object whose `raw` starts with `{{baseUrl}}`
//      (no mixed/absolute bases, no scheme-less hosts);
//   4. every endpoint required by the audit's coverage list has at least one
//      request with the right method + path.
//
// Usage:
//   node scripts/lint-postman.js            → prints report, exit 0/1
//   require('./scripts/lint-postman').lintCollection(c)  → string[] errors
const fs = require('fs');
const path = require('path');

// Endpoints the collection must cover (API-10 evidence list + the core
// flows every QA run needs). Path suffix match after the base.
const REQUIRED = [
  ['GET', '/'],
  ['POST', '/auth/request-otp'],
  ['POST', '/auth/verify-otp'],
  ['POST', '/posts'],
  ['GET', '/posts'],
  ['GET', '/posts/submissions/'],
  ['POST', '/moderation/report'],
  ['GET', '/moderation/reports'],
  ['POST', '/moderation/reports/'],
  ['POST', '/users/kyc'],
  ['POST', '/follow/'],
  ['GET', '/follow/followers/me'],
  ['GET', '/notifications'],
  ['PATCH', '/users/me'],
  ['GET', '/users/check-username'],
  ['POST', '/users/me/disable'],
  ['POST', '/auth/enable-request-otp'],
  ['POST', '/auth/enable-verify'],
  ['POST', '/users/me/delete-request'],
  ['POST', '/users/block/'],
  ['GET', '/users/blocked'],
  ['POST', '/users/keys'],
  ['GET', '/users/keys/me'],
  ['POST', '/chat/conversations'],
  ['GET', '/chat/conversations'],
  ['POST', '/chat/conversations/'],
  ['POST', '/storage/upload'],
  ['GET', '/govt/posts'],
  ['POST', '/govt/posts/'],
  ['GET', '/admin/users'],
  ['POST', '/admin/users/'],
  ['POST', '/support/tickets'],
  ['GET', '/support/tickets'],
  ['GET', '/support/staff/tickets'],
  ['POST', '/users/consent'],
  ['GET', '/users/consent'],
  ['DELETE', '/follow/'],
  ['GET', '/whatsapp/admin/status'],
  ['GET', '/whatsapp/admin/qr'],
  ['POST', '/whatsapp/admin/reset'],
  // Phase 1 + M2 additions (API-10)
  ['POST', '/devices/register'],
  ['POST', '/devices/unregister'],
  ['POST', '/users/ws-ticket'],
  ['POST', '/admin/users/'],
  ['GET', '/healthz'],
  ['GET', '/readyz'],
  ['GET', '/metrics']
];

function walk(items, out = []) {
  for (const it of items || []) {
    if (it.item) walk(it.item, out);
    else out.push(it);
  }
  return out;
}

function rawUrl(request) {
  const u = request && request.url;
  if (u === undefined || u === null) return null;
  if (typeof u === 'string') return u;
  if (typeof u.raw === 'string') return u.raw;
  return null;
}

/**
 * @param {object} collection parsed Postman v2.1 collection
 * @returns {string[]} human-readable errors; empty array = lint green
 */
function lintCollection(collection) {
  const errors = [];

  if (!collection || !Array.isArray(collection.item)) {
    return ['collection has no item array'];
  }

  const vars = Array.isArray(collection.variable) ? collection.variable : [];
  if (!vars.some((v) => v && v.key === 'baseUrl')) {
    errors.push('collection is missing the `baseUrl` variable');
  }

  const requests = walk(collection.item);
  if (requests.length === 0) {
    errors.push('collection contains no requests');
    return errors;
  }

  const seen = [];
  for (const r of requests) {
    const name = (r && r.name) || '<unnamed>';
    const raw = rawUrl(r && r.request);
    if (raw === null) {
      errors.push(`request "${name}" has no URL`);
      continue;
    }
    if (!raw.startsWith('{{baseUrl}}')) {
      errors.push(`request "${name}" URL does not start with {{baseUrl}}: ${raw}`);
      continue;
    }
    const method = (r.request && r.request.method) || 'GET';
    seen.push({ method: method.toUpperCase(), raw, name });
  }

  for (const [method, suffix] of REQUIRED) {
    const found = seen.some(
      (s) => s.method === method && (s.raw === `{{baseUrl}}${suffix}` || s.raw.startsWith(`{{baseUrl}}${suffix}`))
    );
    if (!found) {
      errors.push(`missing required request: ${method} {{baseUrl}}${suffix}`);
    }
  }

  return errors;
}

function main() {
  const file = process.argv[2] || path.join(__dirname, '..', 'postman', 'collections', 'FixMyIndia.postman_collection.json');
  let collection;
  try {
    collection = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`postman-lint: cannot read ${file}: ${err.message}`);
    process.exit(1);
  }
  const errors = lintCollection(collection);
  if (errors.length === 0) {
    const n = walk(collection.item).length;
    console.log(`postman-lint: OK (${n} requests, baseUrl variable, all required endpoints present)`);
    process.exit(0);
  }
  console.error(`postman-lint: ${errors.length} problem(s):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

module.exports = { lintCollection, REQUIRED };

if (require.main === module) main();
