// test/phase1.storage-permissions.unit.test.js
//
// Regression coverage for the Phase 1 closure finding "documented upload
// directory permissions vs actual boot-time behaviour" (README §9.11 /
// PHASE_1_CLOSURE_REPORT.md).
//
// Before the fix, ensureUploadDirs() only mkdir'd with modes (masked by the
// umask and IGNORED for directories that already exist) and chmod'd only
// private/ — so:
//   * a wrong mode on uploads/ or public/ survived every restart,
//   * wrong FILE modes were never corrected at boot at all,
//   * README's "the app re-asserts 0755/0700 (and file 0644/0600) at boot"
//     was false.
//
// After the fix, ensureUploadDirs() chmods all three directories and
// re-asserts 0644/0600 for every regular file directly inside public/ and
// private/, best-effort, while deliberately never touching legacy root files
// (their visibility is unclassified) and never following symlinks.
//
// The test runs against the REAL repo uploads/ tree (that is what boots), so
// it creates uniquely-named sentinel files, restores everything in a finally
// block, and never reads or alters any pre-existing upload. No database, no
// network — pure unit test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  UPLOADS_ROOT,
  PUBLIC_DIR,
  PRIVATE_DIR,
  ensureUploadDirs
} = require('../src/modules/storage/paths');

const RUN = `${process.pid}-${Date.now()}`;
const SENTINELS = [];
const EXTERNAL = [];

function modeOf(p) {
  return fs.statSync(p).mode & 0o777;
}

function putSentinel(dir, name, mode) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, 'perm-test-sentinel', { mode: 0o600 });
  fs.chmodSync(p, mode); // explicit — umask must not influence the fixture
  SENTINELS.push(p);
  return p;
}

function restoreAll() {
  // Re-assert the documented posture (also what a boot would do), then drop
  // every sentinel this test created. Pre-existing files are never touched:
  // only our own uniquely-named sentinels are in SENTINELS/EXTERNAL.
  try { ensureUploadDirs(); } catch { /* best effort */ }
  for (const p of SENTINELS.splice(0)) {
    try { fs.unlinkSync(p); } catch { /* already gone */ }
  }
  for (const p of EXTERNAL.splice(0)) {
    try { fs.unlinkSync(p); } catch { /* already gone */ }
  }
}

test('ensureUploadDirs: existing directories with WRONG modes are corrected at boot', () => {
  try {
    // Simulate a restored/tampered volume: every directory in the wrong mode.
    fs.chmodSync(UPLOADS_ROOT, 0o770);
    fs.chmodSync(PUBLIC_DIR, 0o770);
    fs.chmodSync(PRIVATE_DIR, 0o755);

    ensureUploadDirs(); // the exact call server.js makes at startup

    assert.equal(modeOf(UPLOADS_ROOT), 0o755, 'uploads root re-asserted to 0755');
    assert.equal(modeOf(PUBLIC_DIR), 0o755, 'public/ re-asserted to 0755');
    assert.equal(modeOf(PRIVATE_DIR), 0o700, 'private/ re-asserted to 0700');
  } finally {
    restoreAll();
  }
});

test('ensureUploadDirs: wrong FILE modes inside public/ and private/ are corrected', () => {
  try {
    // A private file made world-readable and a public file locked down —
    // both are the wrong posture and must be re-asserted.
    const pub = putSentinel(PUBLIC_DIR, `permtest-public-${RUN}.png`, 0o600);
    const priv = putSentinel(PRIVATE_DIR, `permtest-private-${RUN}.png`, 0o644);

    ensureUploadDirs();

    assert.equal(modeOf(pub), 0o644, 'public files re-asserted to 0644');
    assert.equal(modeOf(priv), 0o600, 'private files re-asserted to 0600');
    // contents untouched — permission repair must never rewrite bytes
    assert.equal(fs.readFileSync(pub, 'utf8'), 'perm-test-sentinel', 'bytes unchanged');
    assert.equal(fs.readFileSync(priv, 'utf8'), 'perm-test-sentinel', 'bytes unchanged');
  } finally {
    restoreAll();
  }
});

test('ensureUploadDirs: legacy ROOT files are deliberately left untouched', () => {
  try {
    // Root files are pre-split uploads whose visibility is not yet classified
    // — boot must not silently change their mode (README §9.11 layout).
    const legacy = putSentinel(UPLOADS_ROOT, `permtest-legacy-${RUN}.bin`, 0o600);

    ensureUploadDirs();

    assert.equal(modeOf(legacy), 0o600, 'legacy root file mode unchanged');
  } finally {
    restoreAll();
  }
});

test('ensureUploadDirs: symlinks inside public/private are never touched or followed', () => {
  try {
    // Target lives OUTSIDE the uploads tree: if the walk ever chmod'd through
    // a symlink, this target's mode would change.
    const external = path.join(os.tmpdir(), `permtest-external-${RUN}`);
    fs.writeFileSync(external, 'outside', { mode: 0o600 });
    EXTERNAL.push(external);

    const link = path.join(PUBLIC_DIR, `permtest-link-${RUN}`);
    fs.symlinkSync(external, link);
    SENTINELS.push(link);

    ensureUploadDirs();

    assert.equal(modeOf(external), 0o600, 'symlink target outside the tree is untouched');
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the symlink itself still exists');
  } finally {
    restoreAll();
  }
});

test('ensureUploadDirs: re-assertion is idempotent (second boot changes nothing)', () => {
  try {
    ensureUploadDirs();
    const before = {
      root: modeOf(UPLOADS_ROOT),
      pub: modeOf(PUBLIC_DIR),
      priv: modeOf(PRIVATE_DIR)
    };
    ensureUploadDirs();
    assert.deepEqual(
      { root: modeOf(UPLOADS_ROOT), pub: modeOf(PUBLIC_DIR), priv: modeOf(PRIVATE_DIR) },
      before,
      'a second boot leaves the documented modes in place'
    );
    assert.deepEqual(before, { root: 0o755, pub: 0o755, priv: 0o700 }, 'documented modes');
  } finally {
    restoreAll();
  }
});
