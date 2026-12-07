'use strict';
/**
 * talklessBridge — mounts the TALKLESS command pack (talkless/) inside this bot,
 * with per-number data isolation.
 *
 * Every message is dispatched inside an AsyncLocalStorage scope keyed by the
 * paired number (sock.user.id), so talkless/database and talkless/data resolve to
 * talkless/{database,data}/numbers/<number>/ for that session only.
 */
const path = require('path');
const { likeStatus, viewStatus } = require('./helper/statusLike');

// The obfuscated Talkless command modules call global.log(msg, color). The original
// Talkless runtime defines it in its own index.js; this host never did, so any
// failed log call threw "global[...] is not a function" and killed the process.
if (typeof global.log !== 'function') {
  global.log = (msg, color) => {
    if (color) console.log(String(msg));
    else console.log(String(msg));
  };
}

global.__CORE__ = path.join(__dirname, 'talkless');
global.__ROOT__ = path.join(__dirname, 'talkless');

// installs the per-number fs remap BEFORE the Talkless modules are loaded
const sessionFs = require('./talkless/sessionFs');

let _handler = null;

function load() {
  if (!_handler) {
    _handler = require('./talkless/handler');
    console.log(`[TALKLESS] command pack mounted — ${_handler.getCommandCount()} commands`);
  }
  return _handler;
}

function pairedSession(sock) {
  return sessionFs.sessionFromSock(sock);
}

// ─── Auto status view / react ────────────────────────────────
const { DEFAULT_STATUS_EMOJIS: _DEFAULT_STATUS_EMOJIS, OLD_DEFAULT_POOLS: _OLD_DEFAULT_POOLS } = require('./talkless/utils/statusEmojis');
// Pool that older versions saved to disk as the default. If the stored pool is exactly
// this, the owner never customised it, so the new default above is used instead.
const _LEGACY_DEFAULT_POOL = ['🔥','😍','💙','💚','💜','❤️','🥰','😎','😂','🤩','👏','🙌','✨','💯','🎉','😮','🤭','💖','😻','👌','🫶','🥳','💫','😁','🤝','🙏','🌟','😇','🤗','💪','😆','🤯','🧡','💛','🤍','🖤','🎊','👍','😋','🤤','🥹','😌','🌹','💐','👑','⚡','🌈','🍀','🎯','💎'];
const STATUS_MAX_AGE_SECONDS = 60 * 60;
const _statusHandled = new Set();
const _statusProcessing = new Set();

// Shuffle the full pool and use each emoji once before reshuffling. This gives
// statuses varied reactions without repeats until the configured pool cycles.
const _emojiCycles = new Map();
function pickStatusEmoji(st, sock) {
  // The persisted setting is authoritative; do not rely on a separate marker
  // file that may be absent or stored in a different per-number data folder.
  if (!st.randomEmoji) return st.emoji || '💙';
  const configuredPool = Array.isArray(st.emojiPool)
    ? st.emojiPool.filter(e => typeof e === 'string' && e.trim())
    : [];
  const isLegacy = [_LEGACY_DEFAULT_POOL, ..._OLD_DEFAULT_POOLS].some(old =>
    configuredPool.length === old.length && configuredPool.every((e, idx) => e === old[idx]));
  const pool = [...new Set(configuredPool.length && !isLegacy ? configuredPool : _DEFAULT_STATUS_EMOJIS)];
  const key = String(sock?.user?.id || '').split(':')[0];
  const signature = pool.join('|');
  let cycle = _emojiCycles.get(key);
  if (!cycle || cycle.signature !== signature) cycle = { signature, bag: [], last: null };
  if (!cycle.bag.length) {
    cycle.bag = pool.slice();
    for (let i = cycle.bag.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [cycle.bag[i], cycle.bag[j]] = [cycle.bag[j], cycle.bag[i]];
    }
    if (cycle.bag.length > 1 && cycle.bag[0] === cycle.last) {
      [cycle.bag[0], cycle.bag[1]] = [cycle.bag[1], cycle.bag[0]];
    }
  }
  const pick = cycle.bag.shift() || '💙';
  cycle.last = pick;
  _emojiCycles.set(key, cycle);
  return pick;
}

