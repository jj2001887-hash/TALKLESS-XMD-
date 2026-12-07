/**
 * Demote All Command
 * Demotes all admins in the group except the bot and the group creator.
 * The bot always keeps its admin status.
 */

const {
  findParticipant
} = require(require('path').join(global.__CORE__, 'utils', 'jidHelper'));

const CHUNK_SIZE = 10;

module.exports = {
  name: 'demoteall',
  aliases: ['removeadmins', 'demoteadmins'],
  category: 'admin',
  description: 'Demote all admins in the group (bot and creator are protected)',
  usage: '.demoteall',
  groupOnly: true,
  adminOnly: true,
  botAdminNeeded: true,
  async execute(sock, msg, args, extra) {
    const chatId = extra.from;
    try {
      const metadata = await sock.groupMetadata(chatId);
      const participants = metadata.participants || [];

      const bareNum = (jid = '') => String(jid).split('@')[0].split(':')[0];
      const botIds = [sock.user?.id, sock.user?.lid].filter(Boolean);
      const creatorJid = metadata.owner || metadata.creator || '';
      const creatorNum = bareNum(creatorJid);
      const isProtected = p => {
        if (findParticipant([p], botIds)) return true; // never demote the bot
        if (p.admin === 'superadmin') return true; // group creator
        if (creatorNum && [p.id, p.lid, p.phoneNumber, p.pn].some(v => v && bareNum(v) === creatorNum)) return true;
        return false;
      };

      // Only regular admins that are not protected
      const targets = participants.filter(p => p && p.admin === 'admin' && !isProtected(p));
      if (targets.length === 0) {
        return extra.reply('ℹ️ No admins to demote — bot and group creator are protected.');
      }

      const demoted = [];
      const failed = [];
      for (let i = 0; i < targets.length; i += CHUNK_SIZE) {
        const chunk = targets.slice(i, i + CHUNK_SIZE);
        const jids = chunk.map(p => p.id || p.jid || p.lid).filter(Boolean);
        try {
          const result = await sock.groupParticipantsUpdate(chatId, jids, 'demote');
          const rows = Array.isArray(result) ? result : [];
          jids.forEach((jid, idx) => {
            const status = Number(rows[idx]?.status ?? 200);
            (status >= 300 ? failed : demoted).push(jid);
          });
        } catch (err) {
          failed.push(...jids);
          break; // stop after a failed batch instead of hammering WhatsApp
        }
        if (i + CHUNK_SIZE < targets.length) await new Promise(r => setTimeout(r, 1200));
      }

      const label = jid => {
        const p = targets.find(t => (t.id || t.jid || t.lid) === jid);
        return bareNum(p?.phoneNumber || p?.pn || jid);
      };
      let text = `✅ *Demote All Complete*\n\n👤 *Demoted (${demoted.length}):*\n` +
        (demoted.length ? demoted.map(j => `• @${label(j)}`).join('\n') : '• none');
      if (failed.length) text += `\n\n⚠️ *Could not demote (${failed.length}):*\n` + failed.map(j => `• @${label(j)}`).join('\n');
      await sock.sendMessage(chatId, {
        text,
        mentions: [...demoted, ...failed]
      }, {
        quoted: msg
      });
    } catch (error) {
      console.error('[demoteall] Error:', error);
      await extra.reply(`❌ Error: ${error.message}`);
    }
  }
};
