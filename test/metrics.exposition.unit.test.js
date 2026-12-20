// test/metrics.exposition.unit.test.js — M3 review findings 2 & 3.
//
// Finding 2 (cardinality): `httpRequestMiddleware()` must never turn a
//   request-controlled value into a label. It labels by REGISTERED ROUTE
//   TEMPLATE, uses the fixed `unmatched` for everything the router did not
//   match (404s, unknown paths, query strings), and bounds `method`/`status`.
//   Proven over a REAL HTTP round trip with 500 distinct unknown paths — the
//   exact regression the review asked for.
//
// Finding 3 (exposition): `render()` must emit `# HELP`/`# TYPE` exactly once
//   per metric family with that family's samples after it, escape label values
//   and help text per the Prometheus text format, and handle an empty
//   registry. Valid counter/gauge/histogram semantics are asserted too.
//
// Parser: this repository has NO exposition-parser dependency (checked —
// `package-lock.json` contains no prom-client / prometheus-parser / open-
// metrics package, and adding one would be a new runtime dependency for a
// format we render ourselves), so the format is validated by the focused,
// strict structural parser below. It rejects anything it does not understand
// rather than skipping it, which is what makes these assertions meaningful.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('path');
const express = require('express');

const metrics = require('../src/lib/metrics');

const REPO_ROOT = path.join(__dirname, '..');

// ---------------------------------------------------------------------------
// A strict Prometheus text-exposition parser (0.0.4 / OpenMetrics-compatible
// subset: HELP, TYPE, samples). Anything unparseable throws.
// ---------------------------------------------------------------------------

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*/;
const SAMPLE_VALUE = /^ -?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|^ [-+]?Inf|^ NaN/;

/** Parse one `name{labels} value` line. Throws on anything malformed. */
function parseSample(line) {
  const nameMatch = METRIC_NAME.exec(line);
  if (!nameMatch) throw new Error(`sample has no metric name: ${JSON.stringify(line)}`);
  const name = nameMatch[0];
  let i = name.length;
  const labels = [];

  if (line[i] === '{') {
    i += 1;
    while (line[i] === ' ') i += 1;
    if (line[i] === '}') {
      i += 1;
    } else {
      for (;;) {
        const key = LABEL_NAME.exec(line.slice(i));
        if (!key) throw new Error(`bad label name: ${JSON.stringify(line)}`);
        i += key[0].length;
        while (line[i] === ' ') i += 1;
        if (line[i] !== '=') throw new Error(`label without '=': ${JSON.stringify(line)}`);
        i += 1;
        while (line[i] === ' ') i += 1;
        if (line[i] !== '"') throw new Error(`label value is not quoted: ${JSON.stringify(line)}`);
        i += 1;
        let value = '';
        for (;;) {
          const ch = line[i];
          if (ch === undefined) throw new Error(`unterminated label value: ${JSON.stringify(line)}`);
          if (ch === '\\') {
            const next = line[i + 1];
            if (next === 'n') value += '\n';
            else if (next === '"') value += '"';
            else if (next === '\\') value += '\\';
            else throw new Error(`invalid escape \\${next}: ${JSON.stringify(line)}`);
            i += 2;
            continue;
          }
          if (ch === '"') { i += 1; break; }
          value += ch;
          i += 1;
        }
        labels.push([key[0], value]);
        while (line[i] === ' ') i += 1;
        if (line[i] === ',') { i += 1; while (line[i] === ' ') i += 1; continue; }
        if (line[i] === '}') { i += 1; break; }
        throw new Error(`bad label separator: ${JSON.stringify(line)}`);
      }
    }
  }

  const valueMatch = SAMPLE_VALUE.exec(line.slice(i));
  if (!valueMatch) throw new Error(`bad sample value: ${JSON.stringify(line)}`);
  const value = line.slice(i).trim().split(/\s+/)[0];
  return { name, labels, value };
}

/**
 * Parse a whole exposition. Returns `{ order, families }` where each family
 * carries its HELP text, TYPE and samples in file order.
 *
 * Enforced here (these are the finding-3 rules):
 *   - exactly one `# HELP` and one `# TYPE` per family,
 *   - every sample appears AFTER its family's metadata and BEFORE any other
 *     family's metadata,
 *   - no blank lines, no unknown comment forms, no unparseable samples.
 */