async function handleStatusCore(sock, msg) {
  const session = pairedSession(sock);
  if (!session) return;
  const key = msg?.key;
  const message = msg?.message?.ephemeralMessage?.message || msg?.message;
  if (!key || key.remoteJid !== 'status@broadcast' || key.fromMe || !message) return;
  // Empty message = no-payload status event; key alone still views/reacts.
  if (message.protocolMessage || message.reactionMessage) return;
  const normalizeRecipient = value => {
    if (typeof value !== 'string' || !value.includes('@')) return null;
    const [user, server] = value.split('@');
    if (!user || !server) return null;
    // A participantAlt is usually the phone-number JID for an LID contact.
    // Strip device suffixes because statusJidList addresses contacts, not devices.
    return `${user.split(':')[0]}@${server}`;
  };
  const participantJids = [...new Set([
    key.participantAlt,
    msg.participantAlt,
    // NxBaileys: a status author's alternate (phone-number) address is in
    // remoteJidAlt; participantAlt is only set for group messages.
    key.remoteJidAlt,
    msg.remoteJidAlt,
    key.participant,
    msg.participant
  ].map(normalizeRecipient).filter(Boolean))];
  if (!participantJids.length) {
    console.warn('[STATUS] skipped status without a participant JID:', key.id || '(no message id)');
    return;
  }

  // WhatsApp replays every active status on (re)connect. Statuses older than 6 hours are
  // skipped so a long outage does not turn into a burst of reactions.
  const postedAt = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp) || 0;
  if (postedAt && Date.now() / 1000 - postedAt > STATUS_MAX_AGE_SECONDS) return;

  const canonicalAuthor = participantJids.find(j => j.endsWith('@s.whatsapp.net')) || participantJids[0];
  const dedupe = session + '|' + (key.id || '') + '|' + canonicalAuthor;
  if (_statusHandled.has(dedupe) || _statusProcessing.has(dedupe)) return;
  _statusProcessing.add(dedupe);

  try {
    const db = require('./talkless/database');
    const st = db.loadSettings();
    if (!st.enabled && !st.react) return;

    const currentSettings = st;
    if (!currentSettings.enabled && !currentSettings.react) {
      // One delayed repeat for fresh statuses: the first relay can land before
    // WhatsApp has propagated the status, and is then never shown to the author.
    if (!postedAt || Date.now() / 1000 - postedAt < 600) {
      const emoji = currentSettings.react ? pickStatusEmoji(currentSettings, sock) : null;
      setTimeout(() => {
        if (currentSettings.enabled) viewStatus(sock, msg).catch(() => {});
        if (emoji) likeStatus(sock, msg, emoji).catch(() => {});
      }, 4000).unref?.();
    }
    _statusHandled.add(dedupe);
      return;
    }

    let viewError = null;
    const viewPromise = currentSettings.enabled
      ? viewStatus(sock, msg).then(() => console.log('[STATUS] viewed status ' + (key.id || '')))
          .catch(e => { viewError = e; console.error('[STATUS] view failed:', e.message); })
      : Promise.resolve();

    if (!currentSettings.react && currentSettings.enabled && !viewError) {
      console.log('[STATUS] viewed status ' + (key.id || '') + ' but reactions are OFF (run .autostatusreact on)');
    }
    if (currentSettings.react) {
      const emoji = pickStatusEmoji(currentSettings, sock);
      let sent = false;
      let lastError;
      try {
        // Baileys-level status reaction (helper/statusLike.js): resolves LID authors and
        // tries every valid recipient list until WhatsApp accepts one.
        await likeStatus(sock, msg, emoji);
        sent = true;
      } catch (error) {
        lastError = error;
      }
      if (sent) console.log(`[STATUS] ${emoji} liked status ${key.id || ''} from +${(participantJids[0] || '').split('@')[0]}`);
      if (!sent) {
        console.error('[STATUS] react failed for status', key.id || '(no id)', lastError?.message || 'unknown send error');
        throw lastError || new Error('status react send failed'); // wrapper retries once
      }
    }

    // A failed view must not be marked handled just because the reaction
    // succeeded (or reactions are off): throw so the queue retries once.
    await viewPromise;
    if (viewError) throw viewError;

    _statusHandled.add(dedupe);
    if (_statusHandled.size > 2000) _statusHandled.delete(_statusHandled.values().next().value);
  } finally {
    _statusProcessing.delete(dedupe);
  }
}


