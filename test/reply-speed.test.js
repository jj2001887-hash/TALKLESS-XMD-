'use strict';
// Reply-speed tests: dispatch must never wait on a live WhatsApp metadata
// query. Group commands used to pay one live groupMetadata round-trip per
// command (plus one more on a cold cache) before the command body ran.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const handlerPath = path.resolve(__dirname, '../talkless/handler.js');
const sessionContext = require('../talkless/utils/sessionCtx');
const config = require('../talkless/config');
const sessionSettings = new Map();
const currentSettings = () => sessionSettings.get(sessionContext.current() || 'default') || {};
const fakeDatabase = {
  getBotSetting(key) {
    const values = currentSettings();
    if (Object.prototype.hasOwnProperty.call(values, key)) return values[key];
    if (key === 'prefix') return '.';
    if (key === 'autoReadMode') return 'off';
    if (key === 'antibug') return false;
    return undefined;
  },
  isModerator() { return false; },
  getGroupSettings() { return currentSettings().groupSettings || {}; },
  getBadWords() { return []; },
  isUserMuted() { return false; },
};
const commandMap = new Map();
const chalkPassThrough = value => value;
const chalk = { magenta: { bold: chalkPassThrough }, cyan: chalkPassThrough, yellow: chalkPassThrough, green: chalkPassThrough, blue: chalkPassThrough, white: chalkPassThrough };
const baileysStub = {
  jidDecode(jid) {
    if (typeof jid !== 'string' || !jid.includes('@')) return null;
    const [rawUser, server] = jid.split('@');
    return { user: rawUser.split(':')[0], server };
  },
  jidEncode(user, server) { return `${user}@${server}`; },
  WAMessageStubType: { REVOKE: 1 },
};
const originalLoad = Module._load;
const originalSetInterval = global.setInterval;
global.setInterval = () => ({ unref() {} });
Module._load = function (request, parent, isMain) {
  if (parent?.filename === handlerPath) {
    if (request === './database') return fakeDatabase;
    if (request === './utils/commandLoader') return { loadCommands: () => commandMap };
    if (request === './utils/stickerCommandStore') return { hashSticker: () => null, getMap: () => ({}) };
    if (request === './utils/groupstats') return { addMessage() {}, getActiveUsers: () => [], getInactiveUsers: () => [] };
    if (request === './utils/autoReact') return { load: () => ({ enabled: false, mode: 'bot' }) };
    if (request === './utils/botMode') return { getMode: () => 'public', canRespond: () => true };
    if (request === './utils/presenceSettings') return { getMode: () => 'off' };
    if (request === './utils/fontConverter') return { applyFont: value => value };
    if (request === './utils/box') return { BOX_CHARS: /[\u2500-\u257f]/, wrapText: value => value };
    if (request === '../helper/cleanText') return { commandScope: { run: (_e, fn) => fn() } };
    if (request === './commands/fun/bomb') return { gameState: new Map() };
    if (request === './commands/fun/tictactoe') return { games: {}, handleTicTacToeMove: async () => false };
  }
  if (request === '@whiskeysockets/baileys') return baileysStub;
  if (request === 'axios') return {};
  if (request === 'chalk') return chalk;
  return originalLoad.call(this, request, parent, isMain);
};
let handler;
try { handler = require(handlerPath); } finally { global.setInterval = originalSetInterval; }