function parseExposition(text) {
  assert.ok(text === '' || text.endsWith('\n'), 'exposition must end with a newline');
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();

  const order = [];
  const families = new Map();
  let current = null;

  for (const line of lines) {
    assert.notEqual(line, '', 'blank line inside the exposition');

    if (line.startsWith('# HELP ') || line.startsWith('# TYPE ')) {
      const isHelp = line.startsWith('# HELP ');
      const rest = line.slice(7); // '# HELP ' and '# TYPE ' are both 7 chars
      const sp = rest.indexOf(' ');
      const name = sp === -1 ? rest : rest.slice(0, sp);
      assert.match(name, METRIC_NAME, `bad family name in ${JSON.stringify(line)}`);

      let fam = families.get(name);
      if (!fam) {
        fam = { name, help: null, type: null, samples: [] };
        families.set(name, fam);
        order.push(name);
      }
      if (isHelp) {
        assert.equal(fam.help, null, `duplicate # HELP for family ${name}`);
        assert.ok(sp !== -1 && rest.slice(sp + 1).length > 0, `empty # HELP for ${name}`);
        fam.help = rest.slice(sp + 1);
      } else {
        assert.equal(fam.type, null, `duplicate # TYPE for family ${name}`);
        assert.ok(
          ['counter', 'gauge', 'histogram', 'summary', 'untyped'].includes(rest.slice(sp + 1)),
          `bad TYPE "${rest.slice(sp + 1)}" for ${name}`
        );
        fam.type = rest.slice(sp + 1);
      }
      current = fam;
      continue;
    }

    assert.ok(!line.startsWith('#'), `unknown comment line: ${JSON.stringify(line)}`);
    assert.ok(current, `sample before any metadata: ${JSON.stringify(line)}`);

    const sample = parseSample(line);
    const suffixes = ['_bucket', '_sum', '_count'];
    const belongs = sample.name === current.name
      || (current.type === 'histogram' && suffixes.some((s) => sample.name === current.name + s));
    assert.ok(belongs, `sample ${sample.name} does not belong to family ${current.name}`);
    current.samples.push(sample);
  }

  for (const fam of families.values()) {
    assert.ok(fam.help !== null, `family ${fam.name} has no # HELP`);
    assert.ok(fam.type !== null, `family ${fam.name} has no # TYPE`);
    assert.ok(fam.samples.length > 0, `family ${fam.name} has no samples`);
  }
  return { order, families };
}

/** Render the live registry and validate it end to end. */
function renderAndParse() {
  const text = metrics.render();
  return { text, ...parseExposition(text) };
}

/** Every `path` label value currently present on http_requests_total. */
function pathLabels() {
  const out = new Set();
  for (const line of metrics.render().split('\n')) {
    const m = line.match(/^http_requests_total\{[^}]*path="((?:\\.|[^"\\])*)"/);
    if (m) out.add(m[1]);
  }
  return out;
}

// The 18 metric families the application emits (src/lib/metrics.js HELP_TEXT).
const PRODUCTION_FAMILIES = [
  'process_uptime_seconds',
  'http_requests_total',
  'http_request_duration_seconds',
  'http_errors_total',
  'auth_otp_total',
  'auth_login_total',
  'rate_limit_decisions_total',
  'file_access_total',
  'notify_failures_total',
  'notification_outbox_jobs_total',
  'redis_up',
  'mqtt_up',
  'ws_handshake_total',
  'ws_connections_total',
  'ws_active_connections',
  'ws_nodes_total',
  'ws_events_sent_total',
  'ws_resumes_total',
  'ws_acks_total'
];

// ===========================================================================
// Finding 3 — exposition format
// ===========================================================================

test('exposition: every family carries exactly one # HELP and one # TYPE', () => {
  metrics.inc('f3_multi_total', { a: 'one' });
  metrics.inc('f3_multi_total', { a: 'two' });
  metrics.inc('f3_multi_total', { a: 'three' });
  metrics.setGauge('f3_gauge', { g: 'x' }, 1);
  metrics.setGauge('f3_gauge', { g: 'y' }, 2);
  metrics.observe('f3_hist', { h: 'x' }, 0.02);

  const { text, families, order } = renderAndParse();
  const occurrences = (needle) => text.split('\n').filter((l) => l.startsWith(needle)).length;

  for (const name of ['f3_multi_total', 'f3_gauge', 'f3_hist']) {
    assert.equal(occurrences(`# HELP ${name} `), 1, `one HELP for ${name}`);
    assert.equal(occurrences(`# TYPE ${name} `), 1, `one TYPE for ${name}`);
    assert.ok(order.includes(name));
  }
  // Three label combinations of ONE counter = three samples, one metadata pair.
  assert.equal(families.get('f3_multi_total').samples.length, 3);
});

