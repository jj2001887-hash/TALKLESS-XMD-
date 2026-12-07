/**
 * Message Handler - Processes incoming messages and executes commands
 */

const config = require('./config');
const database = require('./database');
const stickerCommandStore = require('./utils/stickerCommandStore');
const {
  loadCommands
} = require('./utils/commandLoader');
const {
  addMessage,
  getActiveUsers,
  getInactiveUsers
} = require('./utils/groupstats');
const {
  jidDecode,
  jidEncode
} = require('@whiskeysockets/baileys');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const sessionContext = require('./utils/sessionCtx');

// Group metadata cache to prevent rate limiting
const groupMetadataCache = new Map();
const CACHE_TTL = 300000; // 5 minute cache (was 1 min)

// Settings caches — avoids disk reads on every message
const _arSettingsCache = new Map();
const _autoReadCache = new Map();
const SETTINGS_CACHE_TTL = 8000; // 8 seconds

const getSessionKey = sock => {
  const contextSession = sessionContext.current();
  if (contextSession) return String(contextSession);
  const socketId = sock?.user?.id;
  if (socketId) return String(socketId).split('@')[0].split(':')[0].replace(/\D/g, '') || 'default';
  return 'default';
};
const getGroupCacheKey = (sock, groupId) => `${getSessionKey(sock)}|${groupId}`;

function getCachedArSettings(sock) {
  const key = getSessionKey(sock);
  const cached = _arSettingsCache.get(key);
  if (cached && Date.now() < cached.expiry) return cached.value;
  let value;
  try {
    value = require('./utils/autoReact').load();
  } catch {
    value = {
      enabled: false,
      mode: 'bot'
    };
  }
  _arSettingsCache.set(key, { value, expiry: Date.now() + SETTINGS_CACHE_TTL });
  return value;
}
function getCachedAutoRead(sock) {
  const key = getSessionKey(sock);
  const cached = _autoReadCache.get(key);
  if (cached && Date.now() < cached.expiry) return cached.value;
  let value;
  try {
    const db = require('./database');
    value = {
      mode: db.getBotSetting('autoReadMode') || 'off'
    };
  } catch {
    value = {
      mode: 'off'
    };
  }
  _autoReadCache.set(key, { value, expiry: Date.now() + SETTINGS_CACHE_TTL });
  return value;
}

// Invalidate settings caches when commands change them (called by set commands)
global.invalidateSettingsCache = () => {
  const key = sessionContext.current() || 'default';
  _arSettingsCache.delete(String(key));
  _autoReadCache.delete(String(key));
};

// ── ViewOnce Reveal Cache ────────────────────────────────────────────────────
// Stores recently-seen view-once messages so emoji reactions can look them up.
// Key: message ID (string)   Value: { msg, expires }
const voCache = new Map();
const VO_CACHE_TTL = 10 * 60 * 1000; // keep entries for 10 minutes

// Resolve the bot's own JID once, consistently, wherever we need to DM ourselves.
const getSelfJid = sock => {
  const candidates = [sock?.user?.id, sock?.user?.phoneNumber, sock?.user?.pn, sock?.user?.lid]
    .filter(v => typeof v === 'string' && v.includes('@'))
    .map(v => v.split(':')[0].split('@')[0] + '@' + v.split('@')[1]);
  return candidates.find(j => j.endsWith('@s.whatsapp.net')) || candidates.find(j => j.endsWith('@lid')) || candidates[0] || '';
};
function cacheViewOnceMsg(msg, sock) {
  try {
    const id = msg.key?.id;
    if (!id) return;
    const raw = msg.message || {};
    if (!require('./utils/viewOnceCache').unwrapViewOnce(raw)) return;
    // Keep the per-session six-hour cache in sync with the short local cache.
    // This also covers direct handler use and reconnect/append delivery paths.
    try { require('./utils/viewOnceCache').remember(sock, msg); } catch (_) {}
    voCache.set(id, {
      msg,
      expires: Date.now() + VO_CACHE_TTL
    });
    // Evict expired entries every so often
    if (voCache.size % 20 === 0) {
      const now = Date.now();
      for (const [k, v] of voCache) {
        if (v.expires < now) voCache.delete(k);
      }
    }
  } catch (_) {}
}

/** Reveal a cached view-once message and DM the media to targetJid. */
async function revealVoToDM(sock, originalMsg, targetJid) {
  const {
    downloadContentFromMessage
  } = require('@whiskeysockets/baileys');
  const {
    createTempFilePath,
    deleteTempFile
  } = require('./utils/tempManager');
  const VO_WRAPPERS = ['viewOnceMessageV2Extension', 'viewOnceMessageV2', 'viewOnceMessage'];
  const MEDIA_DL = {
    imageMessage: 'image',
    videoMessage: 'video',
    audioMessage: 'audio'
  };
  let raw = originalMsg.message || {};
  // Unwrap ephemeral layer
  if (raw.ephemeralMessage?.message) raw = raw.ephemeralMessage.message;
  let innerMsg = null,
    mtype = null,
    dlType = null;
  for (const wrapper of VO_WRAPPERS) {
    const inner = raw[wrapper]?.message;
    if (inner) {
      mtype = Object.keys(inner).find(k => MEDIA_DL[k]);
      if (mtype) {
        innerMsg = inner;
        dlType = MEDIA_DL[mtype];
        break;
      }
    }
  }
  // Direct viewOnce flag fallback
  if (!innerMsg) {
    for (const [mt, dl] of Object.entries(MEDIA_DL)) {
      if (raw[mt]?.viewOnce) {
        innerMsg = {
          [mt]: {
            ...raw[mt],
            viewOnce: false
          }
        };
        mtype = mt;
        dlType = dl;
        break;
      }
    }
  }
  if (!innerMsg || !mtype) return false;
  let tmpPath = null;
  try {
    tmpPath = createTempFilePath('vvo', mtype === 'imageMessage' ? 'jpg' : 'mp4');
    const writeStream = require('fs').createWriteStream(tmpPath);
    const dlStream = await downloadContentFromMessage(innerMsg[mtype], dlType);
    await new Promise((res, rej) => {
      dlStream.pipe(writeStream);
      writeStream.on('finish', res);
      writeStream.on('error', rej);
      dlStream.on('error', rej);
    });
    const caption = innerMsg[mtype]?.caption || '';
    if (mtype === 'imageMessage') {
      await sock.sendMessage(targetJid, {
        image: {
          url: tmpPath
        },
        caption: caption || '🖼️ *ViewOnce Image*'
      });
    } else if (mtype === 'videoMessage') {
      await sock.sendMessage(targetJid, {
        video: {
          url: tmpPath
        },
        caption: caption || '🎬 *ViewOnce Video*',
        mimetype: 'video/mp4'
      });
    } else {
      await sock.sendMessage(targetJid, {
        audio: {
          url: tmpPath
        },
        mimetype: innerMsg[mtype]?.mimetype || 'audio/mp4',
        ptt: false
      });
    }
    return true;
  } finally {
    if (tmpPath) deleteTempFile(tmpPath);
  }
}

// Load all commands
const commands = loadCommands();

// Unwrap WhatsApp containers (ephemeral, view once, etc.)
const getMessageContent = msg => {
  if (!msg || !msg.message) return null;
  let m = msg.message;

  // Common wrappers in modern WhatsApp
  if (m.ephemeralMessage) m = m.ephemeralMessage.message;
  // rc13: viewOnceMessageV2Extension is the newest viewonce wrapper — unwrap before V2/V1
  if (m.viewOnceMessageV2Extension) m = m.viewOnceMessageV2Extension.message;
  if (m.viewOnceMessageV2) m = m.viewOnceMessageV2.message;
  if (m.viewOnceMessage) m = m.viewOnceMessage.message;
  if (m.documentWithCaptionMessage) m = m.documentWithCaptionMessage.message;

  // You can add more wrappers if needed later
  return m;
};

// Cached group metadata getter with rate limit handling (for non-admin checks)
const getCachedGroupMetadata = async (sock, groupId) => {
  try {
    if (!groupId || !groupId.endsWith('@g.us')) return null;
    const cacheKey = getGroupCacheKey(sock, groupId);
    const cached = groupMetadataCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) return cached.data;

    const metadata = await sock.groupMetadata(groupId);
    groupMetadataCache.set(cacheKey, { data: metadata, timestamp: Date.now() });
    return metadata;
  } catch (error) {
    const cacheKey = getGroupCacheKey(sock, groupId);
    if (error.message && (error.message.includes('forbidden') || error.message.includes('403') || error.statusCode === 403 || error.output?.statusCode === 403 || error.data === 403)) {
      groupMetadataCache.set(cacheKey, { data: null, timestamp: Date.now() });
      return null;
    }
    const cached = groupMetadataCache.get(cacheKey);
    if (cached && error.message && error.message.includes('rate-overlimit')) return cached.data;
    if (cached) return cached.data;
    return null;
  }
};

// Synchronous cache read for the dispatch path, with a background refresh
// when the entry is missing or stale. Callers must tolerate null:
// dispatch never waits on a live WhatsApp query (see the reply-speed
// work). A stale entry is still usable for this message; a missing one
// means null and the refresh fills the cache for the next message.
const _groupMetaRefreshes = new Set();
const getGroupMetadataSync = (sock, groupId) => {
  if (!groupId || !groupId.endsWith('@g.us')) return null;
  const cacheKey = getGroupCacheKey(sock, groupId);
  const cached = groupMetadataCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) return cached.data;
  if (!_groupMetaRefreshes.has(cacheKey)) {
    _groupMetaRefreshes.add(cacheKey);
    getCachedGroupMetadata(sock, groupId).catch(() => {}).finally(() => _groupMetaRefreshes.delete(cacheKey));
  }
  return cached ? cached.data : null;
};

// Live group metadata getter. Authorization callers never fall back to cache.
const { createInflightDedupe } = require('./utils/groupMeta');
// Concurrent isAdmin + isBotAdmin checks for one group used to fire two
// identical WhatsApp metadata requests back to back. Share one in-flight
// request per group instead.
const _liveMetaDedupe = createInflightDedupe();
const getLiveGroupMetadata = (sock, groupId) => {
  if (!groupId || !groupId.endsWith('@g.us')) return Promise.resolve(null);
  return _liveMetaDedupe(getGroupCacheKey(sock, groupId), async () => {
  try {
    const metadata = await sock.groupMetadata(groupId);
    if (!metadata || !Array.isArray(metadata.participants)) return null;
    groupMetadataCache.set(getGroupCacheKey(sock, groupId), { data: metadata, timestamp: Date.now() });
    return metadata;
  } catch (error) {
    // WhatsApp can briefly throttle metadata requests. For transient failures,
    // allow only this socket's recently confirmed role data (max 60 seconds).
    // Do not fall back for forbidden/permission failures, which may mean access
    // was revoked.
    const message = String(error?.message || '').toLowerCase();
    const transient = /rate.?overlimit|too many requests|429|timeout|timed out|econnreset|503|502/.test(message) ||
      [429, 502, 503].includes(error?.status) || [429, 502, 503].includes(error?.statusCode) ||
      [429, 502, 503].includes(error?.response?.status) || [429, 502, 503].includes(error?.output?.statusCode);
    if (transient) {
      const cached = groupMetadataCache.get(getGroupCacheKey(sock, groupId));
      if (cached && Date.now() - cached.timestamp <= 60_000 && Array.isArray(cached.data?.participants)) return cached.data;
    }
    return null;
  }
  });
};

// Alias for backward compatibility (non-admin features use cached)
const getGroupMetadata = getCachedGroupMetadata;

