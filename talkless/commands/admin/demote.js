/**
 * Demote Command - Remove admin privileges
 */

const {
  findParticipant
} = require(require('path').join(global.__CORE__, 'utils', 'jidHelper'));
module.exports = {
  name: 'demote',
  aliases: ['removeadmin'],
  category: 'admin',
  description: 'Remove admin privileges from member',
  usage: '.demote @user',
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
        return extra.reply('❌ Please mention or reply to the user to demote!\n\nExample: .demote @user');
      }

      // Fetch FRESH group metadata to avoid stale cache
      const freshMetadata = await sock.groupMetadata(extra.from);

      // LID-aware matching with fresh metadata
      const foundParticipant = findParticipant(freshMetadata.participants, target);
      if (!foundParticipant) {
        return extra.reply('❌ User not found in group!');
      }

      const botIds = [sock.user?.id, sock.user?.lid].filter(Boolean);
      if (findParticipant([foundParticipant], botIds)) {
        return extra.reply('🤖 I cannot demote myself!');
      }
      if (foundParticipant.admin === 'superadmin') {
        return extra.reply("❌ I can't demote the group creator.");
      }
      if (foundParticipant.admin !== 'admin') {
        return extra.reply('❌ This user is not an admin!');
      }

      const targetJid = foundParticipant.id || target;
      const result = await sock.groupParticipantsUpdate(extra.from, [targetJid], 'demote');
      const row = Array.isArray(result) ? result[0] : null;
      if (row?.status && Number(row.status) >= 300) {
        return extra.reply('❌ WhatsApp refused the demotion. Check that I am still an admin and try again.');
      }
      const label = String(foundParticipant.phoneNumber || foundParticipant.pn || targetJid).split('@')[0].split(':')[0];
      await sock.sendMessage(extra.from, {
        text: `✅ @${label} is no longer an admin!`,
        mentions: [targetJid]
      }, {
        quoted: msg
      });
    } catch (error) {
      await extra.reply(`❌ Error: ${error.message}`);
    }
  }
};
