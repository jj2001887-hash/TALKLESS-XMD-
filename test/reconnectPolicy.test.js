'use strict';

// reconnectPolicy — backoff + park for credential-refused closes (403).
// Pure logic, no I/O: the policy only tracks per-session refusal counts
// and decides delays / parking. No stubs needed.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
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
} = require('../talkless/utils/reconnectPolicy');

test('isRefusedClose: only credential refusals (403/401)', () => {
  assert.equal(isRefusedClose(403), true, '403 handshake refusal');
  assert.equal(isRefusedClose(401), true, '401 logged out');
  assert.equal(isRefusedClose(440), false, '440 session replaced is not a refusal');
  assert.equal(isRefusedClose(408), false, '408 timeout is not a refusal');
  assert.equal(isRefusedClose(500), false, '500 bad session is not a refusal');
  assert.equal(isRefusedClose(515), false, '515 restart required is not a refusal');
  assert.equal(isRefusedClose(411), false, '411 multidevice mismatch is not a refusal');
  assert.equal(isRefusedClose(undefined), false, 'no code is not a refusal');
  assert.equal(isRefusedClose(null), false);
});

test('backoffDelayMs: exponential, capped at 5 minutes', () => {
  assert.equal(backoffDelayMs(1), 3000);
  assert.equal(backoffDelayMs(2), 6000);
  assert.equal(backoffDelayMs(3), 12000);
  assert.equal(backoffDelayMs(4), 24000);
  assert.equal(backoffDelayMs(5), 48000);
  assert.equal(backoffDelayMs(6), 96000);
  assert.equal(backoffDelayMs(7), 192000);
  assert.equal(backoffDelayMs(8), 300000, 'capped at 5 min, not 384s');
  assert.equal(backoffDelayMs(20), 300000, 'stays capped');
  assert.equal(backoffDelayMs(0), 3000, 'invalid attempt falls back to base');
  assert.equal(backoffDelayMs(undefined), 3000);
  assert.equal(BASE_DELAY_MS, 3000);
  assert.equal(MAX_DELAY_MS, 300000);
});

test('recordRefusedClose: counts up and parks at the cap', () => {
  const sid = 'wa_web_254750260982';
  resetRefused(sid);
  assert.equal(MAX_REFUSED_ATTEMPTS, 8);

  for (let n = 1; n < MAX_REFUSED_ATTEMPTS; n++) {
    const v = recordRefusedClose(sid);
    assert.equal(v.attempt, n);
    assert.equal(v.shouldPark, false, `attempt ${n} must not park yet`);
    assert.equal(v.delayMs, backoffDelayMs(n));
    assert.equal(isParked(sid), false);
  }

  const parked = recordRefusedClose(sid);
  assert.equal(parked.attempt, MAX_REFUSED_ATTEMPTS);
  assert.equal(parked.shouldPark, true, '8th consecutive refusal parks');
  assert.equal(getRefusedAttempts(sid), MAX_REFUSED_ATTEMPTS);
  resetRefused(sid);
  assert.equal(getRefusedAttempts(sid), 0, 'reset clears the count');
});

test('recordRefusedClose: sessions are tracked independently', () => {
  const a = 'wa_web_254750260982';
  const b = 'wa_web_254742883785';
  resetRefused(a);
  resetRefused(b);
  recordRefusedClose(a);
  recordRefusedClose(a);
  recordRefusedClose(b);
  assert.equal(getRefusedAttempts(a), 2);
  assert.equal(getRefusedAttempts(b), 1, 'a healthy session is untouched by another session flapping');
  resetRefused(a);
  resetRefused(b);
});

test('park / unpark: unpark gives a fresh chance', () => {
  const sid = 'wa_web_254750260982';
  resetRefused(sid);
  assert.equal(isParked(sid), false, 'not parked by default');
  park(sid);
  assert.equal(isParked(sid), true);
  recordRefusedClose(sid);
  recordRefusedClose(sid);
  unpark(sid);
  assert.equal(isParked(sid), false, 'unpark clears the parked flag');
  assert.equal(getRefusedAttempts(sid), 0, 'unpark also resets the refusal count');
});

test('resetRefused: a successful open clears history and parking', () => {
  const sid = 'wa_web_254750260982';
  recordRefusedClose(sid);
  recordRefusedClose(sid);
  park(sid);
  resetRefused(sid);
  assert.equal(getRefusedAttempts(sid), 0);
  assert.equal(isParked(sid), false, 'an open unparks the session');
});

test('recordRefusedClose: beyond the cap it stays parked (no unbounded growth in behaviour)', () => {
  const sid = 'wa_web_254750260982';
  resetRefused(sid);
  let v;
  for (let n = 1; n <= 10; n++) v = recordRefusedClose(sid);
  assert.equal(v.attempt, 10);
  assert.equal(v.shouldPark, true);
  assert.equal(v.delayMs, MAX_DELAY_MS, 'delay stays capped past the park threshold');
  resetRefused(sid);
});