test('exposition: all samples of a family follow its metadata, never interleave', () => {
  metrics.inc('f3_order_total', { n: 'a' });
  metrics.inc('f3_order_total', { n: 'b' });
  metrics.setGauge('f3_order_gauge', {}, 3);

  const { text } = renderAndParse();
  const lines = text.split('\n').filter((l) => l !== '');
  const idx = (prefix) => lines.findIndex((l) => l.startsWith(prefix));

  const help = idx('# HELP f3_order_total ');
  const type = idx('# TYPE f3_order_total ');
  const first = idx('f3_order_total{');
  const last = lines.map((l, i) => (l.startsWith('f3_order_total{') ? i : -1)).filter((i) => i >= 0).pop();
  const otherHelp = idx('# HELP f3_order_gauge ');

  assert.ok(help >= 0 && type === help + 1, '# TYPE immediately follows # HELP');
  assert.ok(first > type, 'samples come after the metadata');
  assert.ok(last < otherHelp || otherHelp === -1, 'no other family starts in between');
  // The parser already threw on any interleaving; this pins the exact order.
  assert.deepEqual(
    lines.slice(help, last + 1),
    [
      '# HELP f3_order_total f3 order total.',
      '# TYPE f3_order_total counter',
      ...lines.slice(first, last + 1)
    ]
  );
});

test('exposition: label values are escaped and still parse back to the original', () => {
  const raw = {
    back: 'back\\slash',
    quote: 'quo"te',
    newline: 'line1\nline2',
    both: 'a\\"b',
    controls: 'tab\tcr\r'
  };
  metrics.inc('f3_escape_total', raw);
  const { text, families } = renderAndParse();

  const sample = families.get('f3_escape_total').samples[0];
  const decoded = Object.fromEntries(sample.labels);
  assert.equal(decoded.back, raw.back, 'backslash round-trips');
  assert.equal(decoded.quote, raw.quote, 'double quote round-trips');
  assert.equal(decoded.newline, raw.newline, 'newline round-trips');
  assert.equal(decoded.both, raw.both, 'backslash before quote round-trips');
  assert.equal(decoded.controls, 'tabcr', 'control characters are stripped, never emitted raw');

  // The sample must be ONE line: a raw newline used to split it in two.
  const sampleLine = text.split('\n').find((l) => l.startsWith('f3_escape_total{'));
  assert.ok(sampleLine, 'the sample line exists');
  assert.ok(!/[\r\n]/.test(sampleLine), 'no raw CR/LF inside the sample');
  assert.ok(sampleLine.includes('back\\\\slash'), 'backslash is escaped for the parser');
  assert.ok(sampleLine.includes('quo\\"te'), 'quote is escaped for the parser');
});

test('exposition: # HELP text is escaped too', () => {
  metrics.inc('f3_help_total', {});
  const { families } = renderAndParse();
  const help = families.get('f3_help_total').help;
  assert.ok(help.length > 0, 'HELP text is present');
  assert.ok(!/[\r\n]/.test(help), 'HELP text never breaks the line');
});

test('exposition: counter, gauge and histogram keep their semantics', () => {
  metrics.inc('f3_sem_total', { k: 'v' }, 5);
  metrics.inc('f3_sem_total', { k: 'v' }, 2);
  metrics.setGauge('f3_sem_gauge', {}, -1.5);
  metrics.observe('f3_sem_hist', {}, 0.5);
  metrics.observe('f3_sem_hist', {}, 7);

  const { families } = renderAndParse();
  assert.equal(families.get('f3_sem_total').type, 'counter');
  assert.equal(families.get('f3_sem_total').samples[0].value, '7', 'counters accumulate');
  assert.equal(families.get('f3_sem_gauge').type, 'gauge');
  assert.equal(families.get('f3_sem_gauge').samples[0].value, '-1.5', 'gauges keep the last value');
  assert.equal(families.get('f3_sem_hist').type, 'histogram');

  const buckets = families.get('f3_sem_hist').samples.filter((s) => s.name.endsWith('_bucket'));
  const les = buckets.map((b) => Object.fromEntries(b.labels).le);
  assert.equal(les[les.length - 1], '+Inf', 'the +Inf bucket is last');
  assert.deepEqual(les.slice(0, -1), [...les.slice(0, -1)].sort((a, b) => Number(a) - Number(b)),
    'buckets are ascending');
  assert.equal(buckets[buckets.length - 1].value, '2', '+Inf bucket equals the observation count');
  const sum = families.get('f3_sem_hist').samples.find((s) => s.name.endsWith('_sum'));
  assert.equal(sum.value, '7.5', 'sum accumulates');
});

