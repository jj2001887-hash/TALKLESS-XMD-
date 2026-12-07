'use strict';
const crypto = require('crypto');
/**
 * Status (story) reactions for PouCode's NxBaileys (LID-aware Baileys 7).
 *
 * Adds to the socket:
 *   sock.likeStatus(statusMsg, emoji)  -> react to a status; resolves who must receive it
 *   sock.viewStatus(statusMsg)         -> mark a status as seen
 * Both only use sendMessage / readMessages, so they work on any Baileys build.
 *
 * WhatsApp delivers a status reaction only if it is relayed to an explicit audience
 * (statusJidList): the status author plus the own account, as device-free JIDs.
 * LID-era Baileys can address a person as a phone number (@s.whatsapp.net) or as a LID
 * (@lid, the "username" address). The status author is therefore resolved BOTH ways through
 * the library's LID mapping, and the audiences are tried in this order:
 *   1. phone numbers only   [author PN, own PN]
 *   2. LIDs only            [author LID, own LID]
 *   3. both forms together
 *   4. the author alone (PN, then LID)
 * Phone-number and LID audiences are both used when available (a reaction replaces the previous
 * one, so repeating it is harmless); mixed / author-only audiences are the fallback.
 * The reaction is never sent without an audience.
 */

/** Device-free JID: strips ":device" so statusJidList addresses people, not phones. */
function normalizeRecipient(value) {
  if (typeof value !== 'string' || !value.includes('@')) return null;
  const [user, server] = value.split('@');
  const bare = (user || '').split(':')[0];
  if (!bare || !server) return null;
  return `${bare}@${server}`;
}

const isLid = jid => typeof jid === 'string' && jid.endsWith('@lid');

function statusAuthorJids(msg) {
  const key = msg?.key || {};
  // NxBaileys puts a status author's alternate address in remoteJidAlt, not
  // participantAlt (participantAlt is only populated for group messages).
  // Collect every form so a LID author can still be reached by phone number.
  return [...new Set([
    key.participantAlt, msg?.participantAlt,
    key.remoteJidAlt, msg?.remoteJidAlt,
    key.participant, msg?.participant,
  ].map(normalizeRecipient).filter(Boolean))];
}

function ownJids(sock) {
  const candidates = [sock?.user?.id, sock?.user?.phoneNumber, sock?.user?.pn, sock?.user?.lid]
    .map(normalizeRecipient).filter(Boolean);
  return {
    pn: [...new Set(candidates.filter(j => !isLid(j)))],
    lid: [...new Set(candidates.filter(isLid))],
  };
}

/**
 * Baileys 7 can address people as phone numbers (@s.whatsapp.net) or as LIDs (@lid).
 * The status author is whatever form WhatsApp delivered; participantAlt is usually the
 * phone-number form of a LID author, so both are collected and both are tried.
 */
function statusKeyFor(msg, participant) {
  const key = msg?.key || {};
  const next = { ...key };
  if (participant) next.participant = participant;
  return next;
}

/** Resolve every author alias: { pn: [...], lid: [...] } (phone-number form first). */
async function resolveAuthors(sock, jids) {
  const pn = jids.filter(j => !isLid(j));
  const lid = jids.filter(isLid);
  const mapping = sock.signalRepository?.lidMapping;
  await Promise.all([
    ...lid.map(async j => {
      try {
        const n = normalizeRecipient(await mapping?.getPNForLID?.(j));
        if (n && !isLid(n) && !pn.includes(n)) pn.push(n);
      } catch (_) {}
    }),
    ...[...pn].map(async j => {
      try {
        const l = normalizeRecipient(await mapping?.getLIDForPN?.(j));
        if (l && isLid(l) && !lid.includes(l)) lid.push(l);
      } catch (_) {}
    })
  ]);
  return { pn, lid };
}

/**
 * Ordered audiences to try (never empty lists, no duplicates).
 * authors / own: { pn: [...], lid: [...] }. A flat array of JIDs is also accepted
 * (older signature) and split into the two forms.
 */
function buildRecipientAttempts(authors, own) {
  const split = v => Array.isArray(v)
    ? { pn: v.filter(j => !isLid(normalizeRecipient(j))).map(normalizeRecipient).filter(Boolean), lid: v.filter(j => isLid(normalizeRecipient(j))).map(normalizeRecipient).filter(Boolean) }
    : { pn: v?.pn || [], lid: v?.lid || [] };
  const a = split(authors);
  const o = split(own);
  const attempts = [];
  const add = list => {
    const clean = [...new Set(list.map(normalizeRecipient).filter(Boolean))];
    const sig = [...clean].sort().join('|');
    if (clean.length && !attempts.some(x => [...x].sort().join('|') === sig)) attempts.push(clean);
  };
  add([a.pn[0], o.pn[0]]);
  add([a.lid[0], o.lid[0]]);
  add([a.pn[0], o.pn[0], a.lid[0], o.lid[0]]);
  add([...a.pn, ...o.pn, ...a.lid, ...o.lid]);
  add([a.pn[0]]);
  add([a.lid[0]]);
  return attempts;
}

/** The reaction key WhatsApp expects for a status: the author must be in key.participant. */
function reactionKey(msg, authors) {
  const key = msg.key;
  if (key.participant) return key;
  return { ...key, participant: authors.pn[0] || authors.lid[0] };
}

