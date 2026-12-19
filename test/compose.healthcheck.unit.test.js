// test/compose.healthcheck.unit.test.js — M3 review findings 1 & 4.
//
// Finding 1 (healthcheck mismatch): the shared Dockerfile HEALTHCHECK probed
//   `GET /healthz` on `$PORT||4000`. The `ws` container runs `ws-server.js`,
//   which serves exactly one HTTP route (`GET /metrics`) and answers 404 to
//   everything else — so the WS container was probed on the wrong port AND on
//   a path that cannot exist there, i.e. permanently unhealthy. This file
//   pins the corrected, service-specific probes AND executes them for real
//   against a local stub (200, 404 and connection-refused), so a regression
//   cannot pass silently.
//
// Finding 4 (compose healthchecks): healthchecks must exist for every
//   service, must be service-specific, must not create a dependency cycle,
//   must keep the optional MQTT broker out of the startup gate, and must not
//   publish any internal port.
//
// Everything here is static + local-process: no container, no external
// network, no dependency added (the repository has no YAML parser, so service
// blocks are extracted structurally from the file's own indentation).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf8');

/** The raw text of one top-level service block (2-space indentation). */
function serviceBlock(file, name) {
  const lines = read(file).split('\n');
  const start = lines.indexOf(`  ${name}:`);
  assert.notEqual(start, -1, `${file} has no service "${name}"`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}\S/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}

/** The `condition:` of one `depends_on` entry inside a service block. */
function dependsCondition(block, dependency) {
  const marker = `\n      ${dependency}:`;
  const idx = block.indexOf(marker);
  if (idx === -1) return null;
  const m = /condition:\s*(\S+)/.exec(block.slice(idx + marker.length));
  return m ? m[1] : null;
}

/** The exact `node -e` expression a healthcheck runs (exec form). */
function probeExpression(block) {
  const m = block.match(/^\s+-\s+"(fetch\(.*\))"$/m);
  assert.ok(m, `no fetch-based healthcheck found in block:\n${block}`);
  return m[1];
}

/** Run a probe expression the way Docker would (exec form, env provided).
 *
 * ASYNC on purpose: the stub servers live in THIS process, and a synchronous
 * spawn would block the event loop that has to answer the probe's request —
 * the child would wait forever for a 200 that can never be written.
 */
function runProbe(expression, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', expression], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.resume();
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`probe timed out after 15s (stderr: ${stderr.trim()})`));
    }, 15000);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
}

/**
 * Local stand-in for the two processes.
 *   mode 'ok'   — /healthz and /metrics answer 200 (both processes healthy)
 *   mode '404'  — every path answers 404 (what ws-server does for /healthz)
 */
function startStub(mode) {
  const server = http.createServer((req, res) => {
    const ok = mode === 'ok' && (req.url === '/healthz' || req.url === '/metrics');
    if (ok) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"Not Found"}');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const stop = (server) => new Promise((resolve) => {
  server.closeAllConnections();
  server.close(() => resolve());
});

/** A port that nothing is listening on (bind, read, release). */
async function freePort() {
  const s = await startStub('ok');
  const { port } = s.address();
  await stop(s);
  return port;
}

// ===========================================================================
// Service-specific healthchecks exist and target the right endpoint
// ===========================================================================

test('compose: every service declares a healthcheck (production file)', () => {
  for (const svc of ['postgres', 'redis', 'mosquitto', 'api', 'ws']) {
    const block = serviceBlock('docker-compose.yml', svc);
    assert.match(block, /\n\s+healthcheck:/, `${svc} must declare a healthcheck`);
    assert.match(block, /interval:\s*\d+s/, `${svc} needs an interval`);
    assert.match(block, /timeout:\s*\d+s/, `${svc} needs a timeout`);
    assert.match(block, /retries:\s*\d+/, `${svc} needs retries`);
    assert.match(block, /test:[\s\S]{0,80}?\bCMD\b/,
      `${svc} healthcheck must use CMD or CMD-SHELL`);
  }
});

test('compose: api and ws probes are service-specific and never swapped', () => {
  const apiProbe = probeExpression(serviceBlock('docker-compose.yml', 'api'));
  const wsProbe = probeExpression(serviceBlock('docker-compose.yml', 'ws'));

  assert.ok(apiProbe.includes('/healthz'), 'api must probe its liveness endpoint');
  assert.ok(!apiProbe.includes('/metrics'), 'api must not probe the ws endpoint');
  assert.ok(wsProbe.includes('/metrics'), 'ws must probe an endpoint it actually serves');
  assert.ok(!wsProbe.includes('/healthz'),
    'ws must never probe /healthz — ws-server answers 404 there, so it would be unhealthy forever');
  assert.notEqual(apiProbe, wsProbe, 'the two services must not share one probe');

  // Each probe reads its own port variable, so an operator override of the
  // published port cannot silently break liveness.
  assert.ok(apiProbe.includes('process.env.PORT'), 'api probe honours $PORT');
  assert.ok(wsProbe.includes('process.env.WS_PORT'), 'ws probe honours $WS_PORT');
  // Both must require a 2xx answer.
  assert.ok(apiProbe.includes('r.ok') && wsProbe.includes('r.ok'),
    'both probes accept only 2xx — a 404 is never healthy');
});

