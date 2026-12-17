// test/pm2.config.unit.test.js — M3 review finding 5 (PM2 dependency and
// deployment documentation).
//
// Finding 5: `start:pm2` invoked PM2 while PM2 was declared nowhere — not in
// `dependencies`, not in `devDependencies`, not in the README. A clean
// machine following the repository's own scripts would fail with
// "pm2: command not found", and the script also omitted `--env production`,
// so even with PM2 installed it would have booted the API in DEVELOPMENT mode
// (ecosystem.config.cjs documents the flag on its first line).
//
// Decision under test: PM2 is a HOST-level tool, installed globally in the
// supported major (7.x) and documented in README §9.13 — it is deliberately
// NOT a package dependency, because the Docker image runs `node` directly and
// `npm ci --omit=dev` would otherwise ship a process manager the container
// never uses. These assertions keep the script, the ecosystem file and the
// documentation from drifting apart again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf8');
const pkg = JSON.parse(read('package.json'));
const readme = read('README.md');
const ecosystemSource = read('ecosystem.config.cjs');

test('ecosystem.config.cjs is syntactically valid', () => {
  const r = spawnSync(process.execPath, ['--check', path.join(REPO_ROOT, 'ecosystem.config.cjs')], {
    encoding: 'utf8'
  });
  assert.equal(r.status, 0, `node --check failed:\n${r.stderr}`);
});

test('ecosystem.config.cjs has the documented production shape', () => {
  const cfg = require('../ecosystem.config.cjs');
  assert.ok(Array.isArray(cfg.apps) && cfg.apps.length === 2, 'exactly two apps');

  const api = cfg.apps.find((a) => a.name === 'fixmyindia-api');
  const ws = cfg.apps.find((a) => a.name === 'fixmyindia-ws');
  assert.ok(api, 'the API app is declared');
  assert.ok(ws, 'the WebSocket app is declared');

  for (const [name, app, script] of [
    ['fixmyindia-api', api, 'src/server.js'],
    ['fixmyindia-ws', ws, 'ws-server.js']
  ]) {
    assert.equal(app.script, script, `${name} runs ${script}`);
    assert.equal(app.exec_mode, 'cluster', `${name} runs clustered`);
    assert.equal(app.autorestart, true, `${name} is supervised`);
    assert.ok(Number.isInteger(app.max_restarts) && app.max_restarts > 0 && app.max_restarts <= 10,
      `${name} restarts are bounded (no infinite crash loop)`);
    assert.ok(app.restart_delay > 0, `${name} backs off between restarts`);
    assert.match(String(app.max_memory_restart), /^\d+M$/, `${name} has a memory ceiling`);
    assert.equal(app.env.NODE_ENV, 'development', `${name} dev env is explicit`);
    assert.equal(app.env_production.NODE_ENV, 'production',
      `${name} production env is explicit`);
  }

  // Graceful reload: the API must drain in-flight requests before exit.
  assert.ok(api.kill_timeout > 0, 'the API drains before being killed');
  assert.ok(api.listen_timeout > 0, 'the API waits to be re-listening');
});

test('start:pm2 boots PRODUCTION, not the development environment', () => {
  const start = pkg.scripts['start:pm2'];
  assert.equal(typeof start, 'string');
  assert.ok(start.includes('ecosystem.config.cjs'), 'starts the ecosystem file');
  assert.ok(start.includes('--env production'),
    'must pass --env production — without it PM2 merges `env` (NODE_ENV=development) '
    + 'and boots a production host in dev mode');
  assert.equal(pkg.scripts['stop:pm2'].includes('ecosystem.config.cjs'), true);

  // The ecosystem file's own documented usage must say the same thing, so the
  // script and the file cannot drift apart.
  assert.match(ecosystemSource, /pm2 start ecosystem\.config\.cjs --env production/);
});

test('PM2 is a documented host tool, not a package dependency', () => {
  assert.ok(!('pm2' in (pkg.dependencies || {})),
    'pm2 must stay out of dependencies — it would be installed into the production image by npm ci --omit=dev');
  assert.ok(!('pm2' in (pkg.devDependencies || {})),
    'pm2 is installed once per host, not per checkout (README §9.13)');
  assert.equal(JSON.stringify(pkg).includes('"pm2"'), false,
    'no pm2 entry anywhere in package.json');
});

test('README documents the install, the version and a clean-environment procedure', () => {
  assert.match(readme, /npm install -g pm2@7/,
    'the global install command for the supported major is documented');
  assert.match(readme, /Supported version: PM2 7\.x/,
    'the supported PM2 major version is documented');
  assert.match(readme, /### 9\.13 Running the Processes with PM2/,
    'PM2 has its own documented section');
  assert.match(readme, /npm run start:pm2/,
    'the documented procedure uses the repository script');
  assert.match(readme, /npm ci/, 'the procedure starts from a clean checkout');
  assert.match(readme, /pm2 startup/, 'the procedure covers surviving a reboot');
  assert.match(readme, /pm2 --version/, 'the procedure verifies the installed version');
  assert.match(readme, /not a dependency of this repository/,
    'the reason PM2 is not a package dependency is recorded');
  // The docs must explain WHY the flag matters, not merely pass it.
  assert.match(readme, /`--env production` is not optional/,
    'the dev-mode trap is called out explicitly');
});
