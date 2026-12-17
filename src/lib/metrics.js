// src/lib/metrics.js
// Dependency-free Prometheus-style metrics (no prom-client needed).
// Exposed as text/plain at GET /metrics.

const startedAt = Date.now();

const counters = new Map(); // name{label} -> number
const gauges = new Map();   // name{label} -> number
const histograms = new Map(); // name{label} -> {buckets: number[], sum, count}

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

function key(name, labels = {}) {
  const parts = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${String(v).replace(/"/g, '\\"')}"`);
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

function render() {
  const lines = [];

  lines.push('# HELP process_uptime_seconds Seconds since process start.');
  lines.push('# TYPE process_uptime_seconds gauge');
  lines.push(`process_uptime_seconds ${((Date.now() - startedAt) / 1000).toFixed(0)}`);

  for (const [k, v] of counters) {
    lines.push(`# TYPE ${k.split('{')[0]} counter`);
    lines.push(`${k} ${v}`);
  }
  for (const [k, v] of gauges) {
    lines.push(`# TYPE ${k.split('{')[0]} gauge`);
    lines.push(`${k} ${v}`);
  }
  for (const [k, h] of histograms) {
    const base = k.split('{')[0];
    const labelsStr = k.slice(base.length); // "" or "{a="b"}"
    const lbl = (extra) => {
      if (!labelsStr) return `{${extra}}`;
      return `{${labelsStr.slice(1, -1)}${extra ? ',' + extra : ''}}`;
    };
    lines.push(`# TYPE ${base} histogram`);
    DEFAULT_BUCKETS.forEach((b, i) => lines.push(`${base}_bucket${lbl(`le="${b}"`)} ${h.buckets[i]}`));
    lines.push(`${base}_bucket${lbl('le="+Inf"')} ${h.count}`);
    lines.push(`${base}_sum${labelsStr} ${h.sum}`);
    lines.push(`${base}_count${labelsStr} ${h.count}`);
  }

  return lines.join('\n') + '\n';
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

function httpRequestMiddleware() {
  return (req, res, next) => {
    const endStart = process.hrtime.bigint();
    res.on('finish', () => {
      const seconds = Number(process.hrtime.bigint() - endStart) / 1e9;
      // Base path + declared route (e.g. "/users" + "/:id"), never the raw URL,
      // and strip ids so label cardinality stays bounded.
      const route = (req.baseUrl || '') + (req.route ? req.route.path : req.path);
      const normalized = route
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
        .replace(/\/\d+(?=\/|$)/g, '/:id');
      inc('http_requests_total', { method: req.method, path: normalized, status: String(res.statusCode) });
      observe('http_request_duration_seconds', { method: req.method, path: normalized }, seconds);
    });
    next();
  };
}

module.exports = { inc, setGauge, observe, render, httpRequestMiddleware, bounded };
