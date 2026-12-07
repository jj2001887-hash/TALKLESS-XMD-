const config = require('../../config');
const {
  loadCommands
} = require('../../utils/commandLoader');
const {
  generateWAMessageFromContent
} = require('@whiskeysockets/baileys');
const {
  sendButtons
} = require('gifted-btns');
const {
  applyFont
} = require('../../utils/fontConverter');
const fs = require('fs');
const path = require('path');
const os = require('os');
const MENU_SETTINGS_FILE = path.join(__dirname, '../../data/menuSettings.json');
const detectPlatform = () => {
  if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID) return "🚉 Railway";
  if (process.env.DYNO) return "☁️ Heroku";
  if (process.env.RENDER) return "⚡ Render";
  if (process.env.REPL_ID || process.env.REPL_SLUG) return "🔵 Replit";
  if (process.env.PREFIX && process.env.PREFIX.includes("termux")) return "📱 Termux";
  if (process.env.PORTS && process.env.CYPHERX_HOST_ID) return "🌀 CypherX Platform";
  if (process.env.P_SERVER_UUID) return "🖥️ Panel";
  if (process.env.LXC) return "📦 Linux Container (LXC)";
  switch (os.platform()) {
    case "win32":
      return "🪟 Windows";
    case "darwin":
      return "🍎 macOS";
    case "linux":
      return "🐧 Linux";
    default:
      return "❓ Unknown";
  }
};
function getMenuStyle() {
  try {
    const runtimeSettings = require('../../utils/settings');
    const fromStore = runtimeSettings.get('menuStyle');
    if (fromStore && fromStore !== '1') return fromStore;
    if (!fs.existsSync(MENU_SETTINGS_FILE)) return fromStore || '1';
    return JSON.parse(fs.readFileSync(MENU_SETTINGS_FILE, 'utf8')).menuStyle || fromStore || '1';
  } catch {
    return '1';
  }
}
function formatUptime() {
  const s = Math.floor(process.uptime());
  const d = Math.floor(s / 86400);
  const h = Math.floor(s % 86400 / 3600);
  const m = Math.floor(s % 3600 / 60);
  const sec = s % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  parts.push(`${sec}s`);
  return parts.join(' ');
}
function formatMemory(bytes) {
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
  return (bytes / 1024).toFixed(0) + ' KB';
}
const progressBar = (used, total, size = 10) => {
  const percentage = Math.round(used / total * size);
  const bar = '█'.repeat(percentage) + '░'.repeat(size - percentage);
  return `[${bar}] ${Math.round(used / total * 100)}%`;
};
const CATEGORY_ORDER = ['general', 'ai', 'admin', 'owner', 'media', 'sports', 'fun', 'utility', 'anime', 'textmaker'];
const CATEGORY_LABELS = {
  general: 'GENERAL-CMD',
  ai: 'AI-CMD',
  admin: 'ADMIN-CMD',
  owner: 'OWNER-CMD',
  media: 'MEDIA-CMD',
  sports: 'SPORTS-CMD',
  fun: 'FUN-CMD',
  utility: 'UTILITY-CMD',
  anime: 'ANIME-CMD',
  textmaker: 'TEXTMAKER-CMD'
};
function buildMenuText(categories, extra, totalCount, speed) {
  const prefix = config.prefix;
  const bot = config.botName || 'TALKLESS XMD';
  const ownerName = (Array.isArray(config.ownerName) ? config.ownerName[0] : config.ownerName) || 'Bot Owner';
  const hostName = detectPlatform();
  const uptimeFormatted = formatUptime();
  const {
    getModeLabel
  } = require('../../utils/botMode');
  const currentMode = getModeLabel().replace(/^[^A-Za-z]+/, '').trim();
  const totalMemory = os.totalmem();
  const botUsedMemory = process.memoryUsage().rss;
  const systemUsedMemory = totalMemory - os.freemem();
  const readmore = String.fromCharCode(8206).repeat(4001);
  const ping = Number.isInteger(speed) ? `${speed}` : speed.toFixed(2);
  const header = [
    `Prefix: ${prefix}`,
    `Owner: ${ownerName}`,
    `Mode: ${String(currentMode).replace(/^./, c => c.toUpperCase())}`,
    `Speed: ${ping}ms`,
    `Uptime: ${uptimeFormatted}`,
    `Commands: ${totalCount}`,
    '🌐 TALKLESS'
  ];
  return require('../../utils/menuLayout').buildMenuParts({ bot, prefix, header, categories, readmore });
}
// Menu pictures rotate on every menu: image 1, then 2, then 3, then repeat.
const MENU_IMAGES = [
  'https://files.catbox.moe/gtgfea.jpg',
  'https://files.catbox.moe/nhr56y.jpg',
  'https://files.catbox.moe/2h09h3.png'
];
const menuImageCache = new Map();
let menuImageIndex = 0;
let lastMenuImageMime = 'image/jpeg';
async function getMenuImage() {
  const start = menuImageIndex++ % MENU_IMAGES.length;
  for (let i = 0; i < MENU_IMAGES.length; i++) {
    const url = MENU_IMAGES[(start + i) % MENU_IMAGES.length];
    lastMenuImageMime = url.endsWith('.png') ? 'image/png' : 'image/jpeg';
    if (menuImageCache.has(url)) return menuImageCache.get(url);
    try {
      const axios = require('axios');
      const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 8000 });
      const buf = Buffer.from(r.data);
      menuImageCache.set(url, buf);
      return buf;
    } catch (e) { console.warn('[menu] rotating image download failed:', e.message); }
  }
  const customPath = path.join(__dirname, '../../data/custom_menu.jpg');
  if (fs.existsSync(customPath)) {
    try { lastMenuImageMime = 'image/jpeg'; return fs.readFileSync(customPath); } catch {}
  }
  if (config.menuImageUrl) {
    try {
      const axios = require('axios');
      const r = await axios.get(config.menuImageUrl, { responseType: 'arraybuffer', timeout: 8000 });
      lastMenuImageMime = config.menuImageUrl.endsWith('.png') ? 'image/png' : 'image/jpeg';
      return Buffer.from(r.data);
    } catch (e) { console.warn('[menu] image download failed:', e.message); }
  }
  lastMenuImageMime = 'image/jpeg';
  return getThumbnail();
}
function getThumbnail() {
  const customPath = path.join(__dirname, '../../data/custom_menu.jpg');
  if (fs.existsSync(customPath)) {
    try {
      return fs.readFileSync(customPath);
    } catch {}
  }
  const defaults = [path.join(__dirname, '../../assets/menu1.jpg'), path.join(__dirname, '../../utils/bot_image.jpg'), path.join(__dirname, '../../utils/menu2.jpg'), path.join(__dirname, '../../utils/menu3.jpg'), path.join(__dirname, '../../utils/menu4.jpg'), path.join(__dirname, '../../utils/menu5.jpg')];
  const available = defaults.filter(p => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  if (!available.length) return null;
  const picked = available[Math.floor(Math.random() * available.length)];
  try {
    return fs.readFileSync(picked);
  } catch {
    return null;
  }
}
module.exports = {
  name: 'menu',
  aliases: ['menulist', 'fullmenu'],
  category: 'general',
  description: 'Show all available commands',
  usage: '.menu',
  async execute(sock, msg, args, extra) {
    try {
      const commands = loadCommands();
      const categories = {};
      let uniqueCount = 0;
      commands.forEach((cmd, name) => {
        if (cmd.name === name) {
          if (!categories[cmd.category]) categories[cmd.category] = [];
          categories[cmd.category].push(cmd);
          uniqueCount++;
        }
      });
      const menustyle = getMenuStyle();

      const msgTimestamp = msg.messageTimestamp ? msg.messageTimestamp * 1000 : Date.now();
      const speedMs = Date.now() - msgTimestamp;
      const parts = buildMenuText(categories, extra, uniqueCount, speedMs);
      const tylorkids = await getMenuImage();
      const botname = config.botName || 'TALKLESS XMD';
      const ownername = config.poweredBy || 'TALKLESS TECH';
      const chatId = extra.from;
      const prefix = config.prefix || '.';
      const footerLine = `\n> ${require('../../utils/menuLayout').boldFont('TALKLESS TECH')}`;
      const adReply = {
        showAdAttribution: false,
        title: botname,
        body: ownername,
        thumbnail: tylorkids,
        mediaType: 1,
        renderLargerThumbnail: true
      };
      const fontify = t => applyFont(t);

      // One message, every style: menu picture on top, the whole menu as its caption,
      // and the Ping button at the very bottom.
      const fullText = fontify(parts.full + footerLine);
      try {
        await sendButtons(sock, chatId, {
          image: tylorkids ? { buffer: tylorkids, mimetype: lastMenuImageMime } : { url: config.menuImageUrl },
          text: fullText,
          mentions: [extra.sender],
          buttons: [
            { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: '🌐 Website', url: 'https://talkless.co.ke' }) },
            { id: `${prefix}ping`, text: '🏓 Ping' }
          ]
        }, { quoted: msg });
      } catch (e) {
        console.warn('[menu] buttons failed, sending image + caption:', e.message);
        try {
          await sock.sendMessage(chatId, {
            image: tylorkids || { url: config.menuImageUrl },
            caption: fullText,
            mentions: [extra.sender]
          }, { quoted: msg });
        } catch (e2) {
          console.warn('[menu] image failed, sending text:', e2.message);
          await sock.sendMessage(chatId, { text: fullText, mentions: [extra.sender], contextInfo: { externalAdReply: adReply } }, { quoted: msg });
        }
      }

    } catch (error) {
      console.error('Menu error:', error);
      await extra.reply(`❌ Error: ${error.message}`);
    }
  }
};