// Helper functions
const getConfiguredOwners = () => {
  let configured;
  try { configured = database.getBotSetting('ownerNumber'); } catch (_) {}
  // Explicit per-session values, including an empty list, replace the legacy global list.
  const owners = configured === undefined ? config.ownerNumber : configured;
  return Array.isArray(owners) ? owners : owners == null || owners === '' ? [] : [owners];
};
const isOwner = sender => {
  if (!sender) return false;
  const owners = getConfiguredOwners();
  const rawNum = sender.split('@')[0].split(':')[0];
  if (owners.some(owner => String(owner).replace(/\D/g, '') === rawNum)) return true;
  try {
    const normalizedSender = normalizeJidWithLid(sender);
    const senderNumber = normalizeJid(normalizedSender);
    if (senderNumber && owners.some(owner => {
      owner = String(owner);
      const normalizedOwner = normalizeJidWithLid(owner.includes('@') ? owner : `${owner}@s.whatsapp.net`);
      return normalizeJid(normalizedOwner) === senderNumber;
    })) return true;
  } catch (_) {}
  return false;
};
const isSudo = sender => {
  if (!sender) return false;
  // Normalize: strip @domain and :deviceId so "1234:7@s.whatsapp.net" → "1234"
  const number = sender.split('@')[0].split(':')[0];
  return database.isModerator(number);
};

// Alias for backward compat
const isMod = isSudo;

// LID mapping cache
const lidMappingCache = new Map();

// Periodically evict old groupMetadataCache entries (every 10 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of groupMetadataCache) {
    if (now - val.timestamp > 10 * 60 * 1000) groupMetadataCache.delete(key);
  }
  // Clear lid mapping cache completely every 10 minutes to prevent unbounded growth
  lidMappingCache.clear();
}, 10 * 60 * 1000);

// Helper to normalize JID to just the number part
const normalizeJid = jid => {
  if (!jid) return null;
  if (typeof jid !== 'string') return null;

  // Remove device ID if present (e.g., "1234567890:0@s.whatsapp.net" -> "1234567890")
  if (jid.includes(':')) {
    return jid.split(':')[0];
  }
  // Remove domain if present (e.g., "1234567890@s.whatsapp.net" -> "1234567890")
  if (jid.includes('@')) {
    return jid.split('@')[0];
  }
  return jid;
};

// Get LID mapping value from session files
const getLidMappingValue = (user, direction) => {
  if (!user) return null;
  const cacheKey = `${direction}:${user}`;
  if (lidMappingCache.has(cacheKey)) {
    return lidMappingCache.get(cacheKey);
  }
  const sessionPath = path.join(__dirname, config.sessionName || 'session');
  const suffix = direction === 'pnToLid' ? '.json' : '_reverse.json';
  const filePath = path.join(sessionPath, `lid-mapping-${user}${suffix}`);
  if (!fs.existsSync(filePath)) {
    lidMappingCache.set(cacheKey, null);
    return null;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    const value = raw ? JSON.parse(raw) : null;
    lidMappingCache.set(cacheKey, value || null);
    return value || null;
  } catch (error) {
    lidMappingCache.set(cacheKey, null);
    return null;
  }
};

// Normalize JID handling LID conversion
const normalizeJidWithLid = jid => {
  if (!jid) return jid;
  try {
    const decoded = jidDecode(jid);
    if (!decoded?.user) {
      return `${jid.split(':')[0].split('@')[0]}@s.whatsapp.net`;
    }
    let user = decoded.user;
    let server = decoded.server === 'c.us' ? 's.whatsapp.net' : decoded.server;
    const mapToPn = () => {
      const pnUser = getLidMappingValue(user, 'lidToPn');
      if (pnUser) {
        user = pnUser;
        server = server === 'hosted.lid' ? 'hosted' : 's.whatsapp.net';
        return true;
      }
      return false;
    };
    if (server === 'lid' || server === 'hosted.lid') {
      mapToPn();
    } else if (server === 's.whatsapp.net' || server === 'hosted') {
      mapToPn();
    }
    if (server === 'hosted') {
      return jidEncode(user, 'hosted');
    }
    return jidEncode(user, 's.whatsapp.net');
  } catch (error) {
    return jid;
  }
};

// Build comparable JID variants (PN + LID) for matching
const buildComparableIds = jid => {
  if (!jid) return [];
  try {
    const decoded = jidDecode(jid);
    if (!decoded?.user) {
      return [normalizeJidWithLid(jid)].filter(Boolean);
    }
    const variants = new Set();
    const normalizedServer = decoded.server === 'c.us' ? 's.whatsapp.net' : decoded.server;
    variants.add(jidEncode(decoded.user, normalizedServer));
    const isPnServer = normalizedServer === 's.whatsapp.net' || normalizedServer === 'hosted';
    const isLidServer = normalizedServer === 'lid' || normalizedServer === 'hosted.lid';
    if (isPnServer) {
      const lidUser = getLidMappingValue(decoded.user, 'pnToLid');
      if (lidUser) {
        const lidServer = normalizedServer === 'hosted' ? 'hosted.lid' : 'lid';
        variants.add(jidEncode(lidUser, lidServer));
      }
    } else if (isLidServer) {
      const pnUser = getLidMappingValue(decoded.user, 'lidToPn');
      if (pnUser) {
        const pnServer = normalizedServer === 'hosted.lid' ? 'hosted' : 's.whatsapp.net';
        variants.add(jidEncode(pnUser, pnServer));
      }
    }
    return Array.from(variants);
  } catch (error) {
    return [jid];
  }
};

// Find participant by either PN JID or LID JID
const findParticipant = (participants = [], userIds) => {
  const asComparableJid = id => {
    if (typeof id !== 'string') return id;
    return /^\+?\d+$/.test(id) ? `${id.replace(/\D/g, '')}@s.whatsapp.net` : id;
  };
  const targets = (Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean)
    .map(asComparableJid).flatMap(id => buildComparableIds(id));
  if (!targets.length) return null;
  return participants.find(participant => {
    if (!participant) return false;
    const participantIds = [participant.id, participant.jid, participant.lid, participant.userJid, participant.phoneNumber, participant.pn]
      .filter(Boolean).map(asComparableJid).flatMap(id => buildComparableIds(id));
    return participantIds.some(id => targets.includes(id));
  }) || null;
};
const hasAdminRole = participant => !!participant && (
  participant.admin === 'admin' || participant.admin === 'superadmin' ||
  participant.admin === true || participant.isAdmin === true
);
const isAdmin = async (sock, participant, groupId, groupMetadata = null) => {
  if (!participant || !groupId || !groupId.endsWith('@g.us')) return false;
  // Authorization always fetches LIVE roles: a demotion must take effect
  // immediately and a forbidden (403) metadata response must fail closed —
  // both are pinned by tests, so no cache may stand in here. The live
  // fetch is deduplicated in-flight (see getLiveGroupMetadata), so the
  // isAdmin + isBotAdmin pair in one command still costs one request.
  const liveMetadata = await getLiveGroupMetadata(sock, groupId);
  if (!liveMetadata || !liveMetadata.participants) return false;
  const foundParticipant = findParticipant(liveMetadata.participants, participant);
  return hasAdminRole(foundParticipant);
};
const isBotAdmin = async (sock, groupId, groupMetadata = null) => {
  if (!sock.user || !groupId || !groupId.endsWith('@g.us')) return false;
  try {
    const botJids = [
      sock.user.id, sock.user.lid, sock.user.phoneNumber, sock.user.pn,
      sock.authState?.creds?.me?.id, sock.authState?.creds?.me?.lid,
      ...(Array.isArray(sock.__selfJids) ? sock.__selfJids : []),
    ].filter(Boolean);
    if (!botJids.length) return false;
    // Same live-only rule as isAdmin (see above): no cached roles for
    // authorization, one shared in-flight fetch at most.
    const liveMetadata = await getLiveGroupMetadata(sock, groupId);
    if (!liveMetadata || !liveMetadata.participants) return false;
    const participant = findParticipant(liveMetadata.participants, botJids);
    return hasAdminRole(participant);
  } catch (_) {
    return false;
  }
};
// System JID filter - checks if JID is from broadcast/status/newsletter
const isSystemJid = jid => {
  if (!jid) return true;
  return jid.includes('@broadcast') || jid.includes('status.broadcast') || jid.includes('@newsletter') || jid.includes('@newsletter.');
};

// Resolve the command prefix once per incoming message from the active session's DB.
const getRequestPrefix = () => {
  let prefix = config.prefix ?? '.';
  try {
    const savedPrefix = database.getBotSetting('prefix');
    if (savedPrefix !== undefined && savedPrefix !== null) prefix = savedPrefix;
  } catch (_) {}
  return prefix == null ? '.' : String(prefix);
};

