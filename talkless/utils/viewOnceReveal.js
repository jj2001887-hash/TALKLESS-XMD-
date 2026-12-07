'use strict';
/**
 * View-once reveal shared by every trigger (reaction, reply, .vv).
 *
 *  - reveal(sock, entry, targets)  opens a cached view-once image / video / voice note and
 *    sends it, as a normal (not view-once) message, to the first target WhatsApp accepts.
 *  - onReaction(sock, msg)         any emoji reaction on a cached view-once message sends the
 *    media to the PAIRED NUMBER'S OWN private chat (phone-number chat, then its LID chat).
 *    It never answers in the chat where the reaction happened and never reacts back, so the
 *    sender of the view-once message cannot see anything happen.
 */
const viewOnceCache = require('./viewOnceCache');

const KIND = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio' };
const handledReactions = new Set();

function ownerTargets(sock) {
  // sock.user.id is usually the phone-number JID and sock.user.lid the LID,
  // but classify by suffix so a LID-form id is never turned into a fake
  // phone-number chat (which WhatsApp rejects / misdelivers).
  const candidates = [sock?.user?.id, sock?.user?.phoneNumber, sock?.user?.pn, sock?.user?.lid]
    .filter(v => typeof v === 'string' && v.includes('@'))
    .map(v => v.split(':')[0].split('@')[0] + '@' + v.split('@')[1]);
  const pn = candidates.filter(j => j.endsWith('@s.whatsapp.net'));
  const lid = candidates.filter(j => j.endsWith('@lid'));
  return [...new Set([...pn, ...lid])];
}

async function downloadBuffer(sock, found, fullMessage) {
  // Tests (and alternative runtimes) can provide their own downloader.
  if (typeof sock.__mediaDownload === 'function') {
    const buf = await sock.__mediaDownload(found.media, KIND[found.type], fullMessage);
    const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    if (buffer.length) return buffer;
    throw new Error('empty download');
  }
  let lib;
  try {
    lib = require('@whiskeysockets/baileys');
  } catch (e) {
    throw new Error('WhatsApp library is not installed yet (run npm install / npm run baileys:install): ' + e.message);
  }
  const hasSource = m => viewOnceCache.hasMediaSource(m);
  let firstError;
  if (hasSource(found.media)) {
    try {
      const stream = await lib.downloadContentFromMessage(found.media, KIND[found.type]);
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      if (buf.length) return buf;
      firstError = new Error('empty download');
    } catch (e) { firstError = e; }
  }
  // Media link expired / missing: ask the phone to upload it again, then download.
  if (fullMessage?.message) {
    try {
      const buffer = await lib.downloadMediaMessage(fullMessage, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
      if (buffer?.length) return buffer;
      throw new Error('empty download');
    } catch (e) { firstError = firstError || e; }
  }
  throw firstError || new Error('view-once media is not available (no media key)');
}

function senderLine(entry) {
  const k = entry?.key || {};
  const jid = [k.participantAlt, k.participant, k.remoteJidAlt, k.remoteJid]
    .find(j => typeof j === 'string' && j.endsWith('@s.whatsapp.net'));
  return jid ? '\n\n👤 From: +' + jid.split('@')[0].split(':')[0] : '';
}

/** Open a cached/quoted view-once message and send it. Returns the JID it was delivered to. */
async function reveal(sock, entry, targets = ownerTargets(sock)) {
  const found = viewOnceCache.unwrapViewOnce(entry?.message);
  if (!found) throw new Error('not a view-once message');
  const fullMessage = entry.key ? { key: entry.key, message: entry.message } : null;
  const buffer = await downloadBuffer(sock, found, fullMessage);
  const media = found.media;
  const label = media.caption || (found.type === 'imageMessage' ? '🖼️ *ViewOnce Image*' : '🎬 *ViewOnce Video*');
  const caption = label + senderLine(entry);
  const payload = found.type === 'imageMessage' ? { image: buffer, caption }
    : found.type === 'videoMessage' ? { video: buffer, caption, mimetype: 'video/mp4' }
    : { audio: buffer, mimetype: media.mimetype || 'audio/mp4', ptt: !!media.ptt };
  let lastError;
  for (const jid of [...new Set(targets)]) {
    try {
      await sock.sendMessage(jid, payload);
      if (found.type === 'audioMessage') {
        const who = senderLine(entry).trim();
        if (who) { try { await sock.sendMessage(jid, { text: '🎙️ *ViewOnce Audio*\n' + who }); } catch (_) {} }
      }
      return jid;
    } catch (e) { lastError = e; }
  }
  throw lastError || new Error('could not send the revealed media');
}

/** Emoji reaction on a view-once message -> media goes to the paired number's private chat. */
async function onReaction(sock, msg) {
  const rxn = msg?.message?.reactionMessage;
  if (!rxn || typeof rxn.text !== 'string' || !rxn.text.trim()) return false;   // empty text = reaction removed
  const origId = rxn.key?.id;
  if (!origId) return false;
  const session = String(sock?.user?.id || '').split('@')[0].split(':')[0];
  const dedupe = session + '|' + (msg.key?.id || origId + '|' + rxn.text);
  if (handledReactions.has(dedupe)) return false;
  const entry = viewOnceCache.get(sock, origId);
  if (!entry) return false;
  handledReactions.add(dedupe);
  if (handledReactions.size > 500) handledReactions.delete(handledReactions.values().next().value);
  try {
    const jid = await reveal(sock, entry);
    console.log('[VV] reaction ' + rxn.text + ' on view-once ' + origId + ' -> sent to ' + jid);
    return true;
  } catch (e) {
    handledReactions.delete(dedupe);   // allow a retry if WhatsApp redelivers the reaction
    console.error('[VV] reaction reveal failed for ' + origId + ': ' + (e && e.message));
    return false;
  }
}

module.exports = { reveal, onReaction, ownerTargets };
