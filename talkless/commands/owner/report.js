/**
 * .report — report a message, contact, group, status or channel to WhatsApp.
 *
 * Uses the report IQs (reportContact, reportGroup, reportStatus,
 * reportNewsletter, reportSpam, reportAndBlock) only when the socket provides
 * them. PouCode's NxBaileys has no report API, so the command says so instead
 * of failing silently.
 *
 * Usage (reply to the offending message):
 *   .report            report the sender (1:1) or the message in the group
 *   .report group      report the whole group
 *   .report user       report the sender as a contact
 *   .report status     report a status post
 *   .report channel    report a channel / newsletter
 *   .report spam       report the chat as spam
 *   .report block      report the sender and block them
 */

const quotedOf = (msg, from) => {
  const content = msg.message || {};
  const ctx = content.extendedTextMessage?.contextInfo
    || content.imageMessage?.contextInfo
    || content.videoMessage?.contextInfo
    || content.audioMessage?.contextInfo
    || content.documentMessage?.contextInfo
    || content.stickerMessage?.contextInfo;
  if (!ctx?.quotedMessage) return null;
  return {
    ctx,
    message: {
      key: {
        remoteJid: ctx.remoteJid || from,
        id: ctx.stanzaId,
        participant: ctx.participant,
        fromMe: false,
      },
      message: ctx.quotedMessage,
      messageTimestamp: ctx.quotedMessageTimestamp || Math.floor(Date.now() / 1000),
    },
  };
};

const needsFork = extra => extra.reply(
  '❌ PouCode\'s NxBaileys has no report API, so this command is unavailable.'
);

module.exports = {
  name: 'report',
  aliases: ['reportuser', 'reportspam'],
  category: 'owner',
  description: 'Report a message, user, group, status or channel to WhatsApp',
  usage: '.report [user|group|status|channel|spam|block] (reply to the message)',
  ownerOnly: true,
  async execute(sock, msg, args, extra) {
    const mode = String(args[0] || '').toLowerCase();
    const found = quotedOf(msg, extra.from);
    if (!found) {
      return extra.reply(
        '🚩 *Report*\n\nReply to the message you want to report, then send:\n'
        + '  .report          → report the sender / this message\n'
        + '  .report group    → report the whole group\n'
        + '  .report user     → report the sender as a contact\n'
        + '  .report status   → report a status post\n'
        + '  .report channel  → report a channel\n'
        + '  .report spam     → report the chat as spam\n'
        + '  .report block    → report the sender and block them'
      );
    }
    const { ctx, message } = found;
    const sender = ctx.participant || message.key.remoteJid;
    const isGroup = String(extra.from).endsWith('@g.us');
    const jid = isGroup ? extra.from : sender;
    const has = name => typeof sock[name] === 'function';
    try {
      if (mode === 'block' || mode === 'blockreport') {
        if (!has('reportAndBlock')) return needsFork(extra);
        await sock.reportAndBlock(sender, [message]);
        return extra.reply(`🚩 Reported and blocked *${sender.split('@')[0]}*.`);
      }
      if (mode === 'group') {
        if (!isGroup) return extra.reply('⚠️ Use .report group inside the group you want to report.');
        if (!has('reportGroup')) return needsFork(extra);
        await sock.reportGroup(jid, [message], { groupJid: jid, groupSubject: extra.groupName || undefined });
        return extra.reply(`🚩 Group *${extra.groupName || jid}* reported to WhatsApp.`);
      }
      if (mode === 'status') {
        if (!has('reportStatus')) return needsFork(extra);
        await sock.reportStatus('status@broadcast', [message]);
        return extra.reply('🚩 Status reported to WhatsApp.');
      }
      if (mode === 'channel' || mode === 'newsletter') {
        if (!has('reportNewsletter')) return needsFork(extra);
        await sock.reportNewsletter(message.key.remoteJid, [message]);
        return extra.reply('🚩 Channel reported to WhatsApp.');
      }
      if (mode === 'spam') {
        if (!has('reportSpam')) return needsFork(extra);
        await sock.reportSpam(jid);
        return extra.reply(`🚩 *${jid.split('@')[0]}* reported as spam.`);
      }
      // Default: group message -> report the group; 1:1 -> report the contact.
      if (isGroup && has('reportGroup')) {
        await sock.reportGroup(jid, [message], { groupJid: jid, groupSubject: extra.groupName || undefined, source: sender });
        return extra.reply(`🚩 Message from *${sender.split('@')[0]}* reported to WhatsApp.`);
      }
      if (!has('reportContact')) return needsFork(extra);
      await sock.reportContact(sender, [message]);
      return extra.reply(`🚩 *${sender.split('@')[0]}* reported to WhatsApp.`);
    } catch (error) {
      console.error('[report] error:', error.message);
      return extra.reply(`❌ Report failed: ${error.message}`);
    }
  },
};

module.exports.quotedOf = quotedOf;
