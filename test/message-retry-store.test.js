'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMessageRetryStore, createMessageRetryStateRegistry } = require('../helper/messageRetryStore');

test('retry cache retrieves by exact chat key and falls back to message ID', () => {
  const store = createMessageRetryStore();
  const payload = { conversation: 'hello' };
  store.remember({ remoteJid: '15550001@s.whatsapp.net', id: 'msg-1' }, payload);
  assert.equal(store.get({ remoteJid: '15550001@s.whatsapp.net', id: 'msg-1' }), payload);
  assert.equal(store.get({ remoteJid: '15550001:9@s.whatsapp.net', id: 'msg-1' }), payload);
  assert.equal(store.get({ remoteJid: '15550001@s.whatsapp.net', id: 'missing' }), undefined);
});

test('retry cache prunes expired entries and enforces its size bound', () => {
  let time = 100;
  const store = createMessageRetryStore({ maxEntries: 2, ttlMs: 10, now: () => time });
  store.remember({ remoteJid: 'jid', id: 'a' }, { conversation: 'a' });
  time += 1;
  store.remember({ remoteJid: 'jid', id: 'b' }, { conversation: 'b' });
  time += 1;
  store.remember({ remoteJid: 'jid', id: 'c' }, { conversation: 'c' });
  assert.equal(store.size, 2);
  assert.equal(store.get({ remoteJid: 'jid', id: 'a' }), undefined);
  time += 20;
  assert.equal(store.get({ remoteJid: 'jid', id: 'c' }), undefined);
  assert.equal(store.size, 0);
});

test('session retry state survives reconnects, stays isolated, and clears on session removal', () => {
  const registry = createMessageRetryStateRegistry({ maxSessions: 4 });
  const firstConnection = registry.get('session-a');
  const payload = { conversation: 'recent private reply' };
  firstConnection.sentStore.remember({ remoteJid: '15550001@s.whatsapp.net', id: 'retry-me' }, payload);
  firstConnection.msgRetryCounterCache.set('retry-me:15550001', 2);

  const reconnected = registry.get('session-a');
  assert.equal(reconnected.sentStore.get({ remoteJid: '15550001:1@s.whatsapp.net', id: 'retry-me' }), payload);
  assert.equal(reconnected.msgRetryCounterCache.get('retry-me:15550001'), 2);

  const otherSession = registry.get('session-b');
  assert.equal(otherSession.sentStore.get({ remoteJid: '15550001@s.whatsapp.net', id: 'retry-me' }), undefined);
  registry.delete('session-a');
  const freshSession = registry.get('session-a');
  assert.equal(freshSession.sentStore.get({ remoteJid: '15550001@s.whatsapp.net', id: 'retry-me' }), undefined);

  for (const state of [firstConnection, otherSession, freshSession]) state.msgRetryCounterCache.close?.();
});
