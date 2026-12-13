// test/metrics.test.js — Prometheus text exposition sanity checks.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const metrics = require('../src/lib/metrics');

describe('metrics', () => {
  test('counters render as prometheus lines', () => {
    metrics.inc('test_counter_total', { a: 'b' }, 2);
    const out = metrics.render();
    assert.match(out, /test_counter_total\{a="b"\} 2/);
  });

  test('gauge renders', () => {
    metrics.setGauge('test_gauge', {}, 7);
    assert.match(metrics.render(), /test_gauge 7/);
  });

  test('histogram renders buckets, sum and count', () => {
    metrics.observe('test_hist_seconds', { p: 'x' }, 0.03);
    metrics.observe('test_hist_seconds', { p: 'x' }, 1.5);
    const out = metrics.render();
    assert.match(out, /test_hist_seconds_bucket\{p="x",le="0.05"\} 1/);
    assert.match(out, /test_hist_seconds_bucket\{p="x",le="\+Inf"\} 2/);
    assert.match(out, /test_hist_seconds_count\{p="x"\} 2/);
    assert.match(out, /test_hist_seconds_sum\{p="x"\} 1\.53/);
  });

  test('labels with quotes do not break exposition', () => {
    metrics.inc('test_quoted_total', { v: 'we"ird' });
    const line = metrics.render().split('\n').find((l) => l.startsWith('test_quoted_total'));
    assert.ok(line);
    assert.match(line, /v="we\\"ird"/);
  });

  test('uptime is present', () => {
    assert.match(metrics.render(), /process_uptime_seconds \d+/);
  });
});
