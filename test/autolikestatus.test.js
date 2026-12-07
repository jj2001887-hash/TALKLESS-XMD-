'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const bridgePath = require.resolve('../talklessBridge');
const originalLoad = Module._load;
let statusSettings = { enabled: true, react: true, randomEmoji: false, emoji: '💖' };

function withDatabaseMock(fn) {
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === bridgePath && request === './talkless/database') {
      return { loadSettings: () => ({ ...statusSettings }) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  return Promise.resolve().then(fn).finally(() => { Module._load = originalLoad; });
}

const bridge = require('../talklessBridge');

function makeStatus(id) {
  return {
    key: {
      id,
      remoteJid: 'status@broadcast',
      participant: '254711111111:4@s.whatsapp.net',
    },
    message: { conversation: 'test status' },
  };
}

function makeSocket({ failSend = false } = {}) {
  const sends = [];
  const reads = [];
  return {
    user: { id: '254700000001:7@s.whatsapp.net' },
    sends,
    reads,
    readMessages: async keys => { reads.push(keys); },
    sendMessage: async (...args) => {
      sends.push(args);
      if (failSend) throw new Error('simulated relay failure');
      return { key: { id: 'sent' } };
    },
  };
}

async function withoutDelays(fn) {
  const nativeSetTimeout = global.setTimeout;
  global.setTimeout = (callback, _delay, ...args) => nativeSetTimeout(callback, 0, ...args);
  try {
    return await fn();
  } finally {
    global.setTimeout = nativeSetTimeout;
  }
}

test('autolikestatus sends a status reaction with normalized explicit recipients', async () => {
  await withDatabaseMock(() => withoutDelays(async () => {
    statusSettings = { enabled: true, react: true, randomEmoji: false, emoji: '💖' };
    const sock = makeSocket();
    const status = makeStatus('autolike-success-test');

    await bridge.handleStatus(sock, status);

    assert.equal(sock.reads.length, 1, 'enabled status view marks the status read');
    assert.equal(sock.sends.length, 1);
    const [jid, content, options] = sock.sends[0];
    assert.equal(jid, 'status@broadcast');
    assert.equal(content.react.text, '💖');
    assert.equal(content.react.key, status.key);
    assert.deepEqual(options.statusJidList, [
      '254711111111@s.whatsapp.net',
      '254700000001@s.whatsapp.net',
    ]);
  }));
});

test('autolikestatus never falls back to an unaddressed status reaction', async () => {
  await withDatabaseMock(() => withoutDelays(async () => {
    statusSettings = { enabled: false, react: true, randomEmoji: false, emoji: '💙' };
    const sock = makeSocket({ failSend: true });
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = () => {};
    console.error = () => {};
    try {
      await bridge.handleStatus(sock, makeStatus('autolike-failure-test'));
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }

    assert.ok(sock.sends.length >= 2, 'failed sends are retried with alternate valid recipient lists');
    assert.ok(sock.sends.every(([, , options]) => Array.isArray(options?.statusJidList) && options.statusJidList.length > 0));
    assert.equal(sock.reads.length, 0, 'disabled status viewing does not mark statuses read');
  }));
});

test('default status reaction pool is exactly the owner-requested emojis, heart keeps its variation selector', () => {
  const { DEFAULT_STATUS_EMOJIS } = require('../talkless/utils/statusEmojis');
  assert.deepEqual(DEFAULT_STATUS_EMOJIS.slice(0, 17), ['✅', '⏳', '🥹', '🥲', '🥺', '💖', '😭', '🙌', '🪄', '🫠', '😩', '😗', '🙃', '💙', '🩵', '🎉', '♥️']);
  assert.ok(DEFAULT_STATUS_EMOJIS.length >= 30, 'pool is big enough for varied reactions');
  assert.equal(new Set(DEFAULT_STATUS_EMOJIS).size, DEFAULT_STATUS_EMOJIS.length, 'no duplicates');
  assert.equal(DEFAULT_STATUS_EMOJIS[16], '\u2665\uFE0F');
});

test('random mode reacts with every emoji of the default pool before repeating', async () => {
  const { DEFAULT_STATUS_EMOJIS } = require('../talkless/utils/statusEmojis');
  await withDatabaseMock(() => withoutDelays(async () => {
    statusSettings = { enabled: true, react: true, randomEmoji: true, emojiPool: [] };
    const sock = makeSocket();
    for (let i = 0; i < DEFAULT_STATUS_EMOJIS.length; i++) await bridge.handleStatus(sock, makeStatus('pool-cycle-' + i));
    const used = sock.sends.map(([, content]) => content.react.text);
    assert.equal(used.length, DEFAULT_STATUS_EMOJIS.length);
    assert.deepEqual([...used].sort(), [...DEFAULT_STATUS_EMOJIS].sort());
  }));
});

test('autolikestatus resolves a LID-only status author to a phone-number JID and tries it first', async () => {
  await withDatabaseMock(() => withoutDelays(async () => {
    statusSettings = { enabled: true, react: true, randomEmoji: false, emoji: '🎉' };
    const sock = makeSocket();
    sock.signalRepository = { lidMapping: { getPNForLID: async () => '254722222222:3@s.whatsapp.net' } };
    const status = makeStatus('lid-author-test');
    status.key.participant = '5550001@lid';
    await bridge.handleStatus(sock, status);
    // phone-number audience first, then the LID audience (both are relayed; the reaction just replaces itself)
    assert.equal(sock.sends.length, 2);
    assert.deepEqual(sock.sends[0][2].statusJidList, ['254722222222@s.whatsapp.net', '254700000001@s.whatsapp.net']);
    assert.deepEqual(sock.sends[1][2].statusJidList, ['5550001@lid']);
  }));
});

test('socket gets likeStatus / viewStatus helpers that react to a status', async () => {
  const { installStatusLike } = require('../helper/statusLike');
  const sock = makeSocket();
  installStatusLike(sock);
  const status = makeStatus('sock-level-like');
  await sock.viewStatus(status);
  await sock.likeStatus(status, '🙃');
  assert.equal(sock.reads.length, 1);
  assert.equal(sock.sends[0][1].react.text, '🙃');
  assert.deepEqual(sock.sends[0][2].statusJidList, ['254711111111@s.whatsapp.net', '254700000001@s.whatsapp.net']);
  await assert.rejects(() => sock.likeStatus({ key: { remoteJid: '1@g.us' } }, '🙃'));
});

test('database default pool matches the shared status emoji list', () => {
  const { DEFAULT_STATUS_EMOJIS } = require('../talkless/utils/statusEmojis');
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../talkless/database.js'), 'utf8');
  assert.match(src, /DEFAULT_STATUS_EMOJIS: DEFAULT_STATUS_POOL.*require\('\.\/utils\/statusEmojis'\)/, 'database.js uses the shared pool');
  assert.ok(DEFAULT_STATUS_EMOJIS.length > 0);
});

test('auto-view + auto-like use remoteJidAlt author and explicit read receipt', async () => {
  await withDatabaseMock(() => withoutDelays(async () => {
    statusSettings = { enabled: true, react: true, randomEmoji: false, emoji: '💖' };
    const sock = makeSocket();
    sock.user.lid = '9990001:7@lid';
    sock.receipts = [];
    sock.sendReceipt = async (...args) => { sock.receipts.push(args); };
    const status = makeStatus('remote-alt-author-test');
    status.key.participant = '5550001@lid';
    status.key.remoteJidAlt = '254711111111@s.whatsapp.net';
    await bridge.handleStatus(sock, status);
    assert.equal(sock.reads.length, 0, 'explicit receipt replaces readMessages');
    assert.ok(sock.receipts.length >= 1 && sock.receipts.every(r => r[0] === 'status@broadcast' && r[3] === 'read'));
    assert.deepEqual(sock.sends[0][2].statusJidList, ['254711111111@s.whatsapp.net', '254700000001@s.whatsapp.net']);
  }));
});

test('a failed status view is retried instead of being marked handled', async () => {
  await withDatabaseMock(() => withoutDelays(async () => {
    statusSettings = { enabled: true, react: true, randomEmoji: false, emoji: '💖' };
    const sock = makeSocket();
    let receiptAttempts = 0;
    sock.sendReceipt = async () => { receiptAttempts++; if (receiptAttempts === 1) throw new Error('receipt failed'); };
    sock.readMessages = async () => { throw new Error('read failed'); };
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = () => {};
    console.error = () => {};
    try {
      await bridge.handleStatus(sock, makeStatus('view-retry-test'));
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }
    assert.ok(receiptAttempts >= 2, 'view retried after first failure');
    assert.ok(sock.sends.length >= 1, 'status still liked');
  }));
});
