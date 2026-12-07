/**
 * .table — send a Markdown pipe table as a real WhatsApp table.
 *
 * NxBaileys can render `{ markdownTable }` with WhatsApp's native rich table
 * when available; otherwise the same input is sent as an aligned monospace
 * table, so the command never fails.
 *
 * Usage:
 *   .table Plans
 *   | Plan | Storage | Price |
 *   | --- | ---: | ---: |
 *   | Basic | 10 GB | $5 |
 *   | Pro | 100 GB | $15 |
 *
 *   .table            (reply to a message that contains a pipe table)
 */

const { sendMarkdownTable, parseMarkdownTable } = require('../../../helper/baileysCompat');

/** Split the input into an optional title (lines before the table) and the table itself. */
function splitTitleAndTable(text) {
  const lines = String(text || '').split(/\r?\n/);
  const firstPipe = lines.findIndex(line => line.includes('|'));
  if (firstPipe === -1) return { title: '', table: '' };
  const title = lines.slice(0, firstPipe).join(' ').replace(/^[*_#\s]+|[*_\s]+$/g, '').trim();
  return { title, table: lines.slice(firstPipe).join('\n').trim() };
}

function quotedText(msg) {
  const content = msg?.message || {};
  const ctx = content.extendedTextMessage?.contextInfo
    || content.imageMessage?.contextInfo
    || content.videoMessage?.contextInfo
    || content.documentMessage?.contextInfo;
  const quoted = ctx?.quotedMessage;
  if (!quoted) return '';
  return quoted.conversation
    || quoted.extendedTextMessage?.text
    || quoted.imageMessage?.caption
    || quoted.videoMessage?.caption
    || '';
}

module.exports = {
  name: 'table',
  aliases: ['mdtable', 'richtable', 'rtable'],
  category: 'tools',
  description: 'Render a markdown pipe table as a native WhatsApp table (falls back to a monospace table)',
  usage: '.table [title] | column | column | … (or reply to a table with .table)',
  async execute(sock, msg, args, extra) {
    try {
      const typed = (args || []).join(' ').trim();
      const quoted = quotedText(msg);
      // A typed line without pipes is treated as the table title for a quoted table.
      const input = typed.includes('|')
        ? typed
        : (quoted ? `${typed}\n${quoted}`.trim() : typed);
      const { title, table } = splitTitleAndTable(input);
      if (!table || !parseMarkdownTable(table)) {
        return extra.reply(
          '📊 *Table*\n\n'
          + 'Send a markdown pipe table:\n'
          + '```\n.table Plans\n| Plan | Storage | Price |\n| --- | --- | --- |\n| Basic | 10 GB | $5 |\n| Pro | 100 GB | $15 |\n```\n'
          + 'You can also reply to any message that contains a table with *.table*.'
        );
      }
      const { native } = await sendMarkdownTable(sock, extra.from, table, {
        title,
        sendOptions: { quoted: msg },
      });
      if (!native) {
        // Monospace fallback already contains the whole table; nothing else to add.
        return undefined;
      }
      return undefined;
    } catch (error) {
      console.error('[table] error:', error.message);
      return extra.reply(`❌ Could not render the table: ${error.message}`);
    }
  },
};

module.exports.splitTitleAndTable = splitTitleAndTable;
