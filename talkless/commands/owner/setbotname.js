/**
 * Disabled: bot branding is fixed to TALKLESS-XMD.
 */
const config = require('../../config');
module.exports = {
  name: 'setbotname',
  aliases: ['setname', 'botname'],
  category: 'owner',
  description: 'Disabled — bot name is fixed to TALKLESS-XMD',
  usage: '.setbotname (disabled)',
  ownerOnly: true,
  async execute(_sock, _msg, _args, extra) {
    return extra.reply(`ℹ️ Bot renaming is disabled. The bot name is fixed as *${config.botName}*.`);
  }
};
