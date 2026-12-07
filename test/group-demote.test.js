'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
global.__CORE__ = require('node:path').resolve(__dirname, '../talkless');
const demote = require('../talkless/commands/admin/demote');
const demoteall = require('../talkless/commands/admin/demoteall');

const BOT_PN = '254700000001@s.whatsapp.net';
const BOT_LID = '9990001@lid';
function makeSock(participants, { owner } = {}) {
  const updates = [];
  const sent = [];
  return {
    user: { id: '254700000001:7@s.whatsapp.net', lid: '9990001:7@lid' },
    updates, sent,
    groupMetadata: async () => ({ participants, owner }),
    groupParticipantsUpdate: async (jid, jids, action) => { updates.push([jid, jids, action]); return jids.map(j => ({ status: '200', jid: j })); },
    sendMessage: async (jid, content) => { sent.push(content); },
  };
}
function makeExtra(replies) { return { from: '1@g.us', reply: async t => { replies.push(t); } }; }
const mention = jid => ({ message: { extendedTextMessage: { contextInfo: { mentionedJid: [jid] } } } });

const people = [
  { id: BOT_LID, phoneNumber: BOT_PN, admin: 'admin' },
  { id: '111@lid', phoneNumber: '254711111111@s.whatsapp.net', admin: 'admin' },
  { id: '222@lid', phoneNumber: '254722222222@s.whatsapp.net', admin: 'admin' },
  { id: '333@lid', phoneNumber: '254733333333@s.whatsapp.net', admin: null },
  { id: '444@lid', phoneNumber: '254744444444@s.whatsapp.net', admin: 'superadmin' },
];

test('demote removes admin rights, matching a phone-number mention against a LID participant', async () => {
  const replies = []; const sock = makeSock(people);
  await demote.execute(sock, mention('254711111111@s.whatsapp.net'), [], makeExtra(replies));
  assert.deepEqual(sock.updates, [['1@g.us', ['111@lid'], 'demote']]);
  assert.equal(replies.length, 0);
});

test('demote refuses non-admins, the creator and the bot itself', async () => {
  for (const jid of ['254733333333@s.whatsapp.net', '444@lid', BOT_PN]) {
    const replies = []; const sock = makeSock(people);
    await demote.execute(sock, mention(jid), [], makeExtra(replies));
    assert.equal(sock.updates.length, 0, `must not demote ${jid}`);
    assert.equal(replies.length, 1);
  }
});

test('demoteall demotes every regular admin and keeps the bot and the creator', async () => {
  const replies = []; const sock = makeSock(people);
  await demoteall.execute(sock, {}, [], makeExtra(replies));
  assert.equal(sock.updates.length, 1);
  assert.deepEqual(sock.updates[0][1].sort(), ['111@lid', '222@lid']);
  assert.equal(sock.updates[0][2], 'demote');
});

test('demoteall reports when nobody can be demoted', async () => {
  const replies = []; const sock = makeSock([people[0], people[3], people[4]]);
  await demoteall.execute(sock, {}, [], makeExtra(replies));
  assert.equal(sock.updates.length, 0);
  assert.match(replies[0], /No admins to demote/);
});
