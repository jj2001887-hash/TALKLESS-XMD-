'use strict';

// Reconnect policy for credential-refused closes.
//
// Diagnosis (lordraven TALKLESS 2, session wa_web_254750260982, 2026-12-07):
// the session disconnects with code **403** over and over. 403 is NOT one
// of the named DisconnectReasons (401 loggedOut, 440 connectionReplaced,
// 408 timedOut, 500 badSession, 515 restartRequired, 411
// multideviceMismatch). It comes from the Baileys fork's
// `getCodeFromWSError`: the WebSocket handshake got an HTTP 403 from
// WhatsApp's server ("Unexpected server response: 403"). WhatsApp is
// refusing this session's login at handshake time — before any Noise/XMPP
// exchange — so the stored credentials are no longer accepted (the
// session was revoked on the phone / the device was removed, or the edge
// is refusing it). The bot's own `helper/web-pairing.js` already
// documents it the same way: "401/403 = WhatsApp refused the
// credentials."
//
// The old code treated a 403 exactly like a transient drop: reconnect
// after a fixed 3s, forever, no backoff, no cap. The same refused
// credentials can never succeed, so the session hammered WhatsApp's
// server with a refused login every ~3s all evening — which can itself
// keep the account/edge blocked — while burning CPU and log noise.
//
// This module is the policy only (pure, unit-testable, no I/O):
//   - a 403/401 close backs off exponentially (3s, 6s, 12s, ... capped
//     at 5 min) instead of a fixed 3s;
//   - after MAX_REFUSED_ATTEMPTS consecutive refusals the session is
//     PARKED: no more automatic reconnects until a human asks for one
//     (/pair, /refreshsession, restore) or the process restarts (the
//     parked set is in-memory, so a restart gives every session a fresh
//     chance). Parking never deletes auth, never logs the session out,
//     and never re-pairs anything — the session files stay exactly as
//     they are, so the account owner can re-pair whenever they choose.
//   - a successful 'open' resets the counters.
// Healthy sessions are unaffected: only credential-refused closes
// (403/401) go through this path; every other close keeps the existing
// fixed 3s reconnect.

const BASE_DELAY_MS = 3000;
const MAX_DELAY_MS = 300000; // 5 minutes
const MAX_REFUSED_ATTEMPTS = 8;

// HTTP status codes that mean "WhatsApp refused these credentials".
// 401 is DisconnectReason.loggedOut (already handled elsewhere by
// deleting the session); 403 is the handshake refusal seen live.
const REFUSED_CODES = new Set([401, 403]);

// sessionId -> consecutive refused closes since the last successful open.
const attempts = new Map();
// sessionIds parked after too many consecutive refusals.
const parked = new Set();

function isRefusedClose(statusCode) {
  return REFUSED_CODES.has(statusCode);
}

// 1-based attempt -> delay before the next reconnect attempt.
// 1: 3s, 2: 6s, 3: 12s, 4: 24s, 5: 48s, 6: 96s, 7: 192s, 8+: 300s (cap).
function backoffDelayMs(attempt) {
  if (!Number.isFinite(attempt) || attempt < 1) return BASE_DELAY_MS;
  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * (2 ** (attempt - 1)));
}

function getRefusedAttempts(sessionId) {
  return attempts.get(sessionId) || 0;
}

// Record one more consecutive credential-refused close for a session.
// Returns { attempt, delayMs, shouldPark }.
function recordRefusedClose(sessionId) {
  const attempt = getRefusedAttempts(sessionId) + 1;
  attempts.set(sessionId, attempt);
  return {
    attempt,
    delayMs: backoffDelayMs(attempt),
    shouldPark: attempt >= MAX_REFUSED_ATTEMPTS,
  };
}

// A session connected again: forget its refusal history (and unpark it).
function resetRefused(sessionId) {
  attempts.delete(sessionId);
  parked.delete(sessionId);
}

function isParked(sessionId) {
  return parked.has(sessionId);
}

function park(sessionId) {
  parked.add(sessionId);
}

// An explicit human reconnect request (/pair, /refreshsession, restore):
// forget the refusal history so the session gets a fresh chance.
function unpark(sessionId) {
  attempts.delete(sessionId);
  parked.delete(sessionId);
}

module.exports = {
  BASE_DELAY_MS,
  MAX_DELAY_MS,
  MAX_REFUSED_ATTEMPTS,
  isRefusedClose,
  backoffDelayMs,
  getRefusedAttempts,
  recordRefusedClose,
  resetRefused,
  isParked,
  park,
  unpark,
};