test('compose: the dev file gets the same service-specific probes', () => {
  const apiProbe = probeExpression(serviceBlock('docker-compose.dev.yml', 'api'));
  const wsProbe = probeExpression(serviceBlock('docker-compose.dev.yml', 'ws'));

  assert.ok(apiProbe.includes('/healthz'));
  assert.ok(wsProbe.includes('/metrics'));
  assert.ok(!wsProbe.includes('/healthz'));

  assert.match(serviceBlock('docker-compose.dev.yml', 'postgres'), /pg_isready/);
  assert.match(serviceBlock('docker-compose.dev.yml', 'redis'), /redis-cli/);
  assert.match(serviceBlock('docker-compose.dev.yml', 'mosquitto'), /mosquitto_pub/);
});

test('compose: app services bind in-container interfaces but production host ports stay loopback-only', () => {
  for (const file of ['docker-compose.yml', 'docker-compose.dev.yml']) {
    for (const name of ['api', 'ws']) {
      assert.match(
        serviceBlock(file, name),
        /\n\s+BIND_HOST:\s*0\.0\.0\.0/,
        `${file} ${name} must bind to the container interface so Docker port forwarding works`
      );
    }
  }

  const api = serviceBlock('docker-compose.yml', 'api');
  const ws = serviceBlock('docker-compose.yml', 'ws');
  assert.match(api, /127\.0\.0\.1:\$\{PORT:-4000\}:4000/,
    'the API cleartext port must only be reachable from the host reverse proxy');
  assert.match(ws, /127\.0\.0\.1:\$\{WS_PORT:-4001\}:4001/,
    'the WebSocket cleartext port must only be reachable from the host reverse proxy');
  assert.match(api, /TRUST_PROXY_HOPS:\s*"1"/,
    'the API trusts exactly the Nginx hop in production');
  assert.match(ws, /TRUST_PROXY_HOPS:\s*"1"/,
    'the WebSocket service trusts exactly the Nginx hop in production');
});

// ===========================================================================
// The probes actually behave: 200 healthy, 404 unhealthy, refused unhealthy
// ===========================================================================

test('probe behaviour: only a 2xx answer is healthy (never a 404, never a dead port)', async () => {
  const healthy = await startStub('ok');
  const notFound = await startStub('404');
  const dead = await freePort();
  const port = healthy.address().port;
  const nfPort = notFound.address().port;

  const apiProbe = probeExpression(serviceBlock('docker-compose.yml', 'api'));
  const wsProbe = probeExpression(serviceBlock('docker-compose.yml', 'ws'));

  try {
    // API against a healthy process → 0; against 404 → 1; dead port → 1.
    assert.equal(await runProbe(apiProbe, { PORT: String(port) }), 0, 'api probe passes on 200');
    assert.equal(await runProbe(apiProbe, { PORT: String(nfPort) }), 1, 'api probe fails on 404');
    assert.equal(await runProbe(apiProbe, { PORT: String(dead) }), 1, 'api probe fails when nothing listens');

    // WS against a healthy process → 0; against 404 (the /healthz answer) → 1;
    // dead port → 1.
    assert.equal(await runProbe(wsProbe, { WS_PORT: String(port) }), 0, 'ws probe passes on 200');
    assert.equal(await runProbe(wsProbe, { WS_PORT: String(nfPort) }), 1,
      'ws probe fails on 404 — a missing endpoint is not health');
    assert.equal(await runProbe(wsProbe, { WS_PORT: String(dead) }), 1, 'ws probe fails when nothing listens');
  } finally {
    await stop(healthy);
    await stop(notFound);
  }
});

test('Dockerfile: default probe is the API /healthz and stays overridable', () => {
  const m = read('Dockerfile').match(/HEALTHCHECK[\s\S]*?CMD node -e "([^"]+)"/);
  assert.ok(m, 'the image must ship a HEALTHCHECK');
  const expr = m[1];

  assert.ok(expr.includes("process.env.HEALTHCHECK_PATH||'/healthz'"),
    'the default target is the API liveness endpoint');
  assert.ok(expr.includes('process.env.HEALTHCHECK_PORT||process.env.PORT||4000'),
    'the default port is the API port');
  assert.ok(expr.includes('r.ok'), 'only a 2xx answer passes — a 404 is not healthy');
  assert.ok(expr.includes('HEALTHCHECK_PATH') && expr.includes('HEALTHCHECK_PORT'),
    'a ws container can select its own probe without editing the image');
});

