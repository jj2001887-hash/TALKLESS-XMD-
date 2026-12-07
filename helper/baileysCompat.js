'use strict';
/**
 * baileysCompat — one socket, every Baileys build.
 *
 * The bot runs on PouCode's NxBaileys (github.com/NazCodexID/NxBaileys, vendored
 * in vendor/nxbaileys as "@poucode/baileys"), a LID-aware Baileys 7 build. The
 * helpers below add the extras this command pack uses on top of it:
 *
 *   sock.sendGroupStatus(jid, content)        group-only status posts (groupStatusMessageV2)
 *   sock.sendArticleCard(jid, card)           external-ad reply cards
 *   sendMessage(jid, { markdownTable })       native WhatsApp rich tables
 *   enhanced sticker fields                   isAiSticker / isAvatar / isLottie / accessibilityLabel
 *   a mediatype fix for wrapped message types (media inside groupStatusMessageV2)
 *
 * NxBaileys is LID-aware, which is what makes auto-like status work: the status
 * author can be addressed as a phone number or as a LID, and reactions are
 * relayed with an explicit statusJidList (helper/statusLike.js).
 *
 * If a socket lacks one of these methods, this module adds
 * an equivalent for every fork-only method using public socket APIs only, so
 * .groupstatus, .table and .article keep working after an upgrade or downgrade.
 *
 * Nothing here needs a live connection; every function takes a socket.
 */

const crypto = require('crypto');

/** Load Baileys lazily so tests can stub it and so a bad install fails once, not on every call. */
function baileys() {
  const lib = require('@whiskeysockets/baileys');
  return lib.default && typeof lib.default === 'function' ? lib : { ...lib, default: lib.makeWASocket || lib.default };
}

function waLib() {
  return require('@whiskeysockets/baileys');
}

/** The mediatype stanza attribute WhatsApp needs for media messages ('' for text). */
function mediaTypeOf(message) {
  if (!message || typeof message !== 'object') return '';
  const inner = message.groupStatusMessageV2?.message
    || message.groupStatusMessage?.message
    || message.ephemeralMessage?.message
    || message.viewOnceMessage?.message
    || message.viewOnceMessageV2?.message
    || message.documentWithCaptionMessage?.message
    || message;
  if (inner.imageMessage) return 'image';
  if (inner.videoMessage) return inner.videoMessage.gifPlayback ? 'gif' : 'video';
  if (inner.audioMessage) return inner.audioMessage.ptt ? 'ptt' : 'audio';
  if (inner.stickerMessage) return 'sticker';
  if (inner.documentMessage) return 'document';
  return '';
}

/**
 * Build the groupStatusMessageV2 payload the same way the fork does.
 * Exported so tests can check the wrapper without a socket.
 */
function buildGroupStatusMessage(jid, inner, { messageSecret } = {}) {
  const secret = messageSecret || crypto.randomBytes(32);
  return {
    message: {
      messageContextInfo: { messageSecret: secret },
      groupStatusMessageV2: {
        message: {
          ...(inner?.message || inner || {}),
          messageContextInfo: { messageSecret: secret },
        },
      },
    },
    messageSecret: secret,
  };
}

/**
 * Post a status that is visible only inside one group (groupStatusMessageV2).
 * Uses sock.sendGroupStatus from the fork when present; otherwise relays the
 * same payload itself, including the mediatype attribute the stock library
 * omits for wrapped media (that omission is why media group statuses used to
 * arrive blank).
 */
