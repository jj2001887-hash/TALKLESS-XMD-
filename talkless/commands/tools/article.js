/**
 * .article — send a WhatsApp "article card" (external-ad reply card).
 *
 * The compatibility layer (helper/baileysCompat) builds the card with a plain
 * text message + contextInfo.externalAdReply on NxBaileys.
 *
 * Usage:
 *   .article https://example.com | Title | Short description
 *   .article (reply to a message that contains a link) [Title]
 *   .article https://example.com | Title | Body | thumb=https://…/image.jpg | large | ad
 */

const { sendArticleCard } = require('../../../helper/baileysCompat');

const URL_RE = /https?:\/\/[^\s<>"')]+/i;

/** Parse ".article url | title | body | key=value …" into a card object. */
function parseCardArgs(args) {
  const input = (args || []).join(' ').trim();
  if (!input) return null;
  const urlMatch = input.match(URL_RE);
  if (!urlMatch) return null;
  const url = urlMatch[0];
  const rest = input.replace(url, ' ');
  const parts = rest.split('|').map(p => p.trim()).filter(Boolean);
  const card = { url, title: '', body: '' };
  const extras = [];
  for (const part of parts) {
    const kv = part.match(/^([a-z]+)\s*=\s*(.+)$/i);
    if (kv) extras.push([kv[1].toLowerCase(), kv[2].trim()]);
    else if (!card.title) card.title = part;
    else if (!card.body) card.body = part;
  }
  for (const [key, value] of extras) {
    if (key === 'thumb' || key === 'thumbnail') card.thumbnailUrl = value;
  }
  if (/\blarge\b/i.test(rest)) card.renderLargerThumbnail = true;
  if (/\bad\b/i.test(rest)) card.showAdAttribution = true;
  if (!card.title) {
    try { card.title = new URL(url).hostname.replace(/^www\./, ''); } catch (_) { card.title = url; }
  }
  return card;
}

function quotedText(msg) {
  const content = msg?.message || {};
  const ctx = content.extendedTextMessage?.contextInfo || content.imageMessage?.contextInfo;
  const quoted = ctx?.quotedMessage;
  if (!quoted) return '';
  return quoted.conversation || quoted.extendedTextMessage?.text || '';
}

module.exports = {
  name: 'article',
  aliases: ['card', 'linkcard', 'articlecard'],
  category: 'tools',
  description: 'Send a link/article card (title, description and thumbnail from a URL)',
  usage: '.article <url> | <title> | <description>   (or reply to a message with a link)',
  async execute(sock, msg, args, extra) {
    try {
      let card = parseCardArgs(args);
      if (!card) {
        const replyText = quotedText(msg);
        if (replyText && URL_RE.test(replyText)) {
          card = parseCardArgs([replyText]);
        }
      }
      if (!card) {
        return extra.reply(
          '🗞️ *Article card*\n\n'
          + '.article https://example.com | How to use status | A short description\n\n'
          + 'Optional: `thumb=https://…/image.jpg`, `large` (big thumbnail), `ad` (ad attribution).\n'
          + 'You can also reply to a message that contains a link.'
        );
      }
      await sendArticleCard(sock, extra.from, {
        text: card.body ? `${card.title}\n${card.body}` : card.title,
        title: card.title,
        body: card.body,
        url: card.url,
        thumbnailUrl: card.thumbnailUrl,
        renderLargerThumbnail: card.renderLargerThumbnail,
        showAdAttribution: card.showAdAttribution,
      }, { quoted: msg });
    } catch (error) {
      console.error('[article] error:', error.message);
      await extra.reply(`❌ Could not send the card: ${error.message}`);
    }
  },
};

module.exports.parseCardArgs = parseCardArgs;
