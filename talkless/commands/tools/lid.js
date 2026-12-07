/**
 * .lid — LID (WhatsApp's privacy address) ⇄ phone number lookup.
 *
 * WhatsApp 7 / LID era: a contact can be addressed as 254712345678@s.whatsapp.net
 * (phone number) or as 123456789012345@lid (the hidden LID). Status authors in
 * LID groups are delivered as LIDs; auto-like status (helper/statusLike.js) needs
 * both forms to react reliably. This command shows the mapping the bot has.
 *
 * Usage:
 *   .lid                     show this account's own phone number and LID
 *   .lid 254712345678        phone number -> LID
 *   .lid 1234567890123@lid   LID -> phone number
 *   .lid (reply to a message) show the sender's aliases
 */

const digits = value => String(value || '').replace(/\D/g, '');

function ownIdentities(sock) {
  const pn = sock?.user?.id ? `${String(sock.user.id).split(':')[0].split('@')[0]}@s.whatsapp.net` : null;
  const lid = sock?.user?.lid ? `${String(sock.user.lid).split(':')[0].split('@')[0]}@lid` : null;
  return { pn, lid };
}

async function lookup(sock, target) {
  const mapping = sock?.signalRepository?.lidMapping;
  const isLid = target.endsWith('@lid');
  const out = { input: target, pn: null, lid: null };
  try {
    if (isLid) {
      out.lid = target;
      out.pn = typeof sock.getPNForLID === 'function'
        ? await sock.getPNForLID(target)
        : await mapping?.getPNForLID?.(target);
    } else {
      out.pn = target;
      out.lid = typeof sock.getLIDForPN === 'function'
        ? await sock.getLIDForPN(target)
        : await mapping?.getLIDForPN?.(target);
    }
  } catch (_) { /* leave null */ }
  return out;
}

const fmt = jid => (jid ? jid.split('@')[0] : '—');

module.exports = {
  name: 'lid',
  aliases: ['lidinfo', 'pn', 'lidmap'],
  category: 'tools',
  description: 'Look up the phone-number and LID address of a contact (LID mapping)',
  usage: '.lid [phone number | LID]   (or reply to a message)',
  async execute(sock, msg, args, extra) {
    const input = (args || []).join(' ').trim();
    try {
      if (!input) {
        const ctx = msg.message?.extendedTextMessage?.contextInfo;
        const sender = ctx?.participant || msg.key.participant;
        if (sender) {
          const target = String(sender).includes('@') ? String(sender).split(':')[0] + (String(sender).endsWith('@lid') ? '@lid' : '@s.whatsapp.net') : `${digits(sender)}@s.whatsapp.net`;
          const found = await lookup(sock, target);
          return extra.reply(`🔎 *${fmt(found.pn)}*\n\n📱 Phone: ${fmt(found.pn)}\n🆔 LID: ${fmt(found.lid)}`);
        }
        const own = ownIdentities(sock);
        return extra.reply(`🪪 *This account*\n\n📱 Phone: ${fmt(own.pn)}\n🆔 LID: ${fmt(own.lid)}`);
      }
      const raw = input.replace(/\s+/g, '');
      const target = raw.endsWith('@lid')
        ? raw
        : `${digits(raw.split('@')[0])}@s.whatsapp.net`;
      if (!/^[\d@a-z.]+$/i.test(target) || digits(target).length < 6) {
        return extra.reply('Usage: .lid 254712345678  |  .lid 1234567890123@lid');
      }
      const found = await lookup(sock, target);
      return extra.reply(`🔎 *${fmt(found.pn || found.lid)}*\n\n📱 Phone: ${fmt(found.pn)}\n🆔 LID: ${fmt(found.lid)}`
        + (found.pn && found.lid ? '' : '\n\n_No mapping stored yet: WhatsApp only keeps it after a message with this contact._'));
    } catch (error) {
      console.error('[lid] error:', error.message);
      return extra.reply(`❌ Lookup failed: ${error.message}`);
    }
  },
};

module.exports.lookup = lookup;
module.exports.ownIdentities = ownIdentities;
