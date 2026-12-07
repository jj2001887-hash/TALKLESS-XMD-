/**
 * .channelstatus — post a status inside a WhatsApp channel (newsletter).
 *
 * Channel status support (only used if the socket provides it;
 * PouCode's NxBaileys does not ship it yet) (newsletterSendStatus / sendChannelStatus): a
 * status attached to a channel, visible to its followers, separate from a
 * normal channel post and from a personal status.
 *
 * Usage:
 *   .channelstatus <channelJid | link> <text>
 *   .channelstatus <channelJid | link>            (reply to an image / video)
 */

const { downloadMediaMessage } = require('@whiskeysockets/baileys');

function channelJidFrom(value) {
  const text = String(value || '').trim();
  if (/^[\w.-]+@newsletter$/i.test(text)) return text;
  const link = text.match(/whatsapp\.com\/channel\/([\w-]+)/i);
  if (link) return `${link[1]}@newsletter`;
  if (/^\d{10,}$/.test(text)) return `${text}@newsletter`;
  return null;
}

module.exports = {
  name: 'channelstatus',
  aliases: ['nlstatus', 'chstatus', 'newsletterstatus'],
  category: 'owner',
  description: 'Post a status inside a WhatsApp channel (newsletter)',
  usage: '.channelstatus <channelJid | channel link> <text>   (or reply to media)',
  ownerOnly: true,
  async execute(sock, msg, args, extra) {
    const send = typeof sock.newsletterSendStatus === 'function'
      ? (...a) => sock.newsletterSendStatus(...a)
      : (typeof sock.sendChannelStatus === 'function' ? (...a) => sock.sendChannelStatus(...a) : null);
    if (!send) {
      return extra.reply(
        '❌ PouCode\'s NxBaileys has no channel-status API (newsletterSendStatus), so this command is unavailable.'
      );
    }
    const [first, ...rest] = args || [];
    const jid = channelJidFrom(first);
    if (!jid) {
      return extra.reply(
        '📣 *Channel status*\n\n'
        + '.channelstatus 120363xxxxxxxx@newsletter Hello followers!\n'
        + '.channelstatus https://whatsapp.com/channel/XXXX | text\n'
        + 'Reply to an image or video to post it as the status.'
      );
    }
    const text = rest.join(' ').trim();
    const ctx = msg.message?.extendedTextMessage?.contextInfo
      || msg.message?.imageMessage?.contextInfo
      || msg.message?.videoMessage?.contextInfo;
    try {
      if (ctx?.quotedMessage) {
        const quoted = {
          key: { remoteJid: extra.from, id: ctx.stanzaId, participant: ctx.participant },
          message: ctx.quotedMessage,
        };
        const type = Object.keys(quoted.message)[0];
        const kind = /video/.test(type) ? 'video' : /image/.test(type) ? 'image' : null;
        if (kind) {
          const buffer = await downloadMediaMessage(quoted, 'buffer', {}, { reuploadLogger: undefined, reuploadRequest: sock.updateMediaMessage });
          await send(jid, { [kind]: buffer, caption: text });
          return extra.reply(`📣 Channel status posted (${kind}).`);
        }
      }
      if (!text) return extra.reply('⚠️ Send some text, or reply to an image/video.');
      const result = await send(jid, { text });
      const id = result?.newsletterStatusServerId || result?.key?.id;
      return extra.reply(`📣 Channel status posted${id ? ` (${id})` : ''}.`);
    } catch (error) {
      console.error('[channelstatus] error:', error.message);
      return extra.reply(`❌ Channel status failed: ${error.message}`);
    }
  },
};

module.exports.channelJidFrom = channelJidFrom;