// Main message handler
const handleMessage = async (sock, msg) => {
  try {
    // Debug logging to see all messages
    // Debug log removed

    if (!msg.message) return;
    const requestPrefix = getRequestPrefix();

    // Store message for antidelete and antiedit
    try {
      const antidelete = commands.get('antidelete');
      if (antidelete?.storeMessage) antidelete.storeMessage(msg, sock);
    } catch (_) {}
    try {
      const antiedit = commands.get('antiedit');
      if (antiedit?.storeMessage) antiedit.storeMessage(msg, sock);
    } catch (_) {}

    // Cache view-once messages so emoji reactions can look them up later
    try {
      cacheViewOnceMsg(msg, sock);
    } catch (_) {}

    // ── Emoji reaction → reveal view-once to paired-number DM ───────────────
    // Any non-empty emoji reaction is the trigger. WhatsApp may deliver the
    // reaction from a participant, a LID, or the paired account itself, so do
    // not gate this on owner identity. The destination is always this socket's
    // own phone-number chat, never the chat where the reaction was posted.
    if (msg.message?.reactionMessage) {
      try {
        // Shared helper (talkless/utils/viewOnceReveal.js): looks the reacted message up in the
        // view-once cache and sends it to the paired number's own chats. De-duplicated, so the
        // same reaction handled earlier by index.js is not sent twice, and silent (no reaction
        // is sent back, so the original sender sees nothing).
        await require('./utils/viewOnceReveal').onReaction(sock, msg);
      } catch (_rxErr) {
        console.error('[VO React]', _rxErr.message);
      }
      return; // reactions don't need further command processing
    }
    // ── Reply to view-once → reveal to paired-number DM ─────────────────────
    // A reply can arrive as extendedText, media, buttons, or another wrapped
    // message. Search nested payloads for contextInfo rather than depending
    // on one WhatsApp message type.
    // An explicit .vv / .vv2 command is NOT intercepted here: it must reach
    // the command dispatcher so .vv2 opens in the current chat and failures
    // (stripped media, thumbnail preview, download errors) are reported
    // instead of being swallowed by this silent path.
    try {
      const _findReplyContext = (root) => {
        const seen = new Set();
        const queue = [root];
        while (queue.length) {
          const current = queue.shift();
          if (!current || typeof current !== 'object' || seen.has(current)) continue;
          seen.add(current);
          for (const value of Object.values(current)) {
            if (!value || typeof value !== 'object') continue;
            if (value.contextInfo?.stanzaId || value.contextInfo?.quotedMessage) return value.contextInfo;
            if (value.message && typeof value.message === 'object') queue.push(value.message);
          }
        }
        return null;
      };
      const _replyContext = _findReplyContext(msg.message || {});
      const _replyContent = getMessageContent(msg) || {};
      const _replyText = String(
        _replyContent.conversation ||
        _replyContent.extendedTextMessage?.text ||
        _replyContent.imageMessage?.caption ||
        _replyContent.videoMessage?.caption || ''
      ).trim();
      const _vvAliases = new Set(['vv', 'vv2', 'viewonce', 'rvo', 'readvo', 'readviewonce']);
      const _isVvCommand = (() => {
        if (!_replyText) return false;
        const lower = _replyText.toLowerCase();
        const withoutPrefix = requestPrefix && lower.startsWith(requestPrefix.toLowerCase())
          ? lower.slice(requestPrefix.length)
          : (requestPrefix ? null : lower);
        if (withoutPrefix === null) return false;
        return _vvAliases.has(withoutPrefix.split(/\s+/)[0]);
      })();
      if (_replyContext && !_isVvCommand) {
        const _replyId = _replyContext.stanzaId;
        const _longLived = _replyId ? require('./utils/viewOnceCache').get(sock, _replyId) : null;
        const _cached = _longLived || (_replyId ? voCache.get(_replyId) : null);
        const _quoted = _cached
          ? (_cached.msg || { key: _cached.key, message: _cached.message })
          : (_replyContext.quotedMessage ? { key: { id: _replyId }, message: _replyContext.quotedMessage } : null);
        if (_quoted && require('./utils/viewOnceCache').unwrapViewOnce(_quoted.message)) {
          let _ok = false;
          try { _ok = !!(await require('./utils/viewOnceReveal').reveal(sock, _quoted)); }
          catch (_revealErr) {
            // fall back to the original single-target path
            try { _ok = await revealVoToDM(sock, _quoted, getSelfJid(sock)); } catch (_) {}
          }
          if (_ok) {
            try { await sock.sendMessage(msg.key.remoteJid, { react: { text: '✅', key: msg.key } }); } catch (_) {}
            return;
          }
          // Sticker / bare-emoji replies fall through to the .vv trigger
          // below so the owner gets the command's error message. Plain-text
          // replies stay silent (the sender must not see anything happen).
          const _isStickerReply = !!_replyContent.stickerMessage;
          const _isEmojiReply = _replyText.length > 0 && _replyText.length <= 16 && /^\p{Emoji}/u.test(_replyText) && !/^[a-zA-Z0-9./#]/.test(_replyText);
          if (!_isStickerReply && !_isEmojiReply) return;
        }
      }
    } catch (_replyErr) {
      console.error('[VO Reply]', _replyErr.message);
    }
    // ─────────────────────────────────────────────────────────────────────────

    // rc13 LID DMs: remoteJid is a @lid JID — resolve to phone JID so all
    // sock.sendMessage(from, ...) calls reach the user instead of silently failing.
    const _rawFrom = msg.key.remoteJid;
    const from = !_rawFrom.endsWith('@g.us') && _rawFrom.endsWith('@lid') && msg.key.remoteJidAlt ? msg.key.remoteJidAlt : _rawFrom;

    // System message filter - ignore broadcast/status/newsletter messages
    if (isSystemJid(_rawFrom)) {
      return; // Silently ignore system messages
    }

    // Resolve the sender and enforce private mode before any automatic reaction,
    // chatbot fallback, button callback, or command can answer this message.
    const _rawSender = msg.key.fromMe ? getSelfJid(sock) : msg.key.participant || msg.key.remoteJid;
    const _isGroupJid = from.endsWith('@g.us');
    const isGroup = _isGroupJid;
    const _participantAlt = msg.key.participantAlt || msg.participantAlt;
    const sender = _isGroupJid && _rawSender?.endsWith('@lid') && _participantAlt
      ? _participantAlt
      : !_isGroupJid && _rawSender?.endsWith('@lid') && msg.key.remoteJidAlt
        ? msg.key.remoteJidAlt
        : _rawSender;
    try {
      const botMode = require('./utils/botMode');
      const mode = botMode.getMode();
      if (!botMode.canRespond(mode, {
        fromMe: msg.key.fromMe,
        isOwner: isOwner(sender),
        isSudo: isSudo(sender)
      })) { console.log('[BOT MODE] blocked non-owner in private mode'); return; }
    } catch (modeError) {
      // Fail closed if mode storage cannot be read; never leak a reply in private mode.
      console.error('[BOT MODE] access check failed:', modeError.message);
      return;
    }

    // Auto-React System — uses short-lived cache to avoid disk read every message
    try {
      const arSettings = getCachedArSettings(sock);
      if (arSettings.enabled && msg.message && !msg.key.fromMe) {
        const content = msg.message.ephemeralMessage?.message || msg.message;
        const text = content.conversation || content.extendedTextMessage?.text || '';
        const jid = msg.key.remoteJid;
        const mode = arSettings.mode || 'bot';
        const emojis = ['❤️', '🔥', '👌', '💀', '😁', '✨', '👍', '🤨', '😎', '😂', '🤝', '💫', '🌍'];
        if (mode === 'bot') {
          const prefixList = ['.', '/', '#'];
          if (prefixList.includes(text?.trim()[0])) {
            await sock.sendMessage(jid, {
              react: {
                text: '🌪️',
                key: msg.key
              }
            });
          }
        }
        if (mode === 'all') {
          const rand = emojis[Math.floor(Math.random() * emojis.length)];
          await sock.sendMessage(jid, {
            react: {
              text: rand,
              key: msg.key
            }
          });
        }
      }
    } catch (e) {
      console.error('[AutoReact Error]', e.message);
    }

    // Unwrap containers first
    const content = getMessageContent(msg);
    // Note: We don't return early if content is null because forwarded status messages might not have content

    // Still check for actual message content for regular processing
    let actualMessageTypes = [];
    if (content) {
      const allKeys = Object.keys(content);
      // Filter out protocol/system messages and find actual message content
      const protocolMessages = ['protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo'];
      actualMessageTypes = allKeys.filter(key => !protocolMessages.includes(key));
    }

    // We'll check for empty content later after we've processed group messages

    // Use the first actual message type (conversation, extendedTextMessage, etc.)

    // ── Presence on ANY incoming message (DM or group, never bot's own) ──────
    if (!msg.key.fromMe) {
      try {
        const {
          getMode
        } = require('./utils/presenceSettings');
        const _pm = getMode();
        if (_pm === 'recording' || _pm === 'recordtype') {
          sock.sendPresenceUpdate('recording', from).catch(() => {});
        } else if (_pm === 'typing') {
          sock.sendPresenceUpdate('composing', from).catch(() => {});
        }
      } catch (_pErr) {}
    }
    // ─────────────────────────────────────────────────────────────────────────

    // ── Auto Read (blue-tick) on ANY incoming message ─────────────────────────
    if (!msg.key.fromMe) {
      try {
        const arData = getCachedAutoRead(sock);
        const arMode = arData.mode || 'off';
        if (arMode === 'on' || arMode === 'pm' && !isGroup || arMode === 'group' && isGroup) {
          // Fire-and-forget: the blue tick still goes out, but the reply no
          // longer waits for the read-receipt round-trip before dispatch.
          sock.readMessages([msg.key]).catch(() => {});
        }
      } catch (_arErr) {}
    }
    // ─────────────────────────────────────────────────────────────────────────

    // Group metadata for dispatch comes from the in-memory cache (5 min
    // TTL) and is refreshed in the background when cold — dispatch never
    // waits on a live WhatsApp query. Measured: awaiting the fetch cost a
    // full metadata round-trip on the first command per group per 5 min.
    // Every consumer below tolerates null (muted check, antitag, LID
    // resolution and the extras roles all fail closed without metadata).
    const groupMetadata = isGroup ? getGroupMetadataSync(sock, from) : null;

    // ── Muted-user enforcement: silently delete their messages ────────────────
    if (isGroup && !msg.key.fromMe && sender) {
      try {
        const _aliases = [sender];
        if (groupMetadata?.participants) {
          const _p = findParticipant(groupMetadata.participants, sender);
          if (_p) _aliases.push(_p.id, _p.lid, _p.phoneNumber, _p.pn, _p.jid);
        }
        if (_aliases.filter(Boolean).some(a => database.isUserMuted(from, a))) {
          await sock.sendMessage(from, {
            delete: msg.key
          });
          return; // stop all further processing
        }
      } catch (_muteErr) {}
    }

    // Anti-* protection — run ALL checks in parallel so they don't queue behind each other
    if (isGroup) {
      const antispam = commands.get('antispam');
      const antiviewonce = commands.get('antiviewonce');
      const antibot = commands.get('antibot');
      const antiforward = commands.get('antiforward');
      await Promise.allSettled([handleAntigroupmention(sock, msg, groupMetadata), handleAntigroupstatus(sock, msg, groupMetadata), handleAntiMedia(sock, msg, groupMetadata), handleAntilink(sock, msg, groupMetadata), antispam?.handleAntispam ? antispam.handleAntispam(sock, msg, groupMetadata) : Promise.resolve(), antiviewonce?.handleAntiviewonce ? antiviewonce.handleAntiviewonce(sock, msg) : Promise.resolve(), antibot?.handleMessage ? antibot.handleMessage(sock, msg, groupMetadata) : Promise.resolve(), antiforward?.handleAntiforward ? antiforward.handleAntiforward(sock, msg, groupMetadata) : Promise.resolve(), handleAntibadword(sock, msg, groupMetadata), handleAntibug(sock, msg, groupMetadata, isGroup, sender, from)]);
    } else {
      // DMs — still need AntiBug protection
      try {
        await handleAntibug(sock, msg, null, false, sender, from);
      } catch (_) {}
    }

    // Track group message statistics
    if (isGroup) {
      addMessage(from, sender);
    }

    // Return early for non-group messages with no recognizable content
    if (!content || actualMessageTypes.length === 0) return;

    // Button response — covers both buttonsResponseMessage and templateButtonReplyMessage
    const _btnResp = content.buttonsResponseMessage || msg.message?.buttonsResponseMessage;
    const _tplResp = content.templateButtonReplyMessage || msg.message?.templateButtonReplyMessage;
    const btn = _btnResp || _tplResp || null;
    let buttonCommandBody = '';
    if (btn) {
      const buttonId = _btnResp ? btn.selectedButtonId : btn.selectedId;
      // Translate buttons to normal commands so paired/owner/admin/mode checks
      // cannot be bypassed through a crafted interactive response.
      if (buttonId === 'menu_yt') {
        await sock.sendMessage(from, {
          text: '📺 No personal YouTube profile is configured.'
        }, {
          quoted: msg
        });
        return;
      }
      const namedButtons = { btn_menu: 'menu', btn_ping: 'ping', btn_help: 'list' };
      if (Object.prototype.hasOwnProperty.call(namedButtons, buttonId)) {
        buttonCommandBody = `${requestPrefix}${namedButtons[buttonId]}`;
      } else if (typeof buttonId === 'string' && buttonId.startsWith(requestPrefix)) {
        buttonCommandBody = buttonId;
      } else {
        return;
      }
    }

    // Get message body from unwrapped content
    let body = '';
    if (content.conversation) {
      body = content.conversation;
    } else if (content.extendedTextMessage) {
      body = content.extendedTextMessage.text || '';
    } else if (content.imageMessage) {
      body = content.imageMessage.caption || '';
    } else if (content.videoMessage) {
      body = content.videoMessage.caption || '';
    }
    body = (buttonCommandBody || body || '').trim();
    let stickerCommandName = '';
    if (!body && content.stickerMessage) {
      try {
        const hash = stickerCommandStore.hashSticker(content.stickerMessage);
        const mappedCommand = hash ? stickerCommandStore.getMap()[hash] : '';
        if (typeof mappedCommand === 'string') stickerCommandName = mappedCommand.trim().split(/\s+/)[0].replace(/^\.+/, '').toLowerCase();
      } catch (error) {
        console.warn('[sticker-command] lookup failed:', error.message);
      }
    }

    // Check antiall protection (owner only feature)
    if (isGroup) {
      const groupSettings = database.getGroupSettings(from);
      if (groupSettings.antiall) {
        const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
        const senderIsOwner = isOwner(sender);
        if (!senderIsAdmin && !senderIsOwner) {
          const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
          if (botIsAdmin) {
            await sock.sendMessage(from, {
              delete: msg.key
            });
            return;
          }
        }
      }

      // Anti-tag protection (check BEFORE text check, as tagall can have no text)
      // Needs group metadata for the participant count; without it (cold
      // cache, refresh running in the background) skip this message.
      if (groupSettings.antitag && !msg.key.fromMe && groupMetadata) {
        const ctx = content.extendedTextMessage?.contextInfo;
        const mentionedJids = ctx?.mentionedJid || [];
        const messageText = body || content.imageMessage?.caption || content.videoMessage?.caption || '';
        const numericMentions = messageText.match(/@\d{10,}/g) || [];
        const uniqueNumericMentions = new Set();
        numericMentions.forEach(mention => {
          const numMatch = mention.match(/@(\d+)/);
          if (numMatch) uniqueNumericMentions.add(numMatch[1]);
        });
        const mentionedJidCount = mentionedJids.length;
        const numericMentionCount = uniqueNumericMentions.size;
        const totalMentions = Math.max(mentionedJidCount, numericMentionCount);
        if (totalMentions >= 3) {
          try {
            const participants = groupMetadata.participants || [];
            const mentionThreshold = Math.max(3, Math.ceil(participants.length * 0.5));
            const hasManyNumericMentions = numericMentionCount >= 10 || numericMentionCount >= 5 && numericMentionCount >= mentionThreshold;
            if (totalMentions >= mentionThreshold || hasManyNumericMentions) {
              const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
              const senderIsOwner = isOwner(sender);
              if (!senderIsAdmin && !senderIsOwner) {
                const action = (groupSettings.antitagAction || 'delete').toLowerCase();
                if (action === 'delete') {
                  try {
                    await sock.sendMessage(from, {
                      delete: msg.key
                    });
                    await sock.sendMessage(from, {
                      text: '⚠️ *Tagall Detected!*',
                      mentions: [sender]
                    }, {
                      quoted: msg
                    });
                  } catch (e) {
                    console.error('Failed to delete tagall message:', e);
                  }
                } else if (action === 'kick') {
                  try {
                    await sock.sendMessage(from, {
                      delete: msg.key
                    });
                  } catch (e) {
                    console.error('Failed to delete tagall message:', e);
                  }
                  const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
                  if (botIsAdmin) {
                    try {
                      await sock.groupParticipantsUpdate(from, [sender], 'remove');
                    } catch (e) {
                      console.error('Failed to kick for antitag:', e);
                    }
                    const usernames = [`@${sender.split('@')[0]}`];
                    await sock.sendMessage(from, {
                      text: `🚫 *Antitag Detected!*\n\n${usernames.join(', ')} has been kicked for tagging all members.`,
                      mentions: [sender]
                    }, {
                      quoted: msg
                    });
                  }
                }
                return;
              }
            }
          } catch (e) {
            console.error('Error during anti-tag enforcement:', e);
          }
        }
      }
    }

    // AutoSticker feature - convert images/videos to stickers automatically
    if (isGroup) {
      // Process all messages in groups (including bot's own messages)
      const groupSettings = database.getGroupSettings(from);
      if (groupSettings.autosticker) {
        const mediaMessage = content?.imageMessage || content?.videoMessage;

        // Only process if it's an image or video (not documents)
        if (mediaMessage) {
          // Skip if message has a command prefix (let command handle it)
          if (!body.startsWith(requestPrefix)) {
            try {
              // Import sticker command logic
              const stickerCmd = commands.get('sticker');
              if (stickerCmd) {
                // Execute sticker conversion silently
                await stickerCmd.execute(sock, msg, [], {
                  from,
                  sender,
                  isGroup,
                  groupMetadata,
                  isOwner: isOwner(sender),
                  isAdmin: await isAdmin(sock, sender, from, groupMetadata),
                  isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
                  isMod: isMod(sender),
                  reply: text => sock.sendMessage(from, {
                    text
                  }, {
                    quoted: msg
                  }),
                  react: emoji => sock.sendMessage(from, {
                    react: {
                      text: emoji,
                      key: msg.key
                    }
                  })
                });
                return; // Don't process as command after auto-converting
              }
            } catch (error) {
              console.error('[AutoSticker Error]:', error);
              // Continue to normal processing if autosticker fails
            }
          }
        }
      }
    }

    // Check for active bomb games (before prefix check)
    try {
      const bombModule = require('./commands/fun/bomb');
      if (bombModule.gameState && bombModule.gameState.has(sender)) {
        const bombCommand = commands.get('bomb');
        if (bombCommand && bombCommand.execute) {
          // User has active game, process input
          await bombCommand.execute(sock, msg, [], {
            from,
            sender,
            isGroup,
            groupMetadata,
            isOwner: isOwner(sender),
            isAdmin: await isAdmin(sock, sender, from, groupMetadata),
            isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
            isMod: isMod(sender),
            reply: text => sock.sendMessage(from, {
              text
            }, {
              quoted: msg
            }),
            react: emoji => sock.sendMessage(from, {
              react: {
                text: emoji,
                key: msg.key
              }
            })
          });
          return; // Don't process as command
        }
      }
    } catch (e) {
      // Silently ignore if bomb command doesn't exist or has errors
    }

    // Check for active tictactoe games (before prefix check)
    try {
      const tictactoeModule = require('./commands/fun/tictactoe');
      if (tictactoeModule.handleTicTacToeMove) {
        // Check if user is in an active game
        const isInGame = Object.values(tictactoeModule.games || {}).some(room => room.id.startsWith('tictactoe') && [room.game.playerX, room.game.playerO].includes(sender) && room.state === 'PLAYING');
        if (isInGame) {
          // User has active game, process input
          const handled = await tictactoeModule.handleTicTacToeMove(sock, msg, {
            from,
            sender,
            isGroup,
            groupMetadata,
            isOwner: isOwner(sender),
            isAdmin: await isAdmin(sock, sender, from, groupMetadata),
            isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
            isMod: isMod(sender),
            reply: text => sock.sendMessage(from, {
              text
            }, {
              quoted: msg
            }),
            react: emoji => sock.sendMessage(from, {
              react: {
                text: emoji,
                key: msg.key
              }
            })
          });
          if (handled) return; // Don't process as command if move was handled
        }
      }
    } catch (e) {
      // Silently ignore if tictactoe command doesn't exist or has errors
    }

    // Fancy text style selection: reply to fancy list with just a number
    if (/^\d+$/.test(body.trim())) {
      const quotedMsg = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
      const quotedText = quotedMsg?.conversation || quotedMsg?.extendedTextMessage?.text || '';
      if (quotedText.includes('Fancy Text Styles') || quotedText.includes('Fancy Styles for:')) {
        const fancyCmd = commands.get('fancy');
        if (fancyCmd) {
          return fancyCmd.execute(sock, msg, [body.trim()], {
            from,
            sender,
            reply: text => sock.sendMessage(from, {
              text
            }, {
              quoted: msg
            }),
            react: emoji => sock.sendMessage(from, {
              react: {
                text: emoji,
                key: msg.key
              }
            })
          });
        }
      }
    }

    // My groups: reply to group list with just a number to get group details
    if (/^\d+$/.test(body.trim())) {
      const quotedMsg = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
      const quotedText = quotedMsg?.conversation || quotedMsg?.extendedTextMessage?.text || '';
      if (quotedText.includes('📋') && quotedText.includes('Group List')) {
        const mygroupsCmd = commands.get('mygroups');
        if (mygroupsCmd) {
          return mygroupsCmd.execute(sock, msg, [body.trim()], {
            from,
            sender,
            command: 'mygroups',
            prefix: requestPrefix,
            reply: text => sock.sendMessage(from, {
              text
            }, {
              quoted: msg
            }),
            react: emoji => sock.sendMessage(from, {
              react: {
                text: emoji,
                key: msg.key
              }
            })
          });
        }
      }
    }

    // ────────────────────────────────────────────────────────────────────────────

    // ── Sticker / single-emoji → auto-reveal view-once ───────────────────────────
    // When the bot owner replies to a view-once with any sticker or a bare emoji,
    // intercept here (before the prefix gate) and run the .vv command directly.
    // Trigger applies for: the bot's own linked account (fromMe) OR an owner/sudo
    // number — previously fromMe was explicitly excluded, which meant your own
    // device could never trigger the reveal.
    {
      const _isSticker = !!(content?.stickerMessage || msg.message?.stickerMessage);
      const _rawBody = body || content?.extendedTextMessage?.text || content?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.conversation || '';
      const _t = _rawBody.trim();
      const _isSingleEmoji = _t.length > 0 && _t.length <= 16 && /^\p{Emoji}/u.test(_t) && !/^[a-zA-Z0-9./#]/.test(_t);
      if ((_isSticker || _isSingleEmoji) && !stickerCommandName && (msg.key.fromMe || isOwner(sender) || isSudo(sender))) {
        // Extract contextInfo from whichever wrapper is present
        const _ctx = content?.stickerMessage?.contextInfo || content?.extendedTextMessage?.contextInfo || content?.imageMessage?.contextInfo || content?.videoMessage?.contextInfo || msg.message?.stickerMessage?.contextInfo || msg.message?.extendedTextMessage?.contextInfo || msg.message?.imageMessage?.contextInfo || msg.message?.videoMessage?.contextInfo;
        const _quoted = _ctx?.quotedMessage;
        if (_quoted) {
          // Check that the quoted message is actually a view-once
          const _isVO = !!require('./utils/viewOnceCache').unwrapViewOnce(_quoted);
          if (_isVO) {
            try {
              const voCmd = commands.get('vv');
              if (voCmd?.execute) {
                await voCmd.execute(sock, msg, [], {
                  from,
                  sender,
                  isOwner: true,
                  command: 'vv',
                  reply: text => sock.sendMessage(from, {
                    text
                  }, {
                    quoted: msg
                  }),
                  react: emoji => sock.sendMessage(from, {
                    react: {
                      text: emoji,
                      key: msg.key
                    }
                  })
                });
              }
            } catch (_e) {}
            return;
          }

          // ── Sticker / emoji reply to a status → save to bot self-chat ──
          if (_ctx?.remoteJid === 'status@broadcast') {
            try {
              const saveCmd = commands.get('save');
              if (saveCmd?.execute) {
                await saveCmd.execute(sock, msg, [], {
                  from,
                  sender,
                  isOwner: msg.key.fromMe || isOwner(sender) || isSudo(sender),
                  command: 'save',
                  forwardToSelf: true,
                  // sticker/emoji detected here — forward to selfJid
                  triggerLabel: _isSticker ? '🎭 *Trigger:* Sticker' : `💌 *Emoji:* ${_t}`,
                  reply: text => sock.sendMessage(from, {
                    text
                  }, {
                    quoted: msg
                  }),
                  react: emoji => sock.sendMessage(from, {
                    react: {
                      text: emoji,
                      key: msg.key
                    }
                  })
                });
              }
            } catch (_e) {}
            return;
          }
        }
      }
    }
    // ─────────────────────────────────────────────────────────────────────────────

    // Prefix gate uses this request's session-specific value; never mutate config.
    // Also accept . # / as alternates so a saved custom prefix does not make
    // the bot look dead when the owner types the usual .menu / #menu.
    let _prefix = requestPrefix;
    if (stickerCommandName && !body) body = `${_prefix}${stickerCommandName}`;
    if (_prefix !== '' && !body.startsWith(_prefix)) {
      const alt = ['.', '#', '/'].find(p => body.startsWith(p) && commands.has(body.slice(p.length).trim().split(/\s+/)[0].toLowerCase()));
      if (!alt) return;
      _prefix = alt;
    }

    // Parse command
    const args = body.slice(_prefix.length).trim().split(/\s+/);
    const commandName = args.shift().toLowerCase();

    // Get command
    const command = commands.get(commandName);

    //if (!command) return;
    if (!command) {
      if (body.trim() && !msg.key.fromMe) {
        try {
          const chatbotCmd = commands.get('chatbot');
          if (chatbotCmd?.handleAutoReply) {
            await chatbotCmd.handleAutoReply(sock, msg, {
              from,
              isGroup
            });
          }
        } catch (e) {
          // Never let chatbot errors break the message handler
        }
      }
      return;
    }
    let resolvedSender = sender;
    try {
      const {
        jidDecode: _jidDec
      } = require('@whiskeysockets/baileys');
      const {
        getLidMappingValue
      } = require('./utils/jidHelper');
      const decoded = sender ? _jidDec(sender) : null;
      const server = decoded?.server;
      const isLidServer = server === 'lid' || server === 'hosted.lid';
      if (isLidServer && decoded?.user) {
        if (isGroup && groupMetadata?.participants) {
          // Group path: resolve via participant list (most authoritative for groups)
          const matched = groupMetadata.participants.find(p => {
            if (!p) return false;
            const pId = typeof p === 'string' ? p : p.id || p.jid || '';
            const pLid = typeof p === 'string' ? '' : p.lid || '';
            return pId === sender || pLid === sender;
          });
          if (matched && typeof matched === 'object') {
            const pn = matched.phoneNumber || matched.pn;
            if (pn) resolvedSender = pn.includes('@') ? pn : `${pn}@s.whatsapp.net`;
          }
          // Fallback to mapping file if participant list had no phoneNumber
          if (resolvedSender === sender) {
            const pnUser = getLidMappingValue(decoded.user, 'lidToPn');
            if (pnUser) resolvedSender = `${pnUser}@s.whatsapp.net`;
          }
        } else if (!isGroup) {
          // DM path: use Baileys in-memory LID store first (rc13+), then disk file.
          // By the time messages.upsert fires, Baileys has already stored the
          // LID↔PN mapping from the message's remoteJidAlt field, so the
          // async getPNForLID call is almost always a fast cache hit.
          try {
            const {
              resolvePhone
            } = require('./utils/jidHelper');
            const pn = await resolvePhone(sock, sender);
            if (pn) resolvedSender = `${pn}@s.whatsapp.net`;
          } catch (_) {
            // Fallback: file-based mapping written by earlier sessions
            const pnUser = getLidMappingValue(decoded.user, 'lidToPn');
            if (pnUser) resolvedSender = `${pnUser}@s.whatsapp.net`;
          }
        }
      }
    } catch (_lidErr) {
      // Never let resolution errors block command execution
    }
    // ─────────────────────────────────────────────────────────────────────────

    const senderIsOwner = msg.key.fromMe || isOwner(resolvedSender);
    const senderIsSudo = senderIsOwner || isSudo(resolvedSender);

    // Self mode — bot only responds to its own messages (self-bot mode)
    if (config.selfMode && !msg.key.fromMe) return;

    // Bot mode check
    {
      const {
        getMode
      } = require('./utils/botMode');
      const botModeVal = getMode();
      if (botModeVal === 'private' && !senderIsSudo) {
        return;
      }
      if (botModeVal === 'group' && !isGroup && !senderIsSudo && !command.pairedOnly) {
        return;
      }
      if (botModeVal === 'pm' && isGroup && !senderIsSudo && !command.pairedOnly) {
        return;
      }
    }

    // Permission checks
    if (command.pairedOnly && !msg.key?.fromMe) {
      return sock.sendMessage(from, {
        text: '*TALKLESS XMD*\n\n🔒 Only the paired owner can use this command.'
      }, {
        quoted: msg
      });
    }
    if (command.ownerOnly && !senderIsOwner && !senderIsSudo) {
      return sock.sendMessage(from, {
        text: config.messages.ownerOnly
      }, {
        quoted: msg
      });
    }
    if (command.modOnly && !senderIsSudo) {
      return sock.sendMessage(from, {
        text: '🔒 This command is only for moderators!'
      }, {
        quoted: msg
      });
    }
    if (command.groupOnly && !isGroup) {
      return sock.sendMessage(from, {
        text: config.messages.groupOnly
      }, {
        quoted: msg
      });
    }
    if (command.privateOnly && isGroup) {
      return sock.sendMessage(from, {
        text: config.messages.privateOnly
      }, {
        quoted: msg
      });
    }
    // Admin gates use LIVE roles (pinned by tests: a demotion must take
    // effect immediately). Their results are reused for the extras below,
    // so gated commands never see a stale role.
    let gateAdminVal;
    if (command.adminOnly && !(gateAdminVal = await isAdmin(sock, sender, from, groupMetadata)) && !senderIsOwner) {
      return sock.sendMessage(from, {
        text: config.messages.adminOnly
      }, {
        quoted: msg
      });
    }
    let gateBotAdminVal;
    if (command.botAdminNeeded) {
      gateBotAdminVal = await isBotAdmin(sock, from, groupMetadata);
      if (!gateBotAdminVal) {
        return sock.sendMessage(from, {
          text: config.messages.botAdminNeeded
        }, {
          quoted: msg
        });
      }
    }

    // Auto presence indicators — read from database/bot-settings.json via presenceSettings
    // Fire-and-forget: presence is cosmetic and must never hold the reply up
    // for a round-trip (the old code awaited it before every command).
    try {
      const {
        getMode
      } = require('./utils/presenceSettings');
      const presenceMode = getMode();
      if (presenceMode === 'recordtype') {
        sock.sendPresenceUpdate('recording', from).catch(() => {});
        sock.sendPresenceUpdate('composing', from).catch(() => {});
      } else if (presenceMode === 'recording') {
        sock.sendPresenceUpdate('recording', from).catch(() => {});
      } else if (presenceMode === 'typing') {
        sock.sendPresenceUpdate('composing', from).catch(() => {});
      } else if (config.autoTyping) {
        // legacy config.js flag fallback
        sock.sendPresenceUpdate('composing', from).catch(() => {});
      }
    } catch (presenceErr) {
      // Never let presence failure block the command
      console.error('[PRESENCE] error:', presenceErr.message);
    }

    // Colored command execution log
    const chalk = require('chalk');
    const senderNum = sender.split('@')[0].split(':')[0];
    console.log(chalk.magenta.bold('[ CMD ]'), chalk.cyan(`✦ ${commandName}`), chalk.yellow(`← ${senderNum}`), senderIsOwner ? chalk.green('[OWNER]') : senderIsSudo ? chalk.blue('[SUDO]') : chalk.white('[USER]'));
    const {
      applyFont
    } = require('./utils/fontConverter');
    const hasFullBotName = value => String(value).normalize('NFKD').toUpperCase().includes('TALKLESS XMD');
    const showCommandProgress = true;
    let commandProvidedReaction = false;
    const commandSock = new Proxy(sock, {
      get(target, property) {
        if (property === 'sendMessage') {
          return (jid, content, options) => {
            if (content?.react && jid === from && content.react.text !== '⏳') commandProvidedReaction = true;
            if (!content || typeof content !== 'object' || Buffer.isBuffer(content) || content.react) {
              return target.sendMessage(jid, content, options);
            }
            const next = { ...content };
            const box = require('./utils/box');
            for (const field of ['text', 'caption']) {
              if (typeof next[field] === 'string') {
                const alreadyBoxed = box.BOX_CHARS.test(next[field]);
                if (!hasFullBotName(next[field])) next[field] = `*TALKLESS XMD*\n\n${next[field]}`;
                if (!alreadyBoxed) next[field] = box.wrapText(next[field]);
              }
            }
            const sendOptions = jid === from
              ? { ...(options || {}), quoted: options?.quoted || msg }
              : options;
            return target.sendMessage(jid, next, sendOptions);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const sendReaction = async emoji => {
      try {
        await sock.sendMessage(from, { react: { text: emoji, key: msg.key } });
      } catch (_) {
        // A failed reaction should never prevent the command from running.
      }
    };
    // The progress reaction is best-effort and fire-and-forget: the command
    // starts immediately and the reaction lands when the socket delivers it.
    // Awaiting it (even raced with 5s) added a full round-trip before every
    // command, and a hung send used to make commands die silently.
    if (showCommandProgress) {
      sendReaction('⏳');
    }
    // Admin roles for the command extras come from the already-fetched
    // cached group metadata instead of a fresh live WhatsApp query per
    // command. Measured: the live round-trip was the whole reply latency
    // — a group .ping took ~502ms at a 500ms metadata RTT (and ~1023ms
    // cold), versus ~0.3ms with it removed. Authorization is unaffected:
    // the adminOnly / botAdminNeeded gates above still fetch live roles
    // and their results are reused here; the only commands that read
    // these extras (warn, antilink, antispam) all carry those live gates.
    const senderIsAdminVal = gateAdminVal !== undefined
      ? gateAdminVal
      : (isGroup ? hasAdminRole(findParticipant(groupMetadata?.participants || [], sender)) : false);
    const botIsAdminVal = gateBotAdminVal !== undefined
      ? gateBotAdminVal
      : (() => {
        if (!isGroup || !sock.user) return false;
        const botJids = [
          sock.user.id, sock.user.lid, sock.user.phoneNumber, sock.user.pn,
          sock.authState?.creds?.me?.id, sock.authState?.creds?.me?.lid,
          ...(Array.isArray(sock.__selfJids) ? sock.__selfJids : []),
        ].filter(Boolean);
        if (!botJids.length) return false;
        return hasAdminRole(findParticipant(groupMetadata?.participants || [], botJids));
      })();
    try {
      await require('../helper/cleanText').commandScope.run(true, async () => command.execute(commandSock, msg, args, {
      from,
      sender,
      isGroup,
      groupMetadata,
      groupName: groupMetadata?.subject || null,
      isOwner: senderIsOwner,
      isAdmin: senderIsAdminVal,
      isBotAdmin: botIsAdminVal,
      isMod: senderIsSudo,
      isSudo: senderIsSudo,
      prefix: requestPrefix,
      command: commandName,
      // Keep command replies understandable and branded, and quote the command that triggered them.
      reply: text => {
        const value = String(text ?? '');
        const box = require('./utils/box');
        const isFormatted = box.BOX_CHARS.test(value);
        const needsInlineBrand = isFormatted || config.boxReplies === false || value.length > 1200;
        const branded = needsInlineBrand && !hasFullBotName(value) ? `*TALKLESS XMD*\n\n${value}` : value;
        const arranged = isFormatted ? branded : box.wrapText(branded);
        return sock.sendMessage(from, {
          text: applyFont(arranged)
        }, {
          quoted: msg
        });
      },
      react: emoji => {
        if (emoji !== '⏳') commandProvidedReaction = true;
        return sock.sendMessage(from, { react: { text: emoji, key: msg.key } });
      },
      getCommandCount: () => commands.size,
      getActiveUsers: (groupId, limit) => getActiveUsers(groupId, limit),
      getInactiveUsers: (groupId, participants) => getInactiveUsers(groupId, participants)
      }));
      if (showCommandProgress && !commandProvidedReaction) await sendReaction('✅');
    } catch (error) {
      if (showCommandProgress && !commandProvidedReaction) await sendReaction('❌');
      throw error;
    }
  } catch (error) {
    console.error('Error in message handler:', error);

    // Don't send error messages for rate limit errors
    if (error.message && error.message.includes('rate-overlimit')) {
      return;
    }
    try {
      const box = require('./utils/box');
      const errorText = box.wrapText(`*TALKLESS XMD*\n\n${config.messages.error}\n\n${error.message}`);
      await sock.sendMessage(msg.key.remoteJid, {
        text: errorText
      }, {
        quoted: msg
      });
    } catch (e) {
      // Don't log rate limit errors when sending error messages
      if (!e.message || !e.message.includes('rate-overlimit')) {
        console.error('Error sending error message:', e);
      }
    }
  }
};

// Group participant update handler
const handleGroupUpdate = async (sock, update) => {
  try {
    const {
      id,
      participants,
      action,
      author: actor
    } = update;

    // Validate group JID before processing
    if (!id || !id.endsWith('@g.us')) {
      return;
    }

    // ── AntiDemote / AntiPromote ────────────────────────────────────────
    if (action === 'demote' || action === 'promote') {
      try {
        const antidemoteCmd = commands.get('antidemote');
        const antipromoteCmd = commands.get('antipromote');

        // Resolve actor — could be a lid JID; normalize to phone JID
        let resolvedActor = actor || null;
        if (resolvedActor) {
          try {
            resolvedActor = normalizeJidWithLid(resolvedActor) || resolvedActor;
          } catch (_) {}
        }
        for (const participant of participants) {
          // Participants may be plain string JIDs or objects with phoneNumber/pn
          let pJid = typeof participant === 'string' ? participant : participant?.phoneNumber || participant?.pn || participant?.id || participant?.jid || null;
          if (!pJid) continue;
          if (action === 'demote' && antidemoteCmd?.handleDemote) {
            await antidemoteCmd.handleDemote(sock, id, resolvedActor, pJid);
          }
          if (action === 'promote' && antipromoteCmd?.handlePromote) {
            await antipromoteCmd.handlePromote(sock, id, resolvedActor, pJid);
          }
        }
      } catch (e) {
        console.error('[handleGroupUpdate] antidemote/antipromote error:', e.message);
      }
    }
    const groupSettings = database.getGroupSettings(id);
    if (!groupSettings.welcome && !groupSettings.goodbye) return;
    const groupMetadata = await getGroupMetadata(sock, id);
    if (!groupMetadata) return; // Skip if metadata unavailable (forbidden or error)

    // Helper to extract participant JID
    const getParticipantJid = participant => {
      if (typeof participant === 'string') {
        return participant;
      }
      if (participant && participant.id) {
        return participant.id;
      }
      if (participant && typeof participant === 'object') {
        // Try to find JID in object
        return participant.jid || participant.participant || null;
      }
      return null;
    };
    for (const participant of participants) {
      const participantJid = getParticipantJid(participant);
      if (!participantJid) {
        console.warn('Could not extract participant JID:', participant);
        continue;
      }
      const participantNumber = participantJid.split('@')[0];
      if (action === 'add') {
        // AntiBot check on join
        try {
          const antibot = commands.get('antibot');
          if (antibot?.handleGroupJoin) await antibot.handleGroupJoin(sock, id, participantJid);
        } catch (_) {}

        // AntiForeign check on join
        try {
          const antiforeign = commands.get('antiforeign');
          if (antiforeign?.handleGroupJoin) await antiforeign.handleGroupJoin(sock, id, participantJid);
        } catch (_) {}
      }

      // ── Shared helpers for welcome / goodbye ──────────────────────────────
      const buildMsg = (template, vars) => {
        return (template || '').replace(/@user/g, `@${vars.number}`).replace(/@group/g, vars.groupName).replace(/groupDesc/g, vars.groupDesc).replace(/time/g, vars.timeString).replace(/#memberCount/g, String(vars.memberCount)).replace(/botName/g, config.botName);
      };

      // Fetch profile pic as Buffer: tries member first, then group, returns null if both fail
      const fetchPpBuffer = async (memberJid, groupJid) => {
        try {
          const url = await sock.profilePictureUrl(memberJid, 'image');
          const res = await axios.get(url, {
            responseType: 'arraybuffer',
            timeout: 8000
          });
          return Buffer.from(res.data);
        } catch (_) {}
        try {
          const url = await sock.profilePictureUrl(groupJid, 'image');
          const res = await axios.get(url, {
            responseType: 'arraybuffer',
            timeout: 8000
          });
          return Buffer.from(res.data);
        } catch (_) {}
        return null;
      };
      // ─────────────────────────────────────────────────────────────────────

      if (action === 'add' && groupSettings.welcome) {
        try {
          const groupName = groupMetadata.subject || 'the group';
          const groupDesc = groupMetadata.desc || 'No description';
          const now = new Date();
          const timeString = now.toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: true
          });
          const memberCount = groupMetadata.participants.length;
          const msgText = buildMsg(groupSettings.welcomeMessage, {
            number: participantNumber,
            groupName,
            groupDesc,
            timeString,
            memberCount
          });
          const noPP = groupSettings.welcomeNoPP === true;
          if (noPP) {
            await sock.sendMessage(id, {
              text: msgText,
              mentions: [participantJid]
            });
          } else {
            const ppBuffer = await fetchPpBuffer(participantJid, id);
            if (ppBuffer) {
              await sock.sendMessage(id, {
                image: ppBuffer,
                caption: msgText,
                mentions: [participantJid]
              });
            } else {
              await sock.sendMessage(id, {
                text: msgText,
                mentions: [participantJid]
              });
            }
          }
        } catch (welcomeError) {
          console.error('Welcome error:', welcomeError);
          try {
            const fallback = (groupSettings.welcomeMessage || 'Welcome @user to @group! 👋').replace(/@user/g, `@${participantNumber}`).replace(/@group/g, groupMetadata.subject || 'the group');
            await sock.sendMessage(id, {
              text: fallback,
              mentions: [participantJid]
            });
          } catch (_) {}
        }
      } else if (action === 'remove' && groupSettings.goodbye) {
        try {
          const groupName = groupMetadata.subject || 'the group';
          const groupDesc = groupMetadata.desc || 'No description';
          const now = new Date();
          const timeString = now.toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: true
          });
          const memberCount = groupMetadata.participants.length;
          const msgText = buildMsg(groupSettings.goodbyeMessage, {
            number: participantNumber,
            groupName,
            groupDesc,
            timeString,
            memberCount
          });
          const noPP = groupSettings.welcomeNoPP === true;
          if (noPP) {
            await sock.sendMessage(id, {
              text: msgText,
              mentions: [participantJid]
            });
          } else {
            const ppBuffer = await fetchPpBuffer(participantJid, id);
            if (ppBuffer) {
              await sock.sendMessage(id, {
                image: ppBuffer,
                caption: msgText,
                mentions: [participantJid]
              });
            } else {
              await sock.sendMessage(id, {
                text: msgText,
                mentions: [participantJid]
              });
            }
          }
        } catch (goodbyeError) {
          console.error('Goodbye error:', goodbyeError);
          try {
            const fallback = (groupSettings.goodbyeMessage || 'Goodbye @user 👋').replace(/@user/g, `@${participantNumber}`).replace(/@group/g, groupMetadata.subject || 'the group');
            await sock.sendMessage(id, {
              text: fallback,
              mentions: [participantJid]
            });
          } catch (_) {}
        }
      }
    }
  } catch (error) {
    // Silently handle forbidden errors and other group metadata errors
    if (error.message && (error.message.includes('forbidden') || error.message.includes('403') || error.statusCode === 403 || error.output?.statusCode === 403 || error.data === 403)) {
      // Silently skip forbidden groups
      return;
    }
    // Only log non-forbidden errors
    if (!error.message || !error.message.includes('forbidden')) {
      console.error('Error handling group update:', error);
    }
  }
};

// Antilink handler
const handleAntilink = async (sock, msg, groupMetadata) => {
  try {
    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;
    const groupSettings = database.getGroupSettings(from);
    if (!groupSettings.antilink) return;
    const body = msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || msg.message?.videoMessage?.caption || '';
    const linkPattern = /https?:\/\/[^\s]+|t\.me\/[^\s]+|wa\.me\/[^\s]+|chat\.whatsapp\.com\/[^\s]+/i;

    // Check for any links (with or without protocol)
    if (linkPattern.test(body)) {
      const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
      const senderIsOwner = isOwner(sender);
      if (senderIsAdmin || senderIsOwner) return;
      const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
      const action = (groupSettings.antilinkAction || 'delete').toLowerCase();
      const senderNum = sender.split('@')[0];
      if (!botIsAdmin) {
        // Bot needs admin to take any action — silently skip
        return;
      }
      if (action === 'warn') {
        const warnData = database.addWarning(from, sender, 'Sent a link');
        const maxWarns = config.maxWarnings || 3;
        try {
          await sock.sendMessage(from, {
            delete: msg.key
          });
        } catch (_) {}
        if (warnData.count >= maxWarns) {
          try {
            await sock.groupParticipantsUpdate(from, [sender], 'remove');
            await sock.sendMessage(from, {
              text: `🔗 @${senderNum} has been removed.\n⚠️ Reached ${maxWarns}/${maxWarns} warnings for sending links.`,
              mentions: [sender]
            });
            database.clearWarnings(from, sender);
          } catch (e) {
            console.error('Failed to kick after max warns (antilink):', e);
          }
        } else {
          await sock.sendMessage(from, {
            text: `🔗 @${senderNum} warned ⚠️\n\n📌 Reason: Sending links is not allowed\n⚠️ Warnings: ${warnData.count}/${maxWarns}\n\n_${maxWarns - warnData.count} more warning(s) before removal._`,
            mentions: [sender]
          });
        }
      } else if (action === 'kick') {
        try {
          await sock.sendMessage(from, {
            delete: msg.key
          });
          await sock.groupParticipantsUpdate(from, [sender], 'remove');
          await sock.sendMessage(from, {
            text: `🔗 @${senderNum} has been removed for sending a link.`,
            mentions: [sender]
          });
        } catch (e) {
          console.error('Failed to kick for antilink:', e);
        }
      } else {
        // delete (default)
        try {
          await sock.sendMessage(from, {
            delete: msg.key
          });
          await sock.sendMessage(from, {
            text: `🔗 @${senderNum}'s message was deleted.\n📌 Reason: Links are not allowed in this group.`,
            mentions: [sender]
          });
        } catch (e) {
          console.error('Failed to delete for antilink:', e);
        }
      }
    }
  } catch (error) {
    console.error('Error in antilink handler:', error);
  }
};

// Anti-bad-word handler
const handleAntibadword = async (sock, msg, groupMetadata) => {
  try {
    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;
    const groupSettings = database.getGroupSettings(from);
    if (!groupSettings.antibadword) return;
    const badwords = database.getBadWords(from);
    if (!badwords.length) return;
    const body = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || msg.message?.videoMessage?.caption || '').toLowerCase();
    if (!body) return;
    const found = badwords.find(word => {
      const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${escaped}\\b`, 'i').test(body);
    });
    if (!found) return;
    const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
    const senderIsOwner = isOwner(sender);
    if (senderIsAdmin || senderIsOwner) return;
    const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
    if (!botIsAdmin) return;
    const action = (groupSettings.antibadwordAction || 'warn').toLowerCase();
    if (action === 'kick') {
      try {
        await sock.sendMessage(from, {
          delete: msg.key
        });
        await sock.groupParticipantsUpdate(from, [sender], 'remove');
        await sock.sendMessage(from, {
          text: `🤬 @${sender.split('@')[0]} was *kicked* for using a bad word: _${found}_`,
          mentions: [sender]
        });
      } catch (e) {
        console.error('AntiBadWord kick error:', e);
      }
    } else if (action === 'delete') {
      try {
        await sock.sendMessage(from, {
          delete: msg.key
        });
        await sock.sendMessage(from, {
          text: `🤬 @${sender.split('@')[0]}, watch your language! Bad word detected: _${found}_`,
          mentions: [sender]
        });
      } catch (e) {
        console.error('AntiBadWord delete error:', e);
      }
    } else {
      // Default: warn
      try {
        await sock.sendMessage(from, {
          delete: msg.key
        });
        const warnings = database.addWarning(from, sender, `Bad word: ${found}`);
        let text = `⚠️ @${sender.split('@')[0]}, you have been *warned* for using a bad word: _${found}_\n`;
        text += `Warnings: *${warnings.count}/${config.maxWarnings}*\n`;
        if (warnings.count >= config.maxWarnings) {
          text += `\n❌ Maximum warnings reached. You have been *removed* from the group!`;
          await sock.sendMessage(from, {
            text,
            mentions: [sender]
          });
          await sock.groupParticipantsUpdate(from, [sender], 'remove');
          database.clearWarnings(from, sender);
        } else {
          text += `\n_Further violations may result in a kick._`;
          await sock.sendMessage(from, {
            text,
            mentions: [sender]
          });
        }
      } catch (e) {
        console.error('AntiBadWord warn error:', e);
      }
    }
  } catch (error) {
    console.error('Error in antibadword handler:', error);
  }
};

// Anti-group mention handler
const handleAntigroupmention = async (sock, msg, groupMetadata) => {
  try {
    const from = msg.key.remoteJid;
    const groupSettings = database.getGroupSettings(from);
    if (!groupSettings.antigroupmention) return;

    // ── Sender detection ──────────────────────────────────────────────────────
    let sender = msg.message?.groupStatusMentionMessage?.participant || msg.key.participant || msg.key.remoteJid;

    // Normalise: strip device suffix (:X) so JID comparisons work
    if (sender && sender.includes(':')) {
      sender = sender.split(':')[0] + '@s.whatsapp.net';
    }

    // ── Diagnostics: write last-seen status-mention message to file ───────────
    try {
      const _fs = require('fs');
      const _path = require('path');
      const _dir = _path.join(__dirname, 'data');
      if (!_fs.existsSync(_dir)) _fs.mkdirSync(_dir, {
        recursive: true
      });
      _fs.writeFileSync(_path.join(_dir, 'agm_debug.json'), JSON.stringify({
        ts: new Date().toISOString(),
        from,
        sender,
        keyParticipant: msg.key.participant,
        messageTypes: Object.keys(msg.message || {}),
        hasGSM: !!msg.message?.groupStatusMentionMessage,
        gsmParticipant: msg.message?.groupStatusMentionMessage?.participant || null,
        contextInfo: msg.message?.extendedTextMessage?.contextInfo || msg.message?.imageMessage?.contextInfo || msg.message?.contextInfo || null
      }, null, 2));
    } catch (_) {}

    // ── Detection ─────────────────────────────────────────────────────────────
    let isStatusMention = false;
    if (msg.message) {
      // 1. Direct Baileys type
      if (msg.message.groupStatusMentionMessage) isStatusMention = true;

      // 2. protocolMessage type 25 (ephemeral status mention)
      if (msg.message.protocolMessage?.type === 25) isStatusMention = true;

      // 3. contextInfo-based checks across all message types
      const checkCtx = ctx => {
        if (!ctx) return false;
        if (ctx.forwardedNewsletterMessageInfo) return true;
        if (ctx.externalAdReplyInfo?.sourceType === 'status') return true;
        if (Array.isArray(ctx.statusMentionedJidList) && ctx.statusMentionedJidList.length > 0) return true;
        if (Array.isArray(ctx.mentionedJid) && ctx.mentionedJid.some(j => j === from)) return true;
        return false;
      };
      const ctxSources = [msg.message.extendedTextMessage?.contextInfo, msg.message.imageMessage?.contextInfo, msg.message.videoMessage?.contextInfo, msg.message.stickerMessage?.contextInfo, msg.message.audioMessage?.contextInfo, msg.message.documentMessage?.contextInfo, msg.message.contextInfo];
      for (const ctx of ctxSources) {
        if (checkCtx(ctx)) {
          isStatusMention = true;
          break;
        }
      }

      // 4. Text-based fallback — WhatsApp embeds this exact phrase in the message
      const msgText = msg.message.conversation || msg.message.extendedTextMessage?.text || msg.message.imageMessage?.caption || msg.message.videoMessage?.caption || '';
      if (/you mentioned this group|mentioned this group/i.test(msgText)) isStatusMention = true;
    }
    if (!isStatusMention) return;

    // ── Guards ────────────────────────────────────────────────────────────────
    const senderIsAdmin = sender.endsWith('@g.us') ? false // group JID is never a user admin — skip check
    : await isAdmin(sock, sender, from, groupMetadata);
    const senderIsOwner = isOwner(sender);
    if (senderIsAdmin || senderIsOwner) return;
    const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
    if (!botIsAdmin) {
      console.log('[AGM] Bot is not admin — cannot take action in', from);
      return;
    }

    // ── Actions ───────────────────────────────────────────────────────────────
    const action = (groupSettings.antigroupmentionAction || 'delete').toLowerCase();
    const senderNum = sender.split('@')[0];
    if (action === 'warn') {
      const warnData = database.addWarning(from, sender, 'Status mention in group');
      const maxWarns = config.maxWarnings || 3;
      try {
        await sock.sendMessage(from, {
          delete: msg.key
        });
      } catch (_) {}
      if (warnData.count >= maxWarns) {
        try {
          await sock.groupParticipantsUpdate(from, [sender], 'remove');
          await sock.sendMessage(from, {
            text: `🛡️ @${senderNum} has been removed.\n⚠️ Reached ${maxWarns}/${maxWarns} warnings for sharing a status that mentions this group.`,
            mentions: [sender]
          });
          database.clearWarnings(from, sender);
        } catch (e) {
          console.error('[AGM] Kick after max warns failed:', e.message);
        }
      } else {
        await sock.sendMessage(from, {
          text: `🛡️ @${senderNum} warned ⚠️\n\n📌 Reason: Shared a status that mentions this group\n⚠️ Warnings: ${warnData.count}/${maxWarns}\n\n_${maxWarns - warnData.count} more warning(s) before removal._`,
          mentions: [sender]
        });
      }
    } else if (action === 'kick') {
      try {
        await sock.sendMessage(from, {
          delete: msg.key
        });
        await sock.groupParticipantsUpdate(from, [sender], 'remove');
        await sock.sendMessage(from, {
          text: `🛡️ @${senderNum} has been removed for sharing a status that mentions this group.`,
          mentions: [sender]
        });
      } catch (e) {
        console.error('[AGM] Kick failed:', e.message);
      }
    } else {
      // delete (default)
      try {
        await sock.sendMessage(from, {
          delete: msg.key
        });
        await sock.sendMessage(from, {
          text: `🛡️ @${senderNum}'s message was deleted.\n📌 Reason: Sharing a status that mentions this group is not allowed here.`,
          mentions: [sender]
        });
      } catch (e) {
        console.error('[AGM] Delete failed:', e.message);
      }
    }
  } catch (error) {
    console.error('[AGM] Handler error:', error.message);
  }
};
const handleAntigroupstatus = async (sock, msg, groupMetadata) => {
  try {
    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;
    const groupSettings = database.getGroupSettings(from);
    if (!groupSettings.antigroupstatus) return;
    let isStatusMention = false;
    if (msg.message) {
      isStatusMention = isStatusMention || !!msg.message.groupStatusMentionMessage;
      isStatusMention = isStatusMention || msg.message.protocolMessage && msg.message.protocolMessage.type === 25;
      const checkCtx = ctx => {
        if (!ctx) return false;
        if (ctx.forwardedNewsletterMessageInfo) return true;
        if (ctx.externalAdReplyInfo?.sourceType === 'status') return true;
        return false;
      };
      if (msg.message.extendedTextMessage?.contextInfo) isStatusMention = isStatusMention || checkCtx(msg.message.extendedTextMessage.contextInfo);
      if (msg.message.imageMessage?.contextInfo) isStatusMention = isStatusMention || checkCtx(msg.message.imageMessage.contextInfo);
      if (msg.message.videoMessage?.contextInfo) isStatusMention = isStatusMention || checkCtx(msg.message.videoMessage.contextInfo);
      if (msg.message.contextInfo) isStatusMention = isStatusMention || checkCtx(msg.message.contextInfo);
    }
    if (!isStatusMention) return;
    const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
    const senderIsOwner = isOwner(sender);
    if (senderIsAdmin || senderIsOwner) return;
    const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
    if (!botIsAdmin) return;
    const action = (groupSettings.antigroupstatusAction || 'delete').toLowerCase();
    const senderNum = sender.split('@')[0];
    if (action === 'warn') {
      const warnData = database.addWarning(from, sender, 'Status mention in group');
      const maxWarns = config.maxWarnings || 3;
      try {
        await sock.sendMessage(from, {
          delete: msg.key
        });
      } catch (_) {}
      if (warnData.count >= maxWarns) {
        try {
          await sock.groupParticipantsUpdate(from, [sender], 'remove');
          await sock.sendMessage(from, {
            text: `🛡️ @${senderNum} has been removed.\n⚠️ Reached ${maxWarns}/${maxWarns} warnings for posting status mentions.`,
            mentions: [sender]
          });
          database.clearWarnings(from, sender);
        } catch (e) {
          console.error('Failed to kick for antigroupstatus warn:', e);
        }
      } else {
        await sock.sendMessage(from, {
          text: `🛡️ @${senderNum} warned ⚠️\n\n📌 Reason: Status mention in group\n⚠️ Warnings: ${warnData.count}/${maxWarns}\n\n_${maxWarns - warnData.count} more warning(s) before removal._`,
          mentions: [sender]
        });
      }
    } else if (action === 'kick') {
      try {
        await sock.sendMessage(from, {
          delete: msg.key
        });
        await sock.groupParticipantsUpdate(from, [sender], 'remove');
        await sock.sendMessage(from, {
          text: `🛡️ @${senderNum} has been removed for posting a status mention.`,
          mentions: [sender]
        });
      } catch (e) {
        console.error('Failed to kick for antigroupstatus:', e);
      }
    } else {
      try {
        await sock.sendMessage(from, {
          delete: msg.key
        });
        await sock.sendMessage(from, {
          text: `🛡️ Status mention by @${senderNum} deleted.\n_Status mentions are not allowed in this group._`,
          mentions: [sender]
        });
      } catch (e) {
        console.error('Failed to delete for antigroupstatus:', e);
      }
    }
  } catch (error) {
    console.error('Error in antigroupstatus handler:', error);
  }
};

// Deleted-message dispatcher (called by talklessBridge from messages.update and
// from protocolMessage REVOKE notices). Runs antidelete + antideletestatus.
const handleRevokes = async (sock, items) => {
  try {
    if (!items || !items.length) return;
    const antidelete = commands.get('antidelete');
    if (antidelete?.handleDelete) await antidelete.handleDelete(sock, items);
    const antideletestatus = commands.get('antideletestatus');
    if (antideletestatus?.handleStatusDelete) await antideletestatus.handleStatusDelete(sock, items);
  } catch (e) {
    console.error('[handleRevokes]', e.message);
  }
};
const handleEdits = async (sock, items) => {
  try {
    if (!items || !items.length) return;
    const antiedit = commands.get('antiedit');
    if (antiedit?.handleAntiEdit) await antiedit.handleAntiEdit(sock, items);
  } catch (e) {
    console.error('[handleEdits]', e.message);
  }
};
const handleMessagesUpdate = async (sock, updates) => {
  try {
    const { WAMessageStubType } = require('@whiskeysockets/baileys');
    const revoked = (updates || []).filter(u => u?.key && u.update?.messageStubType === WAMessageStubType.REVOKE);
    await handleRevokes(sock, revoked);
    const edited = (updates || []).filter(u => u?.key && (u.update?.message?.editedMessage || u.update?.message?.protocolMessage?.editedMessage));
    await handleEdits(sock, edited);
  } catch (e) {
    console.error('[handleMessagesUpdate]', e.message);
  }
};

// Anti-call feature initializer
const initializeAntiCall = sock => {
  sock.ev.on('messages.update', async updates => {
    try {
      const {
        WAMessageStubType
      } = require('@whiskeysockets/baileys');

      // Handle deletions
      const revokeUpdates = updates.filter(item => item.update?.messageStubType === WAMessageStubType.REVOKE);
      if (revokeUpdates.length) {
        const antidelete = commands.get('antidelete');
        if (antidelete?.handleDelete) await antidelete.handleDelete(sock, revokeUpdates);

        // Status deletions
        const antideletestatus = commands.get('antideletestatus');
        if (antideletestatus?.handleStatusDelete) await antideletestatus.handleStatusDelete(sock, revokeUpdates);
      }

      // Handle edits
      const editUpdates = updates.filter(item => item.update?.message?.editedMessage || item.update?.message?.protocolMessage?.editedMessage);
      if (editUpdates.length) {
        const antiedit = commands.get('antiedit');
        if (antiedit?.handleAntiEdit) await antiedit.handleAntiEdit(sock, editUpdates);
      }
    } catch (_) {}
  });

  // Anti-call feature — decline/block incoming calls
  sock.ev.on('call', async calls => {
    const sessionFs = require('./sessionFs');
    const session = sessionFs.sessionFromSock(sock);
    if (!session) return;
    return sessionFs.runWithSession(session, async () => {
      try {
        // Preserve global config fallback, while honoring explicit per-session settings.
        const savedEnabled = database.getBotSetting('anticall');
        const savedAction = database.getBotSetting('anticallAction');
        const enabled = savedEnabled === undefined ? config.defaultGroupSettings?.anticall : savedEnabled;
        if (!enabled) return;
        const action = (savedAction === undefined ? config.defaultGroupSettings?.anticallAction : savedAction) || 'block';
        for (const call of calls) {
        if (call.status === 'offer') {
          // Decline the call
          await sock.rejectCall(call.id, call.from);

          // Block the caller if action is 'block' or 'on'
          if (action === 'block') {
            await sock.updateBlockStatus(call.from, 'block');

            // Notify user
            await sock.sendMessage(call.from, {
              text: '🚫 Calls are not allowed. You have been blocked.'
            });
          }
        }
        }
      } catch (err) {
        console.error('[ANTICALL ERROR]', err);
      }
    });
  });
};
const handleAntiMedia = async (sock, msg, groupMetadata) => {
  try {
    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;
    const groupSettings = database.getGroupSettings(from);

    // ── Resolve real media type through all Baileys wrappers ────────────────
    function resolveType(message) {
      if (!message) return null;
      const top = Object.keys(message)[0];
      if (!top) return null;
      const wrappers = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'documentWithCaptionMessage'];
      if (wrappers.includes(top)) {
        const inner = message[top]?.message;
        return inner ? Object.keys(inner)[0] : top;
      }
      return top;
    }
    const msgType = resolveType(msg.message);

    // GIF detection: videoMessage with gifPlayback === true
    const isGif = (() => {
      const vm = msg.message?.videoMessage || msg.message?.ephemeralMessage?.message?.videoMessage || msg.message?.viewOnceMessageV2?.message?.videoMessage;
      return !!vm?.gifPlayback;
    })();
    const checks = [{
      enabled: groupSettings.antiimage,
      action: groupSettings.antiimageAction || 'delete',
      label: 'Anti Image 🖼️',
      types: ['imageMessage']
    }, {
      enabled: groupSettings.antisticker,
      action: groupSettings.antistickerAction || 'delete',
      label: 'Anti Sticker 🎭',
      types: ['stickerMessage']
    }, {
      enabled: groupSettings.antiaudio,
      action: groupSettings.antiaudioAction || 'delete',
      label: 'Anti Audio 🔇',
      types: ['audioMessage', 'pttMessage']
    }, {
      enabled: groupSettings.anticontact,
      action: groupSettings.anticontactAction || 'delete',
      label: 'Anti Contact 📇',
      types: ['contactMessage', 'contactsArrayMessage']
    }, {
      enabled: groupSettings.antigif && isGif,
      action: groupSettings.antigifAction || 'delete',
      label: 'Anti GIF 🎞️',
      types: ['videoMessage']
    }];
    for (const check of checks) {
      if (!check.enabled) continue;
      if (!check.types.includes(msgType)) continue;
      const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
      const senderIsOwnerChk = isOwner(sender);
      if (senderIsAdmin || senderIsOwnerChk) return;
      const botIsAdminChk = await isBotAdmin(sock, from, groupMetadata);
      if (!botIsAdminChk) return;

      // ── Delete the message ─────────────────────────────────────────────────
      const deleteKey = {
        remoteJid: from,
        fromMe: msg.key.fromMe || false,
        id: msg.key.id,
        participant: msg.key.participant || undefined
      };
      try {
        await sock.sendMessage(from, {
          delete: deleteKey
        });
      } catch (_) {}
      const senderNum = sender.split('@')[0].split(':')[0];
      const divider = '━━━━━━━━━━━━━━━━━━━━';

      // ── Fetch all group members for group-wide @mention ────────────────────
      let allMembers = [];
      try {
        const meta = groupMetadata || (await sock.groupMetadata(from));
        allMembers = (meta?.participants || []).map(p => p.id);
      } catch (_) {}
      if (check.action === 'kick') {
        try {
          await sock.groupParticipantsUpdate(from, [sender], 'remove');
          await sock.sendMessage(from, {
            text: `${check.label}\n${divider}\n` + `🚫 @${senderNum} has been *removed* from this group.\n` + `📌 Reason: Sending ${check.label.replace(/Anti | 🖼️| 🎭| 🔇/g, '').trim().toLowerCase()} is not allowed here.\n` + `${divider}`,
            mentions: allMembers
          });
        } catch (_) {}
      } else if (check.action === 'warn') {
        const result = database.addWarning(from, sender, check.label);
        const maxWarns = config.maxWarnings || 3;
        if (result.count >= maxWarns) {
          try {
            await sock.groupParticipantsUpdate(from, [sender], 'remove');
            database.clearWarnings(from, sender);
            await sock.sendMessage(from, {
              text: `${check.label}\n${divider}\n` + `🚫 @${senderNum} has been *removed* from this group.\n` + `📌 Reason: Reached maximum warnings (${maxWarns}/${maxWarns}) for sending ${check.label.replace(/Anti | 🖼️| 🎭| 🔇/g, '').trim().toLowerCase()}.\n` + `${divider}`,
              mentions: allMembers
            });
          } catch (_) {}
        } else {
          // Build warning pips e.g. ⚠️⚠️⬜ for 2/3
          const pips = '⚠️'.repeat(result.count) + '⬜'.repeat(maxWarns - result.count);
          await sock.sendMessage(from, {
            text: `${check.label}\n${divider}\n` + `⚠️ *WARNING* issued to @${senderNum}\n\n` + `📌 Reason: Sending ${check.label.replace(/Anti | 🖼️| 🎭| 🔇/g, '').trim().toLowerCase()} is not allowed in this group.\n\n` + `${pips}\n` + `Warnings: *${result.count}/${maxWarns}*\n\n` + `_${maxWarns - result.count} more warning(s) will result in removal._\n` + `${divider}`,
            mentions: allMembers
          });
        }
      } else {
        // delete-only mode
        await sock.sendMessage(from, {
          text: `${check.label}\n${divider}\n` + `🗑️ @${senderNum}'s message was deleted.\n` + `📌 Sending ${check.label.replace(/Anti | 🖼️| 🎭| 🔇/g, '').trim().toLowerCase()} is not allowed here.\n` + `${divider}`,
          mentions: allMembers
        });
      }
      return;
    }
  } catch (error) {
    console.error('Error in antiMedia handler:', error);
  }
};

