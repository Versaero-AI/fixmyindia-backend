// One-shot normalizer for the Postman collection (Phase 2 finding API-10):
//   - every request URL becomes {{baseUrl}}<path> (collection variable),
//   - the broken "Whatsapp Status" request (no url at all) gets its real
//     route GET /whatsapp/admin/status,
//   - missing endpoints from the audit are added:
//     POST /devices/register, POST /devices/unregister, POST /users/ws-ticket,
//     POST /admin/users/:id/jurisdiction, GET /healthz, GET /readyz,
//     GET /metrics.
// Run: node scripts/fix-postman.js  (idempotent)
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'postman', 'collections', 'FixMyIndia.postman_collection.json');
const collection = JSON.parse(fs.readFileSync(FILE, 'utf8'));

// Collection variable: one place to retarget the whole collection.
collection.variable = [{ key: 'baseUrl', value: 'http://localhost:4000' }];

function walk(items, out = []) {
  for (const it of items || []) {
    if (it.item) walk(it.item, out);
    else out.push(it);
  }
  return out;
}

// "http://localhost:4000/a/b?x=1" | "localhost:4000/a/b" → { path, query }
function splitRaw(raw) {
  let rest = String(raw);
  rest = rest.replace(/^https?:\/\//i, '');
  rest = rest.replace(/^[^/]*:\d+/i, ''); // host:port
  if (!rest.startsWith('/')) rest = '/' + rest;
  const qi = rest.indexOf('?');
  if (qi === -1) return { pathPart: rest, query: undefined };
  return { pathPart: rest.slice(0, qi), queryPart: rest.slice(qi + 1) };
}

function toVarUrl(raw) {
  const { pathPart, queryPart } = splitRaw(raw);
  const segs = pathPart.split('/').filter((s, i) => !(i === 0 && s === ''));
  const url = {
    raw: `{{baseUrl}}${pathPart}${queryPart !== undefined ? '?' + queryPart : ''}`,
    host: ['{{baseUrl}}'],
    path: segs.length ? segs : ['']
  };
  if (queryPart !== undefined) {
    url.query = queryPart.split('&').filter(Boolean).map((kv) => {
      const eq = kv.indexOf('=');
      return eq === -1
        ? { key: decodeURIComponent(kv), value: '' }
        : { key: decodeURIComponent(kv.slice(0, eq)), value: decodeURIComponent(kv.slice(eq + 1)) };
    });
  }
  return url;
}

const requests = walk(collection.item);
let fixed = 0;
for (const r of requests) {
  const u = r.request && r.request.url;
  if (u === undefined || u === null) continue; // handled below (Whatsatsapp Status)
  const raw = typeof u === 'string' ? u : u.raw;
  if (typeof raw !== 'string') continue;
  if (raw.startsWith('{{baseUrl}}')) continue;
  r.request.url = toVarUrl(raw);
  fixed++;
}

// 1) Fix the request that had no URL at all.
const waStatus = requests.find((r) => r.name === 'Whatsapp Status');
if (waStatus && (!waStatus.request.url || !waStatus.request.url.raw)) {
  waStatus.request.url = toVarUrl('http://localhost:4000/whatsapp/admin/status');
  fixed++;
}

// 2) Add missing endpoints (idempotent: skip when a same-method URL exists).
function has(method, pathSuffix) {
  return walk(collection.item).some((r) => {
    const u = r.request && r.request.url;
    const raw = u ? (typeof u === 'string' ? u : u.raw) : '';
    return r.request.method === method && String(raw).endsWith(pathSuffix);
  });
}
function add(name, method, url, body, extra = {}) {
  if (has(method, url.replace('{{baseUrl}}', ''))) return;
  // Top-level entries of collection.item may be requests — valid v2.1.
  collection.item.push({
    name,
    id: require('crypto').randomUUID(),
    request: {
      method,
      header: body ? [{ key: 'Content-Type', value: 'application/json' }] : [],
      url: toVarUrl(`http://localhost:4000${url.replace('{{baseUrl}}', '')}`),
      ...(body ? { body: { mode: 'raw', raw: JSON.stringify(body, null, 2), options: { raw: { language: 'json' } } } } : {}),
      ...extra
    },
    response: []
  });
}

add('Register Device', 'POST', '/devices/register', {
  deviceId: 'android-01',
  clientId: 'android:abcdef',
  deviceLabel: 'My phone',
  capabilities: { mqtt: true, ws: true, canKeepWs: true }
});
add('Unregister Device', 'POST', '/devices/unregister', { deviceId: 'android-01' });
add('Get WS Ticket', 'POST', '/users/ws-ticket', null);
add('Set Govt Jurisdiction', 'POST', '/admin/users/a0c27eec-8b4f-42ed-9369-22f21b99bc2b/jurisdiction', {
  govtState: 'Odisha',
  govtDistrict: 'Bhubaneswar'
});
add('Health Check', 'GET', '/healthz', null);
add('Readiness Check', 'GET', '/readyz', null);
add('Prometheus Metrics', 'GET', '/metrics', null);

fs.writeFileSync(FILE, JSON.stringify(collection, null, 2) + '\n');
console.log(`postman: normalized ${fixed} urls, total requests now ${walk(collection.item).length}`);
