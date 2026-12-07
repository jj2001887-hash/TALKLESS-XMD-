'use strict';

// groupMeta — in-flight dedupe behind the reply-speed work.
//
// The old dispatch path fetched LIVE group metadata from WhatsApp twice per
// group command — isAdmin, then isBotAdmin, sequentially — before the
// command body even ran. Authorization must stay live (a demotion has to
// take effect immediately and a forbidden metadata response must fail
// closed, both pinned by tests), so the two checks cannot share a cache —
// but they ask for the SAME group's metadata, so concurrent fetches share
// one in-flight request instead of two.
//
// This module holds no state of its own: the caller owns the in-flight Map,
// so it stays trivially testable.

/**
 * In-flight promise dedupe: concurrent callers asking for the same key share
 * one underlying fetch. The entry is removed once it settles, so a later
 * call re-fetches instead of reusing a stale promise.
 *
 * @returns {(key: string, fn: () => Promise<any>) => Promise<any>}
 */
function createInflightDedupe() {
  const inflight = new Map();
  return (key, fn) => {
    const existing = inflight.get(key);
    if (existing) return existing;
    const p = (async () => fn())();
    inflight.set(key, p);
    const clear = () => { if (inflight.get(key) === p) inflight.delete(key); };
    p.then(clear, clear);
    return p;
  };
}

module.exports = { createInflightDedupe };