test('exposition: an empty registry renders as valid, empty output', () => {
  // `uptime: false` on a module that has never recorded anything — run in a
  // child process so no earlier test in this file can have polluted it.
  const out = execFileSync(
    process.execPath,
    ['-e', "const m=require('./src/lib/metrics');process.stdout.write(m.render({uptime:false}));"],
    { cwd: REPO_ROOT, encoding: 'utf8' }
  );
  assert.equal(out, '', 'no series at all → empty string, not "undefined" or a stray TYPE');
  parseExposition(out);
});

test('exposition: the default render is never empty and always parses', () => {
  const { text, families } = renderAndParse();
  assert.ok(families.has('process_uptime_seconds'), 'uptime gauge is always present');
  assert.match(text, /process_uptime_seconds \d+\n/);
});

test('exposition: every documented family has HELP text', () => {
  assert.deepEqual(
    Object.keys(metrics.HELP_TEXT).sort(),
    [...PRODUCTION_FAMILIES].sort(),
    'HELP_TEXT documents exactly the families the application emits'
  );
  for (const name of PRODUCTION_FAMILIES) {
    const help = metrics.HELP_TEXT[name];
    assert.equal(typeof help, 'string');
    assert.ok(help.trim().length > 0, `${name} has empty HELP text`);
    assert.ok(help.endsWith('.'), `${name} HELP text should be a sentence`);
    assert.ok(!/[\r\n\\]/.test(help), `${name} HELP text needs no escaping`);
  }
  assert.ok(Object.isFrozen(metrics.HELP_TEXT), 'the HELP table is not mutated at runtime');
});

test('exposition: an undocumented family still gets HELP + TYPE (never bare)', () => {
  metrics.inc('f3_undocumented_family_total', { z: '1' });
  const { text, families } = renderAndParse();
  assert.equal(families.get('f3_undocumented_family_total').help, 'f3 undocumented family total.');
  assert.ok(text.includes('# TYPE f3_undocumented_family_total counter'));
});

// ===========================================================================
// Finding 2 — metric cardinality
// ===========================================================================

