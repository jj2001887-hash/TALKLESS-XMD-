'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { likeStatus, viewStatus } = require('../helper/statusLike');

const statusMsg = () => ({
  key: { id: 'S1', remoteJid: 'status@broadcast', participant: '5550001@lid', participantAlt: '254711111111@s.whatsapp.net' },
  message: { conversation: 'hi' },
});

test('likeStatus uses the fork reactToStatus helper with the resolved audiences', async () => {
  const calls = [];
  const sock = {
    user: { id: '254700000001:7@s.whatsapp.net', lid: '9990001:7@lid' },
    reactToStatus: async (...args) => { calls.push(args); return {}; },
    sendMessage: async () => { throw new Error('sendMessage must not be used when reactToStatus exists'); },
  };
  await likeStatus(sock, statusMsg(), '💙');
  assert.equal(calls.length, 2, 'phone-number and LID audiences are both relayed');
  assert.equal(calls[0][0], 'status@broadcast');
  assert.equal(calls[0][2], '💙');
  assert.deepEqual(calls[0][3], ['254711111111@s.whatsapp.net', '254700000001@s.whatsapp.net']);
  assert.deepEqual(calls[1][3], ['5550001@lid', '9990001@lid']);
});

test('likeStatus falls back to sendMessage when reactToStatus rejects', async () => {
  const sends = [];
  const sock = {
    user: { id: '254700000001:7@s.whatsapp.net' },
    reactToStatus: async () => { throw new Error('nope'); },
    sendMessage: async (...args) => { sends.push(args); return {}; },
  };
  await likeStatus(sock, statusMsg(), '🙃');
  // The status author is known as PN and LID, so both audiences are relayed
  // (a reaction replaces itself, so the second one is harmless).
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0][2].statusJidList, ['254711111111@s.whatsapp.net', '254700000001@s.whatsapp.net']);
  assert.deepEqual(sends[1][2].statusJidList, ['5550001@lid']);
});

test('viewStatus prefers the fork markStatusViewed helper with the status author', async () => {
  const calls = [];
  const sock = {
    user: { id: '254700000001:7@s.whatsapp.net' },
    markStatusViewed: async (...args) => { calls.push(args); },
    readMessages: async () => { throw new Error('readMessages must not be used when markStatusViewed exists'); },
  };
  const msg = statusMsg();
  await viewStatus(sock, msg);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], msg.key);
  assert.equal(calls[0][1], '254711111111@s.whatsapp.net');
});

test('viewStatus falls back to readMessages when the fork helper is missing', async () => {
  const reads = [];
  const sock = {
    user: { id: '254700000001:7@s.whatsapp.net' },
    readMessages: async keys => { reads.push(keys); },
  };
  const msg = statusMsg();
  await viewStatus(sock, msg);
  assert.deepEqual(reads, [[msg.key]]);
});

test('likeStatus relays a raw reaction stanza when sendMessage rejects', async () => {
  const relays = [];
  const sock = {
    user: { id: '254700000001:7@s.whatsapp.net' },
    sendMessage: async () => { throw new Error('content validation failed'); },
    relayMessage: async (...args) => { relays.push(args); return 'id'; },
  };
  await likeStatus(sock, statusMsg(), '🎉');
  assert.equal(relays.length, 2);
  const [jid, message, options] = relays[0];
  assert.equal(jid, 'status@broadcast');
  assert.equal(message.reactionMessage.text, '🎉');
  assert.deepEqual(options.statusJidList, ['254711111111@s.whatsapp.net', '254700000001@s.whatsapp.net']);
  assert.deepEqual(relays[1][2].statusJidList, ['5550001@lid']);
});

test('status author alternate address is read from remoteJidAlt (NxBaileys status shape)', async () => {
  const { statusAuthorJids } = require('../helper/statusLike');
  const msg = { key: { id: 'S9', remoteJid: 'status@broadcast', participant: '5550001@lid', remoteJidAlt: '254711111111@s.whatsapp.net' } };
  assert.deepEqual(statusAuthorJids(msg), ['254711111111@s.whatsapp.net', '5550001@lid']);
  const sends = [];
  const sock = {
    user: { id: '254700000001:7@s.whatsapp.net', lid: '9990001:7@lid' },
    sendMessage: async (...args) => { sends.push(args); return {}; },
  };
  await likeStatus(sock, msg, '💙');
  assert.deepEqual(sends[0][2].statusJidList, ['254711111111@s.whatsapp.net', '254700000001@s.whatsapp.net']);
  assert.deepEqual(sends[1][2].statusJidList, ['5550001@lid', '9990001@lid']);
});

test('viewStatus sends an explicit read receipt instead of privacy-downgraded readMessages', async () => {
  const receipts = [];
  const sock = {
    user: { id: '254700000001:7@s.whatsapp.net' },
    sendReceipt: async (...args) => { receipts.push(args); },
    readMessages: async () => { throw new Error('readMessages must not be used when sendReceipt works'); },
  };
  await viewStatus(sock, statusMsg());
  assert.deepEqual(receipts, [
    ['status@broadcast', '254711111111@s.whatsapp.net', ['S1'], 'read'],
    ['status@broadcast', '5550001@lid', ['S1'], 'read'],
  ]);
});
