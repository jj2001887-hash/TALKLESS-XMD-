// commands/getpp.js — canonical profile-picture command.
//
// HISTORY:
//  * The command used to exist twice — here and in setpp.js, which also
//    exported `name: 'getpp'`. The loader keeps the LAST file it loads per
//    name, and readdir order is filesystem-dependent, so which copy answered
//    `.getpp` was nondeterministic. setpp.js is now a thin re-export of this
//    file, so every name and alias points at this single implementation.
//  * The old copy ignored `args` entirely (`.getpp 2547...` returned the
//    SENDER's own picture) and its quoted-target fallback used
//    `contextInfo.remoteJid`, which in a group is the GROUP JID.
//  * 2026-12-07 (second fix): even after the duplicate was removed, the
//    command died SILENTLY live — the console showed `[ CMD ] • getpp` and
//    then nothing: no picture, no error reply, no crash. The stale
//    `/home/container/commands/general/getpp.js` was NOT the cause (the
//    loader only scans `talkless/commands/`, so that file is never loaded).
//    The real cause: Baileys `profilePictureUrl` and `sendMessage` have no
//    built-in timeout, so on a stalled session the command hung forever
//    inside the fetch or the send, and nothing was ever logged. This file
//    now bounds every network wait with a timeout, logs every stage with a
//    `[getpp]` prefix, and falls back to replying with the picture URL as
//    text when the image send fails — a failure is never swallowed silently.
//  * 2026-12-07 (third fix): the timeout reply itself proved the fetch ran
//    on a FLAPPING session (wa_web_254750260982, disconnecting /
//    reconnecting all evening): "profilePictureUrl timed out after 20000ms".
//    The command was handed a socket object that goes stale the moment its
//    session disconnects — on close the registry drops it and reconnect
//    creates a NEW socket, so waiting on the old object can never work.
//    This file now checks liveness via talkless/utils/socketHealth.js
//    (sock.ws.isOpen), waits briefly for its own session to come back by
//    re-resolving the socket from the registry, and if the session stays
//    down fetches the picture through a different healthy session (any
//    connected account can answer profilePictureUrl). The reply still goes
//    out through the serving session's own socket.
'use strict';

const axios = require('axios');
const {
  tryFetchProfilePictureUrl,
  displayUserTag,
  resolvePhone
} = require('../../utils/jidHelper');
const {
  isSocketLive,
  getLiveSocketForSession,
  waitForSessionSocket,
  getAnyLiveSocket
} = require('../../utils/socketHealth');

// Bounds for the network waits that used to hang forever on a stalled
// session. Exported via `_timeouts` so tests can shrink them.
const TIMEOUTS = {
  FETCH_MS: 20000,
  SEND_MS: 20000,
  // How long to wait for the serving session to reconnect before giving
  // up on it and borrowing another session for the fetch.
  RECONNECT_WAIT_MS: 10000,
  // The fallback fetch runs on a socket that is already known-live, so it
  // gets a shorter bound than the serving attempt.
  FALLBACK_FETCH_MS: 10000
};

// Race a promise against a timer so a stalled Baileys call can never hang
// the command forever. The underlying promise is left pending; only the
// race result matters.
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Message types that can carry contextInfo with a quoted sender / mentions.
const CONTEXT_MESSAGE_KEYS = [
  'extendedTextMessage',
  'imageMessage',
  'videoMessage',
  'stickerMessage',
  'documentMessage',
  'audioMessage'
];

function getContextInfo(message) {
  if (!message || typeof message !== 'object') return {};
  for (const key of CONTEXT_MESSAGE_KEYS) {
    const ctx = message[key] && message[key].contextInfo;
    if (ctx) return ctx;
  }
  return {};
}

// Accepts a bare number (with or without +, with or without a leading @),
// a full JID (phone or LID), or nothing. Returns a JID string or null.
function toJid(input) {
  if (!input) return null;
  let s = String(input).trim();
  if (s.startsWith('@')) s = s.slice(1);
  if (s.includes('@')) return s;
  const digits = s.replace(/[^0-9]/g, '');
  if (!digits) return null;
  return `${digits}@s.whatsapp.net`;
}

/**
 * Work out whose picture to fetch. Priority:
 *   1. Mention / tag
 *   2. Number or JID argument (`.getpp 2547...` / `.getpp <jid>`)
 *   3. Quoted message sender (reply) — participant in groups, remoteJid
 *      only for DMs (in a group remoteJid is the group itself, never a user)
 *   4. The sender themselves (no arg = your own picture)
 * Exported for tests.
 */
