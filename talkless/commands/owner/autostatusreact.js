const {
  loadSettings,
  saveSettings
} = require('../../database');
const { DEFAULT_STATUS_EMOJIS } = require('../../utils/statusEmojis');
module.exports = {
  name: 'autostatusreact',
  aliases: ['statusreact', 'asr', 'autolikestatus', 'likestatus', 'autostatuslike', 'autoreactstatus', 'autoreact', 'autolike'],
  category: 'owner',
  description: 'Auto-like WhatsApp statuses with rotating emoji reactions',
  usage: '.autostatusreact <on/off/get> (alias: .autolikestatus)',
  ownerOnly: true,
  async execute(sock, msg, args, extra) {
    try {
      const settings = loadSettings();
      const opt = (args[0] || '').toLowerCase();
      if (opt === 'on') {
        settings.react = true;
        settings.defaultsV2 = true;
        settings.randomEmoji = true;
        settings.configured = true;
        settings.emojiModeConfigured = true;
        if (!Array.isArray(settings.emojiPool) || settings.emojiPool.length < 2) {
          settings.emojiPool = DEFAULT_STATUS_EMOJIS.slice();
        }
        saveSettings(settings);
        const emojiInfo = `🎲 Random emoji from your pool: ${settings.emojiPool.join(' ')}\nChange it with .autostatusemoji 🥰 💖 ✅ 🥺`;
        return extra.reply(`💙 *Auto-like status ON*\n${emojiInfo}`);
      }
      if (opt === 'off') {
        settings.react = false;
        settings.configured = true;
        settings.defaultsV2 = true;
        saveSettings(settings);
        return extra.reply('❌ *Auto-like status OFF*');
      }
      if (opt === 'get') {
        return extra.reply(`${settings.react ? '💙' : '❌'} Auto-like: *${settings.react ? 'ON' : 'OFF'}*`);
      }
      return extra.reply('⚠️ Use .autostatusreact <on/off/get>');
    } catch (error) {
      await extra.reply(`❌ Error: ${error.message}`);
    }
  }
};
