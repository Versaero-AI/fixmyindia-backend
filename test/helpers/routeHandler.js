// test/helpers/routeHandler.js — extract a route's terminal handler from an
// Express router so unit tests can drive it directly with mock req/res objects
// (used by the Phase 2 M1 failure-injection tests: no HTTP server, no real
// database — the Prisma client is replaced in require.cache by each test).
const path = require('path');

// Find `router.stack`'s layer for METHOD + routePath and return the LAST
// handler in its stack (Express puts route handlers after middleware).
function routeHandler(router, method, routePath) {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === routePath && l.route.methods[method]
  );
  if (!layer) {
    const available = router.stack
      .filter((l) => l.route)
      .map((l) => `${Object.keys(l.route.methods).join(',').toUpperCase()} ${l.route.path}`);
    throw new Error(
      `Route ${method.toUpperCase()} ${routePath} not found on router. Available: ${available.join(' | ')}`
    );
  }
  const handlers = layer.route.stack.map((s) => s.handle);
  return handlers[handlers.length - 1];
}

// Minimal express-like response recorder.
function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined,
    headers: {},
    finished: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.finished = true;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
    getHeader(k) {
      return this.headers[k];
    },
    end() {
      this.finished = true;
      return this;
    }
  };
  return res;
}

// Minimal express-like request for a terminal route handler.
function mockReq({ params = {}, body = {}, query = {}, user = null, id = 'test-req-id', method = 'GET', originalUrl = '/' } = {}) {
  return {
    method,
    originalUrl,
    params,
    body,
    query,
    user,
    id,
    log: { info() {}, error() {}, warn() {}, debug() {}, child() { return this; } },
    get() {
      return undefined;
    }
  };
}

// Replace a module in require.cache BEFORE the module under test is
// required, so its `require(...)` receives `exports` instead of executing
// the real file (no DB, no Redis, no MQTT). Pass an ALREADY-RESOLVED path
// (call `require.resolve(...)` from the calling test file so the specifier
// is interpreted relative to that file, not to this helper).
function stubModule(resolvedPath, exports) {
  require.cache[resolvedPath] = {
    id: resolvedPath,
    filename: resolvedPath,
    loaded: true,
    exports,
    children: [],
    paths: [],
    parent: null
  };
  return resolvedPath;
}

// A callable no-op stand-in for any CommonJS export shape: property access
// returns another no-op, calls resolve to undefined. Useful for stubbing
// infrastructure modules (redis/mqtt) whose exact export names vary.
function noopProxy() {
  const noop = new Proxy(function noopFn() {}, {
    get(_t, prop) {
      if (prop === Symbol.toPrimitive || prop === 'toString') return () => '[noop]';
      if (prop === 'then') return undefined; // never look thenable
      return noop;
    },
    apply() {
      return undefined;
    }
  });
  return noop;
}

module.exports = { routeHandler, mockRes, mockReq, stubModule, noopProxy, path };
