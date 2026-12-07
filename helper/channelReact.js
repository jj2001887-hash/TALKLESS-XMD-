'use strict';
// Multi-channel auto-follow + auto-reaction.
// Runs on EVERY paired session (owner's explicit instruction): each session
// follows the configured newsletters and reacts once to each new post with
// a RANDOM emoji from REACT_EMOJIS (the user's list, one random pick per post).
// A failed follow never throws and never blocks the other channels; reacted
// post ids are persisted per session+channel so a restart never re-reacts
// to an old post.
const fs = require('fs');
const path = require('path');

const CHANNEL_JID_RE = /^\d+@newsletter$/;
// User's reaction emoji list (deduplicated: 🩵 appears twice in the list given).
const REACT_EMOJIS = ['🩵', '💚', '💛', '🧡', '💙', '💗', '👅', '🦠', '⛷️', '🏄'];
const DEFAULT_INTERVAL_MS = 30000;
const MAX_SEEN = 500;

function pickRandomReactionEmoji() {
  return REACT_EMOJIS[Math.floor(Math.random() * REACT_EMOJIS.length)];
}

function getChannelJids(settings) {
  const raw = settings?.CHANNEL_AUTO_REACT_JIDS || settings?.AUTO_FOLLOW_NEWSLETTERS || [];
  const list = (Array.isArray(raw) ? raw : [raw]).map(String).map(s => s.trim())
    .filter(j => CHANNEL_JID_RE.test(j));
  const deduped = [...new Set(list)];
  if (deduped.length) return deduped;
  return settings?.CHANNEL_JID && CHANNEL_JID_RE.test(settings.CHANNEL_JID)
    ? [settings.CHANNEL_JID] : [];
}

function maskChannelJid(jid) {
  const m = String(jid || '').match(/^(\d{6})\d*(@newsletter)$/);
  return m ? `${m[1]}…${m[2]}` : String(jid || '');
}

function getNewsletterMessageIds(response) {
  const findNode = (nodes, tag) => Array.isArray(nodes)
    ? nodes.find(node => node?.tag === tag) : null;
  const messagesNode = response?.tag === 'messages'
    ? response : findNode(response?.content, 'messages');
  const messageNodes = (messagesNode?.content || []).filter(node => node?.tag === 'message');
  return messageNodes.map(node => node?.attrs?.server_id || node?.attrs?.id)
    .filter(Boolean).map(String);
}

function loadState(stateFile) {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
  catch { return {}; }
}

function saveState(stateFile, state) {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  } catch (_) { /* persistence is best-effort; in-memory state still applies */ }
}

// Best-effort follow of every configured channel. Returns one result per
// channel and never throws, so one suspended/unavailable channel cannot
// block the others.
async function followChannels(sock, jids, log) {
  const results = [];
  for (const jid of jids) {
    try {
      if (typeof sock.newsletterFollow === 'function') await sock.newsletterFollow(jid);
      results.push({ jid, ok: true });
      log?.info?.(`Followed ${maskChannelJid(jid)}`);
    } catch (e) {
      results.push({ jid, ok: false, error: String(e?.message || e) });
      log?.warn?.(`Follow failed for ${maskChannelJid(jid)}: ${e?.message || e}`);
    }
  }
  return results;
}

function startChannelAutoReact(sock, sessionId, waNum, options = {}) {
  const settings = options.settings || require('../settings');
  const jids = getChannelJids(settings);
  const log = options.log || {};
  if (!jids.length) {
    log.warn?.('Channel auto-reaction disabled: no channel configured');
    return null;
  }
  if (!sock.query || !sock.generateMessageTag || !sock.newsletterReactMessage) {
    log.warn?.('Channel auto-reaction unavailable: required newsletter methods are missing');
    return null;
  }
  if (sock.__channelAutoReactTimer) return sock.__channelAutoReactTimer;
  const stateFile = options.stateFile
    || path.join(__dirname, '..', 'database', 'channel_auto_react_state.json');
  const intervalMs = options.intervalMs || DEFAULT_INTERVAL_MS;
  const stagger = options.stagger !== false;
  const state = loadState(stateFile);

  // Belt-and-braces: runAutoFollow already follows at connect; a second
  // follow call is idempotent and covers any session that missed it.
  followChannels(sock, jids, log).catch(() => {});

  let busy = false;
  const pollChannel = async (jid) => {
    const stateKey = `${sessionId}|${jid}`;
    if (!state[stateKey]) state[stateKey] = { initialized: false, seen: [] };
    const entry = state[stateKey];
    const response = await sock.query({
      tag: 'iq',
      attrs: {
        id: sock.generateMessageTag(),
        type: 'get',
        to: 's.whatsapp.net',
        xmlns: 'newsletter',
      },
      content: [{
        tag: 'messages',
        attrs: { type: 'jid', jid, count: '20' },
      }],
    });
    const ids = getNewsletterMessageIds(response);
    if (!ids.length) return;
    const seen = new Set((entry.seen || []).map(String));
    if (!entry.initialized) {
      // First sighting: record everything as seen so old posts are never reacted to.
      entry.seen = [...new Set([...seen, ...ids])].slice(-MAX_SEEN);
      entry.initialized = true;
      saveState(stateFile, state);
      log.info?.(`Initialized on ${maskChannelJid(jid)}; will react to new posts from session ${waNum || sessionId}`);
      return;
    }
    for (const serverId of ids) {
      if (seen.has(serverId)) continue;
      // Random 3-40s stagger so all sessions don't react in the same instant.
      if (stagger) await new Promise(r => setTimeout(r, 3000 + Math.floor(Math.random() * 37000)));
      try {
        const emoji = pickRandomReactionEmoji();
        await sock.newsletterReactMessage(jid, serverId, emoji);
        seen.add(serverId);
        entry.seen = [...seen].slice(-MAX_SEEN);
        saveState(stateFile, state);
        log.success?.(`Reacted ${emoji} to new post on ${maskChannelJid(jid)}`, { session: waNum || sessionId, message: serverId });
        if (stagger) await new Promise(r => setTimeout(r, 2500));
      } catch (error) {
        log.warn?.(`Reaction failed for post ${serverId} on ${maskChannelJid(jid)}: ${error.message}`);
      }
    }
  };
  const poll = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const jid of jids) {
        try { await pollChannel(jid); }
        catch (error) {
          log.warn?.(`Channel poll failed for ${maskChannelJid(jid)}: ${error.message}`);
        }
      }
    } finally { busy = false; }
  };
  poll().catch(() => {});
  // Desynchronise the recurring poll: every session polls immediately at
  // connect, so without jitter all ~50 sessions would hit WhatsApp in the
  // same instant every 30s. A per-session period in [30s, 45s) spreads the
  // load and the polls drift apart within minutes. (Jitter applies only to
  // production-scale intervals, so short test intervals stay exact.)
  const _pollPeriodMs = intervalMs >= 10000
    ? intervalMs + Math.floor(Math.random() * 15000)
    : intervalMs;
  sock.__channelAutoReactTimer = setInterval(() => poll().catch(() => {}), _pollPeriodMs);
  sock.__channelAutoReactTimer.unref?.();
  return sock.__channelAutoReactTimer;
}

module.exports = {
  getChannelJids,
  maskChannelJid,
  getNewsletterMessageIds,
  followChannels,
  startChannelAutoReact,
  pickRandomReactionEmoji,
  REACT_EMOJIS,
};
