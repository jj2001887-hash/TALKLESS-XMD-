/**
 * ViewOnce Command
 *   .vv  — reveals a view-once image / video / voice note and sends it to your own chat (DM)
 *   .vv2 — reveals it in the current chat
 *
 * Reply to the view-once message with the command. The original is taken from the
 * message the bot cached when it arrived (WhatsApp often strips the media from the quoted
 * copy), then from the quoted copy itself. The DM goes to your phone-number chat first and
 * to your LID/username chat if that is rejected, and finally to the current chat.
 */

const fs = require('fs');
const {
  createTempFilePath,
  deleteTempFile
} = require('../../utils/tempManager');
const viewOnceCache = require('../../utils/viewOnceCache');
const { ownerTargets } = require('../../utils/viewOnceReveal');

const kind = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio' };
const hasMediaSource = media => !!(media && media.mediaKey && (media.directPath || media.url));

function quotedContext(msg) {
  // The reply can be wrapped (ephemeral / document-with-caption / edited /
  // device-sent), so search nested payloads instead of only the top level.
  const seen = new Set();
  const queue = [msg?.message];
  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    for (const value of Object.values(current)) {
      if (!value || typeof value !== 'object') continue;
      if (value.contextInfo?.quotedMessage) return value.contextInfo;
      if (value.message && typeof value.message === 'object') queue.push(value.message);
    }
  }
  return null;
}

async function downloadToFile(media, type, fullMessage, sock, tmpPath) {
  // Tests (and alternative runtimes) can provide their own downloader.
  if (typeof sock.__mediaDownload === 'function') {
    const buf = await sock.__mediaDownload(media, kind[type], fullMessage);
    fs.writeFileSync(tmpPath, buf);
    return;
  }
  let lib;
  try {
    lib = require('@whiskeysockets/baileys');
  } catch (e) {
    throw new Error('WhatsApp library is not installed yet (run npm install / npm run baileys:install): ' + e.message);
  }
  try {
    const stream = await lib.downloadContentFromMessage(media, kind[type]);
    const out = fs.createWriteStream(tmpPath);
    await new Promise((resolve, reject) => {
      stream.pipe(out);
      out.on('finish', resolve);
      out.on('error', reject);
      stream.on('error', reject);
    });
    if (fs.statSync(tmpPath).size > 0) return;
    throw new Error('empty download');
  } catch (firstError) {
    // Media link expired: ask the phone to re-upload, then download the buffer.
    if (!fullMessage) throw firstError;
    const buffer = await lib.downloadMediaMessage(fullMessage, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage });
    fs.writeFileSync(tmpPath, buffer);
  }
}