// ── Fast per-session queue ───────────────────────────────────
// Fresh statuses jump ahead of reconnect replay backlog, and up to 3 run in
// parallel per session so one slow relay cannot delay a new status.
const _statusQueues = new Map();
function handleStatusImpl(sock, msg, session) {
  const qkey = session || pairedSession(sock);
  if (!qkey) return Promise.resolve();
  let q = _statusQueues.get(qkey);
  if (!q) { q = { items: [], active: 0 }; _statusQueues.set(qkey, q); }
  const postedAt = Number(msg?.messageTimestamp?.low ?? msg?.messageTimestamp) || Math.floor(Date.now() / 1000);
  return new Promise(resolve => {
    q.items.push({ sock, msg, session: qkey, postedAt, resolve });
    q.items.sort((a, b) => b.postedAt - a.postedAt); // newest first
    const pump = () => {
      while (q.active < 3 && q.items.length) {
        const item = q.items.shift();
        // Drop stale backlog when fresher work is waiting behind it.
        if (Date.now() / 1000 - item.postedAt > 900 && q.items.length) { item.resolve(); continue; }
        q.active++;
        sessionFs.runWithSession(item.session, async () => {
          try { await handleStatusCore(item.sock, item.msg); }
          catch (e) {
            console.warn('[STATUS] first attempt failed, retrying:', e && e.message);
            await new Promise(r => setTimeout(r, 500));
            await handleStatusCore(item.sock, item.msg);
          }
        }).catch(e => console.error('[STATUS] auto view/react error:', e && e.message))
          .finally(() => { q.active--; item.resolve(); pump(); });
      }
      if (!q.active && !q.items.length) _statusQueues.delete(qkey);
    };
    pump();
  });
}

module.exports = {
  async handle(sock, msg) {
    const session = pairedSession(sock);
    if (!session) return;
    return sessionFs.runWithSession(session, async () => {
      try {
        return await load().handleMessage(sock, msg);
      } catch (e) {
        console.error('[TALKLESS] handler error:', e && e.message);
      }
    });
  },
  // Auto view / auto react for WhatsApp statuses (status@broadcast).
  initializeStatusSettings(sock) {
    const session = pairedSession(sock);
    if (!session) throw new Error('Cannot initialize status settings without a paired identity');
    return sessionFs.runWithSession(session, () => require('./talkless/database').loadSettings());
  },
  handleStatus(sock, msg) {
    const session = pairedSession(sock);
    if (!session) return Promise.resolve();
    return handleStatusImpl(sock, msg, session);
  },
  // Emoji reaction on a view-once message -> the media goes to this number's private chat.
  handleViewOnceReaction(sock, msg) {
    const session = pairedSession(sock);
    if (!session) return Promise.resolve(false);
    return sessionFs.runWithSession(session, async () => {
      try { return await require('./talkless/utils/viewOnceReveal').onReaction(sock, msg); }
      catch (e) { console.error('[VV] reaction error:', e && e.message); return false; }
    });
  },
  // Cache every incoming message the moment it arrives (antidelete / antiedit need the original).
  store(sock, msg) {
    const session = pairedSession(sock);
    if (!session) return;
    sessionFs.runWithSession(session, () => {
      try { require('./talkless/utils/viewOnceCache').remember(sock, msg); } catch (_) {}
      try { load().storeForAnti(sock, msg); } catch (_) {}
    });
  },
  // Deleted messages: from messages.update (stub REVOKE) ...
  handleMessagesUpdate(sock, updates) {
    const session = pairedSession(sock);
    if (!session) return Promise.resolve();
    return sessionFs.runWithSession(session, async () => {
      try { return await load().handleMessagesUpdate(sock, updates); } catch (e) {
        console.error('[TALKLESS] messages.update error:', e && e.message);
      }
    });
  },
  // ... and from protocolMessage REVOKE notices in messages.upsert.
  handleRevoke(sock, items) {
    const session = pairedSession(sock);
    if (!session) return Promise.resolve();
    return sessionFs.runWithSession(session, async () => {
      try { return await load().handleRevokes(sock, items); } catch (e) {
        console.error('[TALKLESS] revoke error:', e && e.message);
      }
    });
  },
  // Edited messages arriving as protocolMessage (type 14) in messages.upsert.
  handleEdit(sock, items) {
    const session = pairedSession(sock);
    if (!session) return Promise.resolve();
    return sessionFs.runWithSession(session, async () => {
      try { return await load().handleEdits(sock, items); } catch (e) {
        console.error('[TALKLESS] edit error:', e && e.message);
      }
    });
  },
  handleGroupUpdate(sock, update) {
    const session = pairedSession(sock);
    if (!session) return Promise.resolve();
    return sessionFs.runWithSession(session, async () => {
      try { return await load().handleGroupUpdate(sock, update); } catch (e) {
        console.error('[TALKLESS] group update error:', e && e.message);
      }
    });
  },
  initAntiCall(sock) {
    try { return load().initializeAntiCall(sock); } catch (e) {
      console.error('[TALKLESS] anticall error:', e && e.message);
    }
  },
  get count() {
    try { return load().getCommandCount(); } catch { return 0; }
  },
  preload() { load(); },
};
