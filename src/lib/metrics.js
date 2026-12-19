// src/lib/metrics.js
// Dependency-free Prometheus-style metrics (no prom-client needed).
// Exposed as text/plain at GET /metrics (API) and at GET /metrics on the
// ws-server's own HTTP server.
//
// Two invariants this module owns (M3 review findings 2 and 3):
//
//   CARDINALITY — Prometheus creates one time series per DISTINCT label
//   combination, so a label whose value we do not control is a memory leak
//   in this process and a cardinality bomb for the scraper. Every label must
//   therefore come from a bounded set: `httpRequestMiddleware()` labels by
//   REGISTERED ROUTE TEMPLATE (or the fixed `unmatched`), never by the raw
//   URL, and bounds method/status through `bounded()`.
//
//   EXPOSITION — the text format wants `# HELP`/`# TYPE` exactly once per
//   metric family with that family's samples after it, and label values and
//   help text escaped per the format spec. `render()` groups by family and
//   escapes on the way out.

const startedAt = Date.now();

const counters = new Map(); // name{label} -> number
const gauges = new Map();   // name{label} -> number
const histograms = new Map(); // name{label} -> {buckets: number[], sum, count}

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

// --- escaping --------------------------------------------------------------

/**
 * Label values are wrapped in double quotes, where the format requires
 * backslash, double quote and line feed to be escaped. Every other control
 * character is meaningless to a line-based parser (a raw CR/FF would corrupt
 * the sample), so it is stripped.
 *
 * @param {any} value raw label value
 * @returns {string} a value that always keeps its sample on ONE line
 */
function escapeLabelValue(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    // Remaining C0 controls (TAB, CR, …) plus DEL. The line feed handled
    // above is by now the two characters `\` + `n`, so it survives here.
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
}

/**
 * `# HELP` text: only backslash and line feed are escapable there — a double
 * quote is an ordinary character in help text.
 *
 * @param {any} text help sentence
 * @returns {string} escaped help text
 */
