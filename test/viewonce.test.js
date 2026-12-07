'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
global.__CORE__ = require('node:path').resolve(__dirname, '../talkless');
const cache = require('../talkless/utils/viewOnceCache');
const vv = require('../talkless/commands/owner/viewonce');

const media = { mediaKey: Buffer.from('k'), directPath: '/v/x', mimetype: 'image/jpeg', caption: 'hello' };
const viewOnceMsg = { viewOnceMessageV2: { message: { imageMessage: media } } };

function makeSock(failFirst = false) {
  const sends = [];
  let n = 0;
  return {
    user: { id: '254700000001:7@s.whatsapp.net', lid: '9990001:7@lid' },
    sends,
    // The command normally downloads through Baileys; tests do not have a
    // WhatsApp media server, so they inject the bytes instead.
    __mediaDownload: async () => Buffer.from('revealed-image'),
    sendMessage: async (jid, content) => {
      sends.push([jid, content]);
      if (failFirst && (content.image || content.video) && n++ < 2) throw new Error('username/lid rejected');
      return {};
    },
  };
}
const reply = (stanzaId, quotedMessage) => ({
  key: { id: 'cmd1', remoteJid: '254711@s.whatsapp.net', fromMe: true },
  message: { extendedTextMessage: { text: '.vv', contextInfo: { stanzaId, participant: '254711@s.whatsapp.net', quotedMessage } } },
});

test('unwrapViewOnce finds images in every wrapper and ignores normal media', () => {
  assert.equal(cache.unwrapViewOnce(viewOnceMsg).type, 'imageMessage');
  assert.equal(cache.unwrapViewOnce({ viewOnceMessage: { message: { videoMessage: {} } } }).type, 'videoMessage');
  assert.equal(cache.unwrapViewOnce({ ephemeralMessage: { message: viewOnceMsg } }).type, 'imageMessage');
  assert.equal(cache.unwrapViewOnce({ imageMessage: { ...media, viewOnce: true } }).type, 'imageMessage');
  assert.equal(cache.unwrapViewOnce({ imageMessage: media }), null);
});

test('.vv sends the revealed image to the owner DM (phone-number chat)', async () => {
  const sock = makeSock();
  await vv.execute(sock, reply('Q1', viewOnceMsg), [], { from: '254711@s.whatsapp.net', command: 'vv' });
  const img = sock.sends.find(([, c]) => c.image);
  assert.equal(img[0], '254700000001@s.whatsapp.net');
  assert.equal(img[1].caption, 'hello');
});

test('.vv falls back to the LID chat when the phone-number chat is rejected', async () => {
  const sock = makeSock(true);
  await vv.execute(sock, reply('Q2', viewOnceMsg), [], { from: '254711@s.whatsapp.net', command: 'vv' });
  const imgs = sock.sends.filter(([, c]) => c.image).map(([j]) => j);
  assert.deepEqual(imgs, ['254700000001@s.whatsapp.net', '254700000001@s.whatsapp.net', '9990001@lid']);
});

test('.vv uses the copy cached on arrival when the quoted copy has no media', async () => {
  const sock = makeSock();
  assert.equal(cache.remember(sock, { key: { id: 'ORIG1' }, message: viewOnceMsg }), true);
  const stripped = { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } } };
  await vv.execute(sock, reply('ORIG1', stripped), [], { from: '254711@s.whatsapp.net', command: 'vv' });
  assert.ok(sock.sends.some(([, c]) => c.image), 'image revealed from cache');
});

test('.vv2 reveals in the current chat; stripped uncached media gives a clear message', async () => {
  const sock = makeSock();
  await vv.execute(sock, reply('Q3', viewOnceMsg), [], { from: '120@g.us', command: 'vv2' });
  assert.equal(sock.sends.find(([, c]) => c.image)[0], '120@g.us');
  const sock2 = makeSock();
  const stripped = { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } } };
  await vv.execute(sock2, reply('NOPE', stripped), [], { from: '254711@s.whatsapp.net', command: 'vv' });
  assert.match(sock2.sends[0][1].text, /full picture is not available/);
});

test('.vv sends the low-quality preview when the media is stripped and no original was cached', async () => {
  const sock = makeSock();
  const stripped = { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg', jpegThumbnail: Buffer.from('thumb') } } } };
  await vv.execute(sock, reply('NOCACHE', stripped), [], { from: '254711@s.whatsapp.net', command: 'vv' });
  const img = sock.sends.find(([, c]) => c.image);
  assert.ok(img, 'preview image sent');
  assert.equal(img[0], '254700000001@s.whatsapp.net');
  assert.match(img[1].caption, /preview/i);
});

test('unwrapViewOnce finds view-once media nested in any wrapper order', () => {
  assert.equal(cache.unwrapViewOnce({ ephemeralMessage: { message: { viewOnceMessage: { message: { imageMessage: media } } } } }).type, 'imageMessage');
  assert.equal(cache.unwrapViewOnce({ viewOnceMessageV2Extension: { message: { ephemeralMessage: { message: { videoMessage: media } } } } }).type, 'videoMessage');
  assert.equal(cache.unwrapViewOnce({ deviceSentMessage: { message: { viewOnceMessageV2: { message: { audioMessage: media } } } } }).type, 'audioMessage');
  assert.equal(cache.unwrapViewOnce({ ephemeralMessage: { message: { imageMessage: { ...media, viewOnce: true } } } }).type, 'imageMessage');
});

test('cache never replaces a full view-once copy with a stripped redelivery', () => {
  const sock = makeSock();
  assert.equal(cache.remember(sock, { key: { id: 'KEEPFULL1' }, message: viewOnceMsg }), true);
  const stripped = { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg' } } } };
  assert.equal(cache.remember(sock, { key: { id: 'KEEPFULL1' }, message: stripped }), true);
  const found = cache.unwrapViewOnce(cache.get(sock, 'KEEPFULL1').message);
  assert.ok(cache.hasMediaSource(found.media), 'full media source kept');
});

test('.vv finds the quoted view-once inside an ephemeral wrapper', async () => {
  const sock = makeSock();
  const msg = reply('QEPH', viewOnceMsg);
  msg.message = { ephemeralMessage: { message: msg.message } };
  await vv.execute(sock, msg, [], { from: '254711@s.whatsapp.net', command: 'vv' });
  assert.ok(sock.sends.some(([, c]) => c.image), 'image revealed');
});

test('owner targets classify a LID-form user id as LID, not a phone number', () => {
  const { ownerTargets } = require('../talkless/utils/viewOnceReveal');
  assert.deepEqual(
    ownerTargets({ user: { id: '9990001:7@lid', phoneNumber: '254700000001:7@s.whatsapp.net' } }),
    ['254700000001@s.whatsapp.net', '9990001@lid']);
});
