const CALL_LINK_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

/**
 * WhatsApp itself decides when a call link stops working (it gives the bot no way to revoke
 * one or to see whether it was used). What the bot can do is take the link out of the chat
 * after 12 hours: the message is edited into an "expired" notice. Timers live in memory, so
 * a bot restart cancels them.
 */
function scheduleLinkExpiry(sock, chatId, sentKey, label) {
  if (!sentKey) return null;
  const timer = setTimeout(async () => {
    try {
      await sock.sendMessage(chatId, {
        text: `⌛ *TALKLESS XMD ${label} Call Link*\n\nThis link was removed after 12 hours. Send *.${label === 'Voice' ? 'voicecall' : 'videocall'}* to create a new one.`,
        edit: sentKey
      });
    } catch (e) {
      console.warn(`[${label.toLowerCase()}call] could not remove expired link:`, e.message);
    }
  }, CALL_LINK_TTL_MS);
  timer.unref?.();
  return timer;
}

async function sendCallLink(sock, msg, extra, mediaType) {
  const label = mediaType === 'audio' ? 'Voice' : 'Video';
  try {
    if (typeof sock.createCallLink !== 'function') {
      throw new Error('Your installed Baileys version does not support WhatsApp call-link creation. Update @whiskeysockets/baileys and restart the bot.');
    }
    const token = await sock.createCallLink(mediaType);
    if (!token || typeof token !== 'string') throw new Error('WhatsApp did not return a call-link token. Please try again.');
    const link = /^https?:\/\//i.test(token)
      ? token
      : `https://call.whatsapp.com/${mediaType === 'audio' ? 'voice' : 'video'}/${token}`;
    const sent = await sock.sendMessage(extra.from || msg.key.remoteJid, {
      text: `☎️ *TALKLESS XMD ${label} Call Link*\n\n${link}\n\nOpen the link to join or share it with people you trust. This creates a WhatsApp call link; it does not start the call automatically. The link is removed from this chat after 12 hours.`
    }, { quoted: msg });
    scheduleLinkExpiry(sock, extra.from || msg.key.remoteJid, sent?.key, label);
  } catch (error) {
    console.error(`[${mediaType}call]`, error.message);
    await extra.reply(`❌ *TALKLESS XMD ${label} Call Link*\n\n${error.message || 'Could not create a call link. Please try again.'}`);
  }
}

module.exports = [
  {
    name: 'voicecall',
    aliases: ['callvoice', 'voicecalllink'],
    category: 'general',
    description: 'Create a shareable WhatsApp voice-call link',
    usage: '.voicecall',
    async execute(sock, msg, args, extra) {
      return sendCallLink(sock, msg, extra, 'audio');
    }
  },
  {
    name: 'videocall',
    aliases: ['callvideo', 'videocalllink'],
    category: 'general',
    description: 'Create a shareable WhatsApp video-call link',
    usage: '.videocall',
    async execute(sock, msg, args, extra) {
      return sendCallLink(sock, msg, extra, 'video');
    }
  }
];

module.exports.CALL_LINK_TTL_MS = CALL_LINK_TTL_MS;
