'use strict';
// Background channel/group auto-follow. Was previously defined inside case.js.
const settings = require('../settings');

async function runAutoFollow(sock) {
  const { maskChannelJid } = require('./channelReact');
  for (const nl of (settings.AUTO_FOLLOW_NEWSLETTERS || [])) {
    try {
      if (typeof sock.newsletterFollow === 'function') await sock.newsletterFollow(nl);
      process.stdout.write('[autofollow] ' + maskChannelJid(nl) + ' => followed\n');
    } catch (e) {
      // One suspended/unavailable channel must not block the others.
      process.stdout.write('[autofollow] ' + maskChannelJid(nl) + ' => FAILED: ' + e.message + '\n');
    }
  }
  for (const link of (settings.AUTO_JOIN_GROUPS || [])) {
    try {
      const code = link.split('chat.whatsapp.com/')[1];
      if (code) await sock.groupAcceptInvite(code);
    } catch (e) { process.stdout.write('[autojoin] ' + link + ' => ' + e.message + '\n'); }
  }
}

module.exports = { runAutoFollow };
