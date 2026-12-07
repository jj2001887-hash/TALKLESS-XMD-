'use strict';
/**
 * Keeps recently received view-once messages (per paired number, with a 24 h disk copy) so
 * .vv can open them even when WhatsApp strips the media from the quoted reply.
 */
const fs = require('fs');
const path = require('path');
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PER_SESSION = 200;
const stores = new Map(); // session number -> Map(messageId -> { message, savedAt })

// Disk copy, so a restart does not lose the view-once messages received before it (WhatsApp keeps
// the encrypted file on its servers for a while; the cache only holds the keys needed to open it).
// Lives outside talkless/database and talkless/data on purpose (those are remapped per number).
const DIR = path.join(__dirname, '..', '..', 'viewonce-cache');
const fileOf = session => path.join(DIR, String(session).replace(/[^0-9A-Za-z_-]/g, '') + '.json');
const jsonReplacer = (_k, v) => {
  if (v instanceof Uint8Array && !Buffer.isBuffer(v)) return { __b64: Buffer.from(v).toString('base64') };
  if (v && v.type === 'Buffer' && Array.isArray(v.data)) return { __b64: Buffer.from(v.data).toString('base64') };
  return v;
};
const jsonReviver = (_k, v) => (v && typeof v === 'object' && typeof v.__b64 === 'string' && Object.keys(v).length === 1 ? Buffer.from(v.__b64, 'base64') : v);
const timers = new Map();
function persist(session, store) {
  if (timers.has(session)) return;
  const t = setTimeout(() => {
    timers.delete(session);
    try {
      fs.mkdirSync(DIR, { recursive: true });
      const out = {};
      for (const [id, v] of store) out[id] = v;
      const tmp = fileOf(session) + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(out, jsonReplacer));
      fs.renameSync(tmp, fileOf(session));
    } catch (_) {}
  }, 2000);
  t.unref?.();
  timers.set(session, t);
}
function storeFor(session, create) {
  let store = stores.get(session);
  if (store || !create) return store;
  store = new Map();
  try {
    const saved = JSON.parse(fs.readFileSync(fileOf(session), 'utf8'), jsonReviver);
    const cutoff = Date.now() - TTL_MS;
    for (const [id, v] of Object.entries(saved)) if (v && v.message && v.savedAt >= cutoff) store.set(id, v);
  } catch (_) {}
  stores.set(session, store);
  return store;
}

const sessionOf = sock => String(sock?.user?.id || '').split('@')[0].split(':')[0];

const WRAPPERS = [
  'ephemeralMessage',
  'documentWithCaptionMessage',
  'editedMessage',
  'deviceSentMessage',
  'associatedChildMessage',
  'groupStatusMessage',
  'groupStatusMessageV2',
];
const VIEW_ONCE_WRAPPERS = ['viewOnceMessageV2Extension', 'viewOnceMessageV2', 'viewOnceMessage'];

/** True when the media object still carries everything needed to download it. */
function hasMediaSource(media) {
  return !!(media && media.mediaKey && (media.directPath || media.url));
}

/** Strip wrappers (in any order/nesting) and return { type, media } for a view-once image/video/audio, else null. */
function unwrapViewOnce(message) {
  let m = message;
  let sawViewOnce = false;
  for (let i = 0; i < 8 && m && typeof m === 'object'; i++) {
    const vo = VIEW_ONCE_WRAPPERS.map(k => m[k]?.message).find(Boolean);
    if (vo) { sawViewOnce = true; m = vo; continue; }
    const inner = WRAPPERS.map(k => m[k]?.message).find(Boolean);
    if (inner) { m = inner; continue; }
    break;
  }
  if (!m || typeof m !== 'object') return null;
  for (const type of ['imageMessage', 'videoMessage', 'audioMessage']) {
    const media = m[type];
    if (media && (sawViewOnce || media.viewOnce)) return { type, media };
  }
  return null;
}

function remember(sock, msg) {
  try {
    const id = msg?.key?.id;
    if (!id || !msg.message || !unwrapViewOnce(msg.message)) return false;
    const session = sessionOf(sock);
    if (!session) return false;
    const store = storeFor(session, true);
    const existing = store.get(id);
    const existingFound = existing ? unwrapViewOnce(existing.message) : null;
    const incomingFound = unwrapViewOnce(msg.message);
    // A redelivery / quoted copy often has the media stripped out. Never let
    // that replace the full copy cached when the message first arrived.
    if (!(existingFound && hasMediaSource(existingFound.media) && !hasMediaSource(incomingFound?.media))) {
      store.set(id, { message: msg.message, key: msg.key, savedAt: Date.now() });
    }
    const cutoff = Date.now() - TTL_MS;
    for (const [k, v] of store) if (v.savedAt < cutoff) store.delete(k);
    while (store.size > MAX_PER_SESSION) store.delete(store.keys().next().value);
    persist(session, store);
    return true;
  } catch (_) { return false; }
}

function get(sock, id) {
  const session = sessionOf(sock);
  const entry = session ? storeFor(session, true).get(id) : null;
  return entry && Date.now() - entry.savedAt <= TTL_MS ? entry : null;
}

module.exports = { unwrapViewOnce, remember, get, hasMediaSource };
