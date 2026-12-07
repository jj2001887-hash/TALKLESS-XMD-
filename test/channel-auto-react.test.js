'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  getChannelJids,
  maskChannelJid,
  getNewsletterMessageIds,
  followChannels,
  startChannelAutoReact,
  pickRandomReactionEmoji,
  REACT_EMOJIS,
} = require('../helper/channelReact');

const OLD = '120363426406372312@newsletter';
const BACKUP1 = '120363426643861367@newsletter';
const BACKUP2 = '120363416330216556@newsletter';

const sleep = ms => new Promise(r => setTimeout(r, ms));

function makeSock({ followFail = new Set(), messagesByJid = {} } = {}) {
  const follows = [];
  const reactions = [];
  return {
    follows,
    reactions,
    generateMessageTag: () => 'tag-' + Math.random().toString(36).slice(2),
    newsletterFollow: async (jid) => {
      follows.push(jid);
      if (followFail.has(jid)) throw new Error('follow boom');
    },
    newsletterReactMessage: async (jid, serverId, emoji) => {
      reactions.push({ jid, serverId, emoji });
    },
    query: async ({ content }) => {
      const jid = content[0].attrs.jid;
      const ids = messagesByJid[jid] || [];
      return {
        tag: 'iq',
        content: [{
          tag: 'messages',
          content: ids.map(id => ({ tag: 'message', attrs: { server_id: id } })),
        }],
      };
    },
  };
}

const quietLog = { info: () => {}, warn: () => {}, success: () => {} };

test('REACT_EMOJIS is the user\'s list, deduped to 10 unique emojis', () => {
  // User's list (🩵 given twice) -> 10 unique emojis.
  assert.deepEqual(
    [...REACT_EMOJIS].sort(),
    ['💙', '💚', '💗', '💛', '🦠', '🏄', '⛷️', '👅', '🧡', '🩵'].sort(),
  );
  assert.equal(new Set(REACT_EMOJIS).size, 10);
  assert.ok(!REACT_EMOJIS.includes('❤️'), 'reactions must NOT be ❤️-only');
});

test('pickRandomReactionEmoji always picks from the user\'s list', () => {
  for (let i = 0; i < 200; i++) {
    assert.ok(REACT_EMOJIS.includes(pickRandomReactionEmoji()));
  }
});

test('getChannelJids: validates, dedupes, falls back to CHANNEL_JID', () => {
  assert.deepEqual(
    getChannelJids({ CHANNEL_AUTO_REACT_JIDS: [OLD, BACKUP1, OLD, 'not-a-jid', '123@s.whatsapp.net'] }),
    [OLD, BACKUP1],
  );
  assert.deepEqual(
    getChannelJids({ AUTO_FOLLOW_NEWSLETTERS: [BACKUP2] }),
    [BACKUP2],
  );
  assert.deepEqual(getChannelJids({ CHANNEL_JID: OLD }), [OLD]);
  assert.deepEqual(getChannelJids({}), []);
  assert.deepEqual(getChannelJids({ CHANNEL_JID: 'junk' }), []);
});

test('maskChannelJid hides the middle digits', () => {
  assert.equal(maskChannelJid(OLD), '120363…@newsletter');
  assert.equal(maskChannelJid(BACKUP1), '120363…@newsletter');
  assert.equal(maskChannelJid('garbage'), 'garbage');
});

test('getNewsletterMessageIds extracts server ids', () => {
  const res = {
    tag: 'iq',
    content: [{
      tag: 'messages',
      content: [
        { tag: 'message', attrs: { server_id: '100' } },
        { tag: 'message', attrs: { server_id: '101' } },
        { tag: 'other', attrs: {} },
        { tag: 'message', attrs: { id: '102' } },
      ],
    }],
  };
  assert.deepEqual(getNewsletterMessageIds(res), ['100', '101', '102']);
  assert.deepEqual(getNewsletterMessageIds({}), []);
});

test('followChannels: per-channel results, failure never blocks the rest', async () => {
  const sock = makeSock({ followFail: new Set([BACKUP1]) });
  const results = await followChannels(sock, [OLD, BACKUP1, BACKUP2], quietLog);
  assert.deepEqual(results.map(r => r.ok), [true, false, true]);
  assert.deepEqual(sock.follows, [OLD, BACKUP1, BACKUP2]);
});