// ── AntiBug crash-pattern detection ─────────────────────────────────────────
const CRASH_PATTERNS = [/\u0000/, /\u202E{2,}/, /[\u200B-\u200D\uFEFF]{10,}/, /[\u0300-\u036f]{8,}/, /(.)\1{500,}/, /[\u{E0000}-\u{E007F}]/u];
const isCrashMessage = text => {
  if (!text || typeof text !== 'string') return false;
  for (const p of CRASH_PATTERNS) {
    try {
      if (p.test(text)) return true;
    } catch (_) {}
  }
  return false;
};

// ── AntiBug handler — called for every incoming message ─────────────────────
const handleAntibug = async (sock, msg, groupMetadata, isGroup, sender, from) => {
  try {
    if (!database.getBotSetting('antibug')) return;
    if (msg.key.fromMe) return;
    const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption || msg.message?.videoMessage?.caption || msg.message?.documentMessage?.caption || '';
    if (!isCrashMessage(text)) return;
    const senderNum = (sender || from).split('@')[0].split(':')[0];
    const action = database.getBotSetting('antibugAction') || 'delete';
    if (isGroup) {
      const senderIsAdminVal = await isAdmin(sock, sender, from, groupMetadata);
      const senderIsOwnerVal = isOwner(sender);
      if (senderIsAdminVal || senderIsOwnerVal) return;
      const botIsAdminVal = await isBotAdmin(sock, from, groupMetadata);
      if (!botIsAdminVal) {
        // Cannot delete — leave group to protect bot
        try {
          await sock.groupLeave(from);
        } catch (_) {}
        try {
          const botJid = getSelfJid(sock);
          await sock.sendMessage(botJid, {
            text: `🛡️ *AntiBug Alert*\n` + `Left group *${groupMetadata?.subject || from}*\n` + `Reason: crash message detected from *${senderNum}* but bot is not admin.`
          });
        } catch (_) {}
        return;
      }

      // Bot is admin — delete message then take action
      try {
        await sock.sendMessage(from, {
          delete: msg.key
        });
      } catch (_) {}
      if (action === 'kick') {
        try {
          await sock.groupParticipantsUpdate(from, [sender], 'remove');
          await sock.sendMessage(from, {
            text: `🛡️ *AntiBug* — @${senderNum} was *removed* for sending a crash message.`,
            mentions: [sender]
          });
        } catch (_) {}
      } else if (action === 'warn') {
        const result = database.addWarning(from, sender, 'Crash message (AntiBug)');
        const maxWarns = config.maxWarnings || 3;
        if (result.count >= maxWarns) {
          try {
            await sock.groupParticipantsUpdate(from, [sender], 'remove');
            database.clearWarnings(from, sender);
            await sock.sendMessage(from, {
              text: `🛡️ *AntiBug* — @${senderNum} was *removed*.\n` + `Reached max warnings (${maxWarns}/${maxWarns}) for crash messages.`,
              mentions: [sender]
            });
          } catch (_) {}
        } else {
          await sock.sendMessage(from, {
            text: `🛡️ *AntiBug* ⚠️ Warning to @${senderNum}\n` + `Crash message deleted. Warnings: *${result.count}/${maxWarns}*`,
            mentions: [sender]
          });
        }
      } else {
        // delete-only
        try {
          await sock.sendMessage(from, {
            text: `🛡️ *AntiBug* — Crash message from @${senderNum} deleted.`,
            mentions: [sender]
          });
        } catch (_) {}
      }
    } else {
      // DM — block sender + notify bot's own number
      try {
        await sock.updateBlockStatus(sender, 'block');
      } catch (_) {}
      try {
        const botJid = getSelfJid(sock);
        await sock.sendMessage(botJid, {
          text: `🛡️ *AntiBug Alert — DM*\n` + `Blocked *${senderNum}* for sending a crash/bug message in private chat.`
        });
      } catch (_) {}
    }
  } catch (e) {
    console.error('[ANTIBUG]', e.message);
  }
};
const storeForAnti = (sock, msg) => {
  try {
    if (!msg?.message) return;
    const antidelete = commands.get('antidelete');
    if (antidelete?.storeMessage) antidelete.storeMessage(msg, sock);
    const antiedit = commands.get('antiedit');
    if (antiedit?.storeMessage) antiedit.storeMessage(msg, sock);
  } catch (_) {}
};
module.exports = {
  storeForAnti,
  handleMessage,
  handleGroupUpdate,
  handleAntilink,
  handleAntibadword,
  handleAntigroupmention,
  handleAntigroupstatus,
  handleAntiMedia,
  handleAntibug,
  initializeAntiCall,
  handleRevokes,
  handleEdits,
  handleMessagesUpdate,
  isOwner,
  isAdmin,
  isBotAdmin,
  isMod,
  isSudo,
  getGroupMetadata,
  getGroupMetadataSync,
  findParticipant,
  getCommandCount: () => commands.size
};