async function sendGroupStatus(sock, jid, content, options = {}) {
  if (!sock) throw new Error('sendGroupStatus needs a socket');
  if (typeof jid !== 'string' || !jid.endsWith('@g.us')) {
    throw new Error('Group status needs a group JID (…@g.us)');
  }
  if (typeof sock.sendGroupStatus === 'function' && !options.force) {
    return sock.sendGroupStatus(jid, content);
  }
  const lib = waLib();
  if (typeof sock.relayMessage !== 'function' || typeof sock.waUploadToServer !== 'function') {
    throw new Error('This Baileys build cannot relay group status messages');
  }
  const { backgroundColor, font } = content || {};
  const generated = await lib.generateWAMessageContent(content, {
    upload: sock.waUploadToServer,
    jid,
    ...(backgroundColor ? { backgroundColor } : {}),
    ...(font ? { font } : {}),
  });
  const inner = generated?.message || generated;
  const { message, messageSecret } = buildGroupStatusMessage(jid, inner);
  const wrapped = lib.generateWAMessageFromContent(jid, message, {
    userJid: sock.user?.id,
    timestamp: new Date(),
    messageId: options.messageId,
  });
  const mediaType = mediaTypeOf(wrapped.message);
  await sock.relayMessage(jid, wrapped.message, {
    messageId: wrapped.key.id,
    ...(mediaType ? { additionalAttributes: { mediatype: mediaType } } : {}),
  });
  return { ...wrapped, messageSecret };
}

/**
 * Send a WhatsApp external-ad "article card" (link card).
 * Falls back to a plain text message with a link preview when the build has
 * no sendArticleCard (the card is only metadata on top of a text message).
 */
async function sendArticleCard(sock, jid, card = {}, options = {}) {
  if (!sock) throw new Error('sendArticleCard needs a socket');
  const url = String(card.url || card.sourceUrl || '').trim();
  if (!url) throw new Error('An article card needs a URL');
  if (typeof sock.sendArticleCard === 'function' && !options.force) {
    return sock.sendArticleCard(jid, { ...card, url });
  }
  const lib = waLib();
  const externalAdReply = {
    title: card.title || url,
    body: card.body || '',
    mediaType: card.mediaType ?? lib.proto?.ContextInfo?.ExternalAdReplyInfo?.MediaType?.IMAGE ?? 1,
    thumbnailUrl: card.thumbnailUrl || undefined,
    sourceUrl: url,
    sourceType: card.sourceType || undefined,
    renderLargerThumbnail: !!card.renderLargerThumbnail,
    showAdAttribution: !!card.showAdAttribution,
  };
  return sock.sendMessage(jid, {
    text: card.text || `${card.title || ''}\n${url}`.trim(),
    contextInfo: { externalAdReply },
  }, options);
}

// ── Markdown tables ──────────────────────────────────────────────────────────

/**
 * Parse the first pipe table in a markdown string.
 * Returns { headers: string[], rows: string[][], columns: number } or null.
 * Escaped pipes (\|) inside cells are kept as "|".
 */
function parseMarkdownTable(markdown) {
  if (typeof markdown !== 'string' || !markdown.includes('|')) return null;
  const lines = markdown.split(/\r?\n/);
  const splitRow = line => line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map(cell => cell.trim().replace(/\\\|/g, '|'));
  const isSeparator = line => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);

  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i].includes('|') || !isSeparator(lines[i + 1])) continue;
    const headers = splitRow(lines[i]);
    if (headers.length < 2) continue;
    const rows = [];
    for (let j = i + 2; j < lines.length && lines[j].includes('|') && lines[j].trim(); j++) {
      const row = splitRow(lines[j]);
      while (row.length < headers.length) row.push('');
      rows.push(row.slice(0, headers.length));
    }
    return { headers, rows, columns: headers.length };
  }
  return null;
}

/** Plain-text rendering used when the installed build has no native table support. */
function markdownTableToText(markdown, { title } = {}) {
  const table = parseMarkdownTable(markdown);
  if (!table) return markdown;
  const widths = table.headers.map((h, i) =>
    Math.max(h.length, ...table.rows.map(r => (r[i] || '').length)));
  const line = row => row.map((c, i) => c.padEnd(widths[i])).join(' │ ').trimEnd();
  const out = [
    ...(title ? [`*${title}*`, ''] : []),
    '```',
    line(table.headers),
    widths.map(w => '─'.repeat(w)).join('─┼─'),
    ...table.rows.map(line),
    '```',
  ];
  return out.join('\n');
}

