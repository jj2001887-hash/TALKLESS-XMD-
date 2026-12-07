'use strict';

/**
 * Recent outbound WhatsApp message cache used to answer recipient retry receipts.
 * Kept in memory only; private message content is never written to disk.
 */
function createMessageRetryStore({ maxEntries = 5000, ttlMs = 24 * 60 * 60 * 1000, now = Date.now } = {}) {
  const byChatAndId = new Map();
  const byId = new Map();

  const compositeKey = key => key?.remoteJid && key?.id
    ? `${key.remoteJid}:${key.id}`
    : null;

  function prune() {
    const cutoff = now() - ttlMs;
    for (const [k, entry] of byChatAndId) {
      if (entry.savedAt < cutoff) byChatAndId.delete(k);
    }
    for (const [id, entry] of byId) {
      if (entry.savedAt < cutoff) byId.delete(id);
    }
    while (byChatAndId.size > maxEntries) {
      const oldestKey = byChatAndId.keys().next().value;
      const oldest = byChatAndId.get(oldestKey);
      byChatAndId.delete(oldestKey);
      if (oldest && byId.get(oldest.id) === oldest) byId.delete(oldest.id);
    }
    while (byId.size > maxEntries) byId.delete(byId.keys().next().value);
  }

  return {
    remember(key, message) {
      if (!key?.id || !message) return;
      const entry = { id: String(key.id), message, savedAt: now() };
      const exact = compositeKey(key);
      if (exact) byChatAndId.set(exact, entry);
      byId.set(entry.id, entry);
      prune();
    },
    get(key) {
      prune();
      const exact = compositeKey(key);
      const entry = (exact && byChatAndId.get(exact)) || (key?.id && byId.get(String(key.id)));
      return entry?.message;
    },
    get size() { return byId.size; }
  };
}

/**
 * Keep retry state across socket reconnects within this process. Message
 * contents remain memory-only and stores are isolated by paired session.
 */
function createMessageRetryStateRegistry({ maxSessions = 128, maxEntries = 5000, ttlMs = 24 * 60 * 60 * 1000, now = Date.now } = {}) {
  const sessions = new Map();
  const NodeCache = require('node-cache');

  function prune() {
    const cutoff = now() - ttlMs;
    for (const [sessionId, state] of sessions) {
      if (state.lastUsedAt < cutoff) sessions.delete(sessionId);
    }
    while (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value);
  }

  return {
    get(sessionId) {
      if (!sessionId) throw new TypeError('sessionId is required');
      prune();
      const key = String(sessionId);
      let state = sessions.get(key);
      if (state) {
        sessions.delete(key);
        state.lastUsedAt = now();
        sessions.set(key, state);
        return state;
      }
      state = {
        sentStore: createMessageRetryStore({ maxEntries, ttlMs, now }),
        msgRetryCounterCache: new NodeCache({ stdTTL: 600, checkperiod: 120, useClones: false }),
        lastUsedAt: now(),
      };
      sessions.set(key, state);
      prune();
      return state;
    },
    delete(sessionId) {
      if (sessionId != null) sessions.delete(String(sessionId));
    },
    get size() {
      prune();
      return sessions.size;
    },
  };
}

module.exports = { createMessageRetryStore, createMessageRetryStateRegistry };