test('Dockerfile: the healthcheck behaves correctly for both entrypoints', async () => {
  const expr = read('Dockerfile').match(/HEALTHCHECK[\s\S]*?CMD node -e "([^"]+)"/)[1];
  const healthy = await startStub('ok');
  const notFound = await startStub('404');
  const dead = await freePort();
  const port = healthy.address().port;

  try {
    // API entrypoint (the image default).
    assert.equal(await runProbe(expr, { PORT: String(port) }), 0, 'default probe passes on /healthz 200');
    assert.equal(await runProbe(expr, { PORT: String(notFound.address().port) }), 1, 'default probe fails on 404');
    assert.equal(await runProbe(expr, { PORT: String(dead) }), 1, 'default probe fails when nothing listens');

    // ws entrypoint selects its own probe — this is what compose relies on.
    assert.equal(
      await runProbe(expr, { HEALTHCHECK_PATH: '/metrics', HEALTHCHECK_PORT: String(port) }),
      0,
      'ws override probe passes on /metrics 200'
    );
    // The historical bug, restated: a ws container that only sets WS_PORT is
    // probed on port 4000, where nothing of this process listens.
    assert.equal(await runProbe(expr, { WS_PORT: String(port), PORT: String(dead), HEALTHCHECK_PORT: '' }), 1,
      'a ws container with no override must not silently report healthy');
  } finally {
    await stop(healthy);
    await stop(notFound);
  }
});

test('the probe targets really exist in the sources they claim to protect', () => {
  const ws = read('ws-server.js');
  assert.match(ws, /req\.method === 'GET' && url === '\/metrics'/,
    'the ws healthcheck target must exist in the ws-server source');
  assert.match(ws, /res\.writeHead\(404/,
    'every other ws path must be a 404 — the probe relies on that to fail');
  assert.match(read('src/server.js'), /app\.get\('\/healthz'/,
    'the api healthcheck target must exist in the API source');
});

// ===========================================================================
// Finding 4 — dependency graph, optional MQTT, no published internal ports
// ===========================================================================

test('compose: MQTT is optional — never a startup gate, never a cycle', () => {
  for (const name of ['api', 'ws']) {
    const block = serviceBlock('docker-compose.yml', name);
    assert.equal(dependsCondition(block, 'mosquitto'), 'service_started',
      `${name} must start the broker with service_started, not service_healthy`);
    assert.notEqual(dependsCondition(block, 'mosquitto'), 'service_healthy',
      `${name} must not wait for a healthy broker — an MQTT outage must not stop the API`);
    assert.equal(dependsCondition(block, 'postgres'), 'service_healthy',
      `${name} still waits for the database`);
    assert.equal(dependsCondition(block, 'redis'), 'service_healthy',
      `${name} still waits for Redis`);
  }

  // Nothing the API depends on depends back → no cycle is constructible.
  for (const svc of ['postgres', 'redis', 'mosquitto']) {
    assert.ok(!serviceBlock('docker-compose.yml', svc).includes('depends_on'),
      `${svc} must not depend on anything (dependency-cycle guard)`);
  }
});

test('compose: the MQTT probe authenticates without baking in the secret', () => {
  const mosq = serviceBlock('docker-compose.yml', 'mosquitto');
  const shell = mosq.match(/^\s+-\s+(mosquitto_pub .*)$/m);

  assert.match(mosq, /mosquitto_pub/, 'the broker must be probed with a real round trip');
  assert.ok(shell, 'the probe must be a CMD-SHELL mosquitto_pub invocation');

  // `allow_anonymous false` means an unauthenticated probe would report a
  // healthy broker as unhealthy — so the probe must authenticate, but the
  // credentials come from the CONTAINER environment (`$$VAR`, compose-escaped)
  // and never as a literal in the file.
  assert.ok(shell[1].includes('$$MQTT_USERNAME'), 'username comes from the container env');
  assert.ok(shell[1].includes('$$MQTT_PASSWORD'), 'password comes from the container env');
  assert.ok(!shell[1].includes('${MQTT_PASSWORD}'), 'the secret is not interpolated into the command');
  assert.ok(!/["'][^"']{8,}["']/.test(shell[1].replace(/\$\$\w+/g, '')),
    'no literal credential in the probe command');

  // …and the environment block supplies it as a REQUIRED value, like every
  // other consumer of this secret in the file (no defaulted credential).
  assert.match(mosq, /MQTT_PASSWORD:\s*\$\{MQTT_PASSWORD:\?/,
    'the broker gets the same required runtime secret as api/ws');
});

test('compose: no internal service port is published', () => {
  for (const svc of ['postgres', 'redis', 'mosquitto']) {
    const block = serviceBlock('docker-compose.yml', svc);
    assert.ok(!/^ {4}ports:/m.test(block), `${svc} must not publish a host port`);
  }
  // Exactly the two application ports exist in the whole file.
  const ports = read('docker-compose.yml').match(/^ {4}ports:$/gm) || [];
  assert.equal(ports.length, 2, `expected only api + ws ports, found ${ports.length}`);
});

test('compose: a healthy broker is never required for the API to be up', () => {
  // A healthcheck on an optional service is fine ONLY as long as nothing that
  // must stay available gates on it.
  for (const name of ['api', 'ws']) {
    assert.notEqual(dependsCondition(serviceBlock('docker-compose.yml', name), 'mosquitto'),
      'service_healthy', `nothing may wait on a healthy broker (${name})`);
  }
  // …while the broker still reports its own state for `docker compose ps`.
  assert.match(serviceBlock('docker-compose.yml', 'mosquitto'), /healthcheck:/);
});