/**
 * Send markdown tables as WhatsApp's native rich table when the build supports
 * it (fork: `{ markdownTable, tableTitle }`), otherwise as a monospace table.
 * Returns { native: boolean, response }.
 */
async function sendMarkdownTable(sock, jid, markdown, options = {}) {
  if (!sock) throw new Error('sendMarkdownTable needs a socket');
  const text = String(markdown ?? '');
  if (!text.trim()) throw new Error('Nothing to render');
  const table = parseMarkdownTable(text);
  if (!table) throw new Error('No markdown table found. Use | pipe | rows | with a --- separator row.');
  if (sock.__nativeMarkdownTable && !options.force) {
    const response = await sock.sendMessage(jid, {
      markdownTable: text,
      ...(options.title ? { tableTitle: options.title } : {}),
    }, options.sendOptions || {});
    return { native: true, response };
  }
  const response = await sock.sendMessage(jid, {
    text: markdownTableToText(text, { title: options.title }),
  }, options.sendOptions || {});
  return { native: false, response };
}

// ── Feature detection ────────────────────────────────────────────────────────

/** What this installed Baileys build can do. */
function detectFeatures(sock) {
  let version = 'unknown';
  let name = 'unknown';
  try {
    const pkg = require('@whiskeysockets/baileys/package.json');
    version = pkg.version;
    name = pkg.name;
  } catch (_) { /* keep unknown */ }
  const lib = (() => { try { return waLib(); } catch (_) { return {}; } })();
  return {
    name,
    version,
    major: Number(String(version).split('.')[0]) || 0,
    fork: name === '@poucode/baileys',
    lidMapping: typeof sock?.signalRepository?.lidMapping === 'object' && sock.signalRepository.lidMapping !== null,
    statusJidList: true, // every build since 6.7 supports statusJidList
    groupStatus: typeof sock?.sendGroupStatus === 'function',
    articleCard: typeof sock?.sendArticleCard === 'function',
    markdownTable: !!sock?.__nativeMarkdownTable,
    callLink: typeof sock?.createCallLink === 'function',
    placeholderResend: typeof sock?.requestPlaceholderResend === 'function',
    communities: typeof sock?.communityCreate === 'function',
    newsletter: typeof sock?.newsletterCreate === 'function',
    mediaRetry: typeof sock?.updateMediaMessage === 'function',
    exports: ['parseMarkdownTables', 'markdownToAIRichResponse'].filter(k => typeof lib[k] === 'function'),
  };
}

/**
 * Attach every fork-only method the installed build is missing.
 * Safe to call more than once on the same socket.
 */
function installBaileysCompat(sock) {
  if (!sock) return sock;
  if (typeof sock.sendGroupStatus !== 'function') {
    sock.sendGroupStatus = (jid, content) => sendGroupStatus(sock, jid, content, { force: true });
  }
  if (typeof sock.sendArticleCard !== 'function') {
    sock.sendArticleCard = (jid, card, options) => sendArticleCard(sock, jid, card, { ...options, force: true });
  }
  if (typeof sock.sendMarkdownTable !== 'function') {
    sock.sendMarkdownTable = (jid, markdown, options) => sendMarkdownTable(sock, jid, markdown, options);
  }
  // Native rich tables exist when the library understands `markdownTable`.
  sock.__nativeMarkdownTable = (() => {
    try {
      const lib = waLib();
      if (typeof lib.parseMarkdownTables === 'function' || typeof lib.markdownToAIRichResponse === 'function') return true;
      const source = String(lib.generateWAMessageContent || '');
      return /markdownTable/.test(source);
    } catch (_) { return false; }
  })();
  sock.baileysFeatures = () => detectFeatures(sock);
  return sock;
}

module.exports = {
  installBaileysCompat,
  detectFeatures,
  sendGroupStatus,
  sendArticleCard,
  sendMarkdownTable,
  buildGroupStatusMessage,
  mediaTypeOf,
  parseMarkdownTable,
  markdownTableToText,
};
