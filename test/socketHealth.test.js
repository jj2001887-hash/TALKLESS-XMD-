'use strict';

// socketHealth — liveness helpers for commands on flapping sessions.
// No stubs needed: the helper only reads `global._activeSockets` and the
// socket's own `ws` object.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isSocketLive,
  getLiveSocketForSession,
  waitForSessionSocket,
  getAnyLiveSocket
} = require('../talkless/utils/socketHealth');

const prevRegistry = global._activeSockets;

function withRegistry(map, fn) {
  global._activeSockets = map;
  return Promise.resolve().then(fn).finally(() => { global._activeSockets = prevRegistry; });
}

const liveSock = (id) => ({ __sessionId: id, ws: { isOpen: true }, user: { id: '254700000001@s.whatsapp.net' } });
const deadSock = (id) => ({ __sessionId: id, ws: { isOpen: false }, user: { id: '254700000002@s.whatsapp.net' } });
const connectingSock = (id) => ({ __sessionId: id, ws: { isOpen: false, isConnecting: true } });

test('isSocketLive: NxBaileys WebSocketClient isOpen', () => {
  assert.equal(isSocketLive(liveSock('a')), true);
  assert.equal(isSocketLive(deadSock('a')), false);
  assert.equal(isSocketLive(connectingSock('a')), false);
  assert.equal(isSocketLive({}), false, 'no ws at all is not live');
  assert.equal(isSocketLive(null), false);
  assert.equal(isSocketLive(undefined), false);
});

test('isSocketLive: raw ws WebSocket readyState', () => {
  assert.equal(isSocketLive({ ws: { readyState: 1 } }), true, 'OPEN');
  assert.equal(isSocketLive({ ws: { readyState: 0 } }), false, 'CONNECTING');
  assert.equal(isSocketLive({ ws: { readyState: 3 } }), false, 'CLOSED');
});

test('getLiveSocketForSession: registry presence alone is not liveness', async () => {
  await withRegistry(new Map([
    ['wa_web_254700000001', liveSock('wa_web_254700000001')],
    ['wa_web_254700000002', deadSock('wa_web_254700000002')],
    ['wa_web_254700000003', connectingSock('wa_web_254700000003')]
  ]), async () => {
    assert.ok(getLiveSocketForSession('wa_web_254700000001'), 'live socket returned');
    assert.equal(getLiveSocketForSession('wa_web_254700000002'), null, 'dead socket in registry is not live');
    assert.equal(getLiveSocketForSession('wa_web_254700000003'), null, 'connecting socket is not live');
    assert.equal(getLiveSocketForSession('wa_web_254799999999'), null, 'unknown session');
    assert.equal(getLiveSocketForSession(null), null, 'no session id');
  });
});

test('getLiveSocketForSession: no registry at all', async () => {
  await withRegistry(undefined, async () => {
    assert.equal(getLiveSocketForSession('wa_web_254700000001'), null);
  });
});

test('waitForSessionSocket: returns null immediately with no session id', async () => {
  const start = Date.now();
  assert.equal(await waitForSessionSocket(null, 10000), null);
  assert.ok(Date.now() - start < 500, 'did not wait');
});

test('waitForSessionSocket: returns the socket once the session reconnects', async () => {
  const map = new Map([['wa_web_254700000001', deadSock('wa_web_254700000001')]]);
  const promise = withRegistry(map, async () => {
    return waitForSessionSocket('wa_web_254700000001', 2000, 30);
  });
  setTimeout(() => { map.set('wa_web_254700000001', liveSock('wa_web_254700000001')); }, 60);
  const found = await promise;
  assert.ok(found, 'live socket found after reconnect');
  assert.equal(found.ws.isOpen, true);
});

test('waitForSessionSocket: gives up after the timeout', async () => {
  await withRegistry(new Map([['wa_web_254700000001', deadSock('wa_web_254700000001')]]), async () => {
    const start = Date.now();
    assert.equal(await waitForSessionSocket('wa_web_254700000001', 120, 30), null);
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 100 && elapsed < 2000, `waited ~timeout, got ${elapsed}ms`);
  });
});

test('getAnyLiveSocket: skips the excluded session and dead sockets', async () => {
  await withRegistry(new Map([
    ['wa_web_254700000001', deadSock('wa_web_254700000001')],
    ['wa_web_254700000002', liveSock('wa_web_254700000002')],
    ['wa_web_254700000003', liveSock('wa_web_254700000003')]
  ]), async () => {
    const fb = getAnyLiveSocket('wa_web_254700000001');
    assert.ok(fb, 'a healthy session is found');
    assert.equal(fb.sessionId, 'wa_web_254700000002');
    assert.equal(getAnyLiveSocket('wa_web_254700000002').sessionId, 'wa_web_254700000003');
    assert.equal(getAnyLiveSocket('wa_web_254700000003').sessionId, 'wa_web_254700000002');
  });
});

test('getAnyLiveSocket: null when no session is live', async () => {
  await withRegistry(new Map([['wa_web_254700000001', deadSock('wa_web_254700000001')]]), async () => {
    assert.equal(getAnyLiveSocket(null), null);
    assert.equal(getAnyLiveSocket('wa_web_254700000001'), null);
  });
  await withRegistry(undefined, async () => {
    assert.equal(getAnyLiveSocket(null), null);
  });
});
