'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { installPlaceholderResend } = require('../helper/placeholderResend');

function makeSock() {
  const sock = { ev: new EventEmitter(), requests: [], requestPlaceholderResend: async key => { sock.requests.push(key.id); } };
  return sock;
}
const stub = id => ({ key: { id, remoteJid: '1@s.whatsapp.net', fromMe: false }, messageStubType: 2 });
const wait = ms => new Promise(r => setTimeout(r, ms));

test('undecryptable placeholders trigger a resend request, once then once more', async () => {
  const sock = installPlaceholderResend(makeSock(), { delaysMs: [5, 40] });
  sock.ev.emit('messages.upsert', { messages: [stub('A1')] });
  sock.ev.emit('messages.upsert', { messages: [stub('A1')] }); // duplicate placeholder ignored
  await wait(80);
  assert.deepEqual(sock.requests, ['A1', 'A1']);
});

test('no second request once the real message arrives; own and normal messages are ignored', async () => {
  const sock = installPlaceholderResend(makeSock(), { delaysMs: [5, 60] });
  sock.ev.emit('messages.upsert', { messages: [stub('B1')] });
  await wait(25);
  sock.ev.emit('messages.upsert', { messages: [{ key: { id: 'B1', remoteJid: '1@s.whatsapp.net' }, message: { conversation: 'hi' } }] });
  sock.ev.emit('messages.upsert', { messages: [{ key: { id: 'C1', fromMe: true }, messageStubType: 2 }, { key: { id: 'D1' }, message: { conversation: 'x' } }] });
  await wait(100);
  assert.deepEqual(sock.requests, ['B1']);
});

test('sockets without requestPlaceholderResend are left alone', () => {
  const sock = { ev: new EventEmitter() };
  assert.equal(installPlaceholderResend(sock), sock);
  assert.equal(sock.__placeholderResendInstalled, undefined);
});