module.exports = {
  name: 'viewonce',
  aliases: ['vv', 'vv2', 'rvo', 'readvo', 'readviewonce'],
  category: 'owner',
  ownerOnly: true,
  description: 'Reveal view-once images/videos/audio — .vv → your DM | .vv2 → current chat',
  usage: '.vv (reply to a view-once) | .vv2 (reply to display here)',
  async execute(sock, msg, args, extra) {
    const chatId = extra.from;
    const sendToCurrentChat = extra.command === 'vv2';
    let tmpPath = null;
    const say = text => sock.sendMessage(chatId, { text }, { quoted: msg });
    try {
      const ctx = quotedContext(msg);
      if (!ctx?.quotedMessage) {
        return await say(sendToCurrentChat
          ? '🗑️ Reply to a *view-once* message with *.vv2* to reveal it here.'
          : '🗑️ Reply to a *view-once* message with *.vv* to reveal it in your DM.');
      }

      // 1) original cached when it arrived, 2) the quoted copy
      const cached = ctx.stanzaId ? viewOnceCache.get(sock, ctx.stanzaId) : null;
      let found = cached ? viewOnceCache.unwrapViewOnce(cached.message) : null;
      let fullMessage = cached ? { key: cached.key, message: cached.message } : null;
      if (!found || !hasMediaSource(found.media)) {
        const fromQuote = viewOnceCache.unwrapViewOnce(ctx.quotedMessage);
        if (fromQuote && (!found || hasMediaSource(fromQuote.media) || (fromQuote.media.jpegThumbnail?.length && !found.media.jpegThumbnail?.length))) {
          found = fromQuote;
          fullMessage = {
            key: { remoteJid: ctx.remoteJid || chatId, fromMe: false, id: ctx.stanzaId, participant: ctx.participant },
            message: ctx.quotedMessage
          };
        }
      }
      if (!found) return await say('❌ That is not a view-once message!');
      if (!hasMediaSource(found.media)) {
        // WhatsApp stripped the media from the quoted copy and the bot never saw the original.
        // The quoted copy usually still carries a tiny preview: send that instead of nothing.
        const thumb = found.media.jpegThumbnail;
        if (found.type === 'imageMessage' && thumb && thumb.length) {
          const preview = { image: Buffer.from(thumb), caption: '🖼️ *ViewOnce preview* (low quality)\nThe full picture was not available: the bot did not receive the original while it was online. Ask for it to be sent again to get the full image.' };
          for (const jid of [...new Set(sendToCurrentChat ? [chatId] : [...ownerTargets(sock), chatId])]) {
            try { await sock.sendMessage(jid, preview); return; } catch (_) {}
          }
        }
        return await say('❌ The full picture is not available: WhatsApp left it out of the reply and the bot never received the original (it only keeps view-once messages that arrive while it is online). Ask for it to be sent again, then reply to it with *.vv*.');
      }

      const { type, media } = found;
      const ext = type === 'imageMessage' ? 'jpg'
        : type === 'videoMessage' ? 'mp4'
        : /ogg|opus/.test(media.mimetype || '') ? 'ogg'
        : /mpeg|mp3/.test(media.mimetype || '') ? 'mp3' : 'm4a';
      tmpPath = createTempFilePath('vv', ext);
      await downloadToFile(media, type, fullMessage, sock, tmpPath);

      const caption = media.caption || (type === 'imageMessage' ? '🖼️ *ViewOnce Image*' : '🎬 *ViewOnce Video*');
      const content = type === 'imageMessage' ? { image: { url: tmpPath }, caption }
        : type === 'videoMessage' ? { video: { url: tmpPath }, caption, mimetype: 'video/mp4' }
        : { audio: { url: tmpPath }, mimetype: media.mimetype || 'audio/mp4', ptt: !!media.ptt };

      // Delivery order for .vv: phone-number chat, LID ("username") chat, then the current chat.
      // Each target is tried with the file first and an in-memory buffer second, so one
      // rejected JID (username/LID mismatch) or one bad upload never loses the picture.
      const targets = sendToCurrentChat ? [chatId] : [...ownerTargets(sock), chatId];
      const buffer = fs.readFileSync(tmpPath);
      const asBuffer = type === 'imageMessage' ? { image: buffer, caption }
        : type === 'videoMessage' ? { video: buffer, caption, mimetype: 'video/mp4' }
        : { audio: buffer, mimetype: media.mimetype || 'audio/mp4', ptt: !!media.ptt };
      let deliveredTo = null;
      let lastError;
      outer:
      for (const jid of [...new Set(targets)]) {
        for (const payload of [content, asBuffer]) {
          try {
            await sock.sendMessage(jid, payload);
            deliveredTo = jid;
            break outer;
          } catch (e) { lastError = e; }
        }
      }
      if (!deliveredTo) throw lastError || new Error('could not send the revealed media');
      if (!sendToCurrentChat && deliveredTo === chatId && !ownerTargets(sock).includes(chatId)) {
        await say('⚠️ I could not reach your private chat (WhatsApp rejected the username/LID address), so I opened it here instead.');
      }

      try { await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } }); } catch (_) {}
    } catch (error) {
      const reason = String(error?.message || 'Unknown error');
      const friendly = /username|lid|not-acceptable|bad-request|forbidden|invalid jid/i.test(reason)
        ? 'WhatsApp rejected the chat address (username/LID). Try *.vv2* to open it in this chat.'
        : reason;
      try { await say(`❌ Failed to reveal view-once: ${friendly}`); } catch (_) {}
    } finally {
      if (tmpPath) deleteTempFile(tmpPath);
    }
  }
};
