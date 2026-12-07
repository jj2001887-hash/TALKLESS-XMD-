'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
global.__CORE__ = require('node:path').resolve(__dirname, '../talkless');
const database = require('../talkless/database');
const mute = require('../talkless/commands/admin/mute');
const unmute = require('../talkless/commands/admin/unmute');
const promote = require('../talkless/commands/admin/promote');

const people = [
  { id: '9990001@lid', phoneNumber: '254700000001@s.whatsapp.net', admin: 'admin' },
  { id: '333@lid', phoneNumber: '254733333333@s.whatsapp.net', admin: null },
  { id: '111@lid', phoneNumber: '254711111111@s.whatsapp.net', admin: 'admin' },
];
const mention = jid => ({ message: { extendedTextMessage: { contextInfo: { mentionedJid: [jid] } } } });
const mk = () => {
  const updates = []; const sent = [];
  return { updates, sent, user: { id: '254700000001:7@s.whatsapp.net', lid: '9990001:7@lid' },
    groupMetadata: async () => ({ participants: people }),
    groupParticipantsUpdate: async (j, a, act) => { updates.push([j, a, act]); return a.map(x => ({ status: '200', jid: x })); },
    sendMessage: async (j, c) => { sent.push(c); } };
};

test('promote uses the LID participant id when a phone-number mention is given', async () => {
  const sock = mk(); const replies = [];
  await promote.execute(sock, mention('254733333333@s.whatsapp.net'), [], { from: '1@g.us', reply: async t => replies.push(t) });
  assert.deepEqual(sock.updates, [['1@g.us', ['333@lid'], 'promote']]);
});

test('mute stores both aliases so a LID sender is recognised; unmute clears them', async () => {
  const sock = mk(); const replies = [];
  const extra = { from: '55@g.us', reply: async t => replies.push(t) };
  await mute.execute(sock, mention('254733333333@s.whatsapp.net'), [], extra);
  assert.equal(database.isUserMuted('55@g.us', '333@lid'), true);
  assert.equal(database.isUserMuted('55@g.us', '254733333333@s.whatsapp.net'), true);
  await unmute.execute(sock, mention('254733333333@s.whatsapp.net'), [], extra);
  assert.equal(database.isUserMuted('55@g.us', '333@lid'), false);
});

test('mute refuses admins and the bot', async () => {
  const sock = mk(); const replies = [];
  const extra = { from: '56@g.us', reply: async t => replies.push(t) };
  await mute.execute(sock, mention('254711111111@s.whatsapp.net'), [], extra);
  await mute.execute(sock, mention('254700000001@s.whatsapp.net'), [], extra);
  assert.equal(replies.length, 2);
  assert.equal(database.isUserMuted('56@g.us', '111@lid'), false);
});
