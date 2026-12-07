/**
 * Mute Command
 *
 * .mute @user   — silences a specific user (bot deletes their messages automatically)
 * .mute         — (no mention) locks the entire group so only admins can talk
 */

const database = require(require('path').join(global.__CORE__, 'database'));
const { findParticipant } = require(require('path').join(global.__CORE__, 'utils', 'jidHelper'));
module.exports = {
  name: 'mute',
  aliases: ['silence', 'closegroup'],
  category: 'admin',
  description: 'Mute a user (auto-deletes their messages) or lock the whole group',
  usage: '.mute @user  OR  .mute  (locks group)',
  groupOnly: true,
  adminOnly: true,
  botAdminNeeded: true,
  async execute(sock, msg, args, extra) {
    const jid = extra.from;
    try {
      const ctx = msg.message?.extendedTextMessage?.contextInfo;
      const mentioned = ctx?.mentionedJid || [];
      const quoted = ctx?.participant && ctx.stanzaId ? ctx.participant : null;
      const target = mentioned[0] || quoted;

      // ── No target → lock whole group ─────────────────────────────────
      if (!target) {
        await sock.groupSettingUpdate(jid, 'announcement');
        return extra.reply('🔒 *Group Locked*\n\nOnly admins can send messages now.\nUse `.unmute` to reopen.');
      }

      // ── Validate target ───────────────────────────────────────────────
      const fresh = await sock.groupMetadata(jid);
      const member = findParticipant(fresh.participants, target);
      if (!member) return extra.reply('❌ That person is not a member of this group.');
      if (findParticipant([member], [sock.user?.id, sock.user?.lid].filter(Boolean))) {
        return extra.reply('🤖 I cannot mute myself!');
      }
      if (member.admin === 'admin' || member.admin === 'superadmin') {
        return extra.reply('❌ Cannot mute a group admin!');
      }

      // ── Mute the user (store every alias: LID and phone number) ───────
      const aliases = [...new Set([target, member.id, member.lid, member.phoneNumber, member.pn, member.jid].filter(Boolean))];
      for (const alias of aliases) {
        database.muteUser(jid, alias);
        database.clearWarnings(jid, alias); // wipe their warns too
      }

      const num = String(member.id || target).split('@')[0].split(':')[0];
      await sock.sendMessage(jid, {
        text: `🔇 *User Muted*\n\n` + `👤 @${num} has been muted.\n` + `🗑️ Their messages will be automatically deleted.\n` + `⚠️ Their warnings have been cleared.\n\n` + `_Use .unmute @user to restore their access._`,
        mentions: [member.id || target]
      }, {
        quoted: msg
      });
    } catch (err) {
      console.error('[mute] error:', err);
      await extra.reply(`❌ Error: ${err.message}`);
    }
  }
};