function resolveGetppTarget(msg, args, extra) {
  const ctx = getContextInfo(msg && msg.message);

  // 1) Mention / tag
  if (Array.isArray(ctx.mentionedJid) && ctx.mentionedJid.length) {
    return ctx.mentionedJid[0];
  }

  // 2) Phone number / JID argument
  if (args && args.length && args[0]) {
    const jid = toJid(args[0]);
    if (jid) return jid;
  }

  // 3) Reply to a message
  if (ctx.quotedMessage) {
    if (ctx.participant) return ctx.participant;
    // DM: the quoted peer is the chat itself. (In a group the quoted
    // sender is always `participant`; remoteJid there is the group JID,
    // which must never be used as a user target.)
    if (ctx.remoteJid && String(ctx.remoteJid).endsWith('@s.whatsapp.net')) {
      return ctx.remoteJid;
    }
  }

  // 4) Default — sender themselves
  return (extra && extra.sender) || (msg && msg.key && (msg.key.participant || msg.key.remoteJid)) || null;
}

async function downloadBuffer(url, retries = 2) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const response = await axios.get(url, {
        responseType: 'arraybuffer',
        timeout: 15000,
        headers: {
          'User-Agent': 'WhatsApp/2.24.6.77 A'
        }
      });
      return Buffer.from(response.data);
    } catch (e) {
      lastErr = e;
      if (i < retries) await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw lastErr;
}

