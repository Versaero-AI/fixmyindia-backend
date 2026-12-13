// src/lib/logger.js
// Minimal structured JSON logger with levels and request/child context.
// Swap the transport later (pino etc.) without touching call sites.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const threshold = LEVELS[process.env.LOG_LEVEL] || LEVELS.info;

function write(level, bindings, args) {
  if (LEVELS[level] < threshold) return;

  // A leading plain object is treated as structured bindings:
  //   log.info({ mod: 'http' }, 'listening on', port)
  let merged = bindings;
  let rest = args;
  if (args.length && args[0] && typeof args[0] === 'object' && !(args[0] instanceof Error) && !Array.isArray(args[0])) {
    merged = { ...bindings, ...args[0] };
    rest = args.slice(1);
  }

  const record = {
    time: new Date().toISOString(),
    level,
    msg: rest
      .map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack || a.message : JSON.stringify(a)))
      .join(' '),
    ...merged
  };

  // Keep the last arg if it's an Error, so stacks are machine-readable
  const last = rest[rest.length - 1];
  if (last instanceof Error) record.err = { message: last.message, stack: last.stack };

  const line = JSON.stringify(record);
  if (level === 'error') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

function create(bindings = {}) {
  return {
    level: process.env.LOG_LEVEL || 'info',
    debug: (...a) => write('debug', bindings, a),
    info: (...a) => write('info', bindings, a),
    warn: (...a) => write('warn', bindings, a),
    error: (...a) => write('error', bindings, a),
    child: (extra) => create({ ...bindings, ...extra })
  };
}

module.exports = create();
module.exports.create = create;
module.exports.LEVELS = LEVELS;

// Strip credentials from a connection URL before it reaches a log line.
// REDIS_URL / MQTT_URL / DATABASE_URL routinely embed passwords — never log
// them verbatim. Returns '<invalid-url>' for unparsable input.
module.exports.redactUrl = function redactUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (u.password) u.password = '***';
    if (u.username) u.username = '***';
    return u.toString();
  } catch {
    return '<invalid-url>';
  }
};
