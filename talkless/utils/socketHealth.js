// utils/socketHealth.js — liveness helpers for commands that must survive
// a flapping serving session.
//
// Architecture: one Node process holds many WhatsApp sockets, one per paired
// number, in index.js `activeSockets` (also exposed as `global._activeSockets`,
// keyed by session id like `wa_web_2547...`). A command handler receives the
// socket of the session whose chat the message came in on — but that socket
// object goes stale the moment the session disconnects: on close the entry is
// removed from the registry and a NEW socket object is created on reconnect.
// So a command can never assume the socket it was handed is still usable.
//
// Liveness is judged on the underlying WebSocket, not on presence in the
// registry: an entry exists from socket creation until close, which includes
// the whole "connecting" window. The NxBaileys fork exposes `sock.ws` as a
// WebSocketClient with an `isOpen` getter (a raw `ws` WebSocket's
// `readyState === 1` is accepted too).
//
// 2026-12-07: `.getpp` timed out on session wa_web_254750260982, which flaps
// disconnected → reconnecting all evening. Its fetch ran on a dead /
// mid-reconnect socket and stalled for the full 20s. These helpers let a
// command wait briefly for its own session to come back (re-resolving the
// socket from the registry, since the old object never revives) and, if it
// stays down, borrow a different healthy session for read-only queries such
// as profilePictureUrl — any connected WhatsApp account can answer those.
'use strict';

function isSocketLive(sock) {
  try {
    const ws = sock && sock.ws;
    if (!ws) return false;
    // NxBaileys WebSocketClient.
    if (typeof ws.isOpen === 'boolean') return ws.isOpen === true;
    // Raw `ws` WebSocket.
    if (typeof ws.readyState === 'number') return ws.readyState === 1; // OPEN
    return false;
  } catch (_) {
    return false;
  }
}

function registrySockets() {
  const map = global._activeSockets;
  if (!map || typeof map.forEach !== 'function') return [];
  const out = [];
  try {
    map.forEach((sock, sessionId) => out.push({ sessionId: String(sessionId), sock }));
  } catch (_) { /* registry is best-effort */ }
  return out;
}

// The live socket for one session, or null. Presence in the registry alone
// is NOT enough — the entry also exists while the socket is connecting.
function getLiveSocketForSession(sessionId) {
  if (!sessionId) return null;
  const map = global._activeSockets;
  if (!map || typeof map.get !== 'function') return null;
  let sock = null;
  try { sock = map.get(sessionId); } catch (_) { return null; }
  return sock && isSocketLive(sock) ? sock : null;
}

// Poll the registry until this session has a live socket again, or the
// timeout elapses. Returns the live socket or null. Returns immediately
// when there is no session id (e.g. unit tests with stub sockets).
async function waitForSessionSocket(sessionId, timeoutMs = 10000, intervalMs = 250, log) {
  if (!sessionId) return null;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const live = getLiveSocketForSession(sessionId);
    if (live) return live;
    if (Date.now() >= deadline) {
      if (typeof log === 'function') log('wait for session', sessionId, 'gave up after', timeoutMs, 'ms');
      return null;
    }
    await new Promise(r => setTimeout(r, Math.min(intervalMs, Math.max(50, deadline - Date.now()))));
  }
}

// First live socket belonging to a DIFFERENT session, for read-only queries
// (e.g. profilePictureUrl) when the serving session is down. The reply must
// still go out through the serving session's own socket, so this is a fetch
// fallback only — never a send path.
function getAnyLiveSocket(excludeSessionId) {
  for (const { sessionId, sock } of registrySockets()) {
    if (excludeSessionId && sessionId === excludeSessionId) continue;
    if (isSocketLive(sock)) return { sessionId, sock };
  }
  return null;
}

module.exports = {
  isSocketLive,
  registrySockets,
  getLiveSocketForSession,
  waitForSessionSocket,
  getAnyLiveSocket
};