async function likeStatus(sock, msg, emoji) {
  const key = msg?.key;
  if (!key || key.remoteJid !== 'status@broadcast') throw new Error('likeStatus needs a status message (status@broadcast)');
  if (!emoji || typeof emoji !== 'string') throw new Error('likeStatus needs an emoji');
  const authors = await resolveAuthors(sock, statusAuthorJids(msg));
  if (!authors.pn.length && !authors.lid.length) throw new Error('status has no author JID');
  const own = ownJids(sock);
  const attempts = buildRecipientAttempts(authors, own);
  const reactionFor = statusJidList => {
    // The reaction key names the author in the same address form as the audience when we
    // know both forms, otherwise the key as received.
    const wantLid = statusJidList.length > 0 && statusJidList.every(isLid);
    // Keep the key exactly as received when its address form matches the audience.
    const participant = key.participant
      ? (isLid(normalizeRecipient(key.participant)) === wantLid
          ? key.participant
          : ((wantLid ? authors.lid[0] : authors.pn[0]) || key.participant))
      : (authors.pn[0] || authors.lid[0]);
    return { react: { text: emoji, key: participant === key.participant ? key : { ...key, participant } } };
  };

  // sendMessage() succeeding only means "relayed", not "WhatsApp showed it to the author":
  // a wrong address form is accepted silently. A reaction replaces the previous one from the
  // same account, so it is safe (and far more reliable) to relay it to the phone-number
  // audience AND the LID audience when both exist, instead of stopping at the first one.
  const delivered = [];
  let lastError;
  const sendReaction = async statusJidList => {
    const content = reactionFor(statusJidList);
    // Native (if the build has it): status reaction helper (handles group statuses too).
    if (typeof sock.reactToStatus === 'function') {
      try {
        await sock.reactToStatus(key.remoteJid, content.react.key, emoji, statusJidList);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    try {
      await sock.sendMessage(key.remoteJid, content, { statusJidList });
      return;
    } catch (error) {
      lastError = error;
    }
    // Some builds reject a status reaction through sendMessage (content validation,
    // a react wrapper for status@broadcast) but still accept the raw reaction stanza.
    // Relaying it directly uses the same statusJidList audience.
    if (typeof sock.relayMessage !== 'function') throw lastError;
    // Build the stanza directly. Requiring @whiskeysockets/baileys here made
    // this fallback fail with MODULE_NOT_FOUND whenever node_modules was not
    // linked yet, masking the original send error.
    const message = {
      reactionMessage: {
        text: emoji,
        key: content.react.key,
        senderTimestampMs: Date.now(),
      },
    };
    const messageId = 'TALKLESS-' + crypto.randomBytes(18).toString('hex').toUpperCase();
    await sock.relayMessage(key.remoteJid, message, { messageId, statusJidList });
  };
  const wanted = attempts; // incl. author-only: accepted relay can still be invisible
  await Promise.all(wanted.map(async statusJidList => {
    try {
      await sendReaction(statusJidList);
      delivered.push(statusJidList);
    } catch (error) { lastError = error; }
  }));
  if (delivered.length) return { statusJidList: delivered[0], delivered };

  // Neither pure audience worked: try the mixed / author-only audiences, first success wins.
  for (const statusJidList of attempts) {
    if (wanted.some(w => w.join('|') === statusJidList.join('|'))) continue;
    try {
      await sendReaction(statusJidList);
      return { statusJidList, delivered: [statusJidList] };
    } catch (error) { lastError = error; }
  }
  throw lastError || new Error('status react send failed');
}

async function viewStatus(sock, msg) {
  if (!msg?.key) throw new Error('viewStatus needs a status message');
  const authors = await resolveAuthors(sock, statusAuthorJids(msg));
  const participants = [...new Set([
    ...authors.pn,
    ...authors.lid,
    normalizeRecipient(msg.key.participant),
  ].filter(Boolean))];

  // markStatusViewed(key, participant) builds the status view key
  // (fromMe:false + the author) and sends the read receipt in one step.
  if (typeof sock.markStatusViewed === 'function') {
    await Promise.all(participants.map(async participant => {
      try { await sock.markStatusViewed(msg.key, participant); } catch (_) {}
    }));
    // fall through: also send explicit read receipts to both address forms
  }

  // Prefer an explicit status read receipt. sock.readMessages() downgrades
  // to "read-self" when the account's read-receipt privacy is not "all", so
  // the status author never sees the view even though auto-view is ON.
  // Turning auto-view on is the owner's choice to be seen viewing, so send
  // the real "read" receipt, to both address forms when both are known.
  if (typeof sock.sendReceipt === 'function' && msg.key.id && participants.length) {
    let sent = false;
    let lastError;
    await Promise.all(participants.map(async participant => {
      try {
        await sock.sendReceipt('status@broadcast', participant, [msg.key.id], 'read');
        sent = true;
      } catch (error) { lastError = error; }
    }));
    if (sent) return;
    if (typeof sock.readMessages !== 'function') throw lastError;
  }

  try {
    return await sock.readMessages([msg.key]);
  } catch (error) {
    // Some builds want the author in key.participant; retry once with the
    // other address form when it differs from the key as received.
    const participant = participants.find(j => j !== normalizeRecipient(msg.key.participant)) || participants[0];
    if (participant && msg.key.participant !== participant) {
      return sock.readMessages([{ ...msg.key, participant }]);
    }
    throw error;
  }
}

function installStatusLike(sock) {
  if (!sock) return sock;
  if (typeof sock.likeStatus !== 'function') sock.likeStatus = (msg, emoji) => likeStatus(sock, msg, emoji);
  if (typeof sock.viewStatus !== 'function') sock.viewStatus = msg => viewStatus(sock, msg);
  return sock;
}

module.exports = { installStatusLike, likeStatus, viewStatus, statusAuthorJids, normalizeRecipient, buildRecipientAttempts, resolveAuthors, ownJids };
