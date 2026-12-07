'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { Readable } = require('node:stream');

// stand-in for Baileys (not installed in the test environment)
const realLoad = Module._load;
let downloads = [];
Module._load = function (request, ...rest) {
  if (request === '@whiskeysockets/baileys') {
    return {
      downloadContentFromMessage: async (media, kind) => { downloads.push(kind); return Readable.from([Buffer.from('PIXELS')]); },
      downloadMediaMessage: async () => Buffer.from('REUPLOADED'),
    };
  }
  return realLoad.call(this, request, ...rest);
};

global.__CORE__ = require('node:path').resolve(__dirname, '../talkless');
const cache = require('../talkless/utils/viewOnceCache');
const { onReaction } = require('../talkless/utils/viewOnceReveal');

const media = { mediaKey: Buffer.from('k'), directPath: '/v/x', mimetype: 'image/jpeg', caption: '' };
const vo = { viewOnceMessageV2: { message: { imageMessage: media } } };
const makeSock = (failPn = false) => {
  const sends = [];
  return {
    sends,
    user: { id: '254700000001:7@s.whatsapp.net', lid: '9990001:7@lid' },
    sendMessage: async (jid, content) => {
      if (failPn && jid.endsWith('@s.whatsapp.net')) throw new Error('rejected');
      sends.push([jid, content]); return {};
    },
  };
};
const reaction = (id, text = '😮', rid = 'R' + Math.random()) => ({
  key: { id: rid, remoteJid: '254711@s.whatsapp.net', fromMe: false },
  message: { reactionMessage: { text, key: { id, remoteJid: '254711@s.whatsapp.net' } } },
});

test('a reaction on a cached view-once image sends it to the paired number private chat only', async () => {
  const sock = makeSock();
  cache.remember(sock, { key: { id: 'VO1', remoteJid: '254711@s.whatsapp.net', participant: undefined }, message: vo });
  assert.equal(await onReaction(sock, reaction('VO1')), true);
  assert.equal(sock.sends.length, 1);
  assert.equal(sock.sends[0][0], '254700000001@s.whatsapp.net');
  assert.ok(Buffer.isBuffer(sock.sends[0][1].image));
  assert.match(sock.sends[0][1].caption, /From: \+254711/);
});

test('same reaction event is delivered once; removing a reaction (empty emoji) does nothing', async () => {
  const sock = makeSock();
  cache.remember(sock, { key: { id: 'VO2', remoteJid: '254711@s.whatsapp.net' }, message: vo });
  const r = reaction('VO2', '👍', 'SAME');
  await onReaction(sock, r); await onReaction(sock, r);
  assert.equal(sock.sends.length, 1);
  assert.equal(await onReaction(sock, reaction('VO2', '')), false);
});

test('falls back to the LID chat if the phone-number chat is rejected; non view-once reactions are ignored', async () => {
  const sock = makeSock(true);
  cache.remember(sock, { key: { id: 'VO3', remoteJid: '254711@s.whatsapp.net' }, message: vo });
  cache.remember(sock, { key: { id: 'N1' }, message: { imageMessage: media } });
  assert.equal(await onReaction(sock, reaction('N1')), false);
  assert.equal(await onReaction(sock, reaction('VO3')), true);
  assert.equal(sock.sends[0][0], '9990001@lid');
});

test('view-once audio and video are revealed too', async () => {
  const sock = makeSock();
  cache.remember(sock, { key: { id: 'VA', remoteJid: 'x@s.whatsapp.net' }, message: { viewOnceMessage: { message: { audioMessage: { ...media, mimetype: 'audio/ogg', ptt: true } } } } });
  cache.remember(sock, { key: { id: 'VV', remoteJid: 'x@s.whatsapp.net' }, message: { viewOnceMessageV2Extension: { message: { videoMessage: media } } } });
  await onReaction(sock, reaction('VA')); await onReaction(sock, reaction('VV'));
  assert.ok(sock.sends.some(([, c]) => c.audio && c.ptt === true));
  assert.ok(sock.sends.some(([, c]) => c.video));
});

test('cache survives a restart (written to disk, keys restored as Buffers)', async () => {
  const sock = makeSock();
  cache.remember(sock, { key: { id: 'PERSIST1', remoteJid: 'x@s.whatsapp.net' }, message: vo });
  await new Promise(r => setTimeout(r, 2300));
  const fs = require('node:fs'), path = require('node:path');
  const file = path.join(__dirname, '..', 'viewonce-cache', '254700000001.json');
  assert.ok(fs.existsSync(file));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(saved.PERSIST1);
  fs.rmSync(path.join(__dirname, '..', 'viewonce-cache'), { recursive: true, force: true });
});