test('startChannelAutoReact: one random emoji per new post, per channel, persisted across restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't2-chan-'));
  const stateFile = path.join(dir, 'channel_auto_react_state.json');
  const messagesByJid = { [OLD]: ['1', '2'], [BACKUP1]: ['10'], [BACKUP2]: [] };
  const settings = { CHANNEL_AUTO_REACT_JIDS: [OLD, BACKUP1, BACKUP2] };

  const sock = makeSock({ messagesByJid });
  const timer = startChannelAutoReact(sock, 'sess1', '254700000001', {
    settings, stateFile, intervalMs: 60, stagger: false, log: quietLog,
  });
  try {
    await sleep(120); // first poll: initializes seen, no reactions
    assert.deepEqual(sock.reactions, []);
    assert.deepEqual([...sock.follows].sort(), [OLD, BACKUP1, BACKUP2].sort());

    messagesByJid[OLD] = ['1', '2', '3'];
    messagesByJid[BACKUP1] = ['10', '11'];
    await sleep(200); // interval ticks pick up the new posts
    assert.deepEqual(
      sock.reactions.map(r => `${r.jid}:${r.serverId}`).sort(),
      [`${OLD}:3`, `${BACKUP1}:11`].sort(),
    );
    // One reaction per new post, each a random emoji from the user's list — never ❤️-only.
    for (const r of sock.reactions) {
      assert.ok(REACT_EMOJIS.includes(r.emoji), `unexpected reaction emoji ${r.emoji}`);
      assert.notEqual(r.emoji, '❤️');
    }

    // "Restart": new socket, same state file — old posts must NOT be re-reacted.
    const sock2 = makeSock({ messagesByJid });
    const timer2 = startChannelAutoReact(sock2, 'sess1', '254700000001', {
      settings, stateFile, intervalMs: 60, stagger: false, log: quietLog,
    });
    try {
      await sleep(200);
      assert.deepEqual(sock2.reactions, []);
    } finally { clearInterval(timer2); }
  } finally {
    clearInterval(timer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startChannelAutoReact: no-op without newsletter methods or channels', () => {
  assert.equal(
    startChannelAutoReact({}, 's', '1', { settings: { CHANNEL_AUTO_REACT_JIDS: [OLD] }, log: quietLog }),
    null,
  );
  assert.equal(
    startChannelAutoReact(makeSock(), 's', '1', { settings: {}, log: quietLog }),
    null,
  );
});

test('startChannelAutoReact: production-scale poll period is jittered per session', () => {
  // Reply speed: without jitter every session polled in the same instant
  // every 30s after a restart (~150 queries at once). The period is now
  // intervalMs + random(0..15s) for production-scale intervals only, so
  // short test intervals stay exact. Math.random is stubbed for determinism.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't2-chan-jit-'));
  const stateFile = path.join(dir, 'channel_auto_react_state.json');
  const settings = { CHANNEL_AUTO_REACT_JIDS: [OLD] };
  const realRandom = Math.random;
  const timers = [];
  try {
    Math.random = () => 0;
    timers.push(startChannelAutoReact(makeSock(), 'sessA', '254700000001', {
      settings, stateFile, intervalMs: 30000, stagger: false, log: quietLog,
    }));
    assert.equal(timers[0]._idleTimeout, 30000, 'random 0 -> exactly 30s');

    Math.random = () => 0.5;
    timers.push(startChannelAutoReact(makeSock(), 'sessB', '254700000002', {
      settings, stateFile, intervalMs: 30000, stagger: false, log: quietLog,
    }));
    assert.equal(timers[1]._idleTimeout, 37500, 'random 0.5 -> 37.5s');

    Math.random = () => 0.999;
    timers.push(startChannelAutoReact(makeSock(), 'sessC', '254700000003', {
      settings, stateFile, intervalMs: 30000, stagger: false, log: quietLog,
    }));
    assert.ok(timers[2]._idleTimeout >= 44980 && timers[2]._idleTimeout <= 45000, 'random ~1 -> just under 45s');

    // Short intervals (used by the other tests) are untouched.
    Math.random = () => 0.9;
    timers.push(startChannelAutoReact(makeSock(), 'sessD', '254700000004', {
      settings, stateFile, intervalMs: 60, stagger: false, log: quietLog,
    }));
    assert.equal(timers[3]._idleTimeout, 60, 'short interval is not jittered');
  } finally {
    Math.random = realRandom;
    for (const t of timers) { try { clearInterval(t); } catch (_) {} }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