function escapeHelp(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function key(name, labels = {}) {
  const parts = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`);
  return parts.length ? `${name}{${parts.join(',')}}` : name;
}

function inc(name, labels = {}, value = 1) {
  const k = key(name, labels);
  counters.set(k, (counters.get(k) || 0) + value);
}

function setGauge(name, labels = {}, value) {
  gauges.set(key(name, labels), value);
}

function observe(name, labels = {}, value) {
  const k = key(name, labels);
  let h = histograms.get(k);
  if (!h) {
    h = { buckets: new Array(DEFAULT_BUCKETS.length).fill(0), sum: 0, count: 0 };
    histograms.set(k, h);
  }
  h.sum += value;
  h.count += 1;
  for (let i = 0; i < DEFAULT_BUCKETS.length; i++) {
    if (value <= DEFAULT_BUCKETS[i]) h.buckets[i] += 1;
  }
}

// --- exposition ------------------------------------------------------------

// HELP text per metric family. `render()` emits `# HELP` exactly once per
// family, so the sentence lives here instead of next to the sample. Every
// family the application emits must have an entry (asserted by
// test/metrics.exposition.unit.test.js); anything else — a test metric, or a
// future family whose docs have not caught up yet — falls back to a sentence
// derived from the name, so no family is ever emitted without HELP.
const HELP_TEXT = Object.freeze({
  process_uptime_seconds: 'Seconds since the process started.',
  http_requests_total: 'HTTP requests handled, by route template, method and status.',
  http_request_duration_seconds: 'HTTP request latency in seconds, by route template and method.',
  http_errors_total: 'Unhandled errors passed to the Express error handler.',
  auth_otp_total: 'OTP operations attempted, by kind and result.',
  auth_login_total: 'Login attempts, by result.',
  rate_limit_decisions_total: 'Rate-limit decisions taken, by limiter and verdict.',
  file_access_total: 'File access attempts, by result.',
  notify_failures_total: 'Notification deliveries that failed, by stage.',
  notification_outbox_jobs_total: 'Durable notification outbox jobs, by terminal or retry result.',
  redis_up: 'Redis connectivity per client (1 = reachable, 0 = not).',
  mqtt_up: 'MQTT broker connectivity (1 = connected, 0 = not).',
  ws_handshake_total: 'WebSocket handshake attempts, by outcome and HTTP status.',
  ws_connections_total: 'WebSocket connections accepted.',
  ws_active_connections: 'WebSocket connections currently open on this node.',
  ws_nodes_total: 'WebSocket nodes that have registered (per-process gauge).',
  ws_events_sent_total: 'WebSocket events published for fan-out to this node.',
  ws_resumes_total: 'WebSocket sessions resumed.',
  ws_acks_total: 'WebSocket client acknowledgements, by acknowledged event.'
});

function helpFor(family) {
  return HELP_TEXT[family] || `${family.replace(/_/g, ' ')}.`;
}

/** Metric family of a series key: the name, before its label set. */
function familyOf(seriesKey) {
  const brace = seriesKey.indexOf('{');
  return brace === -1 ? seriesKey : seriesKey.slice(0, brace);
}

/**
 * Prometheus text exposition.
 *
 * One block per metric family, in first-seen order: `# HELP`, `# TYPE`, then
 * every sample of that family — never one TYPE line per label combination,
 * and never a sample of family B between family A's metadata and its samples.
 *
 * @param {{uptime?: boolean}} [options] `uptime: false` skips the synthetic
 *   uptime gauge so tests can assert the truly-empty registry output;
 *   application code always calls `render()` with no arguments.
 * @returns {string} exposition text (always newline-terminated, '' when
 *   nothing at all is registered)
 */
function render(options = {}) {
  const withUptime = options.uptime !== false;
  const blocks = [];
  const byFamily = new Map();
  const block = (family, type) => {
    let b = byFamily.get(family);
    if (!b) {
      b = { family, type, samples: [] };
      byFamily.set(family, b);
      blocks.push(b);
    }
    // The same family registered as two types would be a bug at the call
    // site. The FIRST type wins so the output stays parseable instead of
    // shipping contradictory metadata for one family.
    return b;
  };

  if (withUptime) {
    block('process_uptime_seconds', 'gauge')
      .samples.push(`process_uptime_seconds ${((Date.now() - startedAt) / 1000).toFixed(0)}`);
  }

  for (const [series, value] of counters) {
    block(familyOf(series), 'counter').samples.push(`${series} ${value}`);
  }
  for (const [series, value] of gauges) {
    block(familyOf(series), 'gauge').samples.push(`${series} ${value}`);
  }
  for (const [series, h] of histograms) {
    const base = familyOf(series);
    const labelsStr = series.slice(base.length); // "" or `{p="x"}`
    const withLe = (le) => (labelsStr
      ? `{${labelsStr.slice(1, -1)},le="${le}"}`
      : `{le="${le}"}`);
    const b = block(base, 'histogram');
    DEFAULT_BUCKETS.forEach((bound, i) => b.samples.push(`${base}_bucket${withLe(bound)} ${h.buckets[i]}`));
    b.samples.push(`${base}_bucket${withLe('+Inf')} ${h.count}`);
    b.samples.push(`${base}_sum${labelsStr} ${h.sum}`);
    b.samples.push(`${base}_count${labelsStr} ${h.count}`);
  }

  if (blocks.length === 0) return '';

  const lines = [];
  for (const b of blocks) {
    lines.push(`# HELP ${b.family} ${escapeHelp(helpFor(b.family))}`);
    lines.push(`# TYPE ${b.family} ${b.type}`);
    for (const sample of b.samples) lines.push(sample);
  }
  return `${lines.join('\n')}\n`;
}

// --- app-specific helpers -------------------------------------------------

/**
 * Bounded label values (control C-19): every label that can take a value we
 * do not control (a new status, an unexpected error code, a future enum
 * value) must be collapsed into a known set. One time series exists per
 * DISTINCT label combination, so an unbounded label is a memory leak and a
 * cardinality bomb for the scraper. Callers pass their documented value set;
 * anything outside it becomes `fallback` (default 'other').
 *
 * @param {any} value raw label value
 * @param {readonly string[]} allowed documented values for this label
 * @param {string} [fallback] bucket for anything unexpected
 * @returns {string} a value guaranteed to be inside `allowed` or `fallback`
 */
function bounded(value, allowed, fallback = 'other') {
  const v = String(value);
  return allowed.includes(v) ? v : fallback;
}

// The only values the `method` label may take. `req.method` comes from the
// request line, so it is bounded through `bounded()` — anything outside the
// verbs we route collapses to `other` instead of opening a new series.
const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/**
 * `status` is produced by us, but it is still clamped to the valid HTTP
 * range so a corrupt value can never become a new label value.
 *
 * @param {any} statusCode response status
 * @returns {string} the status as a label value, or 'other'
 */
function statusLabel(statusCode) {
  return Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599
    ? String(statusCode)
    : 'other';
}

/**
 * The `path` label — the REGISTERED route template only.
 *
 * `req.route.path` is written in source code, so the label set is bounded by
 * construction and endpoint-level observability is preserved
 * (`/auth` + `/request-otp` stays `/auth/request-otp`, `/:id` keeps the
 * placeholder). Anything the router did not match — 404s, requests that never
 * reached a route — becomes the fixed `unmatched` series. The raw URL is
 * never used: it is attacker-controlled, so one series per distinct path
 * (paths, query strings, ids, tokens) would grow without bound.
 *
 * @param {object} req express request
 * @returns {string} a bounded path label value
 */
function routeLabel(req) {
  if (!req || !req.route) return 'unmatched';
  const routePath = req.route.path;
  const base = typeof req.baseUrl === 'string' ? req.baseUrl : '';
  if (typeof routePath === 'string') return base + routePath;
  // `app.get(['/a', '/b'], …)` — still authored in source, so joining the
  // alternatives keeps the label bounded and the endpoint visible.
  if (Array.isArray(routePath) && routePath.every((p) => typeof p === 'string')) {
    return base + routePath.join('|');
  }
  // RegExp route paths are authored in source too, but their source text is
  // not a useful label — group them with the unmatched traffic.
  return 'unmatched';
}

function httpRequestMiddleware() {
  return (req, res, next) => {
    const endStart = process.hrtime.bigint();
    res.on('finish', () => {
      const seconds = Number(process.hrtime.bigint() - endStart) / 1e9;
      const method = bounded(req.method, HTTP_METHODS);
      const path = routeLabel(req);
      inc('http_requests_total', { method, path, status: statusLabel(res.statusCode) });
      observe('http_request_duration_seconds', { method, path }, seconds);
    });
    next();
  };
}

module.exports = {
  inc,
  setGauge,
  observe,
  render,
  httpRequestMiddleware,
  bounded,
  // Exported for tests and documentation: the families this module documents
  // HELP text for (see HELP_TEXT above).
  HELP_TEXT
};
