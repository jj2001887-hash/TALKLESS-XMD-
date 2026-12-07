'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const compat = require('../helper/baileysCompat');
const { inspect } = require('../scripts/ensure-baileys');

const makeSock = (extra = {}) => {
  const sends = [];
  const relays = [];
  return {
    sends,
    relays,
    user: { id: '254700000001:7@s.whatsapp.net', lid: '9990001:7@lid' },
    waUploadToServer: async () => ({ directPath: '/upload' }),
    sendMessage: async (...args) => { sends.push(args); return { key: { id: 'sent' } }; },
    relayMessage: async (...args) => { relays.push(args); return 'MSGID'; },
    ...extra,
  };
};

test('the installed build is recognised as NxBaileys (@poucode/baileys)', () => {
  const sock = makeSock();
  compat.installBaileysCompat(sock);
  const features = compat.detectFeatures(sock);
  assert.ok(features.fork, 'package name is @poucode/baileys');
  assert.ok(features.groupStatus && features.articleCard && features.markdownTable,
    'fork features are available on every socket after the compat layer runs');
});

test('old Baileys builds (6.7, 7.0-rc, wolfsocket) are rejected by the installer check; only NxBaileys is accepted', () => {
  assert.equal(inspect({ name: '@whiskeysockets/baileys', version: '6.7.24' }).ok, false);
  assert.equal(inspect({ name: '@whiskeysockets/baileys', version: '7.0.0-rc14' }).ok, false);
  assert.equal(inspect({ name: 'wolfsocket', version: '1.0.8' }).ok, false, 'the old wolfsocket build is no longer accepted');
  assert.equal(inspect({ name: '@poucode/baileys', version: '2.0.1', homepage: 'https://github.com/NazCodexID/NxBaileys' }).ok, true);
  assert.equal(inspect({ name: '@poucode/baileys', version: '2.0.1', homepage: 'https://github.com/NazCodexID/NxBaileys' }).nx, true);
  assert.equal(inspect(null).ok, false);
});

test('mediaTypeOf sees media wrapped in a group status', () => {
  assert.equal(compat.mediaTypeOf({ imageMessage: {} }), 'image');
  assert.equal(compat.mediaTypeOf({ groupStatusMessageV2: { message: { videoMessage: {} } } }), 'video');
  assert.equal(compat.mediaTypeOf({ groupStatusMessageV2: { message: { audioMessage: { ptt: true } } } }), 'ptt');
  assert.equal(compat.mediaTypeOf({ groupStatusMessageV2: { message: { stickerMessage: {} } } }), 'sticker');
  assert.equal(compat.mediaTypeOf({ extendedTextMessage: { text: 'hi' } }), '');
});

test('group status payload keeps the group status wrapper and a shared message secret', () => {
  const secret = Buffer.alloc(32, 7);
  const built = compat.buildGroupStatusMessage('120@g.us', { extendedTextMessage: { text: 'hello' } }, { messageSecret: secret });
  assert.deepEqual(built.message.messageContextInfo.messageSecret, secret);
  assert.equal(built.message.groupStatusMessageV2.message.extendedTextMessage.text, 'hello');
  assert.deepEqual(built.message.groupStatusMessageV2.message.messageContextInfo.messageSecret, secret);
});

test('sendGroupStatus uses the library method when present and refuses a non-group JID', async () => {
  const calls = [];
  const sock = makeSock({ sendGroupStatus: async (...a) => { calls.push(a); return 'native'; } });
  await compat.sendGroupStatus(sock, '120@g.us', { text: 'hi' });
  assert.deepEqual(calls, [['120@g.us', { text: 'hi' }]]);
  await assert.rejects(() => compat.sendGroupStatus(sock, '2547@s.whatsapp.net', { text: 'hi' }), /group JID/);
});

test('sendGroupStatus relays the payload with the mediatype attribute on stock Baileys', async () => {
  const sock = makeSock();
  await compat.sendGroupStatus(sock, '120@g.us', { image: Buffer.from('img'), caption: 'x' });
  assert.equal(sock.relays.length, 1);
  const [jid, message, options] = sock.relays[0];
  assert.equal(jid, '120@g.us');
  assert.ok(message.groupStatusMessageV2, 'groupStatusMessageV2 wrapper is relayed');
  assert.equal(options.additionalAttributes.mediatype, 'image');
  assert.ok(options.messageId, 'a message id is supplied');
});

test('sendArticleCard falls back to an externalAdReply text card', async () => {
  const sock = makeSock();
  await compat.sendArticleCard(sock, '2547@s.whatsapp.net', {
    url: 'https://example.com', title: 'Title', body: 'Body', thumbnailUrl: 'https://example.com/i.jpg',
  });
  const [jid, content] = sock.sends[0];
  assert.equal(jid, '2547@s.whatsapp.net');
  assert.equal(content.contextInfo.externalAdReply.sourceUrl, 'https://example.com');
  assert.equal(content.contextInfo.externalAdReply.title, 'Title');
  assert.match(content.text, /https:\/\/example\.com/);
  await assert.rejects(() => compat.sendArticleCard(sock, 'x', {}), /needs a URL/);
});

test('markdown tables are parsed, escaped pipes kept, and rendered as monospace text', () => {
  const md = '| Plan | Price |\n| --- | ---: |\n| Basic | $5 |\n| Pro \\| Max | $15 |';
  const table = compat.parseMarkdownTable(md);
  assert.deepEqual(table.headers, ['Plan', 'Price']);
  assert.deepEqual(table.rows, [['Basic', '$5'], ['Pro | Max', '$15']]);
  const text = compat.markdownTableToText(md, { title: 'Plans' });
  assert.match(text, /\*Plans\*/);
  assert.match(text, /Pro \| Max/);
  assert.equal(compat.parseMarkdownTable('no table here'), null);
});

test('sendMarkdownTable uses the native table on the fork and text on stock builds', async () => {
  const native = makeSock();
  compat.installBaileysCompat(native);
  const result = await compat.sendMarkdownTable(native, '2547@s.whatsapp.net', '| a | b |\n| --- | --- |\n| 1 | 2 |', { title: 'T' });
  assert.equal(result.native, true);
  assert.equal(native.sends[0][1].markdownTable.startsWith('| a | b |'), true);
  assert.equal(native.sends[0][1].tableTitle, 'T');

  const stock = makeSock();
  compat.installBaileysCompat(stock);
  const fallback = await compat.sendMarkdownTable(stock, '2547@s.whatsapp.net', '| a | b |\n| --- | --- |\n| 1 | 2 |', { force: true });
  assert.equal(fallback.native, false);
  assert.match(stock.sends[0][1].text, /1 +│ 2/);
  await assert.rejects(
    () => compat.sendMarkdownTable(stock, '2547@s.whatsapp.net', 'plain text'),
    /No markdown table/);
});

test('installBaileysCompat adds the fork methods only when they are missing', () => {
  const stock = makeSock();
  compat.installBaileysCompat(stock);
  assert.equal(typeof stock.sendGroupStatus, 'function');
  assert.equal(typeof stock.sendArticleCard, 'function');
  assert.equal(typeof stock.sendMarkdownTable, 'function');
  assert.equal(typeof stock.baileysFeatures, 'function');

  const nativeGroupStatus = async () => 'native';
  const fork = makeSock({ sendGroupStatus: nativeGroupStatus });
  compat.installBaileysCompat(fork);
  assert.equal(fork.sendGroupStatus, nativeGroupStatus, 'library method is not replaced');
});
