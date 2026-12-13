// src/lib/ws-auth.js
// WebSocket credential extraction and subprotocol negotiation.
//
// Kept as a pure module (no server, no sockets) so the rules are unit
// testable without binding a port.
//
// Token sources, in order of precedence:
//   1. `Authorization: Bearer <jwt>`   — native clients / curl / tests
//   2. `Sec-WebSocket-Protocol`        — browsers cannot set custom headers
//                                        on a WebSocket handshake, so the JWT
//                                        rides along as a subprotocol:
//                                          fixmyindia.v1, <jwt>
//   3. `?token=<jwt>` on the URL       — legacy clients (kept working, but
//                                        query strings end up in access logs,
//                                        so prefer 1 or 2)
//
// The negotiated subprotocol is ALWAYS the fixed string `fixmyindia.v1`
// (when the client offers it) — the token is never echoed back into the
// response header, where proxy/access logs would capture it.

const WS_PROTOCOL = 'fixmyindia.v1';

// A JWT is base64url segments separated by dots (header.payload.signature).
const JWT_LIKE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){1,2}$/;

function headerValue(req, name) {
  const v = req && req.headers ? req.headers[name] : undefined;
  return typeof v === 'string' ? v : null;
}

/**
 * Extract the bearer JWT from an upgrade request.
 * @returns {{ token: string|null, source: 'authorization'|'subprotocol'|'query'|null }}
 */
function extractToken(req) {
  if (!req || typeof req !== 'object') return { token: null, source: null };

  // 1) Authorization: Bearer <jwt>
  const auth = headerValue(req, 'authorization');
  if (auth) {
    const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (m) return { token: m[1], source: 'authorization' };
    // A non-Bearer Authorization header is a wrong scheme, not a missing
    // token — reject here so it never falls through to a weaker source.
    return { token: null, source: null };
  }

  // 2) Sec-WebSocket-Protocol: fixmyindia.v1, <jwt>
  const sp = headerValue(req, 'sec-websocket-protocol');
  if (sp) {
    const parts = sp.split(',').map((s) => s.trim()).filter(Boolean);
    const candidate = parts.find((p) => p !== WS_PROTOCOL && JWT_LIKE.test(p));
    if (candidate) return { token: candidate, source: 'subprotocol' };
    // Protocol offered but no JWT among the tokens — fall through to the
    // query string so header-only and query-only clients keep working.
  }

  // 3) legacy ?token=
  const rawUrl = typeof req.url === 'string' ? req.url : '';
  if (rawUrl) {
    try {
      const u = new URL(rawUrl, 'http://localhost');
      const t = u.searchParams.get('token');
      if (t) return { token: t, source: 'query' };
    } catch { /* unparseable URL — no token */ }
  }

  return { token: null, source: null };
}

/**
 * ws `handleProtocols` hook. Returns the protocol to echo, or false to send
 * none. Never returns the JWT: only the fixed version string may appear in
 * the Sec-WebSocket-Accept response header.
 *
 * @param {Set<string>} protocols client-offered subprotocols
 */
function selectProtocol(protocols) {
  if (!protocols || typeof protocols[Symbol.iterator] !== 'function') return false;
  return protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false;
}

module.exports = { WS_PROTOCOL, extractToken, selectProtocol };
