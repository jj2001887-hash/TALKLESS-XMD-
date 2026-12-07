'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { likeStatus, viewStatus, buildRecipientAttempts } = require('../helper/statusLike');

const status = (extra = {}) => ({ key: { id: 'S1', remoteJid: 'status@broadcast', participant: '254711111111:4@s.whatsapp.net' }, message: { conversation: 'hi' }, ...extra });
const mapping = {
  getPNForLID: async lid => (lid === '5550001@lid' ? '254722222222@s.whatsapp.net' : null),
  getLIDForPN: async pn => (pn.startsWith('254711111111') ? '5550001@lid' : null),
};

test('audiences are tried phone-numbers first, then LIDs, then mixed, then the author alone', () => {
  const attempts = buildRecipientAttempts(
    { pn: ['1@s.whatsapp.net'], lid: ['11@lid'] },
    { pn: ['2@s.whatsapp.net'], lid: ['22@lid'] });
  assert.deepEqual(attempts, [
    ['1@s.whatsapp.net', '2@s.whatsapp.net'],
    ['11@lid', '22@lid'],
    ['1@s.whatsapp.net', '2@s.whatsapp.net', '11@lid', '22@lid'],
    ['1@s.whatsapp.net'],
    ['11@lid'],
  ]);
});

test('likeStatus falls back to the LID audience when the phone-number audience is refused', async () => {
  const sends = [];
  const sock = {
    user: { id: '254700000001:7@s.whatsapp.net', lid: '9990001:7@lid' },
    signalRepository: { lidMapping: mapping },
    sendMessage: async (jid, content, options) => {
      sends.push(options.statusJidList);
      if (options.statusJidList.some(j => j.endsWith('@s.whatsapp.net') && !j.includes('@lid')) && !options.statusJidList.some(j => j.endsWith('@lid'))) throw new Error('pn audience refused');
      return {};
    },
  };
  const out = await likeStatus(sock, status(), '💙');
  assert.deepEqual(sends[0], ['254711111111@s.whatsapp.net', '254700000001@s.whatsapp.net']);
  assert.deepEqual(out.statusJidList, ['5550001@lid', '9990001@lid']);
});

test('LID-only author is resolved to a phone number and the reaction key carries the author', async () => {
  const sent = [];
  const sock = {
    user: { id: '254700000001:7@s.whatsapp.net' },
    signalRepository: { lidMapping: mapping },
    sendMessage: async (jid, content, options) => { sent.push([content, options]); return {}; },
  };
  const s = status();
  s.key = { id: 'S2', remoteJid: 'status@broadcast', participantAlt: undefined };
  s.participantAlt = '5550001@lid';
  await likeStatus(sock, s, '🎉');
  assert.deepEqual(sent[0][1].statusJidList, ['254722222222@s.whatsapp.net', '254700000001@s.whatsapp.net']);
  assert.equal(sent[0][0].react.key.participant, '254722222222@s.whatsapp.net');
});

test('viewStatus retries once with the resolved author when readMessages rejects the key', async () => {
  const calls = [];
  const sock = {
    signalRepository: { lidMapping: mapping },
    readMessages: async keys => { calls.push(keys[0]); if (calls.length === 1) throw new Error('bad key'); },
  };
  await viewStatus(sock, status());
  assert.equal(calls.length, 2);
  assert.equal(calls[1].participant, '5550001@lid');
});

test('statuses older than 6 hours are skipped (no reaction burst after a long outage)', async () => {
  const Module = require('node:module');
  const bridgePath = require.resolve('../talklessBridge');
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === bridgePath && request === './talkless/database') {
      return { loadSettings: () => ({ enabled: true, react: true, randomEmoji: false, emoji: '💖' }) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const bridge = require('../talklessBridge');
    const sends = [];
    const sock = { user: { id: '254700000001:7@s.whatsapp.net' }, readMessages: async () => {}, sendMessage: async (...a) => { sends.push(a); return {}; } };
    const old = status({ messageTimestamp: Math.floor(Date.now() / 1000) - 7 * 3600 });
    old.key.id = 'OLD1';
    await bridge.handleStatus(sock, old);
    assert.equal(sends.length, 0);
  } finally { Module._load = originalLoad; }
});
