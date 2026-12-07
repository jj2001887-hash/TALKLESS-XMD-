'use strict';
/**
 * "Waiting for this message" fix for messages sent TO the bot.
 *
 * When this device cannot decrypt an incoming message, WhatsApp stores a placeholder
 * (stub type CIPHERTEXT, no message body) and the chat shows "Waiting for this message".
 * This asks the phone to send the real content again (requestPlaceholderResend) and
 * tries once more later if the content still has not arrived.
 */
const CIPHERTEXT = 2; // proto.WebMessageInfo.StubType.CIPHERTEXT

function installPlaceholderResend(sock, { delaysMs = [2500, 30000], maxTracked = 2000, log = () => {} } = {}) {
  if (!sock?.ev || typeof sock.requestPlaceholderResend !== 'function') return sock;
  if (sock.__placeholderResendInstalled) return sock;
  sock.__placeholderResendInstalled = true;
  const pending = new Map(); // message id -> true while waiting for content
  const resolved = new Set();

  const remember = (set, id) => {
    set.add(id);
    if (set.size > maxTracked) set.delete(set.values().next().value);
  };

  sock.ev.on('messages.upsert', ({ messages } = {}) => {
    for (const m of messages || []) {
      const id = m?.key?.id;
      if (!id || m.key.fromMe) continue;
      if (m.message) { // real content arrived (maybe after a resend)
        if (pending.delete(id)) remember(resolved, id);
        continue;
      }
      const stub = m.messageStubType;
      if (stub !== CIPHERTEXT && stub !== 'CIPHERTEXT') continue;
      if (pending.has(id) || resolved.has(id)) continue;
      pending.set(id, true);
      if (pending.size > maxTracked) pending.delete(pending.keys().next().value);
      delaysMs.forEach((delay, attempt) => {
        const timer = setTimeout(async () => {
          if (!pending.has(id)) return; // content already arrived
          try {
            await sock.requestPlaceholderResend(m.key);
            log(`[WAITING-FIX] asked phone to resend ${id} (attempt ${attempt + 1})`);
          } catch (e) {
            log(`[WAITING-FIX] resend request failed for ${id}: ${e.message}`);
          }
          if (attempt === delaysMs.length - 1) pending.delete(id);
        }, delay);
        timer.unref?.();
      });
    }
  });
  return sock;
}

module.exports = { installPlaceholderResend };