function makeSocket(id, metaProvider, metaDelayMs = 0) {
  const sent = [];
  let calls = 0;
  const sock = {
    user: { id: `${id}:1@s.whatsapp.net` },
    sent,
    get metaCalls() { return calls; },
    groupMetadata: async group => {
      calls++;
      if (metaDelayMs) await new Promise(r => setTimeout(r, metaDelayMs));
      return metaProvider(group);
    },
    sendMessage: async (...args) => { sent.push(args); return {}; },
    sendPresenceUpdate: async () => {},
    readMessages: async () => {},
    ev: { on() {} },
  };
  return sock;
}
function makeGroupMessage(sock, text, group) {
  return {
    key: { remoteJid: group, fromMe: false, id: `msg-${Math.random().toString(16).slice(2)}`, participant: '90001@s.whatsapp.net' },
    message: { conversation: text },
  };
}
function registerCommand(name, properties = {}) {
  const calls = [];
  commandMap.set(name, {
    name,
    ...properties,
    async execute(_sock, _msg, _args, extra) { calls.push(extra); await extra.reply('pong'); },
  });
  return calls;
}
async function dispatch(session, sock, text, group) {
  return sessionContext.run(session, () => handler.handleMessage(sock, makeGroupMessage(sock, text, group)));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test.after(() => {
  Module._load = originalLoad;
  sessionSettings.clear();
  commandMap.clear();
});

test('group command does not wait on a slow groupMetadata fetch (cold cache)', async () => {
  const calls = registerCommand('ping');
  const group = 'speed-cold@g.us';
  const sock = makeSocket('60001', () => ({
    participants: [
      { id: '90001@s.whatsapp.net', admin: null },
      { id: '60001:1@s.whatsapp.net', admin: 'admin' },
    ],
  }), 500);
  sessionSettings.set('60001', { prefix: '.', ownerNumber: ['60001'] });
  const start = Date.now();
  await dispatch('60001', sock, '.ping', group);
  const elapsed = Date.now() - start;
  assert.equal(calls.length, 1, 'command still executes');
  assert.ok(elapsed < 200, `cold-cache dispatch took ${elapsed}ms, must not wait on the 500ms metadata fetch`);
  // Exactly one background refresh for the cold cache, not one per message.
  await dispatch('60001', sock, '.ping', group);
  await dispatch('60001', sock, '.ping', group);
  assert.equal(sock.metaCalls, 1, 'background refresh is deduplicated while in flight');
});

test('cached metadata feeds the command extras (roles) once the refresh lands', async () => {
  const calls = registerCommand('ping2');
  const group = 'speed-warm@g.us';
  const sock = makeSocket('60002', () => ({
    participants: [
      { id: '90001@s.whatsapp.net', admin: 'admin' },
      { id: '60002:1@s.whatsapp.net', admin: 'admin' },
    ],
  }), 50);
  sessionSettings.set('60002', { prefix: '.', ownerNumber: ['60002'] });
  await dispatch('60002', sock, '.ping2', group);
  assert.equal(calls[0].isAdmin, false, 'cold cache: extras fail closed without metadata');
  assert.equal(calls[0].isBotAdmin, false);
  await sleep(150); // background refresh (50ms RTT) lands
  await dispatch('60002', sock, '.ping2', group);
  assert.equal(calls[1].isAdmin, true, 'warm cache: sender admin comes from cached metadata');
  assert.equal(calls[1].isBotAdmin, true, 'warm cache: bot admin comes from cached metadata');
});

test('adminOnly commands still fetch live roles (gate unchanged)', async () => {
  const calls = registerCommand('adminop', { adminOnly: true });
  const group = 'speed-admin@g.us';
  let userRole = null;
  const sock = makeSocket('60003', () => ({
    participants: [
      { id: '90001@s.whatsapp.net', admin: userRole },
      { id: '60003:1@s.whatsapp.net', admin: 'admin' },
    ],
  }), 0);
  sessionSettings.set('60003', { prefix: '.', ownerNumber: ['60003'] });
  await dispatch('60003', sock, '.adminop', group);
  assert.equal(calls.length, 0, 'non-admin sender is rejected by the live gate');
  assert.ok(sock.sent.some(([, c]) => String(c?.text || '').includes('admin')), 'admin-only denial is sent');
  userRole = 'admin';
  await dispatch('60003', sock, '.adminop', group);
  assert.equal(calls.length, 1, 'admin sender passes the live gate');
  assert.equal(calls[0].isAdmin, true, 'gated command extras reuse the live gate result');
});

test('cold-cache dispatch with antitag on does not crash', async () => {
  registerCommand('ping3');
  const group = 'speed-cold-antitag@g.us';
  const sock = makeSocket('60004', () => ({ participants: [] }), 500);
  sessionSettings.set('60004', { prefix: '.', ownerNumber: ['60004'], groupSettings: { antitag: true } });
  await dispatch('60004', sock, '.ping3', group);
  assert.ok(true, 'dispatch completed without throwing on null metadata');
});

test('getGroupMetadataSync returns cached data and null when cold', async () => {
  const group = 'speed-sync@g.us';
  const sock = makeSocket('60005', () => ({ participants: [{ id: 'x@s.whatsapp.net' }] }), 100);
  assert.equal(sessionContext.run('60005', () => handler.getGroupMetadataSync(sock, group)), null);
  await sleep(200); // background refresh lands
  const meta = sessionContext.run('60005', () => handler.getGroupMetadataSync(sock, group));
  assert.ok(meta && Array.isArray(meta.participants), 'warm cache returns the metadata synchronously');
  assert.equal(sock.metaCalls, 1, 'only one refresh fetch ran');
});