test('cardinality: 500 distinct unknown paths create NO new label value', async () => {
  const app = express();
  app.use(metrics.httpRequestMiddleware());
  app.get('/ping', (req, res) => res.json({ ok: true }));
  app.use((req, res) => res.status(404).json({ error: 'Not Found' }));

  const srv = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    const before = new Set(pathLabels());
    const unknown = [];
    for (let i = 0; i < 500; i++) {
      unknown.push(`/nope/${i}-${Math.random().toString(36).slice(2, 10)}`);
    }
    // …plus query strings, fragments and traversal attempts: none of these
    // may ever reach a label.
    unknown.push(
      '/nope?token=abc123&phone=9999999999',
      '/nope?q=' + 'x'.repeat(500),
      '/../../etc/passwd',
      '/a%20b/c'
    );
    for (const p of unknown) {
      const res = await fetch(base + p);
      assert.equal(res.status, 404, 'these really are unmatched routes');
    }

    const after = pathLabels();
    const added = [...after].filter((v) => !before.has(v));
    assert.deepEqual(added.sort(), ['unmatched'],
      `unknown paths must map to the single "unmatched" series, got: ${added.join(', ')}`);

    const text = metrics.render();
    for (const p of unknown) {
      assert.ok(!text.includes(`path="${p}"`), `raw path leaked into a label: ${p}`);
    }

    // Endpoint observability is preserved: the matched route keeps its
    // template (with its mount prefix) instead of disappearing.
    await fetch(`${base}/ping?already=seen`);
    await fetch(`${base}/ping?other=query`);
    const paths = pathLabels();
    assert.ok(paths.has('/ping'), 'the registered template is still labelled');
    assert.ok(paths.has('unmatched'));
    assert.ok(paths.size <= 4, `path label set stayed bounded: ${[...paths].join(', ')}`);
  } finally {
    srv.closeAllConnections();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('cardinality: mounted routers label by template, not by concrete URL', async () => {
  const app = express();
  app.use(metrics.httpRequestMiddleware());
  const r = express.Router();
  r.get('/request-otp', (req, res) => res.json({ ok: true }));
  r.get('/:id', (req, res) => res.json({ ok: true }));
  app.use('/auth', r);
  app.use((req, res) => res.status(404).json({ error: 'Not Found' }));

  const srv = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    await fetch(`${base}/auth/request-otp`);
    await fetch(`${base}/auth/0f9e8d7c-6b5a-4938-8776-6543210fedcb`);
    await fetch(`${base}/auth/1234567890`);

    const paths = pathLabels();
    assert.ok(paths.has('/auth/request-otp'), `mount prefix kept: ${[...paths].join(', ')}`);
    assert.ok(paths.has('/auth/:id'), 'parameterised route keeps its placeholder');
    for (const v of paths) {
      assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}/.test(v), `a raw uuid became a label: ${v}`);
      assert.ok(!/\/\d{6,}/.test(v), `a raw numeric id became a label: ${v}`);
    }
  } finally {
    srv.closeAllConnections();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('cardinality: method and status labels are bounded', () => {
  const run = (req, statusCode) => {
    const mw = metrics.httpRequestMiddleware();
    const handlers = {};
    const res = { statusCode, on: (event, cb) => { handlers[event] = cb; } };
    mw(req, res, () => {});
    handlers.finish();
  };

  // A method that is not one of the verbs we route (Node rejects most of
  // these before they reach the app, but the label must be bounded anyway).
  run({ method: 'FROB', route: { path: '/probe' }, baseUrl: '' }, 200);
  run({ method: 'TRACE', route: { path: '/probe' }, baseUrl: '' }, 200);
  // A status code outside the valid range must not become a label value.
  run({ method: 'GET', route: { path: '/probe' }, baseUrl: '' }, 9999);
  run({ method: 'GET', route: { path: '/probe' }, baseUrl: '' }, 'garbage');

  const text = metrics.render();
  assert.ok(!text.includes('method="FROB"'), 'unknown method collapsed');
  assert.ok(!text.includes('status="9999"'), 'impossible status collapsed');
  assert.ok(!text.includes('status="garbage"'), 'non-numeric status collapsed');
  assert.ok(text.includes('method="other"'), 'the bounded fallback series exists');

  const methods = new Set();
  const statuses = new Set();
  for (const line of text.split('\n')) {
    const m = line.match(/^http_requests_total\{(.*)\} /);
    if (!m) continue;
    const labels = Object.fromEntries(parseSample(line).labels);
    if (labels.path === '/probe') { methods.add(labels.method); statuses.add(labels.status); }
  }
  assert.deepEqual([...methods].sort(), ['GET', 'other']);
  assert.deepEqual([...statuses].sort(), ['200', 'other']);
});

test('cardinality: requests that never reach a route are all "unmatched"', () => {
  const mw = metrics.httpRequestMiddleware();
  const fire = (req, statusCode = 404) => {
    const handlers = {};
    const res = { statusCode, on: (event, cb) => { handlers[event] = cb; } };
    mw(req, res, () => {});
    handlers.finish();
  };
  fire({ method: 'GET', baseUrl: '', path: '/totally/unknown' });            // no req.route
  fire({ method: 'POST', baseUrl: '', path: '/another/one?token=abc' });
  fire({ method: 'GET', baseUrl: '', route: { path: /^\/regex$/ } });       // RegExp route
  fire({ method: 'GET', baseUrl: '', route: { path: 42 } });                // garbage

  const paths = pathLabels();
  assert.ok(paths.has('unmatched'), [...paths].join(', '));
  for (const v of paths) {
    assert.ok(!v.includes('unknown') && !v.includes('token=') && !v.includes('/another'),
      `a raw URL reached the label set: ${v}`);
  }
});
