/**
 * .username — WhatsApp usernames (the @name a contact can be found by).
 *
 * PouCode's NxBaileys (vendor/nxbaileys) exposes checkUsername, setUsername, deleteUsername, getMyUsername,
 * getUsernameRecommendations, setUsernamePin and findUserByUsername.
 *
 * Usage:
 *   .username                 show this account's username
 *   .username check <name>    is the name free? (shows suggestions when taken)
 *   .username set <name>      claim it
 *   .username delete          give it up
 *   .username pin <1234>      set the PIN that protects it (empty pin clears)
 *   .username find <name>     resolve a username to a number
 *   .username suggest         get suggestions for this account
 */

const normalize = value => String(value || '').trim().replace(/^@/, '').toLowerCase();

module.exports = {
  name: 'username',
  aliases: ['usernames', 'waname'],
  category: 'owner',
  description: 'Manage the WhatsApp username of the paired account (check, set, delete, find)',
  usage: '.username [check|set|delete|pin|find|suggest] [name]',
  ownerOnly: true,
  async execute(sock, msg, args, extra) {
    const has = name => typeof sock[name] === 'function';
    if (!has('getMyUsername')) {
      return extra.reply(
        '❌ This Baileys build has no username API.\n\n'
        + 'Reinstall NxBaileys and restart: `npm run baileys:install`'
      );
    }
    const action = String(args[0] || '').toLowerCase();
    const value = normalize(args[1]);
    try {
      if (!action) {
        const mine = await sock.getMyUsername();
        return extra.reply(mine
          ? `👤 *Your WhatsApp username*\n\n@${mine}\n\nChange it with *.username set <name>*`
          : '👤 *No username set*\n\nClaim one with *.username set <name>*\nCheck availability first: *.username check <name>*');
      }
      if (action === 'check') {
        if (!value) return extra.reply('Usage: .username check <name>');
        const result = await sock.checkUsername(value, true);
        if (result.available) return extra.reply(`✅ *@${value}* is available.\nClaim it with *.username set ${value}*`);
        const suggestions = (result.suggestions || []).slice(0, 8).map(s => `• @${s}`).join('\n');
        const reasons = (result.rejectionReasons || []).slice(0, 5).map(r => `• ${typeof r === 'string' ? r : JSON.stringify(r)}`).join('\n');
        return extra.reply(
          `❌ *@${value}* is not available.\n`
          + (reasons ? `\n*Reasons:*\n${reasons}\n` : '')
          + (suggestions ? `\n*Suggestions:*\n${suggestions}` : '')
        );
      }
      if (action === 'set') {
        if (!value) return extra.reply('Usage: .username set <name>');
        const result = await sock.setUsername(value);
        const ok = !result || result.result === undefined || result.result === 'SUCCESS' || result.success;
        return extra.reply(ok
          ? `✅ Username set to *@${value}*.`
          : `❌ WhatsApp refused *@${value}*: ${JSON.stringify(result)}`);
      }
      if (action === 'delete' || action === 'remove') {
        await sock.deleteUsername();
        return extra.reply('🗑️ Username removed.');
      }
      if (action === 'pin') {
        if (!has('setUsernamePin')) return extra.reply('❌ This build has no username PIN support.');
        const pin = String(args[1] || '').trim();
        if (!/^\d{4,8}$/.test(pin) && pin) return extra.reply('⚠️ The PIN must be 4–8 digits (or empty to clear it).');
        await sock.setUsernamePin(pin || null);
        return extra.reply(pin ? '🔐 Username PIN saved.' : '🔓 Username PIN cleared.');
      }
      if (action === 'find' || action === 'lookup') {
        if (!value) return extra.reply('Usage: .username find <name>');
        const jid = await sock.findUserByUsername(value, args[2] ? String(args[2]) : undefined);
        return extra.reply(jid
          ? `🔎 *@${value}* → ${jid.split('@')[0]}`
          : `❌ No account found for *@${value}*.`);
      }
      if (action === 'suggest' || action === 'suggestions') {
        if (!has('getUsernameRecommendations')) return extra.reply('❌ This build has no suggestions API.');
        const data = await sock.getUsernameRecommendations();
        const list = [].concat(data?.suggestions || data || []).slice(0, 10).map(s => `• @${s}`).join('\n');
        return extra.reply(list ? `💡 *Username suggestions*\n\n${list}` : 'No suggestions right now.');
      }
      return extra.reply('Usage: .username [check|set|delete|pin|find|suggest] [name]');
    } catch (error) {
      console.error('[username] error:', error.message);
      return extra.reply(`❌ Username request failed: ${error.message}`);
    }
  },
};
