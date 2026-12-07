/**
 * .baileys — which WhatsApp library the bot is running and what it can do.
 *
 * The bot runs on PouCode's NxBaileys (github.com/NazCodexID/NxBaileys,
 * vendored in vendor/nxbaileys): LID-aware Baileys 7 with extra layers. This command shows the installed build and
 * every feature the current socket really supports, so a missing capability is
 * visible immediately instead of failing silently inside a command.
 */

const { detectFeatures } = require('../../../helper/baileysCompat');

const yesNo = value => (value ? '✅' : '❌');

module.exports = {
  name: 'baileys',
  aliases: ['libinfo', 'baileysinfo', 'nxbaileys', 'walib'],
  category: 'owner',
  description: 'Show the installed Baileys build and the features it supports',
  usage: '.baileys',
  ownerOnly: true,
  async execute(sock, msg, args, extra) {
    const f = detectFeatures(sock);
    const lines = [
      `*${f.name} ${f.version}*`,
      f.fork ? "PouCode's NxBaileys" : 'NOT NxBaileys (run npm run baileys:install)',
      '',
      `${yesNo(f.fork)} LID mapping (status authors as @lid)`,
      `${yesNo(true)} status reactions (statusJidList)`,
      `${yesNo(f.groupStatus)} group status posts`,
      `${yesNo(f.markdownTable)} native WhatsApp tables`,
      `${yesNo(f.articleCard)} article cards`,
      `${yesNo(f.callLink)} call links`,
      `${yesNo(f.communities)} communities`,
      `${yesNo(f.newsletter)} newsletters / channels`,
      `${yesNo(f.placeholderResend)} placeholder resend`,
      `${yesNo(f.mediaRetry)} media re-upload`,
    ];
    if (!f.fork || !f.markdownTable) {
      lines.push('', '_Compatibility layer active: group status, tables and cards still work._');
    }
    lines.push('', 'Update with `npm run baileys:install` (npm fork) or `npm run baileys:github` (GitHub fork).');
    return extra.reply(lines.join('\n'));
  },
};
