// test/postman.lint.test.js — Phase 2 finding API-10 regression.
//
// The collection had drifted from the code: one request with no URL at all,
// missing Phase 1/M2 endpoints, and mixed absolute/scheme-less bases. The
// lint script (scripts/lint-postman.js) is the CI-able guard: it must stay
// green on the current collection and must FAIL on the drift patterns the
// audit found.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { lintCollection, REQUIRED } = require('../scripts/lint-postman');

const FILE = path.join(__dirname, '..', 'postman', 'collections', 'FixMyIndia.postman_collection.json');
const collection = JSON.parse(fs.readFileSync(FILE, 'utf8'));

function walk(items, out = []) {
  for (const it of items || []) {
    if (it.item) walk(it.item, out);
    else out.push(it);
  }
  return out;
}

describe('API-10: Postman collection lint', () => {
  test('the shipped collection passes the lint (exit 0)', () => {
    const errors = lintCollection(collection);
    assert.deepEqual(errors, [], `lint must be green, got:\n${errors.join('\n')}`);
  });

  test('the lint FAILS on the exact drift the audit found (no URL)', () => {
    const broken = JSON.parse(JSON.stringify(collection));
    const target = walk(broken.item)[0];
    delete target.request.url;
    const errors = lintCollection(broken);
    assert.ok(errors.some((e) => e.includes('has no URL')),
      `expected a no-URL error, got: ${errors.join(' | ')}`);
  });

  test('the lint FAILS on a hard-coded base URL (mixed bases)', () => {
    const broken = JSON.parse(JSON.stringify(collection));
    const target = walk(broken.item)[1];
    target.request.url = 'http://localhost:4000/auth/request-otp';
    const errors = lintCollection(broken);
    assert.ok(errors.some((e) => e.includes('{{baseUrl}}')),
      `expected a baseUrl error, got: ${errors.join(' | ')}`);
  });

  test('the lint FAILS when the baseUrl variable is missing', () => {
    const broken = JSON.parse(JSON.stringify(collection));
    delete broken.variable;
    const errors = lintCollection(broken);
    assert.ok(errors.some((e) => e.includes('missing the `baseUrl` variable')),
      `expected a missing-variable error, got: ${errors.join(' | ')}`);
  });

  test('the lint FAILS when a required endpoint is removed', () => {
    const broken = JSON.parse(JSON.stringify(collection));
    // Remove the devices/register request entirely.
    broken.item = broken.item.filter((it) => !(it.request && String(it.request.url && (it.request.url.raw || it.request.url)).includes('/devices/register')));
    const errors = lintCollection(broken);
    assert.ok(errors.some((e) => e.includes('/devices/register')),
      `expected a missing-endpoint error, got: ${errors.join(' | ')}`);
  });

  test('every request URL starts with {{baseUrl}} and the variable is defined', () => {
    const vars = collection.variable || [];
    assert.ok(vars.some((v) => v.key === 'baseUrl'), 'baseUrl collection variable');
    for (const r of walk(collection.item)) {
      const u = r.request && r.request.url;
      const raw = typeof u === 'string' ? u : u && u.raw;
      assert.ok(typeof raw === 'string' && raw.startsWith('{{baseUrl}}'),
        `"${r.name}" must use {{baseUrl}} (got: ${raw})`);
    }
  });

  test('the audit\'s missing endpoints are all present with the right methods', () => {
    const requests = walk(collection.item);
    const wanted = [
      ['POST', '/devices/register'],
      ['POST', '/devices/unregister'],
      ['POST', '/users/ws-ticket'],
      ['GET', '/healthz'],
      ['GET', '/readyz'],
      ['GET', '/metrics']
    ];
    for (const [method, suffix] of wanted) {
      const hit = requests.find((r) => {
        const u = r.request && r.request.url;
        const raw = typeof u === 'string' ? u : u && u.raw;
        return r.request.method === method && raw && raw.endsWith(suffix);
      });
      assert.ok(hit, `${method} {{baseUrl}}${suffix} must exist in the collection`);
    }
    // The broken request now points at its real route.
    const wa = requests.find((r) => r.name === 'Whatsapp Status');
    assert.ok(wa, 'Whatsapp Status request exists');
    const raw = typeof wa.request.url === 'string' ? wa.request.url : wa.request.url.raw;
    assert.equal(raw, '{{baseUrl}}/whatsapp/admin/status');
  });

  test('REQUIRED list covers every endpoint the audit named', () => {
    const flat = REQUIRED.map(([m, p]) => `${m} ${p}`);
    for (const needed of [
      'GET /healthz', 'GET /readyz', 'GET /metrics',
      'POST /devices/register', 'POST /devices/unregister',
      'POST /users/ws-ticket', 'POST /admin/users/'
    ]) {
      assert.ok(flat.includes(needed), `REQUIRED must include ${needed}`);
    }
  });
});
