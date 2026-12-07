/**
 * Promote Command - Make member admin
 */

const {
  findParticipant
} = require(require('path').join(global.__CORE__, 'utils', 'jidHelper'));
module.exports = {
  name: 'promote',
  aliases: ['makeadmin'],
  category: 'admin',
  description: 'Promote member to admin',
  usage: '.promote @user',
  groupOnly: true,
  adminOnly: true,
  botAdminNeeded: true,
  async execute(sock, msg, args, extra) {
    try {
      let target;
      const ctx = msg.message?.extendedTextMessage?.contextInfo;
      const mentioned = ctx?.mentionedJid || [];
      if (mentioned && mentioned.length > 0) {
        target = mentioned[0];
      } else if (ctx?.participant && ctx.stanzaId && ctx.quotedMessage) {
        target = ctx.participant;
      } else {
        return extra.reply('❌ Please mention or reply to the user to promote!\n\nExample: .promote @user');
      }

      // Fetch FRESH group metadata to avoid stale cache
      const freshMetadata = await sock.groupMetadata(extra.from);

      // Use findParticipant for LID-aware matching with fresh metadata
      const foundParticipant = findParticipant(freshMetadata.participants, target);
      if (!foundParticipant) {
        return extra.reply('❌ User not found in group!');
      }

      // Check if already admin using fresh data
      if (foundParticipant.admin === 'admin' || foundParticipant.admin === 'superadmin') {
        return extra.reply('❌ This user is already an admin!');
      }
      const actionJid = foundParticipant.id || foundParticipant.jid || foundParticipant.lid || target;
      const result = await sock.groupParticipantsUpdate(extra.from, [actionJid], 'promote');
      const row = Array.isArray(result) ? result[0] : null;
      if (row?.status && Number(row.status) >= 300) {
        return extra.reply('❌ WhatsApp could not promote that member. Check my admin rights and try again.');
      }
      await sock.sendMessage(extra.from, {
        text: `✅ @${actionJid.split('@')[0].split(':')[0]} is now an admin!`,
        mentions: [actionJid]
      }, {
        quoted: msg
      });
    } catch (error) {
      await extra.reply(`❌ Error: ${error.message}`);
    }
  }
};