module.exports = {
  name: 'getpp',
  // Merged alias sets of the two old copies so every previously working
  // spelling keeps working and now runs this same implementation.
  aliases: ['profilepic', 'pp', 'pfp', 'gp', 'getpic', 'getdp'],
  category: 'general',
  description: 'Get profile picture of mentioned, quoted or specified user',
  usage: '.getpp <phone> | reply | tag | (no arg = your own)',
  resolveGetppTarget,
  getContextInfo,
  toJid,
  _timeouts: TIMEOUTS,
  async execute(sock, msg, args, extra) {
    const log = (...a) => console.log('[getpp]', ...a);
    // Hoisted above the try so the catch block can still reply: the
    // effective socket may be a fresh socket re-resolved after the
    // serving session reconnected.
    const from = (extra && extra.from) || (msg && msg.key && msg.key.remoteJid);
    let effSock = sock;
    // Replies go through extra.reply when the serving socket works;
    // if it is dead, fall back to a direct send on the effective socket
    // so the user still gets an answer instead of silence.
    const safeReply = async (text) => {
      try {
        return await withTimeout(extra.reply(text), TIMEOUTS.SEND_MS, 'reply');
      } catch (replyErr) {
        log('extra.reply failed:', replyErr && replyErr.message, '— trying direct send');
        try {
          return await withTimeout(
            effSock.sendMessage(from, { text }, { quoted: msg }),
            TIMEOUTS.SEND_MS,
            'direct reply'
          );
        } catch (directErr) {
          log('direct reply failed:', directErr && directErr.message);
          return null;
        }
      }
    };
    try {
      const targetUser = resolveGetppTarget(msg, args, extra);
      log('target:', targetUser, 'from:', from);
      if (!targetUser) {
        return extra.reply('❌ Could not identify target user.\n\nUsage:\n• .getpp 2547xxxxxxx\n• .getpp @user\n• Reply to a message with .getpp');
      }

      const groupMeta = (extra && extra.groupMetadata) || null;

      // ── Serving-session resilience ──────────────────────────────
      // The socket this command was handed goes stale the moment its
      // session disconnects (the registry drops it; reconnect creates a
      // NEW socket object). If it is not live, wait briefly for the
      // session to come back and re-resolve the socket from the registry.
      // Without a session id (unit-test stubs) there is nothing to wait
      // for, so the handed socket is used as-is.
      const servingSessionId = (sock && sock.__sessionId) || null;
      let servingWasDown = false;
      if (servingSessionId && !isSocketLive(sock)) {
        servingWasDown = true;
        log('serving session', servingSessionId, 'socket not live — waiting up to', TIMEOUTS.RECONNECT_WAIT_MS, 'ms for reconnect…');
        const live = await waitForSessionSocket(servingSessionId, TIMEOUTS.RECONNECT_WAIT_MS, 250, log);
        if (live) {
          effSock = live;
          log('serving session', servingSessionId, 'reconnected — using fresh socket');
        } else {
          log('serving session', servingSessionId, 'still down after wait — will try another healthy session for the fetch');
        }
      }

      // Resolve LID → phone number where possible so the fetch and the
      // display tag use the real number instead of a raw LID.
      let fetchJid = targetUser;
      try {
        const phone = await resolvePhone(effSock, targetUser);
        if (phone) fetchJid = `${phone}@s.whatsapp.net`;
      } catch (_) { /* fall through with the original JID */ }

      const tag = displayUserTag(fetchJid, groupMeta);

      let result = null;
      let fetchErr = null;
      try {
        // Bounded: profilePictureUrl has no timeout of its own, and on a
        // stalled session it used to hang this command forever.
        result = await withTimeout(
          tryFetchProfilePictureUrl(effSock, fetchJid, groupMeta),
          TIMEOUTS.FETCH_MS,
          'profilePictureUrl'
        );
        log('fetched:', result && result.jid, result && result.url ? 'url ok' : 'no url', '(via serving session' + (effSock === sock ? '' : ' — fresh socket after reconnect') + ')');
      } catch (e) {
        fetchErr = e;
        log('fetch failed on serving session:', e && e.message);
        // The serving session is down or its query pipeline is stalled:
        // borrow a different healthy session for this read-only query.
        // Any connected WhatsApp account can answer profilePictureUrl.
        const fb = getAnyLiveSocket(servingSessionId);
        if (fb) {
          log('retrying fetch via healthy session', fb.sessionId);
          try {
            result = await withTimeout(
              tryFetchProfilePictureUrl(fb.sock, fetchJid, groupMeta),
              TIMEOUTS.FALLBACK_FETCH_MS,
              'profilePictureUrl (fallback session)'
            );
            fetchErr = null;
            log('fetched via fallback session', fb.sessionId, ':', result && result.jid, result && result.url ? 'url ok' : 'no url');
          } catch (e2) {
            fetchErr = e2;
            log('fallback fetch failed:', e2 && e2.message);
          }
        }
      }
      if (fetchErr) {
        const e = fetchErr;
        const code = e && e.output && e.output.statusCode;
        const m = String((e && e.message) || '').toLowerCase();
        if (m.includes('timed out')) {
          if (servingWasDown) {
            return safeReply(`❌ The WhatsApp session for this chat is disconnected right now, so I couldn't fetch @${tag}'s picture. Try again in a bit.`);
          }
          return safeReply(`❌ Timed out while fetching @${tag}'s profile picture. The WhatsApp session is slow — try again.`);
        }
        if (code === 401 || code === 403 || m.includes('forbidden') || m.includes('unauthorized') || m.includes('not-authorized')) {
          return safeReply(`❌ @${tag}'s profile picture is private.`);
        }
        if (code === 404 || code === 500 || m.includes('not found') || m.includes('item-not-found')) {
          return safeReply(`❌ No profile picture set for @${tag}.`);
        }
        return safeReply(`❌ Could not fetch profile picture for @${tag}.`);
      }
      if (!result || !result.url) {
        log('no url for', fetchJid);
        return safeReply(`❌ No profile picture found for @${tag}.`);
      }

      // Download the picture; if the download fails, fall back to sending
      // the picture URL itself (plain string — the form Baileys' media
      // preparer handles most reliably in this fork) instead of failing.
      let image;
      try {
        image = await downloadBuffer(result.url);
        log('downloaded image bytes:', image.length);
      } catch (_) {
        log('download failed, falling back to URL string');
        image = result.url;
      }

      const mentions = [...new Set([result.jid, fetchJid, targetUser].filter(Boolean))];
      try {
        // The session may have flapped again between fetch and send, so
        // re-resolve the freshest live socket for it before sending.
        // The reply must still go out through the SERVING session's own
        // socket — a borrowed session can fetch, but it cannot send into
        // this session's chats.
        const sendSock = getLiveSocketForSession(servingSessionId) || effSock;
        // Bounded: a stalled sendMessage used to hang the command forever.
        await withTimeout(
          sendSock.sendMessage(from, {
            image,
            caption: `👤 Profile picture of @${tag}`,
            mentions
          }, {
            quoted: msg
          }),
          TIMEOUTS.SEND_MS,
          'sendMessage'
        );
        log('sent picture of', tag, 'to', from);
      } catch (sendErr) {
        // The user still gets something: the picture URL as a text reply.
        log('image send failed:', sendErr && sendErr.message, '— falling back to URL text');
        await safeReply(`👤 Profile picture of @${tag}:\n${result.url}`);
      }
    } catch (error) {
      // Last resort: log the failure loudly, then try every reply route so
      // the user is never left with silence.
      log('ERROR:', (error && error.stack) || error);
      await safeReply('❌ Profile picture not found for this user.');
    }
  }
};
