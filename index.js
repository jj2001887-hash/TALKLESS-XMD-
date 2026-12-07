// ============================================================
//   TALKLESS XMD  –  COMPLETE INDEX (ALL-IN-ONE)
//   Full integration: language, keyboard, bulk, AI, webhook
//   ============================================================
'use strict';
require('dotenv').config();

const fs    = require('fs');
const path  = require('path');
const chalk = require('chalk');
const pino  = require('pino');
const https = require('https');
const http  = require('http');
const axios = require('axios');
const { Telegraf, Markup } = require('telegraf');
const { Client } = require('ssh2');
const QRCode = require('qrcode');
const crypto = require('crypto');
const qs = require('qs');
const AdmZip = require('adm-zip');
const { exec } = require('child_process');
const vm = require('vm');
const jsBeautify = require('js-beautify');
const aiProvider = require('./talkless/utils/aiProvider');
const express = require('express');

let baileysLib;
try {
  baileysLib = require('@whiskeysockets/baileys');
} catch (err) {
  if (err && (err.code === 'ERR_REQUIRE_ESM' || err.code === 'ERR_REQUIRE_ASYNC_MODULE')) {
    console.error('[BAILEYS] PouCode NxBaileys build is an ES module and this Node version (' + process.version + ') cannot load it from CommonJS. Use Node 20.19+ / 22.12+ (or 24) and restart.');
  }
  throw err;
}
// PouCode's NxBaileys (Baileys 7 based) is an ES module:
// makeWASocket is exported both as the default export and as a named export, so accept
// either one. This keeps the bot working on every build without a code change.
const makeWASocket = baileysLib.default || baileysLib.makeWASocket;
const {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  proto,
  generateWAMessageFromContent,
} = baileysLib;
if (typeof makeWASocket !== 'function') {
  throw new Error('The installed @whiskeysockets/baileys build does not export makeWASocket. Run "npm run baileys:install" and restart.');
}
// Printed once at boot so the panel log shows which Baileys build the bot is running.
{
  let _pkg = {};
  try { _pkg = require('@whiskeysockets/baileys/package.json'); } catch (_) {}
  const _isNx = _pkg.name === '@poucode/baileys' || /nazcodexid\/nxbaileys/i.test(JSON.stringify(_pkg.homepage || '') + JSON.stringify(_pkg.repository || ''));
  console.log(`[BAILEYS] ${_pkg.name || 'unknown'} ${_pkg.version || ''}${_isNx ? " (PouCode's NxBaileys)" : ' (NOT NxBaileys - run: npm run baileys:install)'}`.trim());
}

// A single unhandled rejection (e.g. a pack module calling a missing helper)
// must not terminate the process and kill every paired WhatsApp session.
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', (err && err.stack) || err);
});

const settings  = require('./settings');
const { runAutoFollow } = require('./helper/autofollow');

// TALKLESS XMD's own WhatsApp command set (case.js) has been removed.
// WhatsApp commands are served exclusively by the TALKLESS pack via talklessBridge.
const talklessBridge = require('./talklessBridge');
// Website <-> Neon bridge: pairing requests, pasted sessions, /session imports.
const webPairing = require('./helper/web-pairing');
const { patchWhatsApp, patchTelegram } = require('./helper/cleanText');
const { handleAntiDelete, checkAntilink, checkAntiMedia, handleAntiCall, handleGroupParticipantsUpdate } = require('./helper/listeners');
const {
  sessionExists, listSessions, deleteSession, sessionDir,
  getWaSettings, setWaSetting, getAllPairs, getUserPairs,
  addPair, removePair,
  registerUser, getAllUsers, numOf,
} = require('./helper/function');
const { normalizeJid, ensureDir, formatUptime } = require('./helper/utils');
const { logInfo, logSuccess, logWarn, logError, logSession, logBanner } = require('./helper/logger');
const { createMessageRetryStateRegistry } = require('./helper/messageRetryStore');
// Backoff + park policy for credential-refused closes (HTTP 403 at the
// WebSocket handshake — WhatsApp refused the session's login). See
// talkless/utils/reconnectPolicy.js.
const reconnectPolicy = require('./talkless/utils/reconnectPolicy');

// ─────────────────────────────────────────────────────────────
//   STYLED BUTTON HELPER (for Bot API 9.4+ inline styles)
// ─────────────────────────────────────────────────────────────
function styled(button, style) {
  return { ...button, style };
}

// ─────────────────────────────────────────────────────────────
//   ANIMATED COLOR CYCLE
// ─────────────────────────────────────────────────────────────
let colorIndex = 0;
const COLOR_STYLES = ['primary', 'success', 'danger'];

function getCurrentStyle() {
  return COLOR_STYLES[colorIndex % COLOR_STYLES.length];
}

// ─────────────────────────────────────────────────────────────
//   GLOBALS & DATABASE
// ─────────────────────────────────────────────────────────────

global.botStartTime = Date.now();
ensureDir(settings.SESSION_DIR);
ensureDir('./database');
ensureDir('./templates');

const DB_PATH = path.join(__dirname, 'database', 'database.json');
let db = {
  users: {},
  chats: {},
  settings: {},
  erpg: {},
  links: {},
  pesapal: {},
  fileStore: [],
  prices: {
    panel: { '1gb': 1000, '2gb': 2000, '3gb': 3000, '4gb': 4000, 'unlimited': 8000, 'cpanel': 10000 },
    vps: { '1gb': 5000, '2gb': 10000, '4gb': 20000, '8gb': 40000 },
    currency: 'KES',
  },
  customCommands: {},
  bannedUsers: [],
};

function loadDb() {
  try {
    if (fs.existsSync(DB_PATH)) {
      const data = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
      db = { ...db, ...data };
    }
  } catch (e) { logError('DB', 'Failed to load database: ' + e.message); }
}
function saveDb() {
  try { fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2)); } catch (e) { logError('DB', 'Failed to save: ' + e.message); }
}
loadDb();

// ─────────────────────────────────────────────────────────────
//   REFERRAL HELPERS
// ─────────────────────────────────────────────────────────────

function generateReferralCode() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

function ensureUser(userId) {
  if (!db.users[userId]) {
    db.users[userId] = {
      referralCode: generateReferralCode(),
      tokens: 0,
      referralsCount: 0,
      referredBy: null,
      premium: false,
      registeredAt: new Date().toISOString(),
      language: 'en',
      panels: [],
    };
    saveDb();
  } else if (!db.users[userId].language) {
    db.users[userId].language = 'en';
    saveDb();
  } else if (!db.users[userId].panels) {
    db.users[userId].panels = [];
    saveDb();
  }
}

// ─────────────────────────────────────────────────────────────
//   PREMIUM SYSTEM
// ─────────────────────────────────────────────────────────────

const PREMIUM_FILE = './database/prem_data.json';
function loadJSON(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; }
}
function saveJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}
const _rp = loadJSON(PREMIUM_FILE, {});
let premData = {
  premOnly: !!_rp.premOnly,
  owners: Array.isArray(_rp.owners) ? _rp.owners : [],
  premUsers: Array.isArray(_rp.premUsers) ? _rp.premUsers : [],
};
function savePrem() { saveJSON(PREMIUM_FILE, premData); }

function isOwner(id) {
  return String(id) === String(settings.OWNER_TELEGRAM_ID) || premData.owners.includes(String(id));
}
function isPremium(id) {
  return isOwner(id) || premData.premUsers.includes(String(id)) || (db.users[id] && db.users[id].premium);
}
function canUseBot(id) {
  if (db.bannedUsers && db.bannedUsers.includes(String(id))) return false;
  if (!premData.premOnly) return true;
  return isPremium(id);
}

// ─────────────────────────────────────────────────────────────
//   LANGUAGE DEFINITIONS
// ─────────────────────────────────────────────────────────────

const SUPPORTED_LANGUAGES = [
  { code: 'en', name: 'English 🇬🇧' },
  { code: 'es', name: 'Español 🇪🇸' },
  { code: 'pt', name: 'Português 🇵🇹' },
  { code: 'fr', name: 'Français 🇫🇷' },
  { code: 'ar', name: 'العربية 🇸🇦' },
];

const TRANSLATIONS = {
  en: {
    welcome: `
╭═━⪩ 〘 SYSTEM INFO 〙 •━•
│⫹⫺ 𝗕𝗢𝗧: 〘 TALKLESS TECH XMD 〙
│⫹⫺ 𝗗𝗘𝗩: 𝑻𝒂𝒍𝒌𝒍𝒆𝒔𝒔
│⫹⫺ 𝗩𝗘𝗥𝗦𝗜𝗢𝗡: 𝐕𝐈𝐒𝐈𝐎𝐍 𝟐.𝟎
│⫹⫺ 𝗠𝗢𝗗𝗘: public
│⫹⫺ 𝗣𝗟𝗔𝗧𝗙𝗢𝗥𝗠: 𝒍𝒊𝒏𝒖𝒙
│⫹⫺ 𝗨𝗣𝗧𝗜𝗠𝗘: ${formatUptime(Date.now() - global.botStartTime)}
│⫹⫺ 𝗢𝗪𝗡𝗘𝗥: ⃝⃪ 𝑻𝒂𝒍𝒌𝒍𝒆𝒔𝒔
╰━ ━ ━ ━ ━ ━ ━ ━ ━ ━ ━•

╭━━•›〘 𝗖𝗢𝗠𝗠𝗔𝗡𝗗𝗦 〙•━•
│⌬ /pair <number>
│⌬ /delpair <number>
│⌬ /listpaired
│⌬ /buypanel
│⌬ /cpanel <username>
│⌬ /verifypayment reference
│⌬ /adminpanel (owner)
│⌬ /reportissue <msg>
│⌬ /broadcast (owner)
│⌬ /listprem (owner)
│⌬ /cvps (create VPS)
│⌬ /installpanel (panel installer)
│⌬ /pesapal <amount> desc
╰━ ━ ━ ━ ━ ━ ━ ━ ━ ━•

TALKLESS TECH XMD`,
    languagePrompt: '🌐 *Please select your language:*',
    languageSet: '✅ Language set to *{lang}*.',
  },
  es: {
    welcome: `
╭═━⪩ 〘 INFORMACIÓN DEL SISTEMA 〙 •━•
│⫹⫺ 𝗕𝗢𝗧: 〘 TALKLESS TECH XMD 〙
│⫹⫺ 𝗗𝗘𝗩: 𝑻𝒂𝒍𝒌𝒍𝒆𝒔𝒔
│⫹⫺ 𝗩𝗘𝗥𝗦𝗜𝗢́𝗡: 𝐕𝐈𝐒𝐈𝐎𝐍 𝟐.𝟎
│⫹⫺ 𝗠𝗢𝗗𝗢: público
│⫹⫺ 𝗣𝗟𝗔𝗧𝗔𝗙𝗢𝗥𝗠𝗔: 𝒍𝒊𝒏𝒖𝒙
│⫹⫺ 𝗧𝗜𝗘𝗠𝗣𝗢 𝗔𝗖𝗧𝗜𝗩𝗢: ${formatUptime(Date.now() - global.botStartTime)}
│⫹⫺ 𝗣𝗥𝗢𝗣𝗜𝗘𝗧𝗔𝗥𝗜𝗢: ⃝⃪ 𝑻𝒂𝒍𝒌𝒍𝒆𝒔𝒔
╰━ ━ ━ ━ ━ ━ ━ ━ ━ ━ ━•

╭━━•›〘 𝗖𝗢𝗠𝗔𝗡𝗗𝗢𝗦 〙•━•
│⌬ /pair <número>
│⌬ /delpair <número>
│⌬ /listpaired
│⌬ /buypanel
│⌬ /cpanel <usuario>
│⌬ /verifypayment reference
│⌬ /adminpanel (propietario)
│⌬ /reportissue <msg>
│⌬ /broadcast (propietario)
│⌬ /listprem (propietario)
│⌬ /cvps (crear VPS)
│⌬ /installpanel (instalador)
│⌬ /pesapal <amount> desc
╰━ ━ ━ ━ ━ ━ ━ ━ ━ ━•

TALKLESS TECH XMD`,
    languagePrompt: '🌐 *Selecciona tu idioma:*',
    languageSet: '✅ Idioma establecido a *{lang}*.',
  },
  // Add other languages similarly...
};

// ─────────────────────────────────────────────────────────────
//   PENDING REPLIES & STATES
// ─────────────────────────────────────────────────────────────

const PENDING_FILE  = './database/pendingReplies.json';
let pendingRepliesData = loadJSON(PENDING_FILE, {});
const pendingReplies = new Map(Object.entries(pendingRepliesData));
function savePendingReplies() {
  saveJSON(PENDING_FILE, Object.fromEntries(pendingReplies));
}

// ─────────────────────────────────────────────────────────────
//   ACTIVE SOCKETS & CLONED BOTS
// ─────────────────────────────────────────────────────────────

const activeSockets = new Map();
const notifiedConnected = new Set();
// Sessions already told (once) that they were parked after repeated
// credential refusals, so the owner is not spammed on every park.
const notifiedParked = new Set();
const messageRetryStates = createMessageRetryStateRegistry({
  maxSessions: 128,
  maxEntries: 5000,
  ttlMs: 24 * 60 * 60 * 1000,
});
global._activeSockets = activeSockets;
const clonedBots = new Map();
global.clonedBots = clonedBots;

// ─────────────────────────────────────────────────────────────
//   PAYSTACK HELPERS
// ─────────────────────────────────────────────────────────────

const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || settings.PAYSTACK_SECRET_KEY;
const PAYSTACK_PUBLIC = process.env.PAYSTACK_PUBLIC_KEY || settings.PAYSTACK_PUBLIC_KEY;

async function initPaystackPayment(amount, email, reference, metadata = {}) {
  try {
    const response = await axios.post(
      'https://api.paystack.co/transaction/initialize',
      {
        amount: amount * 100,
        email: email || 'user@example.com',
        reference: reference || `PAY-${Date.now()}`,
        metadata: metadata,
        callback_url: process.env.PAYSTACK_CALLBACK_URL || settings.PAYSTACK_CALLBACK_URL || '',
      },
      {
        headers: { Authorization: `Bearer ${PAYSTACK_SECRET}`, 'Content-Type': 'application/json' },
        timeout: 10000,
      }
    );
    return response.data;
  } catch (err) {
    console.error('Paystack init error:', err.response?.data || err.message);
    return null;
  }
}

async function verifyPaystackPayment(reference) {
  try {
    const response = await axios.get(
      `https://api.paystack.co/transaction/verify/${reference}`,
      {
        headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` },
        timeout: 10000,
      }
    );
    return response.data;
  } catch (err) {
    console.error('Paystack verify error:', err.response?.data || err.message);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
//   PESAPAL (stored in db.pesapal)
// ─────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────
//   PENDING PAYMENTS STORE
// ─────────────────────────────────────────────────────────────

const pendingPayments = new Map();
global.pendingPayments = pendingPayments;

// ─────────────────────────────────────────────────────────────
//   PTERODACTYL PANEL CREATION (with user reuse)
// ─────────────────────────────────────────────────────────────

const PANEL_DOMAIN = process.env.PANEL_DOMAIN || settings.PANEL_DOMAIN || '';
const PANEL_APIKEY = process.env.PANEL_APIKEY || settings.PANEL_APIKEY || '';
const PANEL_EGG   = parseInt(process.env.PANEL_EGG   || settings.PANEL_EGG   || 15);
const PANEL_NEST  = parseInt(process.env.PANEL_NEST  || settings.PANEL_NEST  || 5);
const PANEL_LOC   = parseInt(process.env.PANEL_LOC   || settings.PANEL_LOC   || 1);

function generatePassword(username) {
  const first = username.charAt(0).toUpperCase();
  const rest = username.slice(1).toLowerCase();
  const digits = String(Math.floor(Math.random() * 90 + 10));
  return first + rest + digits + '!';
}

async function findPterodactylUser(username) {
  try {
    const response = await axios.get(
      `${PANEL_DOMAIN}/api/application/users?filter[email]=${username}@gmail.com`,
      {
        headers: { Authorization: `Bearer ${PANEL_APIKEY}` },
        timeout: 10000,
      }
    );
    const users = response.data.data;
    if (users && users.length > 0) {
      return users[0].attributes.id;
    }
    return null;
  } catch (e) {
    return null;
  }
}

async function createPterodactylPanel(username, ramMB, diskMB, cpuPercent, isAdmin = false, existingUserId = null) {
  let userId, userPassword = null;

  if (existingUserId) {
    userId = existingUserId;
  } else {
    userPassword = generatePassword(username);
    try {
      const userRes = await axios.post(
        `${PANEL_DOMAIN}/api/application/users`,
        {
          email: `${username}@gmail.com`,
          username,
          first_name: username,
          last_name: isAdmin ? 'Admin' : 'Panel',
          root_admin: isAdmin,
          language: 'en',
          password: userPassword,
        },
        {
          headers: { Authorization: `Bearer ${PANEL_APIKEY}`, 'Content-Type': 'application/json' },
          timeout: 15000,
        }
      );
      userId = userRes.data.attributes.id;
    } catch (e) {
      throw new Error(`User creation failed: ${e.response?.data?.errors?.[0]?.detail || e.message}`);
    }
  }

  let allocId;
  try {
    const allocRes = await axios.get(
      `${PANEL_DOMAIN}/api/application/nodes/${PANEL_LOC}/allocations`,
      {
        headers: { Authorization: `Bearer ${PANEL_APIKEY}` },
        timeout: 15000,
      }
    );
    const alloc = allocRes.data.data.find(a => a.attributes.assigned === false);
    if (!alloc) throw new Error('No available port');
    allocId = alloc.attributes.id;
  } catch (e) {
    throw new Error(`Allocation error: ${e.message}`);
  }

  let eggDetails;
  try {
    const eggRes = await axios.get(
      `${PANEL_DOMAIN}/api/application/nests/${PANEL_NEST}/eggs/${PANEL_EGG}?include=variables`,
      {
        headers: { Authorization: `Bearer ${PANEL_APIKEY}` },
        timeout: 15000,
      }
    );
    eggDetails = eggRes.data.attributes;
  } catch (e) {
    throw new Error(`Failed to fetch egg details: ${e.message}`);
  }

  const environment = {};
  if (eggDetails.relationships && eggDetails.relationships.variables && eggDetails.relationships.variables.data) {
    for (const varData of eggDetails.relationships.variables.data) {
      const varAttr = varData.attributes || varData;
      const key = varAttr.env_variable;
      if (key) {
        environment[key] = varAttr.default_value || '';
      }
    }
  }
  environment.NODE_VERSION = '18';
  environment.INST = 'npm';
  environment.CMD_RUN = 'npm start';
  if (typeof environment.AUTO_UPDATE !== 'undefined') {
    environment.AUTO_UPDATE = '0';
  }

  try {
    const serverData = {
      name: `${username}-${isAdmin ? 'admin' : 'panel'}-${Date.now().toString().slice(-4)}`,
      user: userId,
      egg: PANEL_EGG,
      docker_image: eggDetails.docker_image || 'ghcr.io/parkervcp/yolks:nodejs_18',
      startup: eggDetails.startup || 'npm start',
      environment: environment,
      skip_scripts: false,
      limits: { memory: ramMB, swap: 0, disk: diskMB, io: 500, cpu: cpuPercent },
      feature_limits: { databases: 1, backups: 1 },
      allocation: { default: allocId },
      deployment: { locations: [PANEL_LOC] },
      start_on_completion: true,
    };

    const srvRes = await axios.post(
      `${PANEL_DOMAIN}/api/application/servers`,
      serverData,
      {
        headers: { Authorization: `Bearer ${PANEL_APIKEY}`, 'Content-Type': 'application/json' },
        timeout: 30000,
      }
    );

    return {
      success: true,
      username,
      password: userPassword,
      panelDomain: PANEL_DOMAIN,
      serverId: srvRes.data.attributes.id,
      ram: ramMB,
      disk: diskMB,
      cpu: cpuPercent,
      isAdmin,
      reused: !!existingUserId,
    };
  } catch (e) {
    const errorMsg = e.response?.data?.errors?.[0]?.detail || e.message;
    throw new Error(`Server creation failed: ${errorMsg}`);
  }
}

// ─────────────────────────────────────────────────────────────
//   DIGITALOCEAN VPS HELPERS
// ─────────────────────────────────────────────────────────────

const DO_API_KEYS = [
  settings.apiDigitalOcean,
  settings.apiDigitalOcean2,
  settings.apiDigitalOcean3
].filter(Boolean);

const vpsSpecs = {
  r4c2: { size: "s-2vcpu-4gb", name: "RAM 4GB C2", icon: "✅" },
  r8c4: { size: "s-4vcpu-8gb", name: "RAM 8GB C4", icon: "✅" },
  r16c4: { size: "s-4vcpu-16gb-amd", name: "RAM 16GB C4", icon: "✅" },
  r16c8: { size: "s-8vcpu-16gb-amd", name: "RAM 16GB C8", icon: "✅" },
  r32c8: { size: "s-8vcpu-32gb-amd", name: "RAM 32GB C8", icon: "✅" },
};

const vpsImages = {
  ubuntu20: { image: "ubuntu-20-04-x64", name: "Ubuntu 20.04 LTS", icon: "✅" },
  ubuntu22: { image: "ubuntu-22-04-x64", name: "Ubuntu 22.04 LTS", icon: "✅" },
  ubuntu24: { image: "ubuntu-24-04-x64", name: "Ubuntu 24.04 LTS", icon: "✅" },
};

const vpsRegions = {
  sgp1: { name: "Singapore", flag: "🇸🇬", latency: "Fastest for Asia" },
  nyc1: { name: "New York", flag: "🇺🇸", latency: "US East Coast" },
  sfo3: { name: "San Francisco", flag: "🇺🇸", latency: "US West Coast" },
  lon1: { name: "London", flag: "🇬🇧", latency: "Western Europe" },
  fra1: { name: "Frankfurt", flag: "🇩🇪", latency: "Central Europe" },
  ams3: { name: "Amsterdam", flag: "🇳🇱", latency: "Western Europe" },
  tor1: { name: "Toronto", flag: "🇨🇦", latency: "North America" },
  blr1: { name: "Bangalore", flag: "🇮🇳", latency: "South Asia" },
};

async function createVPSDroplet(apiKey, hostname, size, os, region, password) {
  const dropletData = {
    name: hostname.toLowerCase().trim(),
    region,
    size: size || 's-1vcpu-1gb',
    image: vpsImages[os]?.image || 'ubuntu-22-04-x64',
    ssh_keys: null,
    backups: false,
    ipv6: true,
    user_data: `#cloud-config
password: ${password}
chpasswd:
  expire: False
ssh_pwauth: True
`,
    private_networking: false,
    volumes: null,
    tags: ["TALKLESS-XMD-VPS", new Date().toISOString().split("T")[0]],
  };

  const response = await fetch("https://api.digitalocean.com/v2/droplets", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(dropletData),
  });

  const data = await response.json();
  if (!response.ok) throw new Error(data.message || "Failed to create VPS");
  return data.droplet.id;
}

async function getDropletInfo(apiKey, dropletId) {
  const response = await fetch(`https://api.digitalocean.com/v2/droplets/${dropletId}`, {
    headers: { Authorization: `Bearer ${apiKey}` }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || `Failed to get VPS info (HTTP ${response.status})`);
  return data.droplet;
}

async function deleteVPS(apiKey, dropletId) {
  const response = await fetch(`https://api.digitalocean.com/v2/droplets/${dropletId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message || `Failed to delete VPS (HTTP ${response.status})`);
  }
  return true;
}

async function getListVps(apiKey) {
  const response = await fetch("https://api.digitalocean.com/v2/droplets", {
    headers: { Authorization: `Bearer ${apiKey}` }
  });
  if (!response.ok) throw new Error(`Failed to get VPS list: ${response.status}`);
  const data = await response.json();
  return data.droplets || [];
}

async function getVpsDetail(apiKey, dropletId) {
  return getDropletInfo(apiKey, dropletId);
}

async function startVPS(apiKey, dropletId) {
  const response = await axios.post(
    `https://api.digitalocean.com/v2/droplets/${dropletId}/actions`,
    { type: "power_on" },
    { headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" } }
  );
  return response.status === 201;
}

async function stopVPS(apiKey, dropletId) {
  const response = await axios.post(
    `https://api.digitalocean.com/v2/droplets/${dropletId}/actions`,
    { type: "power_off" },
    { headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" } }
  );
  return response.status === 201;
}

function formatVPSStatus(status) {
  if (status === "active") return "🟢 Active";
  if (status === "off") return "🔴 Off";
  return "⚪ " + status;
}

function formatUptimeVPS(createdAt) {
  const created = new Date(createdAt);
  const now = new Date();
  const diffMs = now - created;
  const diffHrs = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffHrs / 24);
  return diffDays > 0 ? `${diffDays}d ${diffHrs % 24}h` : `${diffHrs}h`;
}

// ─────────────────────────────────────────────────────────────
//   VPS STORAGE (local JSON)
// ─────────────────────────────────────────────────────────────

const VPS_FILE = './database/vps_data.json';
function loadVPS() { return fs.existsSync(VPS_FILE) ? JSON.parse(fs.readFileSync(VPS_FILE, 'utf8')) : {}; }
function saveVPS(data) { fs.writeFileSync(VPS_FILE, JSON.stringify(data, null, 2)); }
function addVPS(dropletId, info) {
  const db = loadVPS();
  db[dropletId] = info;
  saveVPS(db);
}

// ─────────────────────────────────────────────────────────────
//   SSH2 PANEL INSTALLATION
// ─────────────────────────────────────────────────────────────

function installPanelViaSSH(ip, password, domainpanel, domainnode, ramserver) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    const userPanel = "admin" + Math.floor(Math.random() * 9999).toString();
    const passwordPanel = "admin" + Math.floor(Math.random() * 9999).toString();
    const commandPanel = `bash <(curl -s https://pterodactyl-installer.se)`;

    conn.on('ready', () => {
      conn.exec(commandPanel, (err, stream) => {
        if (err) { conn.end(); reject(err); return; }
        stream
          .on('close', () => {
            // Install wings after panel
            conn.exec(`bash <(curl -s https://raw.githubusercontent.com/antirusuhnihdeks/pterodactyl/main/createnode.sh)`, (err2, stream2) => {
              if (err2) { conn.end(); reject(err2); return; }
              stream2
                .on('close', () => {
                  conn.end();
                  resolve({ userPanel, passwordPanel, domainpanel, domainnode });
                })
                .on('data', (data) => {
                  const out = data.toString();
                  if (out.includes("Enter location name:")) stream2.write("Singapore\n");
                  if (out.includes("Enter location description:")) stream2.write("Node TAKKLESS\n");
                  if (out.includes("Enter domain:")) stream2.write(`${domainnode}\n`);
                  if (out.includes("Enter node name:")) stream2.write("Node TAKKLESS\n");
                  if (out.includes("Enter RAM (in MB):")) stream2.write(`${ramserver}\n`);
                  if (out.includes("Enter max disk space (in MB):")) stream2.write(`${ramserver}\n`);
                  if (out.includes("Enter Locid:")) stream2.write("1\n");
                })
                .stderr.on('data', (d) => console.error(d.toString()));
            });
          })
          .on('data', (data) => {
            const out = data.toString();
            if (out.includes("Input 0-6")) stream.write("1\n");
            if (out.includes("(y/N)")) stream.write("y\n");
            if (out.includes("Enter the panel address")) stream.write(`${domainpanel}\n`);
            if (out.includes("Database host username")) stream.write(`${userPanel}\n`);
            if (out.includes("Database host password")) stream.write(`${passwordPanel}\n`);
            if (out.includes("Set the FQDN to use for Let's Encrypt")) stream.write(`${domainnode}\n`);
            if (out.includes("Enter email address for Let's Encrypt")) stream.write("admin@gmail.com\n");
          })
          .stderr.on('data', (d) => console.error(d.toString()));
      });
    });
    conn.on('error', reject);
    conn.connect({ host: ip, port: 22, username: 'root', password });
  });
}

// ─────────────────────────────────────────────────────────────
//   CLOUDFLARE SUBDOMAIN
// ─────────────────────────────────────────────────────────────

// Supply a JSON object of domain-to-zone/token mappings in your environment.
try { global.subdomain = JSON.parse(process.env.CLOUDFLARE_SUBDOMAINS || '{}'); }
catch (_) { global.subdomain = {}; }

async function createSubDomain(host, ip, tldnya) {
  try {
    const response = await axios.post(
      `https://api.cloudflare.com/client/v4/zones/${global.subdomain[tldnya].zone}/dns_records`,
      {
        type: "A",
        name: `${host.replace(/[^a-z0-9.-]/gi, "")}.${tldnya}`,
        content: ip.replace(/[^0-9.]/gi, ""),
        ttl: 1,
        proxied: false
      },
      {
        headers: {
          "Authorization": `Bearer ${global.subdomain[tldnya].apitoken}`,
          "Content-Type": "application/json"
        }
      }
    );
    const res = response.data;
    if (res.success) {
      return { success: true, name: res.result?.name || `${host}.${tldnya}`, ip: res.result?.content || ip };
    } else {
      return { success: false, error: "Failed to create subdomain" };
    }
  } catch (e) {
    const errorMsg = e.response?.data?.errors?.[0]?.message || e.message || "An error occurred";
    return { success: false, error: errorMsg };
  }
}

async function listAllDNSRecords(tldnya) {
  let allRecords = [], page = 1;
  while (true) {
    try {
      const res = await axios.get(
        `https://api.cloudflare.com/client/v4/zones/${global.subdomain[tldnya].zone}/dns_records`,
        {
          headers: {
            Authorization: `Bearer ${global.subdomain[tldnya].apitoken}`,
            "Content-Type": "application/json",
          },
          params: { page, per_page: 50 },
        }
      );
      if (res.data.success) {
        allRecords.push(...res.data.result);
        if (res.data.result_info.page >= res.data.result_info.total_pages) break;
        page++;
      } else {
        return { success: false, error: "Failed to fetch DNS records." };
      }
    } catch (err) {
      return { success: false, error: err.response?.data?.errors?.[0]?.message || err.message || "An error occurred." };
    }
  }
  return { success: true, records: allRecords };
}

async function deleteDNSRecord(tldnya, recordId) {
  try {
    const res = await axios.delete(
      `https://api.cloudflare.com/client/v4/zones/${global.subdomain[tldnya].zone}/dns_records/${recordId}`,
      {
        headers: {
          Authorization: `Bearer ${global.subdomain[tldnya].apitoken}`,
          "Content-Type": "application/json",
        },
      }
    );
    return res.data.success ? { success: true } : { success: false, error: "Failed to delete DNS record." };
  } catch (err) {
    return { success: false, error: err.response?.data?.errors?.[0]?.message || err.message || "An error occurred." };
  }
}

// ─────────────────────────────────────────────────────────────
//   ATLANTIC API (for withdrawal)
// ─────────────────────────────────────────────────────────────

const atlanticApiKey = settings.apiAtlantic || process.env.ATLANTIC_API_KEY;

// ─────────────────────────────────────────────────────────────
//   FILE DEPLOYMENT TO VPS
// ─────────────────────────────────────────────────────────────

async function deployFileToVPS(ip, password, fileId, fileName, bot) {
  if (!fileId) {
    return { success: true, message: 'No file to deploy.', path: '/root' };
  }
  const fileLink = await bot.telegram.getFileLink(fileId);
  const response = await axios.get(fileLink, { responseType: 'arraybuffer' });
  const fileBuffer = Buffer.from(response.data);

  const conn = new Client();
  return new Promise((resolve, reject) => {
    conn.on('ready', () => {
      const remotePath = `/root/${fileName || 'deploy.zip'}`;
      conn.exec(`cat > ${remotePath}`, (err, stream) => {
        if (err) {
          conn.end();
          return reject(err);
        }
        stream.write(fileBuffer);
        stream.end();
        stream.on('close', () => {
          const cmds = [
            `cd /root`,
            `unzip -o ${remotePath} -d /root/app`,
            `cd /root/app`,
            `npm install`,
            `npm install -g pm2`,
            `pm2 start index.js --name "mybot"`,
            `pm2 save`,
            `pm2 startup`,
          ].join(' && ');
          conn.exec(cmds, (err2, stream2) => {
            if (err2) {
              conn.end();
              return reject(err2);
            }
            let output = '';
            stream2.on('data', (data) => output += data.toString());
            stream2.on('close', () => {
              conn.end();
              resolve({ success: true, output, path: '/root/app' });
            });
          });
        });
      });
    });
    conn.on('error', reject);
    conn.connect({ host: ip, port: 22, username: 'root', password });
  });
}

// ─────────────────────────────────────────────────────────────
//   DEOBFUSCATE
// ─────────────────────────────────────────────────────────────

async function deobfuscateJavaScript(code) {
  try {
    const beautified = jsBeautify.js_beautify(code, {
      indent_size: 2,
      space_in_empty_paren: true,
      jslint_happy: true,
    });
    return beautified;
  } catch (e) {
    throw new Error('Failed to deobfuscate: ' + e.message);
  }
}

// ─────────────────────────────────────────────────────────────
//   CREATE CUSTOM BOT
// ─────────────────────────────────────────────────────────────

async function createCustomBot(name) {
  const templatePath = './templates/bot-template.zip';
  if (!fs.existsSync(templatePath)) {
    throw new Error('Bot template not found. Please ask the owner to upload it.');
  }
  const tempDir = path.join(__dirname, 'temp', `bot_${Date.now()}`);
  ensureDir(tempDir);
  const zip = new AdmZip(templatePath);
  zip.extractAllTo(tempDir, true);
  const settingsPath = path.join(tempDir, 'settings.js');
  if (fs.existsSync(settingsPath)) {
    let content = fs.readFileSync(settingsPath, 'utf8');
    content = content.replace(/Samsung XMD/g, name);
    content = content.replace(/samsung-md-bot/g, name.toLowerCase().replace(/\s+/g, '-'));
    fs.writeFileSync(settingsPath, content);
  }
  const pkgPath = path.join(tempDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    let pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.name = name.toLowerCase().replace(/\s+/g, '-');
    pkg.description = `${name} - WhatsApp Bot`;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  }
  const newZip = new AdmZip();
  newZip.addLocalFolder(tempDir);
  const zipBuffer = newZip.toBuffer();
  fs.rmSync(tempDir, { recursive: true, force: true });
  return zipBuffer;
}

// ─────────────────────────────────────────────────────────────
//   AI SETUP
// ─────────────────────────────────────────────────────────────

async function askAI(question, userId = null) {
  try {
    const response = await aiProvider.answer(question, {
      instructions: 'You are a helpful AI assistant integrated into the TALKLESS TECH XMD Telegram bot. Answer accurately, clearly, and concisely. If unsure, say so.'
    });
    return response.text;
  } catch (error) {
    // Do not log the full HTTP error/config: it can contain authorization headers.
    console.error('OpenAI AI request failed:', error.message);
    throw new Error(`AI error: ${error.message}`);
  }
}

// ─────────────────────────────────────────────────────────────
//   EXPRESS WEBHOOK (ZAPIER)
// ─────────────────────────────────────────────────────────────

const app = express();
app.use(express.json());
const API_KEY = process.env.API_KEY || '';

app.post('/api/create-panel', async (req, res) => {
  const { auth, username, ram, disk, cpu, isAdmin } = req.body;
  if (!API_KEY || auth !== API_KEY) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const result = await createPterodactylPanel(username, ram, disk, cpu, isAdmin || false);
    res.json({ success: true, ...result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(3002, () => console.log('Webhook API on :3002'));

// ─────────────────────────────────────────────────────────────
//   GITHUB SESSION SYNC
// ─────────────────────────────────────────────────────────────

const GH_TOKEN  = settings.GITHUB_TOKEN  || process.env.GITHUB_TOKEN;
const GH_USER   = settings.GITHUB_USERNAME || process.env.GITHUB_USERNAME;
const GH_REPO   = settings.GITHUB_REPO   || process.env.GITHUB_REPO;
const GH_BRANCH = settings.GITHUB_BRANCH || process.env.GITHUB_BRANCH || 'main';

function ghRequest(method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const opts = {
      hostname: 'api.github.com',
      path: `/repos/${GH_USER}/${GH_REPO}/contents/${urlPath}?ref=${GH_BRANCH}`,
      method,
      headers: {
        'Authorization': `Bearer ${GH_TOKEN}`,
        'User-Agent': 'TALKLESS-XMD',
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    };
    const req = https.request(opts, (res) => {
      let raw = '';
      res.on('data', c => raw += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode, body: raw }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function ghListDir(remotePath) {
  const { status, body } = await ghRequest('GET', remotePath);
  if (status !== 200 || !Array.isArray(body)) return [];
  return body;
}

async function ghGetFile(remotePath) {
  const { status, body } = await ghRequest('GET', remotePath);
  if (status !== 200 || !body.content) return null;
  return { content: Buffer.from(body.content.replace(/\n/g, ''), 'base64'), sha: body.sha };
}

async function ghDeleteFile(remotePath, sha, message) {
  return ghRequest('DELETE', remotePath, { message, sha });
}

async function downloadSessionFromGitHub(sessionId) {
  try {
    const remotePath = `sessions/${sessionId}`;
    const files = await ghListDir(remotePath);
    if (!files.length) return false;
    const localDir = sessionDir(sessionId);
    ensureDir(localDir);
    for (const f of files) {
      if (f.type !== 'file') continue;
      const fileData = await ghGetFile(`${remotePath}/${f.name}`);
      if (!fileData) continue;
      fs.writeFileSync(path.join(localDir, f.name), fileData.content);
      logInfo('GH-SYNC', `Downloaded: ${sessionId}/${f.name}`);
    }
    return true;
  } catch (e) {
    logError('GH-SYNC', `Download failed for ${sessionId}: ${e.message}`);
    return false;
  }
}

async function deleteSessionFromGitHub(sessionId) {
  try {
    const files = await ghListDir(`sessions/${sessionId}`);
    for (const f of files) {
      if (f.type === 'file') await ghDeleteFile(`sessions/${sessionId}/${f.name}`, f.sha, `Logout cleanup: ${sessionId}`);
    }
    logInfo('GH-SYNC', `Deleted from GitHub: ${sessionId}`);
  } catch (e) {
    logError('GH-SYNC', `GH delete failed for ${sessionId}: ${e.message}`);
  }
}

async function syncSessionsFromGitHub() {
  try {
    const { status, body } = await ghRequest('GET', '');
    if (status !== 200 || !Array.isArray(body)) return;
    const sessionIds = new Set();
    for (const item of body) {
      const m = item.path.match(/^sessions\/([^\/]+)\/creds\.json$/);
      if (m) sessionIds.add(m[1]);
    }
    if (!sessionIds.size) { logInfo('GH-SYNC', 'No remote sessions'); return; }
    for (const sid of sessionIds) {
      if (!sessionExists(sid)) {
        logInfo('GH-SYNC', `Downloading: ${sid}`);
        await downloadSessionFromGitHub(sid);
      } else {
        logInfo('GH-SYNC', `Already local: ${sid}`);
      }
    }
  } catch (e) {
    logError('GH-SYNC', `Sync error: ${e.message}`);
  }
}

// ─────────────────────────────────────────────────────────────
//   MULTI-CHANNEL AUTO-REACTION (all sessions, ❤️ only)
//   Logic lives in helper/channelReact.js so it can be tested.
// ─────────────────────────────────────────────────────────────
const channelReact = require('./helper/channelReact');

// ─────────────────────────────────────────────────────────────
//   WHATSAPP SESSION STARTER
// ─────────────────────────────────────────────────────────────

async function startWhatsApp(sessionId, telegramChatId = null, pairPhone = null, tgUserId = null, pairingCodeCallback = null, botInstance = null) {
  const dir = sessionDir(sessionId);
  ensureDir(dir);

  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const version = await (global.__waVersionPromise ||= (async () => {
    const withTimeout = p => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('version timeout')), 2500))]);
    try { const r = await withTimeout(fetchLatestWaWebVersion()); if (r?.isLatest && r.version) return r.version; } catch (_) {}
    try { const r = await withTimeout(fetchLatestBaileysVersion()); if (r?.version) return r.version; } catch (_) {}
    return [2, 3000, 1056109635];
  })());

  // ── "Waiting for this message" fix ─────────────────────────────
  // When a phone cannot decrypt a message it asks the bot to send it again (retry receipt).
  // Without getMessage + a retry counter the bot cannot answer, and the chat shows
  // "Waiting for this message. This may take a while." forever. Keep recent messages
  // so Baileys can re-send them, and count retries so it stops after a few tries.
  // Preserve recent outgoing messages and retry counts across automatic socket
  // reconnects. State remains memory-only and isolated by paired session.
  const { msgRetryCounterCache, sentStore } = messageRetryStates.get(sessionId);
  const remember = (key, message) => sentStore.remember(key, message);

  const sock = makeWASocket({
    version,
    msgRetryCounterCache,
    placeholderResendCache: new (require('node-cache'))({ stdTTL: 3600, useClones: false }),
    getMessage: async (key) => sentStore.get(key) || undefined,
    defaultQueryTimeoutMs:          60000,
    retryRequestDelayMs:            250,
    maxMsgRetryCount:               5,
    keepAliveIntervalMs:            15000,
    printQRInTerminal:              false,
    logger:                         pino({ level: 'silent' }),
    auth: {
      creds: state.creds,
      keys:  makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
    },
    browser:                        ['Ubuntu', 'Chrome', '120.0.0.0'],
    syncFullHistory:                false,
    markOnlineOnConnect:            true,
    generateHighQualityLinkPreview: false,
  });

  sock.__selfJids = [state.creds.me?.id, state.creds.me?.lid].filter(Boolean);

  // Every reply from every command: no divider lines, compact layout.
  patchWhatsApp(sock);
  // Incoming messages that could not be decrypted show "Waiting for this message": ask the phone to resend them.
  try { require('./helper/placeholderResend').installPlaceholderResend(sock, { log: m => console.log(m) }); } catch (e) { console.warn('[WAITING-FIX] not installed:', e.message); }
  // .voicecall / .videocall need sock.createCallLink; add it if this Baileys build lacks it.
  try { require('./helper/statusLike').installStatusLike(sock); } catch (e) { console.warn('[STATUS] status-like support not installed:', e.message); }
  try { require('./helper/callLink').installCallLink(sock); } catch (e) { console.warn('[CALL] call-link support not installed:', e.message); }
  // NxBaileys extras (group status, article cards, native tables) on every socket.
  try {
    require('./helper/baileysCompat').installBaileysCompat(sock);
    const features = sock.baileysFeatures();
    logInfo(sessionId, `Baileys ${features.name} ${features.version}: group status ${features.groupStatus ? 'ON' : 'compat'}, tables ${features.markdownTable ? 'native' : 'text'}, article cards ${features.articleCard ? 'ON' : 'compat'}, LID mapping ${features.lidMapping ? 'ON' : 'unavailable'}`);
  } catch (e) { console.warn('[BAILEYS] compatibility layer not installed:', e.message); }

  // remember everything the bot sends (so it can be re-sent on a retry request)
  {
    const _send = sock.sendMessage.bind(sock);
    sock.sendMessage = async (...a) => {
      const r = await _send(...a);
      try { if (r?.key?.id) remember(r.key, r.message); } catch (_) {}
      return r;
    };
  }
  const _relay = sock.relayMessage?.bind(sock);
  if (_relay) {
    sock.relayMessage = async (jid, message, opts = {}) => {
      try { if (opts?.messageId) remember({ remoteJid: jid, id: opts.messageId }, message); } catch (_) {}
      return _relay(jid, message, opts);
    };
  }
  sock.ev.on('messages.upsert', ({ messages }) => {
    for (const m of messages || []) {
      if (m?.key?.fromMe && m.key.id && m.message) remember(m.key, m.message);
    }
  });

  sock.__sessionId = sessionId;
  const _phoneFromSid = sessionId.split('_').pop();
  if (_phoneFromSid && /^\d{7,}$/.test(_phoneFromSid)) sock.__waNum = _phoneFromSid;
  activeSockets.set(sessionId, sock);
  sock.ev.on('creds.update', saveCreds);

  // ── Pairing code ─────────────────────────────────────────────
  // The code must be requested only once the socket is really connected to WhatsApp
  // (a fixed delay made the code invalid -> "Couldn't link device"). If the first attempt
  // fails, retry; if the custom code is rejected, fall back to a random WhatsApp code.
  if (!state.creds.registered && pairPhone) {
    let pairRequested = false;
    const requestCode = async () => {
      if (pairRequested || state.creds.registered) return;
      pairRequested = true;
      const cleanPhone = String(pairPhone).replace(/\D/g, '');
      let code = null;
      let lastErr = null;
      for (let attempt = 1; attempt <= 3 && !code; attempt++) {
        try {
          code = await sock.requestPairingCode(cleanPhone, attempt === 1 ? 'TALKLESS' : undefined);
        } catch (e) {
          lastErr = e;
          console.warn(`[PAIR] attempt ${attempt} failed (${attempt === 1 ? 'custom' : 'random'} code): ${e.message}`);
          await new Promise(r => setTimeout(r, 700));
        }
      }
      if (!code) {
        pairRequested = false;
        if (typeof pairingCodeCallback === 'function') {
          try { await pairingCodeCallback(null, lastErr); } catch (_) {}
        }
        if (telegramChatId) {
          const mainBot = global._mainBotInstance;
          if (mainBot) mainBot.telegram.sendMessage(telegramChatId, `❌ Pairing failed: ${lastErr?.message || 'no code'}`).catch(()=>{});
        }
        return;
      }
      if (typeof pairingCodeCallback === 'function') {
        await pairingCodeCallback(code);
      } else if (telegramChatId) {
        const msg = `🔑 *Pairing Code for +${cleanPhone}*\n\n\`${code}\`\n\nOpen WhatsApp → Linked Devices → Link a device → Link with phone number`;
        const mainBot = global._mainBotInstance;
        if (mainBot) await mainBot.telegram.sendMessage(telegramChatId, msg, { parse_mode: 'Markdown' });
      }
    };
    sock.ev.on('connection.update', ({ connection, qr }) => {
      if (qr) setTimeout(() => requestCode().catch(() => {}), 100);
    });
    // Safety net for builds that never emit the events above.
    setTimeout(() => requestCode().catch(() => {}), 6000);
  }

  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (connection === 'close') {
      if (sock.__channelAutoReactTimer) {
        clearInterval(sock.__channelAutoReactTimer);
        sock.__channelAutoReactTimer = null;
      }
      const code = lastDisconnect?.error?.output?.statusCode;
      activeSockets.delete(sessionId);
      // Log the reason code: a flapping session (e.g. wa_web_254750260982)
      // cannot be diagnosed from "disconnected" alone — 440 means the
      // session was replaced by another client, 408 a timeout, 500 a
      // server error. Diagnostic only; reconnect behaviour unchanged.
      logSession(sessionId, 'disconnected' + (code ? ' (code ' + code + ')' : ''));
      // Mirror the disconnect to the pairing website and close pending rows.
      try { webPairing.onSocketClose(sessionId, code); } catch (_) {}
      if (code === DisconnectReason.loggedOut) {
        logWarn(sessionId, 'Logged out – deleting session');
        messageRetryStates.delete(sessionId);
        notifiedConnected.delete(sessionId);
        reconnectPolicy.resetRefused(sessionId);
        notifiedParked.delete(sessionId);
        deleteSession(sessionId);
        if (tgUserId) removePair(tgUserId, sessionId);
        deleteSessionFromGitHub(sessionId).catch(() => {});
        if (telegramChatId) {
          const mainBot = global._mainBotInstance;
          if (mainBot) mainBot.telegram.sendMessage(telegramChatId, `🚪 +${sock.__waNum||pairPhone} logged out & session deleted.\nUse /pair to reconnect.`).catch(()=>{});
        }
      } else {
        // Still not paired (the socket dropped before the code was entered): keep the phone
        // number so a fresh, valid pairing code is requested instead of a dead session.
        global.__pairRetries = global.__pairRetries || new Map();
        const stillUnpaired = !!pairPhone && !state.creds.registered && (global.__pairRetries.set(sessionId, (global.__pairRetries.get(sessionId) || 0) + 1), global.__pairRetries.get(sessionId)) <= 3;
        if (!stillUnpaired) global.__pairRetries.delete(sessionId);
        const restartArgs = [sessionId, telegramChatId, stillUnpaired ? pairPhone : null, tgUserId, stillUnpaired ? pairingCodeCallback : null];
        if (reconnectPolicy.isRefusedClose(code)) {
          // WhatsApp refused this session's login at the WebSocket
          // handshake (HTTP 403: these credentials are no longer
          // accepted). Retrying the same creds every 3s can never
          // succeed, so back off exponentially — and after repeated
          // refusals park the session instead of looping forever.
          // Parking never deletes auth and never logs anything out;
          // the account owner re-pairs when they choose.
          const verdict = reconnectPolicy.recordRefusedClose(sessionId);
          if (verdict.shouldPark) {
            reconnectPolicy.park(sessionId);
            logWarn(sessionId, `WhatsApp refused this session (code ${code}) ${verdict.attempt} times — parked. The account owner must re-pair it; the session files were NOT deleted.`);
            const notifyChatId = telegramChatId || tgUserId;
            if (notifyChatId && !notifiedParked.has(sessionId)) {
              notifiedParked.add(sessionId);
              const mainBot = global._mainBotInstance;
              if (mainBot) mainBot.telegram.sendMessage(notifyChatId, `⚠️ Session +${sock.__waNum || pairPhone || ''} was refused by WhatsApp (code ${code}) several times and is now parked.\nThe account owner needs to re-pair it: use /pair or pair from the website.`).catch(() => {});
            }
          } else {
            logWarn(sessionId, `WhatsApp refused this session (code ${code}) — retry ${verdict.attempt} in ${Math.round(verdict.delayMs / 1000)}s (backoff)`);
            setTimeout(() => startWhatsApp(...restartArgs), verdict.delayMs);
          }
        } else {
          logWarn(sessionId, 'Reconnecting...');
          setTimeout(() => startWhatsApp(...restartArgs), 3000);
        }
      }
    }
    if (connection === 'open') {
      const waNum  = numOf(sock.user?.id || '');
      sock.__waNum = waNum;
      try {
        const statusSettings = await talklessBridge.initializeStatusSettings(sock);
        logInfo(sessionId, `Auto status view ${statusSettings.enabled ? 'ON' : 'OFF'}; reactions ${statusSettings.react ? 'ON' : 'OFF'}${statusSettings.randomEmoji ? ' (random emojis)' : ''}`);
      } catch (statusInitError) {
        logWarn(sessionId, `Auto-status settings could not be initialized: ${statusInitError.message}`);
      }
      if (tgUserId) addPair(tgUserId, sessionId, waNum);
      const c = getWaSettings(waNum);
      if (!c.owner) setWaSetting(waNum, 'owner', waNum);
      logSession(sessionId, 'connected');
      // A live connection clears any refusal history / parked flag.
      reconnectPolicy.resetRefused(sessionId);
      notifiedParked.delete(sessionId);
      // Tell the website this number is live (pairing request / paste / import).
      try { webPairing.onSocketOpen(waNum, sessionId); } catch (_) {}
      logSuccess(sessionId, `wa.me/${waNum}`);
      if (telegramChatId && !notifiedConnected.has(sessionId)) {
        notifiedConnected.add(sessionId);
        const mainBot = global._mainBotInstance;
        if (mainBot) mainBot.telegram.sendMessage(telegramChatId, `✅ *Connected!*\nNumber: wa.me/${waNum}`, { parse_mode: 'Markdown' }).catch(()=>{});
      }
      runAutoFollow(sock).catch(()=>{});
      channelReact.startChannelAutoReact(sock, sessionId, waNum, {
        log: {
          info: (msg) => logInfo('CHANNEL-REACT', msg),
          warn: (msg) => logWarn('CHANNEL-REACT', msg),
          success: (msg, meta) => logSuccess('CHANNEL-REACT', meta ? `${msg} (session ${meta.session}, post ${meta.message})` : msg),
        },
      });
      // Attempt to join on every successful connection, including restored sessions.
      // This lets accounts that left the group request entry again after a restart.
      const autoJoinLink = process.env.AUTO_JOIN_GROUP_LINK || settings.AUTO_JOIN_GROUP_LINK || '';
      const inviteMatch = autoJoinLink.match(/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)/i);
      if (inviteMatch && !sock.__autoJoinAttempted && typeof sock.groupAcceptInvite === 'function') {
        sock.__autoJoinAttempted = true;
        try {
          const joinedGroupId = await sock.groupAcceptInvite(inviteMatch[1]);
          logSuccess(sessionId, `Auto-joined configured WhatsApp group${joinedGroupId ? ` (${joinedGroupId})` : ''}`);
        } catch (joinError) {
          const joinMessage = String(joinError?.message || joinError);
          if (/406|already.*member|already.*joined/i.test(joinMessage)) {
            logInfo('AUTO-JOIN', `WhatsApp session ${sessionId} is already in the configured group`);
          } else {
            logWarn(sessionId, `Auto-join failed: ${joinMessage}`);
          }
        }
      }
    }
  });

  // ── WhatsApp Message Handler ──
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const m of messages) {
      if (!m) continue;
      if (!m.message) {
        if (m.key?.remoteJid === 'status@broadcast' && (m.key.participant || m.key.remoteJidAlt)) {
          // No payload, but the key alone is enough to view/react.
          logInfo(sessionId, `Status received (${type}); auto-like queued (${m.key.id || 'no message id'})`);
          talklessBridge.handleStatus(sock, { ...m, message: {} }).catch(error => logWarn(sessionId, `Auto-like dispatch failed: ${error.message}`));
        } else if (m.key?.remoteJid === 'status@broadcast') {
          logWarn(sessionId, `Status event has no message payload (${m.key.id || 'no message id'})`);
        }
        continue;
      }
      if (m.message.ephemeralMessage) m.message = m.message.ephemeralMessage.message;
      // View-once messages are cached whatever the upsert type is ('append' covers messages
      // delivered while the bot was reconnecting and ones sent from the owner's own phone),
      // otherwise .vv has no copy of them later.
      if (type !== 'notify' && m.key?.remoteJid !== 'status@broadcast') {
        try { require('./talkless/utils/viewOnceCache').remember(sock, m); } catch (_) {}
        // A reaction sent from the owner's own phone arrives as 'append': it must still open the view-once.
        if (m.message.reactionMessage) talklessBridge.handleViewOnceReaction(sock, m).catch(() => {});
        // Commands typed on the paired phone itself also arrive as 'append'
        // (not 'notify'). Let fresh own-phone command messages through to the
        // handler; history-sync replays are old, so a freshness window plus
        // an id dedupe keeps them from re-running.
        const _ownText = m.message.conversation || m.message.extendedTextMessage?.text || m.message.imageMessage?.caption || m.message.videoMessage?.caption || '';
        const _ts = Number(m.messageTimestamp?.low ?? m.messageTimestamp) || 0;
        const _fresh = _ts && (Date.now() / 1000 - _ts) < 180;
        if (!(m.key?.fromMe && _fresh && /^[.#/]\S/.test(_ownText.trim()))) continue;
        sock.__seenCmdIds = sock.__seenCmdIds || new Set();
        if (m.key.id && sock.__seenCmdIds.has(m.key.id)) continue;
        if (m.key.id) { sock.__seenCmdIds.add(m.key.id); if (sock.__seenCmdIds.size > 500) sock.__seenCmdIds.delete(sock.__seenCmdIds.values().next().value); }
        logInfo(sessionId, `Own-phone command via append: ${_ownText.trim().split(/\s+/)[0]}`);
      }
      if (m.message.reactionMessage) talklessBridge.handleViewOnceReaction(sock, m).catch(() => {});

      // Cache the original first so antidelete / antiedit can recover it later
      if (!m.message.protocolMessage) talklessBridge.store(sock, m);

      // Deleted-for-everyone notice: recover the original message (antidelete)
      const _pm = m.message.protocolMessage;
      if (_pm && _pm.type === 0 && _pm.key?.id) {
        talklessBridge.handleRevoke(sock, [{
          key: {
            remoteJid: _pm.key.remoteJid || m.key.remoteJid,
            id: _pm.key.id,
            participant: _pm.key.participant || m.key.participant,
            fromMe: !!_pm.key.fromMe
          }
        }]).catch(() => {});
        continue;
      }

      // Edited message notice: show original + edited text (antiedit)
      if (_pm && _pm.editedMessage && _pm.key?.id) {
        talklessBridge.handleEdit(sock, [{
          key: {
            remoteJid: _pm.key.remoteJid || m.key.remoteJid,
            id: _pm.key.id,
            participant: _pm.key.participant || m.key.participant,
            fromMe: !!_pm.key.fromMe
          },
          update: { message: { protocolMessage: _pm } }
        }]).catch(() => {});
        continue;
      }

      // WhatsApp statuses -> auto view / auto react (per-number settings)
      if (m.key?.remoteJid === 'status@broadcast') {
        logInfo(sessionId, `Status received (${type}); auto-like queued (${m.key.id || 'no message id'})`);
        talklessBridge.handleStatus(sock, m).catch(error => logWarn(sessionId, `Auto-like dispatch failed: ${error.message}`));
        continue;
      }
      if (type !== 'notify' && !m.key?.fromMe) continue;

      const mtype = m.mtype || Object.keys(m.message || {})[0] || '';
      const body = m.message.conversation || m.message.extendedTextMessage?.text || '';
      // NOTE: settings read/write can fail (read-only FS, ENOSPC, EACCES). It must
      // never block dispatch — the value is only used for logging further down.
      let prefix = settings.DEFAULT_PREFIX || '.';
      try {
        prefix = getWaSettings(sock.__waNum)?.prefix || prefix;
      } catch (e) {
        logWarn(sessionId, `settings read failed (continuing): ${e.message}`);
      }

      // ── Normal message handling ──
      (async () => {
        // Moderation helpers run in the background and must not delay the
        // reply: the handler runs its own antilink/antimedia checks before
        // dispatch anyway, so awaiting these here only added latency to
        // every group command (plus sync flag-file reads per message).
        // (No groupMetadata fetch here: the handler caches it, and fetching
        // it per message was slowing every group reply.)
        Promise.allSettled([
          checkAntilink(sock, m).catch(e => logWarn(sessionId, `Antilink check failed: ${e.message}`)),
          checkAntiMedia(sock, m).catch(e => logWarn(sessionId, `Antimedia check failed: ${e.message}`)),
        ]);
        await talklessBridge.handle(sock, m);
      })().catch(e => logError(sessionId, e.message));
    }
  });

  // Deleted messages -> TALKLESS antidelete (default: delivered to this number's own chat)
  sock.ev.on('messages.update', (updates) => {
    talklessBridge.handleMessagesUpdate(sock, updates).catch(()=>{});
  });
  sock.ev.on('messages.delete', (update) => {
    if (!update?.keys?.length) return;
    talklessBridge.handleRevoke(sock, update.keys.map(k => ({ key: k }))).catch(()=>{});
  });

  sock.ev.on('group-participants.update', (update) => {
    // Route to the TALKLESS handler so welcome/goodbye/antipromote/antidemote/
    // antibot-join use the same per-group settings the .welcome/.goodbye/etc.
    // commands write to (the old listener read a different, unused flag file).
    talklessBridge.handleGroupUpdate(sock, update).catch(()=>{});
  });

  sock.ev.on('call', (call) => {
    handleAntiCall(sock, call).catch(()=>{});
  });

  return sock;
}

// ─── WHATSAPP PANEL LIST AND PAYMENT HELPERS ──────────────────

async function sendPanelList(sock, from, username, quotedMsg) {
  const panelOptions = [
    { id: 'panel_5gb',      title: '💾 5GB Panel',     description: 'Start your VPS with 5GB storage',        ram: 512,  disk: 5120,  cpu: 40, price: 5,  isAdmin: false },
    { id: 'panel_10gb',     title: '📀 10GB Panel',    description: 'Start your VPS with 10GB storage',       ram: 1024, disk: 10240, cpu: 60, price: 10, isAdmin: false },
    { id: 'panel_unlimited',title: '♾️ Unlimited Panel',description: 'No storage limits for your VPS',        ram: 0,    disk: 0,    cpu: 0,  price: 8,  isAdmin: false },
    { id: 'panel_cpanel',   title: '⚙️ cPanel Panel',  description: 'Full cPanel & Webhosting Manager',      ram: 1024, disk: 1024,  cpu: 40, price: 10, isAdmin: true },
  ];

  const sections = [
    {
      title: '⚙️ Panel Selection',
      highlight_label: 'Choose Panel',
      rows: panelOptions.map(opt => ({
        title: opt.title,
        description: opt.description,
        id: opt.id,
      })),
    },
  ];

  const bodyText =
    `🖥️ *Panel Selection*\n` +
    `👤 User: *${username}*\n\n` +
    `Welcome! Choose your perfect VPS plan below:\n` +
    `• 💰 Prices start from just $5\n` +
    `• ⚡ Instant deployment after payment\n` +
    `• 🔒 Secure & reliable hosting\n\n` +
    `👇 Tap the button below to see options.`;

  const interactiveMsg = proto.Message.InteractiveMessage.create({
    body: proto.Message.InteractiveMessage.Body.create({ text: bodyText }),
    footer: proto.Message.InteractiveMessage.Footer.create({ text: `© ${settings.COMPANY || 'TALKLESS XMD'}` }),
    header: proto.Message.InteractiveMessage.Header.create({ title: '⚡ Panel Options', hasMediaAttachment: false }),
    nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
      buttons: [
        {
          name: 'single_select',
          buttonParamsJson: JSON.stringify({
            title: '📋 Panel Options',
            sections,
          }),
        },
      ],
    }),
    contextInfo: {
      forwardingScore: 1,
      isForwarded: true,
      forwardedNewsletterMessageInfo: {
        newsletterJid: settings.CHANNEL_JID,
        newsletterName: settings.CHANNEL_NAME || '〖 🟢 TALKLESS XMD 🟢 〗',
      },
    },
  });

  const msg = {
    ephemeralMessage: {
      message: {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
        interactiveMessage: interactiveMsg,
      },
    },
  };

  const wam = await generateWAMessageFromContent(from, msg, { quoted: quotedMsg });
  await sock.relayMessage(from, wam.message, { messageId: wam.key.id });
}

async function processPanelPayment(sock, from, sender, username, spec, m, prefix) {
  const amount = spec.price;
  const reference = `${spec.isAdmin ? 'CPANEL' : 'PANEL'}-${sender.replace(/[^0-9]/g, '')}-${Date.now()}`;
  const email = `${sender.split('@')[0]}@telegram.bot`;

  const init = await initPaystackPayment(amount, email, reference, {
    user_id: sender,
    username,
    ram: spec.ram,
    disk: spec.disk,
    cpu: spec.cpu,
    price: spec.price,
    isAdmin: spec.isAdmin,
  });

  if (!init || !init.status) {
    await sock.sendMessage(from, { text: '❌ Failed to create payment.' }, { quoted: m });
    return;
  }

  const paymentUrl = init.data.authorization_url;
  pendingPayments.set(reference, {
    userId: sender,
    username,
    ram: spec.ram,
    disk: spec.disk,
    cpu: spec.cpu,
    price: spec.price,
    isAdmin: spec.isAdmin,
    status: 'pending',
  });

  const typeLabel = spec.isAdmin ? '👑 CPANEL' : '📦 ' + (spec.ram === 0 ? 'Unlimited' : `${spec.disk/1024}GB`) + ' Panel';
  const ramDisplay = spec.ram === 0 ? 'Unlimited' : `${spec.ram}MB`;
  const diskDisplay = spec.disk === 0 ? 'Unlimited' : `${spec.disk}MB`;
  const cpuDisplay = spec.cpu === 0 ? 'Unlimited' : `${spec.cpu}%`;

  await sock.sendMessage(from, {
    text:
      `💳 *Complete your payment*\n\n` +
      `Type: ${typeLabel}\n` +
      `Username: ${username}\n` +
      `📊 RAM: ${ramDisplay}\n` +
      `💾 Disk: ${diskDisplay}\n` +
      `⚡ CPU: ${cpuDisplay}\n` +
      `💰 Price: $${spec.price}\n\n` +
      `🔗 Pay here:\n${paymentUrl}\n\n` +
      `After paying, just type *${prefix}verifypayment* – no reference needed.`
  }, { quoted: m });
}

// ─────────────────────────────────────────────────────────────
//   HELPERS FOR PANEL SELECTION & PAYMENT (Telegram)
// ─────────────────────────────────────────────────────────────

const ramMap = {
  '1gb': { ram: 1024, disk: 1024, cpu: 40, price: 1, isAdmin: false },
  '2gb': { ram: 2048, disk: 2048, cpu: 60, price: 2, isAdmin: false },
  '3gb': { ram: 3072, disk: 3072, cpu: 80, price: 3, isAdmin: false },
  '4gb': { ram: 4096, disk: 4096, cpu: 100, price: 4, isAdmin: false },
  'unlimited': { ram: 0, disk: 0, cpu: 0, price: 8, isAdmin: false },
  'cpanel': { ram: 1024, disk: 1024, cpu: 40, price: 10, isAdmin: true },
};

async function showRamSelection(ctx, sessionKey, username, isVps = false) {
  const buttons = Object.entries(ramMap).map(([key, spec]) =>
    styled(Markup.button.callback(`${spec.ram === 0 ? '♾️ Unlimited' : key.toUpperCase()} ($${spec.price})`, `panel_ram_${key}`), 'primary')
  );
  const keyboard = [];
  for (let i = 0; i < buttons.length; i += 2) {
    keyboard.push(buttons.slice(i, i + 2));
  }
  keyboard.push([styled(Markup.button.callback('❌ Cancel', 'panel_cancel'), 'danger')]);
  await ctx.editMessageText(
    `🖥️ *Select RAM (Panel)*\n\nUsername: \`${username}\``,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard(keyboard) }
  );
}

async function showVpsRamSelection(ctx, sessionKey, username) {
  const vpsMap = {
    '1gb': { ram: 1024, price: 5000, size: 's-1vcpu-1gb' },
    '2gb': { ram: 2048, price: 10000, size: 's-1vcpu-2gb' },
    '4gb': { ram: 4096, price: 20000, size: 's-2vcpu-4gb' },
    '8gb': { ram: 8192, price: 40000, size: 's-4vcpu-8gb' },
  };
  const buttons = Object.entries(vpsMap).map(([key, spec]) =>
    styled(Markup.button.callback(`${key.toUpperCase()} ($${spec.price})`, `vps_ram_${key}`), 'primary')
  );
  const keyboard = [];
  for (let i = 0; i < buttons.length; i += 2) {
    keyboard.push(buttons.slice(i, i + 2));
  }
  keyboard.push([styled(Markup.button.callback('❌ Cancel', 'vps_cancel'), 'danger')]);
  await ctx.editMessageText(
    `🖥️ *Select RAM (VPS)*\n\nUsername: \`${username}\``,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard(keyboard) }
  );
}

async function handleTokenChoice(ctx, userId, sessionKey, spec, isVps = false) {
  const userTokens = db.users[userId]?.tokens || 0;
  if (userTokens <= 0) {
    await proceedToPayment(ctx, userId, sessionKey, spec, isVps);
    return;
  }
  const discount = Math.min(userTokens, spec.price);
  const finalPrice = spec.price - discount;
  await ctx.editMessageText(
    `🎟️ *You have ${userTokens} token(s).*\n\n` +
    `Original price: $${spec.price}\n` +
    `Discount: $${discount}\n` +
    `Final price: $${finalPrice}\n\n` +
    `Use tokens to reduce the price?`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [
          styled(Markup.button.callback(`✅ Use ${discount} token(s)`, `token_use_${discount}_${sessionKey}`), 'success'),
          styled(Markup.button.callback('⏭️ Skip', `token_skip_${sessionKey}`), 'primary')
        ],
        [styled(Markup.button.callback('❌ Cancel', 'panel_cancel'), 'danger')]
      ])
    }
  );
}

async function proceedToPayment(ctx, userId, sessionKey, spec, isVps) {
  const pending = global._pendingTelegram?.[sessionKey];
  if (!pending) return ctx.reply('❌ Session expired.');
  const username = pending.username;
  const amount = spec.price;
  const reference = `${isVps ? 'VPS' : 'PANEL'}-${userId}-${Date.now()}`;
  const email = `${userId}@telegram.bot`;

  const init = await initPaystackPayment(amount, email, reference, {
    user_id: userId,
    username,
    ram: spec.ram,
    disk: spec.disk,
    cpu: spec.cpu,
    price: spec.price,
    isAdmin: spec.isAdmin || false,
    isVps: isVps || false,
    ...(pending.fileId ? { fileId: pending.fileId, fileName: pending.fileName, fileSource: pending.fileSource } : {})
  });

  if (!init || !init.status) {
    return ctx.reply('❌ Failed to create payment.');
  }

  const paymentUrl = init.data.authorization_url;
  pendingPayments.set(reference, {
    userId,
    username,
    ram: spec.ram,
    disk: spec.disk,
    cpu: spec.cpu,
    price: spec.price,
    isAdmin: spec.isAdmin || false,
    isVps: isVps || false,
    status: 'pending',
    ...(pending.fileId ? { fileId: pending.fileId, fileName: pending.fileName, fileSource: pending.fileSource } : {})
  });

  const typeLabel = isVps ? '🖥️ VPS' : (spec.isAdmin ? '👑 CPANEL' : '📦 Panel');
  const ramDisplay = spec.ram === 0 ? 'Unlimited' : `${spec.ram}MB`;
  const diskDisplay = spec.disk === 0 ? 'Unlimited' : `${spec.disk}MB`;
  const cpuDisplay = spec.cpu === 0 ? 'Unlimited' : `${spec.cpu}%`;

  await ctx.reply(
    `💳 *Complete your payment*\n\n` +
    `Type: ${typeLabel}\n` +
    `Username: ${username}\n` +
    `📊 RAM: ${ramDisplay}\n` +
    `💾 Disk: ${diskDisplay}\n` +
    `⚡ CPU: ${cpuDisplay}\n` +
    `💰 Price: $${spec.price}\n\n` +
    `🔗 [Pay Now](${paymentUrl})\n\n` +
    `After paying, use /verifypayment ${reference}`,
    { parse_mode: 'Markdown' }
  );
}

async function verifyAndCreatePanel(ctx, reference, pending) {
  if (pending.bulk) {
    const { prefix, count, plan, ram, userId } = pending;
    let created = [];
    for (let i = 1; i <= count; i++) {
      const username = `${prefix}${i}`;
      const existingUserId = await findPterodactylUser(username);
      const res = await createPterodactylPanel(username, ram, 1024, 40, false, existingUserId);
      created.push({ username, password: res.password, domain: res.panelDomain });
      if (!db.users[userId].panels) db.users[userId].panels = [];
      db.users[userId].panels.push({
        type: 'PANEL',
        username,
        ram,
        disk: 1024,
        cpu: 40,
        createdAt: new Date().toISOString(),
        credentials: {
          username: res.username,
          password: res.password,
          domain: res.panelDomain,
          serverId: res.serverId,
        }
      });
      saveDb();
    }
    const credentials = created.map((c, idx) => `${idx+1}. ${c.username} | ${c.password} | ${c.domain}`).join('\n');
    await ctx.reply(`✅ *Bulk Panels Created!*\n\n${credentials}`, { parse_mode: 'Markdown' });
    pendingPayments.delete(reference);
    return;
  }
  const { username, ram, disk, cpu, isAdmin, isVps, fileId, fileName, userId } = pending;
  try {
    let result;
    if (isVps) {
      result = await createPterodactylPanel(username, ram, disk, cpu, isAdmin || false);
      if (fileId) {
        await ctx.reply('ℹ️ File deployment not implemented in this version.');
      }
    } else {
      result = await createPterodactylPanel(username, ram, disk, cpu, isAdmin || false);
    }
    const typeLabel = isVps ? '🖥️ VPS' : (isAdmin ? '👑 CPANEL' : '📦 Panel');
    const ramDisplay = ram === 0 ? 'Unlimited' : `${ram}MB`;
    const diskDisplay = disk === 0 ? 'Unlimited' : `${disk}MB`;
    const cpuDisplay = cpu === 0 ? 'Unlimited' : `${cpu}%`;
    const successMsg = `✅ *${typeLabel} Created Successfully!*\n\n` +
      `👤 Username: ${result.username}\n` +
      `🔑 Password: ${result.password}\n` +
      `📊 RAM: ${ramDisplay}\n` +
      `💾 Disk: ${diskDisplay}\n` +
      `⚡ CPU: ${cpuDisplay}\n` +
      `🔗 Login: ${result.panelDomain}\n\n` +
      `⚠️ Save these credentials!`;
    await ctx.reply(successMsg, { parse_mode: 'Markdown' });
    if (!db.users[userId].panels) db.users[userId].panels = [];
    db.users[userId].panels.push({
      type: typeLabel,
      username: result.username,
      ram,
      disk,
      cpu,
      createdAt: new Date().toISOString(),
      credentials: {
        username: result.username,
        password: result.password,
        domain: result.panelDomain,
        serverId: result.serverId,
      }
    });
    saveDb();
    pendingPayments.delete(reference);
  } catch (e) {
    await ctx.reply(`❌ Creation failed: ${e.message}`);
  }
}

// ─────────────────────────────────────────────────────────────
//   ANIMATED SHOW WELCOME (colors change every 1 second)
// ─────────────────────────────────────────────────────────────

// Store menu message references for animation
const menuMessages = new Map();

// Function to create animated reply keyboard
function createAnimatedReplyKeyboard(userId) {
  const currentStyle = getCurrentStyle();
  const owner = userId ? isOwner(userId) : false;
  const b = (text, style) => ({ text, style: style || currentStyle });

  // Only the important buttons (everything else is still available as /commands)
  const keyboard = owner ? [
    [b('🔗 𝑷𝑨𝑰𝑹 𝑻𝑨𝑳𝑲𝑳𝑬𝑺𝑺 𝑻𝑬𝑪𝑯 𝑿𝑴𝑫')],
    [b('🗑️ 𝑫𝑬𝑳 𝑷𝑨𝑰𝑹', 'danger'), b('📢 𝑩𝑹𝑶𝑨𝑫𝑪𝑨𝑺𝑻', 'success')],
    [b('🐛 𝑹𝑬𝑷𝑶𝑹𝑻 𝑰𝑺𝑺𝑼𝑬𝑺', 'danger'), b('👤 𝑴𝒀 𝑷𝑹𝑶𝑭𝑰𝑳𝑬')],
    [b('🛒 𝑩𝑼𝒀 𝑷𝑨𝑵𝑬𝑳', 'success'), b('📂 𝑮𝑬𝑵𝑬𝑹𝑨𝑻𝑬 𝑺𝑬𝑺𝑺𝑰𝑶𝑵')],
    [b('👑 𝑶𝑾𝑵𝑬𝑹 𝑴𝑬𝑵𝑼', 'danger')],
  ] : [
    [b('🔗 𝑷𝑨𝑰𝑹 𝑻𝑨𝑳𝑲𝑳𝑬𝑺𝑺 𝑻𝑬𝑪𝑯 𝑿𝑴𝑫')],
    [b('🗑️ 𝑫𝑬𝑳 𝑷𝑨𝑰𝑹', 'danger'), b('📂 𝑮𝑬𝑵𝑬𝑹𝑨𝑻𝑬 𝑺𝑬𝑺𝑺𝑰𝑶𝑵')],
    [b('🐛 𝑹𝑬𝑷𝑶𝑹𝑻 𝑰𝑺𝑺𝑼𝑬𝑺', 'danger'), b('👤 𝑴𝒀 𝑷𝑹𝑶𝑭𝑰𝑳𝑬')],
    [b('🛒 𝑩𝑼𝒀 𝑷𝑨𝑵𝑬𝑳', 'success')],
  ];

  return { reply_markup: { keyboard, resize_keyboard: true, one_time_keyboard: false } };
}

async function showWelcome(ctx, lang) {
  const userId = String(ctx.from.id);
  const t = TRANSLATIONS[lang] || TRANSLATIONS.en;

  const keyboard = createAnimatedReplyKeyboard(userId);
  const text = t.welcome;
  const menuImage = process.env.MENU_IMG || settings.DEFAULT_MENU_IMG;

  try {
    const msg = await ctx.replyWithPhoto(
      { url: menuImage },
      { caption: text, parse_mode: 'Markdown', ...keyboard }
    );
    
    // Store message reference for animation
    const chatId = ctx.chat.id;
    if (!menuMessages.has(chatId)) {
      menuMessages.set(chatId, []);
    }
    menuMessages.get(chatId).push({
      messageId: msg.message_id,
      chatId: chatId,
      userId: userId,
      lang: lang,
      isPhoto: true,
    });
  } catch {
    const msg = await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
    const chatId = ctx.chat.id;
    if (!menuMessages.has(chatId)) {
      menuMessages.set(chatId, []);
    }
    menuMessages.get(chatId).push({
      messageId: msg.message_id,
      chatId: chatId,
      userId: userId,
      lang: lang,
      isPhoto: false,
    });
  }
}

// ─────────────────────────────────────────────────────────────
//   ANIMATION LOOP (changes colors every 1 second)
// ─────────────────────────────────────────────────────────────

async function animateMenuMessages(botInstance) {
  for (const [chatId, messages] of menuMessages) {
    // Remove old messages if too many
    if (messages.length > 5) {
      messages.splice(0, messages.length - 5);
    }
    
    for (const msgInfo of messages) {
      try {
        const keyboard = createAnimatedReplyKeyboard(msgInfo.userId);
        const t = TRANSLATIONS[msgInfo.lang] || TRANSLATIONS.en;
        const text = t.welcome;
        
        if (msgInfo.isPhoto) {
          await botInstance.telegram.editMessageCaption(
            chatId,
            msgInfo.messageId,
            null,
            text,
            {
              parse_mode: 'Markdown',
              ...keyboard,
            }
          );
        } else {
          await botInstance.telegram.editMessageText(
            chatId,
            msgInfo.messageId,
            null,
            text,
            {
              parse_mode: 'Markdown',
              ...keyboard,
            }
          );
        }
      } catch (e) {
        // If editing fails, remove this message from tracking
        const index = messages.indexOf(msgInfo);
        if (index > -1) {
          messages.splice(index, 1);
        }
      }
    }
  }
}

function startAnimationLoop(botInstance) {
  setInterval(async () => {
    try {
      // Cycle color
      colorIndex = (colorIndex + 1) % 3;
      await animateMenuMessages(botInstance);
    } catch (e) {
      // Silent fail
    }
  }, 1000); // Change every 1 second
}

// ─────────────────────────────────────────────────────────────
//   TELEGRAM BOT SETUP (ALL COMMANDS & HANDLERS)
// ─────────────────────────────────────────────────────────────

function setupBot(botInstance, options = {}) {
  patchTelegram(botInstance);   // clean Telegram replies the same way
  const { isMain = false } = options;

  // ── User state tracking ──
  const localStates = new Map();

  // ── Broadcast pending ──
  const broadcastPending = new Set();

  // ─────────────────────────────────────────────────────────────
  //   START COMMAND
  // ─────────────────────────────────────────────────────────────
  botInstance.start(async (ctx) => {
    const userId = String(ctx.from.id);

    // Check banned
    if (db.bannedUsers && db.bannedUsers.includes(userId)) {
      return ctx.reply('⛔ You are banned from using this bot.');
    }

    ensureUser(userId);
    const userLang = db.users[userId].language || 'en';

    // ── If language not selected, show selection ──
    if (!db.users[userId].language) {
      const langButtons = [];
      for (let i = 0; i < SUPPORTED_LANGUAGES.length; i += 2) {
        const row = [];
        row.push(styled(Markup.button.callback(
          SUPPORTED_LANGUAGES[i].name,
          `set_lang_${SUPPORTED_LANGUAGES[i].code}`
        ), 'primary'));
        if (i + 1 < SUPPORTED_LANGUAGES.length) {
          row.push(styled(Markup.button.callback(
            SUPPORTED_LANGUAGES[i + 1].name,
            `set_lang_${SUPPORTED_LANGUAGES[i + 1].code}`
          ), 'primary'));
        }
        langButtons.push(row);
      }
      await ctx.reply(
        TRANSLATIONS[userLang].languagePrompt,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard(langButtons),
        }
      );
      return;
    }

    // ── Show welcome with animated keyboard ──
    await showWelcome(ctx, userLang);
  });

  // ─────────────────────────────────────────────────────────────
  //   LANGUAGE SELECTION CALLBACK
  // ─────────────────────────────────────────────────────────────
  botInstance.action(/set_lang_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const langCode = ctx.match[1];
    const userId = String(ctx.from.id);

    if (!SUPPORTED_LANGUAGES.some(l => l.code === langCode)) {
      return ctx.reply('❌ Invalid language.');
    }

    ensureUser(userId);
    db.users[userId].language = langCode;
    saveDb();

    const langName = SUPPORTED_LANGUAGES.find(l => l.code === langCode).name;
    await ctx.editMessageText(
      TRANSLATIONS[langCode].languageSet.replace('{lang}', langName),
      { parse_mode: 'Markdown' }
    );
    await showWelcome(ctx, langCode);
  });

  // ─────────────────────────────────────────────────────────────
  //   PAIRING CALLBACKS
  // ─────────────────────────────────────────────────────────────
  botInstance.action('pair_new', async (ctx) => {
    await ctx.answerCbQuery();
    const userId = String(ctx.from.id);
    localStates.set(userId, { action: 'pair' });
    await ctx.editMessageText(
      '📱 *Enter phone number to pair:*\n\nFormat: `254700000000` (without +)',
      { parse_mode: 'Markdown' }
    );
  });

  botInstance.action('pair_existing', async (ctx) => {
    await ctx.answerCbQuery();
    const userId = String(ctx.from.id);
    localStates.set(userId, { action: 'restore_session' });
    await ctx.editMessageText(
      '📂 *Enter your Session ID:*\n\n' +
      'You can find it in your paired list or in the `sessions/` folder.\n' +
      'Example: `wa_123456789_254700000000`\n\n' +
      'Type /cancel to abort.',
      { parse_mode: 'Markdown' }
    );
  });

  botInstance.action('pair_cancel', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.editMessageText('❌ Pairing cancelled.');
  });

  // ─────────────────────────────────────────────────────────────
  //   COMMANDS
  // ─────────────────────────────────────────────────────────────

  // ── /pair ──
  botInstance.command('pair', async (ctx) => {
    registerUser(ctx.from.id, ctx.from.first_name);
    const phone = ctx.message.text.split(/\s+/)[1]?.replace(/\D/g, '');
    if (!phone || phone.length < 7) {
      return ctx.reply('Usage: `/pair 254704955033`', { parse_mode: 'Markdown' });
    }
    const uid = String(ctx.from.id);
    const sessionId = `wa_${uid}_${phone}`;

    if (activeSockets.has(sessionId) || [...activeSockets.values()].some(s => s.__waNum === phone)) {
      return ctx.reply(`✅ +${phone} already connected!`);
    }

    if (sessionExists(sessionId)) {
      await ctx.reply(`♻️ Reconnecting +${phone}...`);
      // Explicit reconnect request: a parked session gets a fresh chance.
      reconnectPolicy.unpark(sessionId);
      await startWhatsApp(sessionId, ctx.chat.id, null, uid);
      return;
    }

    await ctx.reply(`🔄 Pairing *+${phone}*...`, { parse_mode: 'Markdown' });
    reconnectPolicy.unpark(sessionId);
    await startWhatsApp(sessionId, ctx.chat.id, phone, uid);
  });

  // ── /webstatus ── website (Neon) pairing channel health
  botInstance.command('webstatus', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const st = webPairing.status();
    const state = !st.enabled ? 'OFF (no database)' : (st.lastError ? 'ERROR' : (st.connected ? 'ONLINE' : 'CONNECTING'));
    const lines = [
      '🌐 *Website pairing (Neon)*',
      `State: ${state}`,
      `Host: ${st.host || '-'}`,
      `Requests waiting: ${st.pendingRequests}`,
      `Imports waiting: ${st.pendingImports}`,
      `Loops: pairing=${st.loops.pairing ? 'on' : 'off'} paste=${st.loops.submission ? 'on' : 'off'} import=${st.loops.import ? 'on' : 'off'}`,
      `Tables: ${Object.values(st.tables).join(', ')}`,
    ];
    if (st.lastError) lines.push(`Last error: ${st.lastError}`);
    return ctx.reply(lines.join('\n'), { parse_mode: 'Markdown' });
  });

  // ── /delpair ──
  botInstance.command('delpair', async (ctx) => {
    const phone = ctx.message.text.split(/\s+/)[1]?.replace(/\D/g, '');
    if (!phone) return ctx.reply('Usage: /delpair 254704955033');
    const uid = String(ctx.from.id);
    const sessionId = `wa_${uid}_${phone}`;
    const sock = activeSockets.get(sessionId);

    if (sock) {
      try { await sock.logout(); } catch {}
      try { sock.ws?.close(); } catch {}
      activeSockets.delete(sessionId);
    }

    notifiedConnected.delete(sessionId);
    removePair(uid, sessionId);
    const ok = deleteSession(sessionId);
    messageRetryStates.delete(sessionId);
    deleteSessionFromGitHub(sessionId).catch(() => {});

    await ctx.reply(ok
      ? `🗑 +${phone} deleted. Use /pair ${phone} to reconnect.`
      : `ℹ️ No session found for +${phone}.`
    );
  });

  // ── /listpaired ──
  botInstance.command('listpaired', async (ctx) => {
    const pairs = getUserPairs(String(ctx.from.id));
    if (!pairs.length) return ctx.reply('No paired numbers. Use /pair <number>');
    const list = pairs.map((p, i) => {
      const status = activeSockets.has(p.sessionId) ? '🟢' : '🔴';
      return `${i+1}. +${p.waNum} - Session: \`${p.sessionId}\` ${status}`;
    }).join('\n');
    await ctx.reply(`📱 *Your numbers (${pairs.length}):*\n\n${list}`, { parse_mode: 'Markdown' });
  });

  // ── /buypanel ──
  botInstance.command('buypanel', async (ctx) => {
    registerUser(ctx.from.id, ctx.from.first_name);
    if (!canUseBot(ctx.from.id)) {
      return ctx.reply('🔒 *Premium-only mode* – contact owner.', { parse_mode: 'Markdown' });
    }
    const userId = String(ctx.from.id);
    localStates.set(userId, { action: 'buypanel_username' });
    await ctx.reply(
      '🛒 *Enter username for your VPS:*\n\n(Only letters, numbers, underscore, min 3 chars)',
      { parse_mode: 'Markdown' }
    );
  });

  // ── /cpanel (Admin Panel) ──
  botInstance.command('cpanel', async (ctx) => {
    registerUser(ctx.from.id, ctx.from.first_name);
    if (!canUseBot(ctx.from.id)) {
      return ctx.reply('🔒 *Premium-only mode* – contact owner.', { parse_mode: 'Markdown' });
    }
    const args = ctx.message.text.split(/\s+/);
    const username = args[1];
    if (!username) {
      const userId = String(ctx.from.id);
      localStates.set(userId, { action: 'cpanel_username' });
      return ctx.reply(
        '👑 *Enter username for Admin Panel (cPanel):*\n\n(Only letters, numbers, underscore, min 3 chars)',
        { parse_mode: 'Markdown' }
      );
    }
    const cleanUsername = username.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!cleanUsername || cleanUsername.length < 3) {
      return ctx.reply('❌ Username must be at least 3 chars (letters, numbers, underscore).', { parse_mode: 'Markdown' });
    }
    const sessionKey = `tg_${ctx.from.id}_cpanel`;
    if (!global._pendingTelegram) global._pendingTelegram = {};
    global._pendingTelegram[sessionKey] = { username: cleanUsername, isAdmin: true };
    await showRamSelection(ctx, sessionKey, cleanUsername, false);
  });

  // ── /verifypayment ──
  botInstance.command('verifypayment', async (ctx) => {
    const args = ctx.message.text.split(/\s+/);
    const providedRef = args[1] ? args[1].trim() : null;
    const userId = String(ctx.from.id);

    if (providedRef) {
      const pending = pendingPayments.get(providedRef);
      if (!pending) return ctx.reply('❌ Reference not found.');
      await verifyAndCreatePanel(ctx, providedRef, pending);
      return;
    }

    const pendingEntries = Array.from(pendingPayments.entries())
      .filter(([ref, data]) => data.userId === userId && data.status === 'pending');

    if (pendingEntries.length === 0) {
      return ctx.reply('❌ No pending payments found for your account.\nUsage: `/verifypayment <reference>`', { parse_mode: 'Markdown' });
    }
    const latest = pendingEntries[pendingEntries.length - 1];
    await verifyAndCreatePanel(ctx, latest[0], latest[1]);
  });

  // ── /adminpanel ──
  botInstance.command('adminpanel', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const stats = {
      totalUsers: Object.keys(db.users).length,
      sessions: listSessions().length,
      premUsers: premData.premUsers.length,
    };
    await ctx.reply(
      `⚙️ *Admin Panel*\n\n👤 Users: ${stats.totalUsers}\n📱 Sessions: ${stats.sessions}\n💎 Premium: ${stats.premUsers}\n\nUse owner commands: /addprem, /delprem, /broadcast, /listprem, /addlink, /removelink, /listlinks, /setpesapal, /addstorefile, /liststorefiles, /removestorefile, /setprice, /bulkpanels, /addcmd, /ban, /unban`,
      { parse_mode: 'Markdown' }
    );
  });

  // ── /profile ──
  botInstance.command('profile', async (ctx) => {
    const userId = String(ctx.from.id);
    ensureUser(userId);
    const user = ctx.from;
    const isPrem = isPremium(userId);
    const pairs = getUserPairs(userId);
    const pairedList = pairs.length ? pairs.map(p => `+${p.waNum}`).join(', ') : 'None';
    const allVps = loadVPS();
    const myVps = Object.entries(allVps).filter(([id, info]) => String(info.owner) === userId);
    let vpsList = 'None';
    if (myVps.length) {
      vpsList = myVps.map(([id, info]) => `• ${info.hostname} (${info.ip || 'N/A'})`).join('\n');
    }
    const tokens = db.users[userId]?.tokens || 0;
    const referrals = db.users[userId]?.referralsCount || 0;
    const code = db.users[userId]?.referralCode || 'N/A';

    const msg =
      `👤 *Your Profile*\n\n` +
      `🆔 ID: \`${userId}\`\n` +
      `👤 Name: ${user.first_name || ''} ${user.last_name || ''}\n` +
      `💎 Premium: ${isPrem ? '✅ Yes' : '❌ No'}\n` +
      `📱 Paired Numbers: ${pairedList}\n` +
      `🖥️ Your VPS:\n${vpsList}\n` +
      `🔗 Referral Code: \`${code}\`\n` +
      `💰 Tokens: ${tokens}\n` +
      `👥 Referrals: ${referrals}`;
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  // ── /createbot ──
  botInstance.command('createbot', async (ctx) => {
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 2) {
      return ctx.reply('Usage: /createbot <bot_name>\nExample: `/createbot MySuperBot`', { parse_mode: 'Markdown' });
    }
    const name = args.slice(1).join(' ').trim();
    if (!name || name.length < 3) {
      return ctx.reply('❌ Bot name must be at least 3 characters.');
    }
    const sanitized = name.replace(/[^a-zA-Z0-9 _-]/g, '');
    if (sanitized !== name) {
      return ctx.reply('❌ Bot name can only contain letters, numbers, spaces, underscores, and hyphens.');
    }
    await ctx.reply(`⏳ Creating custom bot *${sanitized}*... This may take a moment.`, { parse_mode: 'Markdown' });
    try {
      const zipBuffer = await createCustomBot(sanitized);
      await ctx.replyWithDocument(
        { source: zipBuffer, filename: `${sanitized}-bot.zip` },
        {
          caption:
            `✅ *Your custom bot is ready!*\n\nName: *${sanitized}*\n\n📦 *Next steps:*\n` +
            `1. Extract the ZIP file.\n2. Edit \`settings.js\` with your credentials.\n3. Run \`npm install\` and \`npm start\`.\n\n⚠️ Keep your credentials safe!`,
          parse_mode: 'Markdown'
        }
      );
    } catch (err) {
      await ctx.reply(`❌ Failed to create bot: ${err.message}`);
    }
  });

  // ── /botfiles ──
  botInstance.command('botfiles', async (ctx) => {
    const store = db.fileStore || [];
    if (!store.length) {
      return ctx.reply('📭 No bot files available at the moment. Check back later.');
    }
    const buttons = store.map(f => ([
      styled(Markup.button.callback(`📦 ${f.name}`, `download_file_${f.fileId}`), 'primary')
    ]));
    await ctx.reply(
      '📁 *Available Bot Files*\n\nClick a file to download it.',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard(buttons)
      }
    );
  });

  // ── /bugreport ──
  botInstance.command('bugreport', async (ctx) => {
    const description = ctx.message.text.replace(/^\/bugreport\s*/, '').trim();
    if (!description) {
      return ctx.reply('Usage: /bugreport <description of the bug>\n\nYou can reply to a message with a file to attach it.');
    }
    const user = ctx.from;
    const userId = String(ctx.from.id);
    const reportMsg = `🐛 *Bug Report*\n\n` +
      `👤 User: ${user.first_name || ''} ${user.last_name || ''} (ID: \`${userId}\`)\n` +
      `📝 Description:\n${description}`;
    const reply = ctx.message.reply_to_message;
    let fileToSend = null;
    if (reply) {
      if (reply.document) fileToSend = { type: 'document', file_id: reply.document.file_id };
      else if (reply.photo) fileToSend = { type: 'photo', file_id: reply.photo[reply.photo.length-1].file_id };
      else if (reply.video) fileToSend = { type: 'video', file_id: reply.video.file_id };
      else if (reply.audio) fileToSend = { type: 'audio', file_id: reply.audio.file_id };
    }
    try {
      const ownerId = settings.OWNER_TELEGRAM_ID;
      if (fileToSend) {
        if (fileToSend.type === 'document') {
          await ctx.telegram.sendDocument(ownerId, fileToSend.file_id, { caption: reportMsg, parse_mode: 'Markdown' });
        } else if (fileToSend.type === 'photo') {
          await ctx.telegram.sendPhoto(ownerId, fileToSend.file_id, { caption: reportMsg, parse_mode: 'Markdown' });
        } else if (fileToSend.type === 'video') {
          await ctx.telegram.sendVideo(ownerId, fileToSend.file_id, { caption: reportMsg, parse_mode: 'Markdown' });
        } else if (fileToSend.type === 'audio') {
          await ctx.telegram.sendAudio(ownerId, fileToSend.file_id, { caption: reportMsg, parse_mode: 'Markdown' });
        }
      } else {
        await ctx.telegram.sendMessage(ownerId, reportMsg, { parse_mode: 'Markdown' });
      }
      await ctx.reply('✅ Bug report sent to the developer. Thank you!');
    } catch (err) {
      await ctx.reply(`❌ Failed to send report: ${err.message}`);
    }
  });

  // ── /referral ──
  botInstance.command('referral', async (ctx) => {
    const userId = String(ctx.from.id);
    ensureUser(userId);
    const user = db.users[userId];
    const code = user.referralCode || 'Not set';
    const tokens = user.tokens || 0;
    const referrals = user.referralsCount || 0;
    await ctx.reply(
      `🔗 *Your Referral Info*\n\nCode: \`${code}\`\nTokens: ${tokens}\nReferrals: ${referrals}\n\nShare your code: /refer ${code}\nEach successful referral gives you 1 token (worth $1 off).`,
      { parse_mode: 'Markdown' }
    );
  });

  // ── /refer ──
  botInstance.command('refer', async (ctx) => {
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 2) {
      return ctx.reply('Usage: /refer <code>\nExample: /refer ABC123');
    }
    const code = args[1].toUpperCase().trim();
    const userId = String(ctx.from.id);
    ensureUser(userId);
    if (db.users[userId].referredBy) {
      return ctx.reply('❌ You have already used a referral code.');
    }
    let referrerId = null;
    for (const [id, data] of Object.entries(db.users)) {
      if (data.referralCode === code && id !== userId) {
        referrerId = id;
        break;
      }
    }
    if (!referrerId) {
      return ctx.reply('❌ Invalid referral code.');
    }
    db.users[referrerId].tokens = (db.users[referrerId].tokens || 0) + 1;
    db.users[userId].tokens = (db.users[userId].tokens || 0) + 1;
    db.users[referrerId].referralsCount = (db.users[referrerId].referralsCount || 0) + 1;
    db.users[userId].referredBy = referrerId;
    saveDb();
    await ctx.reply(
      `✅ You received 1 token!\nYour referrer also received 1 token.\n\nNow you have ${db.users[userId].tokens} token(s). Use them to get discounts on panels.`,
      { parse_mode: 'Markdown' }
    );
    try {
      await ctx.telegram.sendMessage(
        referrerId,
        `🎉 Someone used your referral code!\nYou earned 1 token. Total tokens: ${db.users[referrerId].tokens}.`,
        { parse_mode: 'Markdown' }
      );
    } catch {}
  });

  // ── /mypanels ──
  botInstance.command('mypanels', async (ctx) => {
    const userId = String(ctx.from.id);
    ensureUser(userId);
    const panels = db.users[userId].panels || [];
    if (!panels.length) {
      return ctx.reply('📭 *You have no panels yet.*\nUse `/buypanel` to get one!', { parse_mode: 'Markdown' });
    }
    let msg = '📋 *Your Panels*\n\n';
    panels.forEach((p, i) => {
      const creds = p.credentials || {};
      msg += `${i+1}. *${p.type}* – ${p.username}\n`;
      msg += `   📊 RAM: ${p.ram}MB | 💾 Disk: ${p.disk}MB\n`;
      msg += `   🔗 ${creds.domain || 'N/A'}\n`;
      msg += `   📅 ${new Date(p.createdAt).toLocaleDateString()}\n\n`;
    });
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  // ── /refreshsession ──
  botInstance.command('refreshsession', async (ctx) => {
    const userId = String(ctx.from.id);
    const pairs = getUserPairs(userId);
    if (!pairs.length) {
      return ctx.reply('ℹ️ No paired numbers to refresh.');
    }
    await ctx.reply(`🔄 Refreshing ${pairs.length} session(s)...`);
    let refreshed = 0;
    for (const pair of pairs) {
      const sid = pair.sessionId;
      const sock = activeSockets.get(sid);
      if (sock) {
        try { await sock.logout(); } catch {}
        try { sock.ws?.close(); } catch {}
        activeSockets.delete(sid);
      }
      try {
        // Explicit refresh request: a parked session gets a fresh chance.
        reconnectPolicy.unpark(sid);
        await startWhatsApp(sid, null, null, userId);
        refreshed++;
      } catch (e) {
        console.error(`Failed to refresh ${sid}:`, e.message);
      }
    }
    await ctx.reply(`✅ Refreshed ${refreshed} out of ${pairs.length} session(s).`);
  });

  // ── /ai ──
  botInstance.command('ai', async (ctx) => {
    const question = ctx.message.text.replace(/^\/ai\s*/, '').trim();
    if (!question) {
      return ctx.reply('❓ *Ask me anything!*\nUsage: `/ai <your question>`', { parse_mode: 'Markdown' });
    }
    await ctx.reply('🤖 *Thinking...*', { parse_mode: 'Markdown' });
    try {
      const answer = await askAI(question, String(ctx.from.id));
      if (answer.length > 4000) {
        const chunks = answer.match(/[\s\S]{1,4000}/g) || [];
        for (const chunk of chunks) {
          await ctx.reply(chunk, { parse_mode: 'Markdown' });
        }
      } else {
        await ctx.reply(answer, { parse_mode: 'Markdown' });
      }
    } catch (error) {
      await ctx.reply(`❌ Failed to get AI response: ${error.message}`);
    }
  });

  // ── /cancel ──
  botInstance.command('cancel', async (ctx) => {
    const userId = String(ctx.from.id);
    if (localStates.has(userId)) {
      const state = localStates.get(userId);
      if (state.timeoutId) clearTimeout(state.timeoutId);
      localStates.delete(userId);
      return ctx.reply('❌ Cancelled.');
    }
    if (broadcastPending.has(userId)) {
      broadcastPending.delete(userId);
      return ctx.reply('❌ Broadcast cancelled.');
    }
    return ctx.reply('Nothing to cancel.');
  });

  // ─────────────────────────────────────────────────────────────
  //   OWNER COMMANDS (including Price Management)
  // ─────────────────────────────────────────────────────────────

  // ── /prices - View all prices ──
  botInstance.command('prices', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    
    let msg = '📊 *Current Panel Prices*\n\n';
    
    // Panel Prices
    msg += '━━━ 📦 *PANEL PRICES* ━━━\n';
    const panelPrices = db.prices.panel || {};
    for (const [plan, price] of Object.entries(panelPrices)) {
      const emoji = plan === 'unlimited' ? '♾️' : plan === 'cpanel' ? '👑' : '💾';
      msg += `${emoji} ${plan.toUpperCase()}: *${price} ${db.prices.currency || 'KES'}*\n`;
    }
    
    // VPS Prices
    msg += '\n━━━ 🖥️ *VPS PRICES* ━━━\n';
    const vpsPrices = db.prices.vps || {};
    for (const [plan, price] of Object.entries(vpsPrices)) {
      msg += `💾 ${plan.toUpperCase()}: *${price} ${db.prices.currency || 'KES'}*\n`;
    }
    
    msg += `\n💰 *Currency:* ${db.prices.currency || 'KES'}`;
    
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  // ── /setpanelprice - Set panel price ──
  botInstance.command('setpanelprice', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 3) {
      return ctx.reply(
        '📝 *Set Panel Price*\n\n' +
        'Usage: `/setpanelprice <plan> <amount>`\n\n' +
        '📦 Available Plans:\n' +
        '• 1gb\n• 2gb\n• 3gb\n• 4gb\n• unlimited\n• cpanel\n\n' +
        'Example: `/setpanelprice 2gb 2500`',
        { parse_mode: 'Markdown' }
      );
    }
    
    const plan = args[1].toLowerCase();
    const amount = parseInt(args[2]);
    
    if (isNaN(amount) || amount <= 0) {
      return ctx.reply('❌ Invalid amount. Please enter a positive number.');
    }
    
    const validPlans = ['1gb', '2gb', '3gb', '4gb', 'unlimited', 'cpanel'];
    if (!validPlans.includes(plan)) {
      return ctx.reply(`❌ Invalid plan. Available: ${validPlans.join(', ')}`);
    }
    
    if (!db.prices.panel) db.prices.panel = {};
    db.prices.panel[plan] = amount;
    saveDb();
    
    const emoji = plan === 'unlimited' ? '♾️' : plan === 'cpanel' ? '👑' : '💾';
    await ctx.reply(`✅ ${emoji} ${plan.toUpperCase()} panel price set to *${amount} ${db.prices.currency || 'KES'}*`, { parse_mode: 'Markdown' });
  });

  // ── /setvpsprice - Set VPS price ──
  botInstance.command('setvpsprice', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 3) {
      return ctx.reply(
        '📝 *Set VPS Price*\n\n' +
        'Usage: `/setvpsprice <plan> <amount>`\n\n' +
        '🖥️ Available Plans:\n' +
        '• 1gb\n• 2gb\n• 4gb\n• 8gb\n\n' +
        'Example: `/setvpsprice 2gb 10000`',
        { parse_mode: 'Markdown' }
      );
    }
    
    const plan = args[1].toLowerCase();
    const amount = parseInt(args[2]);
    
    if (isNaN(amount) || amount <= 0) {
      return ctx.reply('❌ Invalid amount. Please enter a positive number.');
    }
    
    const validPlans = ['1gb', '2gb', '4gb', '8gb'];
    if (!validPlans.includes(plan)) {
      return ctx.reply(`❌ Invalid plan. Available: ${validPlans.join(', ')}`);
    }
    
    if (!db.prices.vps) db.prices.vps = {};
    db.prices.vps[plan] = amount;
    saveDb();
    
    await ctx.reply(`✅ 💾 ${plan.toUpperCase()} VPS price set to *${amount} ${db.prices.currency || 'KES'}*`, { parse_mode: 'Markdown' });
  });

  // ── /setcurrency - Set currency symbol ──
  botInstance.command('setcurrency', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 2) {
      return ctx.reply(
        '📝 *Set Currency*\n\n' +
        'Usage: `/setcurrency <symbol>`\n\n' +
        'Examples:\n' +
        '• /setcurrency KES\n' +
        '• /setcurrency $\n' +
        '• /setcurrency USD',
        { parse_mode: 'Markdown' }
      );
    }
    
    const currency = args[1].toUpperCase().trim();
    if (!currency) return ctx.reply('❌ Invalid currency symbol.');
    
    db.prices.currency = currency;
    saveDb();
    
    await ctx.reply(`✅ Currency set to *${currency}*`, { parse_mode: 'Markdown' });
  });

  // ── /resetprices - Reset all prices ──
  botInstance.command('resetprices', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    
    await ctx.reply(
      '⚠️ *WARNING*\n\n' +
      'This will reset ALL prices to default values.\n' +
      'Are you sure?',
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [
            styled(Markup.button.callback('✅ Yes, Reset All', 'confirm_reset_prices'), 'danger'),
            styled(Markup.button.callback('❌ Cancel', 'cancel_reset_prices'), 'primary')
          ]
        ])
      }
    );
  });

  // ── Confirm reset callback ──
  botInstance.action('confirm_reset_prices', async (ctx) => {
    await ctx.answerCbQuery();
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    
    db.prices = {
      panel: {
        '1gb': 1000,
        '2gb': 2000,
        '3gb': 3000,
        '4gb': 4000,
        'unlimited': 8000,
        'cpanel': 10000
      },
      vps: {
        '1gb': 5000,
        '2gb': 10000,
        '4gb': 20000,
        '8gb': 40000
      },
      currency: 'KES'
    };
    saveDb();
    
    await ctx.editMessageText('✅ All prices have been reset to default values.', { parse_mode: 'Markdown' });
  });

  botInstance.action('cancel_reset_prices', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.editMessageText('❌ Price reset cancelled.', { parse_mode: 'Markdown' });
  });

  // ── /setprice (legacy) ──
  botInstance.command('setprice', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 4) {
      return ctx.reply('Usage: /setprice <type> <plan> <amount>\nExample: /setprice panel 2gb 2500');
    }
    const type = args[1];
    const plan = args[2];
    const amount = parseInt(args[3]);
    if (isNaN(amount) || amount <= 0) return ctx.reply('❌ Invalid amount.');
    if (!db.prices[type] || !db.prices[type][plan]) {
      return ctx.reply(`❌ Plan "${plan}" not found for type "${type}".\nAvailable: panel (1gb,2gb,3gb,4gb,unlimited,cpanel), vps (1gb,2gb,4gb,8gb)`);
    }
    db.prices[type][plan] = amount;
    saveDb();
    await ctx.reply(`✅ Price for ${type} ${plan} set to ${amount} ${db.prices.currency || 'KES'}.`);
  });

  // ── /bulkpanels ──
  botInstance.command('bulkpanels', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) {
      return ctx.reply('❌ Owner/Premium only.');
    }
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 4) {
      return ctx.reply('Usage: /bulkpanels <prefix> <count> <plan>\nExample: /bulkpanels myvps 5 2gb');
    }
    const prefix = args[1];
    const count = parseInt(args[2]);
    const plan = args[3];
    if (isNaN(count) || count < 1 || count > 20) {
      return ctx.reply('❌ Count must be between 1 and 20.');
    }
    const ramMap = { '1gb': 1024, '2gb': 2048, '3gb': 3072, '4gb': 4096, 'unlimited': 0 };
    const ram = ramMap[plan];
    if (ram === undefined) {
      return ctx.reply('❌ Invalid plan. Options: 1gb, 2gb, 3gb, 4gb, unlimited');
    }
    const pricePer = db.prices.panel[plan] || 0;
    const totalPrice = pricePer * count;
    const userId = String(ctx.from.id);
    const reference = `BULK-${userId}-${Date.now()}`;

    const init = await initPaystackPayment(totalPrice, `${userId}@telegram.bot`, reference, {
      user_id: userId,
      prefix,
      count,
      plan,
      ram,
      isAdmin: false,
      bulk: true,
    });

    if (!init || !init.status) {
      return ctx.reply('❌ Payment initiation failed.');
    }

    pendingPayments.set(reference, {
      userId,
      prefix,
      count,
      plan,
      ram,
      pricePer,
      totalPrice,
      isAdmin: false,
      status: 'pending',
      bulk: true,
    });

    await ctx.reply(
      `💳 *Bulk Panel Purchase*\n${count} x ${plan.toUpperCase()} panels = ${totalPrice} ${db.prices.currency || 'KES'}\n\n[Pay Now](${init.data.authorization_url})\n\nAfter paying, use /verifypayment ${reference}`,
      { parse_mode: 'Markdown' }
    );
  });

  // ── /addcmd ──
  botInstance.command('addcmd', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 3) {
      return ctx.reply('Usage: /addcmd <name> <code>\nExample: /addcmd hello ctx.reply("Hello world!")');
    }
    const name = args[1];
    const code = args.slice(2).join(' ');
    db.customCommands[name] = { code, description: 'Custom', ownerOnly: false };
    saveDb();
    await ctx.reply(`✅ Command /${name} added.`);
  });

  // ── /delcmd ──
  botInstance.command('delcmd', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 2) return ctx.reply('Usage: /delcmd <name>');
    const name = args[1];
    if (!db.customCommands[name]) return ctx.reply(`❌ Command /${name} not found.`);
    delete db.customCommands[name];
    saveDb();
    await ctx.reply(`🗑️ Command /${name} deleted.`);
  });

  // ── /listcmd ──
  botInstance.command('listcmd', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const names = Object.keys(db.customCommands);
    if (!names.length) return ctx.reply('ℹ️ No custom commands.');
    let msg = '*📋 Custom Commands:*\n';
    names.forEach(name => {
      msg += `• /${name}\n`;
    });
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  // ── /ban ──
  botInstance.command('ban', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 2) return ctx.reply('Usage: /ban <user_id>');
    const userId = args[1];
    if (!db.bannedUsers) db.bannedUsers = [];
    if (db.bannedUsers.includes(userId)) return ctx.reply(`⚠️ User ${userId} is already banned.`);
    db.bannedUsers.push(userId);
    saveDb();
    await ctx.reply(`✅ User ${userId} banned.`);
  });

  // ── /unban ──
  botInstance.command('unban', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 2) return ctx.reply('Usage: /unban <user_id>');
    const userId = args[1];
    if (!db.bannedUsers || !db.bannedUsers.includes(userId)) {
      return ctx.reply(`⚠️ User ${userId} is not banned.`);
    }
    db.bannedUsers = db.bannedUsers.filter(id => id !== userId);
    saveDb();
    await ctx.reply(`✅ User ${userId} unbanned.`);
  });

  // ── /premonly ──
  botInstance.command('premonly', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    premData.premOnly = !premData.premOnly;
    savePrem();
    await ctx.reply(
      premData.premOnly
        ? '🔒 *Premium-only mode ON* – only premium users & owners can pair.'
        : '🌐 *Premium-only mode OFF* – all users can pair.',
      { parse_mode: 'Markdown' }
    );
  });

  // ── /addprem ──
  botInstance.command('addprem', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const target = ctx.message.text.split(/\s+/)[1];
    if (!target) return ctx.reply('Usage: /addprem <telegram_id>');
    if (premData.premUsers.includes(target)) return ctx.reply(`ℹ️ ${target} is already premium.`);
    premData.premUsers.push(target);
    savePrem();
    if (db.users[target]) db.users[target].premium = true;
    saveDb();
    await ctx.reply(`✅ Added *${target}* as premium user.`, { parse_mode: 'Markdown' });
  });

  // ── /delprem ──
  botInstance.command('delprem', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const target = ctx.message.text.split(/\s+/)[1];
    if (!target) return ctx.reply('Usage: /delprem <telegram_id>');
    const idx = premData.premUsers.indexOf(target);
    if (idx === -1) return ctx.reply(`ℹ️ ${target} is not premium.`);
    premData.premUsers.splice(idx, 1);
    savePrem();
    if (db.users[target]) db.users[target].premium = false;
    saveDb();
    await ctx.reply(`🗑 Removed *${target}* from premium.`, { parse_mode: 'Markdown' });
  });

  // ── /listprem ──
  botInstance.command('listprem', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const mode = premData.premOnly ? '🔒 Premium-only ON' : '🌐 Premium-only OFF';
    const owners = [String(settings.OWNER_TELEGRAM_ID), ...premData.owners].join('\n') || 'none';
    const prems = premData.premUsers.join('\n') || 'none';
    await ctx.reply(
      `*Premium Status*\n${mode}\n\n*Owners:*\n${owners}\n\n*Premium Users:*\n${prems}`,
      { parse_mode: 'Markdown' }
    );
  });

  // ── /addowner ──
  botInstance.command('addowner', async (ctx) => {
    if (String(ctx.from.id) !== String(settings.OWNER_TELEGRAM_ID)) return ctx.reply('❌ Main owner only.');
    const target = ctx.message.text.split(/\s+/)[1];
    if (!target) return ctx.reply('Usage: /addowner <telegram_id>');
    if (premData.owners.includes(target)) return ctx.reply(`ℹ️ ${target} is already an owner.`);
    premData.owners.push(target);
    savePrem();
    await ctx.reply(`✅ Promoted *${target}* to owner.`, { parse_mode: 'Markdown' });
  });

  // ── /delown ──
  botInstance.command('delown', async (ctx) => {
    if (String(ctx.from.id) !== String(settings.OWNER_TELEGRAM_ID)) return ctx.reply('❌ Main owner only.');
    const target = ctx.message.text.split(/\s+/)[1];
    if (!target) return ctx.reply('Usage: /delown <telegram_id>');
    const idx = premData.owners.indexOf(target);
    if (idx === -1) return ctx.reply(`ℹ️ ${target} is not an owner.`);
    premData.owners.splice(idx, 1);
    savePrem();
    await ctx.reply(`🗑 Removed *${target}* from owners.`, { parse_mode: 'Markdown' });
  });

  // ── /listown ──
  botInstance.command('listown', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const owners = [String(settings.OWNER_TELEGRAM_ID), ...premData.owners];
    if (!owners.length) return ctx.reply('ℹ️ No owners configured.');
    let msg = '*👑 Owners:*\n';
    owners.forEach((o, i) => {
      const isMain = o === String(settings.OWNER_TELEGRAM_ID) ? ' (Main)' : '';
      msg += `${i+1}. \`${o}\`${isMain}\n`;
    });
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  // ── /broadcast ──
  botInstance.command('broadcast', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    broadcastPending.add(String(ctx.from.id));
    await ctx.reply(
      `📢 *Broadcast Setup*\n\nNow send the message you want to broadcast.\nSupported: text, photo, video, audio, document, sticker, voice, animation.\n\n*Optional inline buttons* – add to caption/text:\n\`[Button Label | https://url.com]\`\n\nSend /cancel to abort.`,
      { parse_mode: 'Markdown' }
    );
  });

  // ── /reportissue ──
  botInstance.command('reportissue', async (ctx) => {
    const report = ctx.message.text.replace(/^\/reportissue\s*/, '').trim();
    if (!report) return ctx.reply('/reportissue <problem>');
    try {
      const sent = await ctx.telegram.sendMessage(
        settings.OWNER_TELEGRAM_ID,
        `📢 *Issue*\nFrom: ${ctx.from.first_name} (ID: \`${ctx.from.id}\`)\n\n${report}`,
        { parse_mode: 'Markdown' }
      );
      pendingReplies.set(String(sent.message_id), { userId: ctx.from.id, chatId: ctx.chat.id });
      savePendingReplies();
      await ctx.reply('✅ Reported! Owner will reply to you here.');
    } catch { await ctx.reply('❌ Failed to send.'); }
  });

  // ── /addlink, /removelink, /listlinks ──
  if (!db.links) db.links = {};
  saveDb();

  botInstance.command('addlink', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 3) return ctx.reply('Usage: /addlink <name> <url>\nExample: /addlink "Samsung Crasher" https://samsungcrasher.com');
    const name = args.slice(1, -1).join(' ').trim();
    const url = args[args.length - 1].trim();
    if (!name || !url) return ctx.reply('Usage: /addlink <name> <url>');
    if (db.links[name]) return ctx.reply(`⚠️ Link with name "${name}" already exists. Use /removelink first.`);
    db.links[name] = url;
    saveDb();
    await ctx.reply(`✅ Link *${name}* added: ${url}`, { parse_mode: 'Markdown' });
  });

  botInstance.command('removelink', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const name = ctx.message.text.split(/\s+/).slice(1).join(' ').trim();
    if (!name) return ctx.reply('Usage: /removelink <name>');
    if (!db.links[name]) return ctx.reply(`⚠️ Link with name "${name}" not found.`);
    delete db.links[name];
    saveDb();
    await ctx.reply(`🗑️ Link *${name}* removed.`, { parse_mode: 'Markdown' });
  });

  botInstance.command('listlinks', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const names = Object.keys(db.links);
    if (!names.length) return ctx.reply('ℹ️ No links configured.');
    let msg = '*📋 Configured Links:*\n';
    names.forEach((name, i) => {
      msg += `${i+1}. *${name}* → ${db.links[name]}\n`;
    });
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  // ── /pesapal ──
  if (!db.pesapal) db.pesapal = {};
  saveDb();

  botInstance.command('setpesapal', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 3) return ctx.reply('Usage: /setpesapal <consumer_key> <consumer_secret>');
    const key = args[1].trim();
    const secret = args[2].trim();
    if (!key || !secret) return ctx.reply('❌ Both key and secret are required.');
    db.pesapal.consumer_key = key;
    db.pesapal.consumer_secret = secret;
    saveDb();
    await ctx.reply('✅ Pesapal credentials saved.');
  });

  botInstance.command('pesapal', async (ctx) => {
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 2) return ctx.reply('Usage: /pesapal <amount> [description]');
    const amount = parseFloat(args[1]);
    if (isNaN(amount) || amount <= 0) return ctx.reply('❌ Invalid amount.');
    const description = args.slice(2).join(' ') || `Payment to ${settings.BOT_NAME}`;
    const userId = ctx.from.id;
    try {
      if (!db.pesapal.consumer_key || !db.pesapal.consumer_secret) {
        return ctx.reply('❌ Pesapal not configured by owner. Please try later.');
      }
      const ref = `PESAPAL-${userId}-${Date.now()}`;
      const checkoutUrl = `https://www.pesapal.com/checkout?ref=${ref}`;
      await ctx.reply(
        `💳 *Pesapal Payment*\n\nAmount: *${amount}*\nDescription: ${description}\nReference: \`${ref}\`\n\n🔗 Click the button below to pay with Pesapal.`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [styled(Markup.button.url('💳 Pay Now', checkoutUrl), 'primary')]
          ])
        }
      );
    } catch (err) {
      await ctx.reply(`❌ Error: ${err.message}`);
    }
  });

  // ── /encrypt ──
  botInstance.command('encrypt', async (ctx) => {
    const reply = ctx.message.reply_to_message;
    if (!reply || !reply.document) {
      return ctx.reply('❌ Please reply to a file (document) with /encrypt');
    }
    const fileId = reply.document.file_id;
    const fileLink = await ctx.telegram.getFileLink(fileId);
    const response = await axios.get(fileLink, { responseType: 'arraybuffer' });
    const fileBuffer = Buffer.from(response.data);

    const algorithm = 'aes-256-gcm';
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(algorithm, key, iv);
    const encrypted = Buffer.concat([cipher.update(fileBuffer), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const combined = Buffer.concat([iv, authTag, encrypted]);
    const keyBase64 = key.toString('base64');

    await ctx.replyWithDocument(
      { source: combined, filename: `${reply.document.file_name || 'file'}.enc` },
      {
        caption: `🔒 *File encrypted*\n\nKey (keep it safe!):\n\`${keyBase64}\`\n\nTo decrypt, use the key with AES-256-GCM.`,
        parse_mode: 'Markdown'
      }
    );
  });

  // ── /deobfuscate ──
  botInstance.command('deobfuscate', async (ctx) => {
    const reply = ctx.message.reply_to_message;
    if (!reply || !reply.document) {
      return ctx.reply('❌ Please reply to a JavaScript file with /deobfuscate');
    }
    const fileId = reply.document.file_id;
    const fileLink = await ctx.telegram.getFileLink(fileId);
    const response = await axios.get(fileLink, { responseType: 'text' });
    const code = response.data;
    try {
      const deobfuscated = await deobfuscateJavaScript(code);
      await ctx.replyWithDocument(
        { source: Buffer.from(deobfuscated, 'utf-8'), filename: 'deobfuscated.js' },
        {
          caption: '✅ *Deobfuscation complete!* The code has been formatted for readability.',
          parse_mode: 'Markdown'
        }
      );
    } catch (err) {
      await ctx.reply(`❌ Failed to deobfuscate: ${err.message}`);
    }
  });

  // ── /checkfile ──
  botInstance.command('checkfile', async (ctx) => {
    const reply = ctx.message.reply_to_message;
    if (!reply || !reply.document) {
      return ctx.reply('❌ Please reply to a JavaScript file with /checkfile');
    }
    const fileId = reply.document.file_id;
    const fileLink = await ctx.telegram.getFileLink(fileId);
    const response = await axios.get(fileLink, { responseType: 'text' });
    const code = response.data;
    try {
      new vm.Script(code);
      await ctx.reply('✅ No syntax errors found in the file.');
    } catch (err) {
      const errorMsg = err.message.replace(/^SyntaxError: /, '');
      await ctx.reply(
        `❌ *Syntax Error found:*\n\n\`\`\`\n${errorMsg}\n\`\`\`\n\n💡 *Suggestion:* Check for missing brackets, semicolons, or typos.`,
        { parse_mode: 'Markdown' }
      );
    }
  });

  // ── /clonebot (only on main) ──
  if (isMain) {
    botInstance.command('clonebot', async (ctx) => {
      const userId = String(ctx.from.id);

      if (localStates.has(userId)) {
        const oldState = localStates.get(userId);
        if (oldState.timeoutId) clearTimeout(oldState.timeoutId);
      }

      const timeoutId = setTimeout(() => {
        const state = localStates.get(userId);
        if (state && state.action === 'clonebot') {
          localStates.delete(userId);
          ctx.telegram.sendMessage(
            userId,
            '⏰ *Clone request timed out.* Please start again with /clonebot.',
            { parse_mode: 'Markdown' }
          ).catch(() => {});
        }
      }, 5 * 60 * 1000);

      localStates.set(userId, {
        action: 'clonebot',
        timeoutId: timeoutId,
      });

      await ctx.reply(
        '🤖 *Please send me the bot token for the new bot.*\n\n' +
        'Token format: `1234567890:ABCdef...`\n\n' +
        '⏳ You have **5 minutes**. Type /cancel to abort.',
        { parse_mode: 'Markdown' }
      );
    });

    botInstance.command('listclones', async (ctx) => {
      if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
      if (clonedBots.size === 0) return ctx.reply('ℹ️ No cloned bots active.');
      let msg = '*📋 Active Bot Instances:*\n';
      for (const [key, info] of clonedBots) {
        const status = info.isMain ? '(Main)' : '(Clone)';
        const uptime = formatUptime(Date.now() - info.startTime);
        msg += `• @${info.username} ${status} (uptime: ${uptime})\n`;
      }
      await ctx.reply(msg, { parse_mode: 'Markdown' });
    });

    botInstance.command('stopclone', async (ctx) => {
      if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
      const args = ctx.message.text.split(/\s+/);
      if (args.length < 2) return ctx.reply('Usage: /stopclone <bot_username>');
      const username = args[1].replace('@', '').trim();
      const mainUsername = (await botInstance.telegram.getMe()).username;
      if (username === 'main' || username === mainUsername) {
        return ctx.reply('❌ Cannot stop the main bot.');
      }
      const info = clonedBots.get(username);
      if (!info) return ctx.reply(`❌ No active bot with username @${username}.`);
      try {
        await info.botInstance.stop();
        clonedBots.delete(username);
        ctx.reply(`✅ Bot @${username} stopped.`);
      } catch (err) {
        ctx.reply(`❌ Error stopping: ${err.message}`);
      }
    });
  }

  // ─────────────────────────────────────────────────────────────
  //   FILE STORE MANAGEMENT
  // ─────────────────────────────────────────────────────────────

  botInstance.command('addstorefile', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const reply = ctx.message.reply_to_message;
    if (!reply || !reply.document) {
      return ctx.reply('❌ Please reply to a document with /addstorefile <name> <description>');
    }
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 3) {
      return ctx.reply('Usage: /addstorefile <name> <description> (reply to the document)');
    }
    const name = args[1];
    const description = args.slice(2).join(' ');
    const fileId = reply.document.file_id;
    const fileName = reply.document.file_name || 'unknown.zip';
    if (db.fileStore.some(f => f.name === name)) {
      return ctx.reply(`❌ A file with name "${name}" already exists. Use a different name or remove it first.`);
    }
    db.fileStore.push({ name, description, fileId, fileName });
    saveDb();
    await ctx.reply(`✅ File *${name}* added to store.\nDescription: ${description}`, { parse_mode: 'Markdown' });
  });

  botInstance.command('liststorefiles', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    if (!db.fileStore.length) return ctx.reply('📭 No files in the store.');
    let msg = '*📦 File Store:*\n';
    db.fileStore.forEach((f, i) => {
      msg += `${i+1}. *${f.name}* – ${f.description}\n`;
    });
    await ctx.reply(msg, { parse_mode: 'Markdown' });
  });

  botInstance.command('removestorefile', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 2) return ctx.reply('Usage: /removestorefile <name>');
    const name = args.slice(1).join(' ');
    const index = db.fileStore.findIndex(f => f.name === name);
    if (index === -1) return ctx.reply(`❌ No file found with name "${name}".`);
    db.fileStore.splice(index, 1);
    saveDb();
    await ctx.reply(`🗑️ File *${name}* removed from store.`, { parse_mode: 'Markdown' });
  });

  // ── Download file callback ──
  botInstance.action(/download_file_(.+)/, async (ctx) => {
    await ctx.answerCbQuery('Downloading...');
    const fileId = ctx.match[1];
    const file = db.fileStore.find(f => f.fileId === fileId);
    if (!file) return ctx.reply('❌ File not found.');
    await ctx.replyWithDocument(fileId, {
      caption: `📦 *${file.name}*\n${file.description || ''}`,
      parse_mode: 'Markdown'
    });
  });

  // ─────────────────────────────────────────────────────────────
  //   MESSAGE HANDLER (keyboard buttons)
  // ─────────────────────────────────────────────────────────────
  botInstance.on('message', async (ctx, next) => {
    if (!ctx.message || !ctx.message.text) return next();
    const text = ctx.message.text;
    const userId = String(ctx.from.id);

    // ── Check banned ──
    if (db.bannedUsers && db.bannedUsers.includes(userId)) {
      return ctx.reply('⛔ You are banned from using this bot.');
    }

    // ── Reply Keyboard Buttons ──

    // Run a /command as if the user typed it (a bot cannot trigger its own commands by sending them)
    const runCmd = (cmd) => botInstance.handleUpdate({
      ...ctx.update,
      message: { ...ctx.message, text: `/${cmd}`, entities: [{ type: 'bot_command', offset: 0, length: cmd.length + 1 }] }
    });

    // Broadcast (owner)
    if (text === '📢 𝑩𝑹𝑶𝑨𝑫𝑪𝑨𝑺𝑻') return runCmd('broadcast');

    // Report issues: ask for the problem, then forward it to the owner
    if (text === '🐛 𝑹𝑬𝑷𝑶𝑹𝑻 𝑰𝑺𝑺𝑼𝑬𝑺') {
      localStates.set(userId, { action: 'report_issue' });
      await ctx.reply('🐛 *Report an issue*\n\nDescribe the problem in one message and I will send it to the owner. Send /cancel to stop.', { parse_mode: 'Markdown' });
      return;
    }

    // Row 1: Pair TALKLESS TECH XMD
    if (text === '🔗 𝑷𝑨𝑰𝑹 𝑻𝑨𝑳𝑲𝑳𝑬𝑺𝑺 𝑻𝑬𝑪𝑯 𝑿𝑴𝑫') {
      await ctx.reply(
        '🔐 *Pairing Options*\n\nChoose how you want to proceed:',
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [styled(Markup.button.callback('📱 Pair New Device', 'pair_new'), 'primary')],
            [styled(Markup.button.callback('📂 Use Existing Session ID', 'pair_existing'), 'primary')],
            [styled(Markup.button.callback('❌ Cancel', 'pair_cancel'), 'danger')]
          ])
        }
      );
      return;
    }

    // Row 2: Generate Session ID
    if (text === '📂 𝑮𝑬𝑵𝑬𝑹𝑨𝑻𝑬 𝑺𝑬𝑺𝑺𝑰𝑶𝑵') {
      const uid = String(ctx.from.id);
      const sessionId = `wa_${uid}_${Date.now()}`;
      await ctx.reply(
        `📂 *Your Session ID:*\n\`${sessionId}\`\n\n` +
        `You can use this with "Use Existing Session ID" later.`,
        { parse_mode: 'Markdown' }
      );
      return;
    }

    // Row 2: Refresh Session
    if (text === '🔄 𝑹𝑬𝑭𝑹𝑬𝑺𝑯 𝑺𝑬𝑺𝑺𝑰𝑶𝑵') {
      await runCmd('refreshsession');
      return;
    }

    // Row 3: Buy Panel
    if (text === '🛒 𝑩𝑼𝒀 𝑷𝑨𝑵𝑬𝑳') {
      await runCmd('buypanel');
      return;
    }

    // Row 3: Admin Panel
    if (text === '👑 𝑨𝑫𝑴𝑰𝑵 𝑷𝑨𝑵𝑬𝑳') {
      await runCmd('cpanel');
      return;
    }

    // Row 4: Buy + Script
    if (text === '📦 𝑩𝑼𝒀 + 𝑺𝑪𝑹𝑰𝑷𝑻') {
      await runCmd('buyvpswithscript');
      return;
    }

    // Row 4: Verify Pay
    if (text === '✅ 𝑽𝑬𝑹𝑰𝑭𝒀 𝑷𝑨𝒀') {
      await runCmd('verifypayment');
      return;
    }

    // Row 5: VPS Menu
    if (text === '🖥️ 𝑽𝑷𝑺 𝑴𝑬𝑵𝑼') {
      await runCmd('cvps');
      return;
    }

    // Row 5: Install
    if (text === '⚙️ 𝑰𝑵𝑺𝑻𝑨𝑳𝑳') {
      await ctx.reply(
        '📦 *Install Menu*\n\n' +
        '/installpanel\n/subdo\n/listsubdo\n/delallsubdo\n/swings\n/installtema\n/uninstalltema\n/uninstallwings\n/uninstallpanel\n/hbpanel\n/buyprotectpanel\n/installprotectprem',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    // Row 6: Del Pair
    if (text === '🗑️ 𝑫𝑬𝑳 𝑷𝑨𝑰𝑹') {
      localStates.set(userId, { action: 'delpair' });
      await ctx.reply('🗑️ *Enter phone number to delete:*\n\nFormat: `254700000000`', { parse_mode: 'Markdown' });
      return;
    }

    // Row 6: My Panels
    if (text === '📋 𝑴𝒀 𝑷𝑨𝑵𝑬𝑳𝑺') {
      await runCmd('mypanels');
      return;
    }

    // Row 7: My Profile
    if (text === '👤 𝑴𝒀 𝑷𝑹𝑶𝑭𝑰𝑳𝑬') {
      await runCmd('profile');
      return;
    }

    // Row 7: My Tokens
    if (text === '🎟️ 𝑴𝒀 𝑻𝑶𝑲𝑬𝑵𝑺') {
      await runCmd('referral');
      return;
    }

    // Row 8: Create Bot
    if (text === '🤖 𝑪𝑹𝑬𝑨𝑻𝑬 𝑩𝑶𝑻') {
      await ctx.reply(
        '🤖 *Create a custom WhatsApp bot*\n\n' +
        'Send the name you want for your bot:\n`/createbot <name>`\n\n' +
        'Example: `/createbot MySuperBot`',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    // Row 8: Clone Bot
    if (text === '🧬 𝑪𝑳𝑶𝑵𝑬 𝑩𝑶𝑻') {
      if (!isMain) return ctx.reply('❌ Cloning is only available on the main bot.');
      await runCmd('clonebot');
      return;
    }

    // Row 9: Bot Files
    if (text === '📁 𝑩𝑶𝑻 𝑭𝑰𝑳𝑬𝑺') {
      await runCmd('botfiles');
      return;
    }

    // Row 9: Report Bug
    if (text === '🐛 𝑹𝑬𝑷𝑶𝑹𝑻 𝑩𝑼𝑮') {
      await runCmd('bugreport');
      return;
    }

    // Row 10: Owner Menu
    if (text === '👑 𝑶𝑾𝑵𝑬𝑹 𝑴𝑬𝑵𝑼') {
      await ctx.reply(
        '👑 *Owner Commands*\n\n' +
        '━━━ 💎 *Premium Management* ━━━\n' +
        '/listprem - List premium users\n' +
        '/addprem - Add premium user\n' +
        '/delprem - Remove premium user\n' +
        '/premonly - Toggle premium-only mode\n\n' +
        '━━━ 👤 *Owner Management* ━━━\n' +
        '/addowner - Add owner\n' +
        '/delown - Remove owner\n' +
        '/listown - List owners\n\n' +
        '━━━ 💰 *Price Management* ━━━\n' +
        '/prices - View all prices\n' +
        '/setpanelprice <plan> <amount> - Set panel price\n' +
        '/setvpsprice <plan> <amount> - Set VPS price\n' +
        '/setcurrency <symbol> - Set currency\n' +
        '/resetprices - Reset all prices\n\n' +
        '━━━ 📢 *Broadcast* ━━━\n' +
        '/broadcast - Send broadcast\n\n' +
        '━━━ 🔧 *Other Commands* ━━━\n' +
        '/adminpanel - Admin panel\n' +
        '/withdraw - Withdraw funds\n' +
        '/addlink - Add link\n' +
        '/removelink - Remove link\n' +
        '/listlinks - List links\n' +
        '/setpesapal - Set Pesapal credentials\n' +
        '/addstorefile - Add file to store\n' +
        '/liststorefiles - List store files\n' +
        '/removestorefile - Remove store file\n' +
        '/clonebot - Clone bot\n' +
        '/listclones - List clones\n' +
        '/stopclone - Stop clone\n' +
        '/setprice - Set price (legacy)\n' +
        '/bulkpanels - Bulk create panels\n' +
        '/addcmd - Add custom command\n' +
        '/delcmd - Delete custom command\n' +
        '/listcmd - List custom commands\n' +
        '/ban - Ban user\n' +
        '/unban - Unban user',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    // ── State handling ──
    const state = localStates.get(userId);
    if (state) {
      await handleUserState(ctx, state, text);
      return;
    }

    // ── Dynamic custom commands ──
    if (text.startsWith('/')) {
      const cmd = text.split(/\s+/)[0].slice(1);
      if (db.customCommands && db.customCommands[cmd]) {
        const entry = db.customCommands[cmd];
        if (entry.ownerOnly && !isOwner(ctx.from.id)) {
          return ctx.reply('❌ Owner only.');
        }
        try {
          const result = eval(entry.code);
          await ctx.reply(result || '✅ Done.');
        } catch (e) {
          await ctx.reply(`❌ Error: ${e.message}`);
        }
        return;
      }
    }

    return next();
  });

  // ─────────────────────────────────────────────────────────────
  //   STATE HANDLER
  // ─────────────────────────────────────────────────────────────
  async function handleUserState(ctx, state, text) {
    const userId = String(ctx.from.id);

    switch (state.action) {
      case 'pair': {
        const phone = text.replace(/\D/g, '');
        if (!phone || phone.length < 7) {
          return ctx.reply('❌ Invalid phone number. Use format: 254700000000');
        }
        await ctx.reply(`🔄 Pairing +${phone}...`);
        const uid = String(ctx.from.id);
        const sessionId = `wa_${uid}_${phone}`;
        if (activeSockets.has(sessionId) || [...activeSockets.values()].some(s => s.__waNum === phone)) {
          return ctx.reply(`✅ +${phone} already connected!`);
        }
        if (sessionExists(sessionId)) {
          await ctx.reply(`♻️ Reconnecting +${phone}...`);
          reconnectPolicy.unpark(sessionId);
          await startWhatsApp(sessionId, ctx.chat.id, null, uid);
          return;
        }
        reconnectPolicy.unpark(sessionId);
        await startWhatsApp(sessionId, ctx.chat.id, phone, uid);
        break;
      }

      case 'restore_session': {
        const sessionId = text.trim();
        if (!sessionId.startsWith('wa_') || !/\d/.test(sessionId)) {
          return ctx.reply(
            '❌ Invalid Session ID format.\nIt should start with `wa_` and contain numbers.\nExample: `wa_123456789_254700000000`',
            { parse_mode: 'Markdown' }
          );
        }
        const uid = String(ctx.from.id);
        const pairs = getUserPairs(uid);
        if (pairs.find(p => p.sessionId === sessionId)) {
          return ctx.reply(`ℹ️ Session \`${sessionId}\` is already paired with your account.`, { parse_mode: 'Markdown' });
        }
        if (!sessionExists(sessionId)) {
          const downloaded = await downloadSessionFromGitHub(sessionId);
          if (!downloaded) {
            return ctx.reply('❌ Session not found locally or on GitHub. Please pair a new device instead.');
          }
        }
        if (activeSockets.has(sessionId) || [...activeSockets.values()].some(s => s.__waNum === phone)) {
          return ctx.reply(`✅ Session \`${sessionId}\` is already active.`, { parse_mode: 'Markdown' });
        }
        await ctx.reply(`🔄 Restoring session \`${sessionId}\`...`, { parse_mode: 'Markdown' });
        const waNum = sessionId.split('_').pop();
        if (waNum && /^\d{7,}$/.test(waNum)) {
          addPair(uid, sessionId, waNum);
        }
        reconnectPolicy.unpark(sessionId);
        await startWhatsApp(sessionId, ctx.chat.id, null, uid);
        break;
      }

      case 'report_issue': {
        localStates.delete(userId);
        const report = text.trim();
        if (!report) return ctx.reply('❌ Please describe the problem.');
        try {
          const sent = await ctx.telegram.sendMessage(
            settings.OWNER_TELEGRAM_ID,
            `📢 *Issue*\nFrom: ${ctx.from.first_name || ''} (ID: \`${ctx.from.id}\`)\n\n${report}`,
            { parse_mode: 'Markdown' }
          );
          pendingReplies.set(String(sent.message_id), { userId: ctx.from.id, chatId: ctx.chat.id });
          savePendingReplies();
          await ctx.reply('✅ Reported! The owner will reply to you here.');
        } catch { await ctx.reply('❌ Failed to send. Try again later.'); }
        break;
      }

      case 'delpair': {
        const phone = text.replace(/\D/g, '');
        if (!phone || phone.length < 7) return ctx.reply('❌ Invalid phone number.');
        const uid = String(ctx.from.id);
        const sessionId = `wa_${uid}_${phone}`;
        const sock = activeSockets.get(sessionId);
        if (sock) {
          try { await sock.logout(); } catch {}
          try { sock.ws?.close(); } catch {}
          activeSockets.delete(sessionId);
        }
        notifiedConnected.delete(sessionId);
        removePair(uid, sessionId);
        deleteSession(sessionId);
        messageRetryStates.delete(sessionId);
        deleteSessionFromGitHub(sessionId).catch(() => {});
        await ctx.reply(`🗑️ +${phone} deleted.`);
        break;
      }

      case 'buypanel_username': {
        const username = text.toLowerCase().replace(/[^a-z0-9_-]/g, '');
        if (!username || username.length < 3) {
          return ctx.reply('❌ Username must be at least 3 chars (letters, numbers, underscore).');
        }
        const sessionKey = `tg_${ctx.from.id}_buypanel`;
        if (!global._pendingTelegram) global._pendingTelegram = {};
        global._pendingTelegram[sessionKey] = { username, isAdmin: false };
        await showRamSelection(ctx, sessionKey, username, false);
        break;
      }

      case 'cpanel_username': {
        const username = text.toLowerCase().replace(/[^a-z0-9_-]/g, '');
        if (!username || username.length < 3) {
          return ctx.reply('❌ Username must be at least 3 chars.');
        }
        const sessionKey = `tg_${ctx.from.id}_cpanel`;
        if (!global._pendingTelegram) global._pendingTelegram = {};
        global._pendingTelegram[sessionKey] = { username, isAdmin: true };
        await showRamSelection(ctx, sessionKey, username, false);
        break;
      }

      case 'clonebot': {
        if (state.timeoutId) clearTimeout(state.timeoutId);
        const token = text.trim();
        if (!token || !token.includes(':')) {
          return ctx.reply('❌ Invalid token format. Please send a valid bot token.');
        }
        try {
          const testBot = new Telegraf(token);
          const me = await testBot.telegram.getMe();
          if (clonedBots.has(me.username)) {
            return ctx.reply(`⚠️ A bot with username @${me.username} is already running.`);
          }
          const newBot = new Telegraf(token);
          setupBot(newBot, { isMain: false });
          await newBot.launch();
          clonedBots.set(me.username, {
            username: me.username,
            token: token,
            botInstance: newBot,
            startTime: Date.now(),
            isMain: false,
          });
          await ctx.reply(
            `✅ *New bot @${me.username} is now active!*\n\n` +
            `It has all the same features, except cloning.\n` +
            `Use /stopclone @${me.username} to stop it.`,
            { parse_mode: 'Markdown' }
          );
        } catch (err) {
          await ctx.reply(`❌ Failed to launch clone: ${err.message}`);
        }
        break;
      }

      default:
        return ctx.reply('❌ Unknown action. Please start again.');
    }
    localStates.delete(userId);
  }

  // ─────────────────────────────────────────────────────────────
  //   BROADCAST HANDLER
  // ─────────────────────────────────────────────────────────────
  botInstance.on('message', async (ctx, next) => {
    if (!ctx.message) return next();
    const userId = String(ctx.from.id);

    if (broadcastPending.has(userId) && ctx.message.text !== '/cancel') {
      broadcastPending.delete(userId);
      const msg = ctx.message;
      const users = Object.keys(db.users);
      if (!users.length) {
        return ctx.reply('❌ No users to broadcast to.');
      }

      await ctx.reply(`📢 Broadcasting to ${users.length} users...`);

      let success = 0, fail = 0;
      for (const uid of users) {
        try {
          await sendBroadcastToUser(uid, msg, ctx.telegram);
          success++;
        } catch {
          fail++;
        }
        await new Promise(r => setTimeout(r, 100));
      }

      await ctx.reply(`✅ Broadcast complete!\nSent: ${success}\nFailed: ${fail}`);
      return;
    }

    return next();
  });

  // ─────────────────────────────────────────────────────────────
  //   BROADCAST HELPER
  // ─────────────────────────────────────────────────────────────
  async function sendBroadcastToUser(uid, msg, telegram) {
    const rawText = msg.text || msg.caption || '';
    const { clean, markup } = parseBroadcastButtons(rawText);
    const extra = { parse_mode: 'Markdown', ...(markup || {}) };

    if (msg.sticker) return telegram.sendSticker(uid, msg.sticker.file_id, markup ? { reply_markup: markup.reply_markup } : {});
    if (msg.animation) return telegram.sendAnimation(uid, msg.animation.file_id, { caption: clean, ...extra });
    if (msg.video_note) return telegram.sendVideoNote(uid, msg.video_note.file_id);
    if (msg.voice) return telegram.sendVoice(uid, msg.voice.file_id, { caption: clean, ...extra });
    if (msg.photo) return telegram.sendPhoto(uid, msg.photo[msg.photo.length - 1].file_id, { caption: clean, ...extra });
    if (msg.video) return telegram.sendVideo(uid, msg.video.file_id, { caption: clean, ...extra });
    if (msg.audio) return telegram.sendAudio(uid, msg.audio.file_id, { caption: clean, ...extra });
    if (msg.document) return telegram.sendDocument(uid, msg.document.file_id, { caption: clean, ...extra });
    return telegram.sendMessage(uid, clean || msg.text, extra);
  }

  function parseBroadcastButtons(text) {
    if (!text) return { clean: text || '', markup: null };
    const btnRegex = /\[([^\]|]+)\|([^\]]+)\]/g;
    const rows = [];
    let currentRow = [];
    let clean = text;
    let match;
    const matches = [];
    while ((match = btnRegex.exec(text)) !== null) matches.push(match);
    if (!matches.length) return { clean: text, markup: null };
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const label = m[1].trim();
      const url = m[2].trim();
      const before = i === 0 ? text.slice(0, m.index) : text.slice(matches[i-1].index + matches[i-1][0].length, m.index);
      if (i > 0 && before.includes('\n')) { if (currentRow.length) rows.push(currentRow); currentRow = []; }
      currentRow.push(styled(Markup.button.url(label, url), 'primary'));
    }
    if (currentRow.length) rows.push(currentRow);
    clean = text.replace(/\[([^\]|]+)\|([^\]]+)\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
    return { clean, markup: rows.length ? Markup.inlineKeyboard(rows) : null };
  }

  // ─────────────────────────────────────────────────────────────
  //   PANEL RAM SELECTION CALLBACKS
  // ─────────────────────────────────────────────────────────────
  botInstance.action(/panel_ram_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const ramKey = ctx.match[1];
    const tgId = ctx.from.id;
    const userId = String(tgId);
    let sessionKey = `tg_${tgId}_buypanel`;
    let pending = global._pendingTelegram?.[sessionKey];
    if (!pending) {
      sessionKey = `tg_${tgId}_cpanel`;
      pending = global._pendingTelegram?.[sessionKey];
    }
    if (!pending || !pending.username) {
      return ctx.reply('❌ Session expired. Please start again with /buypanel or /cpanel.');
    }
    const spec = ramMap[ramKey];
    if (!spec) return ctx.reply('❌ Invalid RAM option.');
    pending.spec = spec;
    await handleTokenChoice(ctx, userId, sessionKey, spec, false);
  });

  botInstance.action(/vps_ram_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const ramKey = ctx.match[1];
    const tgId = ctx.from.id;
    const userId = String(tgId);
    const sessionKey = `tg_${tgId}_buyvps`;
    const pending = global._pendingTelegram?.[sessionKey];
    if (!pending || !pending.username) {
      return ctx.reply('❌ Session expired. Please start again with /buyvpswithscript.');
    }
    const vpsSpecsMap = {
      '1gb': { ram: 1024, price: 5000, size: 's-1vcpu-1gb' },
      '2gb': { ram: 2048, price: 10000, size: 's-1vcpu-2gb' },
      '4gb': { ram: 4096, price: 20000, size: 's-2vcpu-4gb' },
      '8gb': { ram: 8192, price: 40000, size: 's-4vcpu-8gb' },
    };
    const spec = vpsSpecsMap[ramKey];
    if (!spec) return ctx.reply('❌ Invalid RAM option.');
    pending.spec = spec;
    await handleTokenChoice(ctx, userId, sessionKey, spec, true);
  });

  botInstance.action(/token_use_(\d+)_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const discount = parseInt(ctx.match[1]);
    const sessionKey = ctx.match[2];
    const userId = String(ctx.from.id);
    const pending = global._pendingTelegram?.[sessionKey];
    if (!pending) return ctx.reply('❌ Session expired.');
    if (!db.users[userId]) db.users[userId] = {};
    db.users[userId].tokens = (db.users[userId].tokens || 0) - discount;
    saveDb();
    const spec = pending.spec;
    const originalPrice = spec.price;
    spec.price = originalPrice - discount;
    const isVps = pending.isVps || false;
    await proceedToPayment(ctx, userId, sessionKey, spec, isVps);
  });

  botInstance.action(/token_skip_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const sessionKey = ctx.match[1];
    const userId = String(ctx.from.id);
    const pending = global._pendingTelegram?.[sessionKey];
    if (!pending) return ctx.reply('❌ Session expired.');
    const spec = pending.spec;
    const isVps = pending.isVps || false;
    await proceedToPayment(ctx, userId, sessionKey, spec, isVps);
  });

  botInstance.action('panel_cancel', async (ctx) => {
    await ctx.answerCbQuery();
    const tgId = ctx.from.id;
    delete global._pendingTelegram?.[`tg_${tgId}_buypanel`];
    delete global._pendingTelegram?.[`tg_${tgId}_cpanel`];
    delete global._pendingTelegram?.[`tg_${tgId}_buyvps`];
    await ctx.reply('❌ Purchase cancelled.');
  });

  botInstance.action(/verify_panel_payment_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const reference = ctx.match[1];
    const pending = pendingPayments.get(reference);
    if (!pending) return ctx.reply('❌ Reference not found.');
    await verifyAndCreatePanel(ctx, reference, pending);
  });

  // ─────────────────────────────────────────────────────────────
  //   BUY VPS WITH SCRIPT CALLBACKS
  // ─────────────────────────────────────────────────────────────
  botInstance.action('buyvps_upload', async (ctx) => {
    await ctx.answerCbQuery();
    const userId = String(ctx.from.id);
    const sessionKey = `tg_${userId}_buyvps`;
    const pending = global._pendingTelegram?.[sessionKey];
    if (!pending) return ctx.reply('❌ Session expired.');
    pending.waitingForFile = true;
    if (!global._buyvpsWaiting) global._buyvpsWaiting = {};
    global._buyvpsWaiting[userId] = { sessionKey, waiting: true };
    const skipButton = Markup.inlineKeyboard([
      [styled(Markup.button.callback('⏭️ Skip (deploy default)', 'buyvps_skip'), 'primary')]
    ]);
    await ctx.editMessageText(
      '📤 *Upload your ZIP file*\n\nSend a ZIP file containing your project (must have package.json and index.js).\nOr press "Skip" to deploy a default bot.',
      { parse_mode: 'Markdown', ...skipButton }
    );
  });

  botInstance.action('buyvps_store', async (ctx) => {
    await ctx.answerCbQuery();
    const userId = String(ctx.from.id);
    const sessionKey = `tg_${userId}_buyvps`;
    const pending = global._pendingTelegram?.[sessionKey];
    if (!pending) return ctx.reply('❌ Session expired.');
    const store = db.fileStore || [];
    if (!store.length) {
      return ctx.reply('📭 No files in the store yet. Please ask the owner to add some.');
    }
    const buttons = store.map(f => ([
      styled(Markup.button.callback(`📦 ${f.name}`, `buyvps_store_select_${f.name}`), 'primary')
    ]));
    buttons.push([styled(Markup.button.callback('❌ Cancel', 'vps_cancel'), 'danger')]);
    await ctx.editMessageText(
      '📦 *Choose a script from our store:*',
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard(buttons) }
    );
  });

  botInstance.action('buyvps_skip', async (ctx) => {
    await ctx.answerCbQuery();
    const userId = String(ctx.from.id);
    const sessionKey = `tg_${userId}_buyvps`;
    const pending = global._pendingTelegram?.[sessionKey];
    if (!pending) return ctx.reply('❌ Session expired.');
    pending.fileId = null;
    pending.fileName = null;
    pending.fileSource = 'skip';
    await showVpsRamSelection(ctx, sessionKey, pending.username);
  });

  botInstance.action(/buyvps_store_select_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const name = ctx.match[1];
    const userId = String(ctx.from.id);
    const sessionKey = `tg_${userId}_buyvps`;
    const pending = global._pendingTelegram?.[sessionKey];
    if (!pending) return ctx.reply('❌ Session expired.');
    const storeItem = db.fileStore.find(f => f.name === name);
    if (!storeItem) return ctx.reply('❌ File not found in store.');
    pending.fileId = storeItem.fileId;
    pending.fileName = storeItem.fileName;
    pending.fileSource = 'store';
    await showVpsRamSelection(ctx, sessionKey, pending.username);
  });

  botInstance.action('vps_cancel', async (ctx) => {
    await ctx.answerCbQuery();
    const tgId = ctx.from.id;
    delete global._pendingTelegram?.[`tg_${tgId}_buyvps`];
    await ctx.reply('❌ Purchase cancelled.');
  });

  // ─────────────────────────────────────────────────────────────
  //   VPS COMMANDS & CALLBACKS (DigitalOcean)
  // ─────────────────────────────────────────────────────────────

  // ── /cvps (Create VPS) ──
  botInstance.command('cvps', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) {
      return ctx.reply('❌ Owner/Premium only.');
    }
    const keyboard = [
      [styled(Markup.button.callback("🌎 Digital Ocean 1", "createvps_1"), 'primary')],
      [styled(Markup.button.callback("🌎 Digital Ocean 2", "createvps_2"), 'primary')],
      [styled(Markup.button.callback("🌎 Digital Ocean 3", "createvps_3"), 'primary')]
    ];
    await ctx.reply('📡 *VPS Creation Menu*\nSelect your DigitalOcean account:', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(keyboard)
    });
  });

  // ── VPS Creation Callbacks ──
  botInstance.action(/createvps_([1-3])/, async (ctx) => {
    await ctx.answerCbQuery();
    const accId = ctx.match[1];
    const keyboard = Object.entries(vpsSpecs).map(([id, spec]) => ([
      styled(Markup.button.callback(`${spec.icon} ${spec.name}`, `spec_${accId}_${id}`), 'primary')
    ]));
    await ctx.editMessageText(
      `📡 *Create VPS*\n\nDigitalOcean account: 🌎 *${accId}*\nNow choose a specification:`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard(keyboard) }
    );
  });

  botInstance.action(/spec_([1-3])_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const accId = ctx.match[1];
    const specId = ctx.match[2];
    const spec = vpsSpecs[specId];
    const keyboard = Object.entries(vpsImages).map(([id, img]) => ([
      styled(Markup.button.callback(`${img.icon} ${img.name}`, `image_${accId}_${specId}_${id}`), 'primary')
    ]));
    await ctx.editMessageText(
      `📦 Specification: *${spec.name}*\n\nNow choose an OS image:`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard(keyboard) }
    );
  });

  botInstance.action(/image_([1-3])_(.+)_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const accId = ctx.match[1];
    const specId = ctx.match[2];
    const imageId = ctx.match[3];
    const spec = vpsSpecs[specId];
    const img = vpsImages[imageId];
    const keyboard = Object.entries(vpsRegions).map(([id, reg]) => ([
      styled(Markup.button.callback(`${reg.flag} ${reg.name}`, `region_${accId}_${specId}_${imageId}_${id}`), 'primary')
    ]));
    await ctx.editMessageText(
      `📦 Spec: *${spec.name}*\n💿 OS: *${img.name}*\n\nNow choose a region:`,
      { parse_mode: 'Markdown', ...Markup.inlineKeyboard(keyboard) }
    );
  });

  botInstance.action(/region_([1-3])_(.+)_(.+)_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const accId = ctx.match[1];
    const specId = ctx.match[2];
    const imageId = ctx.match[3];
    const regionId = ctx.match[4];
    const spec = vpsSpecs[specId];
    const img = vpsImages[imageId];
    const reg = vpsRegions[regionId];

    let apiKey;
    if (accId === '1') apiKey = settings.apiDigitalOcean;
    else if (accId === '2') apiKey = settings.apiDigitalOcean2;
    else if (accId === '3') apiKey = settings.apiDigitalOcean3;
    if (!apiKey) return ctx.reply('❌ API key not configured.');

    await ctx.editMessageText(
      `📡 Starting VPS creation...\n\n📦 *${spec.name}*\n💿 *${img.name}*\n🌍 ${reg.flag} *${reg.name}*\n\n⏳ Please wait...`,
      { parse_mode: 'Markdown' }
    );

    try {
      const hostname = 'vpshostinger';
      const password = 'VPS' + Math.floor(Math.random() * 9999).toString();
      const dropletId = await createVPSDroplet(apiKey, hostname, vpsSpecs[specId].size, imageId, regionId, password);
      let ipAddress = null;
      while (!ipAddress) {
        await new Promise(r => setTimeout(r, 5000));
        const droplet = await getDropletInfo(apiKey, dropletId);
        ipAddress = droplet?.networks?.v4?.find(n => n.type === 'public')?.ip_address || null;
      }
      addVPS(dropletId, { hostname, dropletId, ip: ipAddress, spec: spec.name, os: img.name, region: `${reg.flag} ${reg.name}`, password, owner: ctx.from.id });
      await ctx.reply(
        `✅ *VPS Created Successfully!*\n\n` +
        `🌐 IP Address: \`${ipAddress}\`\n🔐 Password: \`${password}\`\n🖥️ Hostname: \`${hostname}\`\n🆔 Droplet ID: \`${dropletId}\`\n\n` +
        `📦 Spec: ${spec.name}\n💿 OS: ${img.name}\n🌍 Region: ${reg.flag} ${reg.name}\n\n` +
        `⚠️ *VPS T.O.S:*\n• No hacking\n• No mining\n• No torrent\n• No overload (100% CPU)\n• No DDoS\n\n` +
        `📛 *DO Account Terms:*\n• If your DO account gets suspended → Warranty ACTIVE\n\n` +
        `📝 *Warranty Claim Requirements:*\n1. Proof of transfer\n2. Screenshot of purchase chat\n3. Purchase date\n4. VPS data (IP/User/etc.)\n5. Join our channel`,
        { parse_mode: 'Markdown' }
      );
    } catch (err) {
      await ctx.reply(`❌ Failed to create VPS\n\nError: ${err.message}`);
    }
  });

  // ── /listvps ──
  botInstance.command('listvps', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const keyboard = [
      [styled(Markup.button.callback("🌎 DO 1", "listdo_1"), 'primary')],
      [styled(Markup.button.callback("🌎 DO 2", "listdo_2"), 'primary')],
      [styled(Markup.button.callback("🌎 DO 3", "listdo_3"), 'primary')]
    ];
    await ctx.reply('*📋 VPS List*\nSelect your DigitalOcean account:', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(keyboard)
    });
  });

  botInstance.action(/listdo_([1-3])/, async (ctx) => {
    await ctx.answerCbQuery();
    const accId = ctx.match[1];
    let apiKey;
    if (accId === '1') apiKey = settings.apiDigitalOcean;
    else if (accId === '2') apiKey = settings.apiDigitalOcean2;
    else if (accId === '3') apiKey = settings.apiDigitalOcean3;

    try {
      await ctx.editMessageText('🔍 Fetching VPS list...');
      const droplets = await getListVps(apiKey);
      if (droplets.length === 0) {
        return ctx.editMessageText('📭 No VPS found.');
      }
      const keyboard = droplets.map(vps => {
        const ip = vps.networks?.v4?.find(net => net.type === "public")?.ip_address || "No IP";
        const region = vpsRegions[vps.region.slug] || { flag: "🏳️", name: "Unknown" };
        const status = formatVPSStatus(vps.status);
        const uptime = formatUptimeVPS(vps.created_at);
        return [styled(Markup.button.callback(
          `🖥️ ${vps.name} | ${status} | ${region.flag} ${region.name} | ${ip} | ${uptime}`,
          `vpsinfo_${accId}_${vps.id}`
        ), 'primary')];
      });
      await ctx.editMessageText(
        `🛰️ *Monitoring VPS*\n📊 Total VPS: *${droplets.length}*\n\nClick for details:`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard(keyboard) }
      );
    } catch (err) {
      await ctx.reply(`❌ Failed to get VPS list\n\nError: ${err.message}`);
    }
  });

  botInstance.action(/vpsinfo_([1-3])_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const accId = ctx.match[1];
    const dropletId = ctx.match[2];
    let apiKey;
    if (accId === '1') apiKey = settings.apiDigitalOcean;
    else if (accId === '2') apiKey = settings.apiDigitalOcean2;
    else if (accId === '3') apiKey = settings.apiDigitalOcean3;
    try {
      const droplet = await getVpsDetail(apiKey, dropletId);
      const ip = droplet?.networks?.v4?.find(net => net.type === "public")?.ip_address || "Not available yet";
      const region = vpsRegions[droplet?.region?.slug] || { flag: "🏳️", name: "Unknown" };
      const status = formatVPSStatus(droplet?.status);
      const uptime = droplet?.created_at ? formatUptimeVPS(droplet.created_at) : "N/A";
      const info =
        `🖥️ *${droplet?.name || "Unknown"}*\n\n` +
        `🆔 ID: \`${droplet?.id || "???"}\`\n` +
        `🌎 IP: \`${ip}\`\n` +
        `📦 Spec: ${droplet?.size_slug || "???"}\n` +
        `🖥️ OS: ${droplet?.image?.distribution || "???"} ${droplet?.image?.name || ""}\n` +
        `🌍 Region: ${region.flag} ${region.name}\n` +
        `📡 Status: ${status}\n` +
        `⏱️ Uptime: ${uptime}`;
      await ctx.reply(info, { parse_mode: 'Markdown' });
    } catch (err) {
      await ctx.reply(`❌ Failed to get VPS details\n\nError: ${err.message}`);
    }
  });

  // ── /cekip ──
  botInstance.command('cekip', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    const dropletId = args[1];
    if (!dropletId) return ctx.reply('Usage: /cekip <droplet_id>');
    const keyboard = [
      [styled(Markup.button.callback("🌎 DO 1", `cekip_${dropletId}_1`), 'primary')],
      [styled(Markup.button.callback("🌎 DO 2", `cekip_${dropletId}_2`), 'primary')],
      [styled(Markup.button.callback("🌎 DO 3", `cekip_${dropletId}_3`), 'primary')]
    ];
    await ctx.reply(`*🔍 Check VPS IP*\nSelect your DigitalOcean account:`, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(keyboard)
    });
  });

  botInstance.action(/cekip_(.+)_([1-3])/, async (ctx) => {
    await ctx.answerCbQuery();
    const dropletId = ctx.match[1];
    const accId = ctx.match[2];
    let apiKey;
    if (accId === '1') apiKey = settings.apiDigitalOcean;
    else if (accId === '2') apiKey = settings.apiDigitalOcean2;
    else if (accId === '3') apiKey = settings.apiDigitalOcean3;
    try {
      const droplet = await getDropletInfo(apiKey, dropletId);
      const ip = droplet?.networks?.v4?.find(n => n.type === 'public')?.ip_address || 'In progress';
      const region = vpsRegions[droplet?.region?.slug] || { name: droplet?.region?.slug || 'Unknown', flag: '❓' };
      const spec = Object.values(vpsSpecs).find(s => s.size === droplet?.size_slug);
      const osName = (droplet?.image?.distribution || '') + ' ' + (droplet?.image?.name || '');
      const msg =
        `📡 *VPS Details*\n\n` +
        `🖥️ Hostname: \`${droplet?.name || '???'}\`\n` +
        `🌎 IP: \`${ip}\`\n` +
        `📦 Spec: ${spec ? spec.name : droplet?.size_slug || '???'}\n` +
        `💿 OS: ${osName || '???'}\n` +
        `🌍 Region: ${region.flag} ${region.name}\n` +
        `⚡ Status: *${droplet?.status || '???'}*\n` +
        `🆔 Droplet ID: \`${droplet?.id || dropletId}\``;
      await ctx.reply(msg, { parse_mode: 'Markdown' });
    } catch (err) {
      await ctx.reply(`❌ Failed to check VPS\n\nError: ${err.message}`);
    }
  });

  // ── /delvps ──
  botInstance.command('delvps', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    const dropletId = args[1];
    if (!dropletId) return ctx.reply('Usage: /delvps <droplet_id>');
    const keyboard = [
      [styled(Markup.button.callback("🌎 DO 1", `delvpsacc_1_${dropletId}`), 'primary')],
      [styled(Markup.button.callback("🌎 DO 2", `delvpsacc_2_${dropletId}`), 'primary')],
      [styled(Markup.button.callback("🌎 DO 3", `delvpsacc_3_${dropletId}`), 'primary')]
    ];
    await ctx.reply(`*♻️ Delete VPS*\nSelect your DigitalOcean account:`, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(keyboard)
    });
  });

  botInstance.action(/delvpsacc_([1-3])_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const accId = ctx.match[1];
    const dropletId = ctx.match[2];
    let apiKey;
    if (accId === '1') apiKey = settings.apiDigitalOcean;
    else if (accId === '2') apiKey = settings.apiDigitalOcean2;
    else if (accId === '3') apiKey = settings.apiDigitalOcean3;
    try {
      const vps = await getDropletInfo(apiKey, dropletId);
      if (!vps) return ctx.reply('❌ VPS not found.');
      const confirmMsg =
        `⚠️ *CONFIRM DELETE VPS*\n\n` +
        `🖥️ Name: ${vps.name}\n🆔 ID: \`${dropletId}\`\n🌎 IP: \`${vps.networks?.v4?.[0]?.ip_address || 'No IP'}\`\n\n` +
        `❗ *WARNING:* All data will be permanently lost.\nAre you sure?`;
      await ctx.reply(confirmMsg, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [styled(Markup.button.callback('✅ Yes, Delete', `confirmdel_${accId}_${dropletId}`), 'danger'),
           styled(Markup.button.callback('❌ Cancel', 'canceldelete'), 'primary')]
        ])
      });
    } catch (err) {
      await ctx.reply(`❌ Error: ${err.message}`);
    }
  });

  botInstance.action(/confirmdel_([1-3])_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const accId = ctx.match[1];
    const dropletId = ctx.match[2];
    let apiKey;
    if (accId === '1') apiKey = settings.apiDigitalOcean;
    else if (accId === '2') apiKey = settings.apiDigitalOcean2;
    else if (accId === '3') apiKey = settings.apiDigitalOcean3;
    try {
      await deleteVPS(apiKey, dropletId);
      await ctx.reply(`✅ VPS \`${dropletId}\` successfully deleted.`, { parse_mode: 'Markdown' });
    } catch (err) {
      await ctx.reply(`❌ Failed to delete: ${err.message}`);
    }
  });

  botInstance.action('canceldelete', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.reply('❌ Delete cancelled.');
  });

  // ── /svps (Start VPS) ──
  botInstance.command('svps', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    const dropletId = args[1];
    if (!dropletId) return ctx.reply('Usage: /svps <droplet_id>');
    const keyboard = [
      [styled(Markup.button.callback("🌎 DO 1", `startvps_1_${dropletId}`), 'primary')],
      [styled(Markup.button.callback("🌎 DO 2", `startvps_2_${dropletId}`), 'primary')],
      [styled(Markup.button.callback("🌎 DO 3", `startvps_3_${dropletId}`), 'primary')]
    ];
    await ctx.reply(`*⚡ Start VPS*\nSelect account to start VPS ${dropletId}:`, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(keyboard)
    });
  });

  botInstance.action(/startvps_([1-3])_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const accId = ctx.match[1];
    const dropletId = ctx.match[2];
    let apiKey;
    if (accId === '1') apiKey = settings.apiDigitalOcean;
    else if (accId === '2') apiKey = settings.apiDigitalOcean2;
    else if (accId === '3') apiKey = settings.apiDigitalOcean3;
    try {
      await ctx.reply(`⏳ Starting VPS ${dropletId}...`);
      await startVPS(apiKey, dropletId);
      await ctx.reply(`✅ VPS \`${dropletId}\` started.`, { parse_mode: 'Markdown' });
    } catch (err) {
      await ctx.reply(`❌ Failed to start: ${err.message}`);
    }
  });

  // ── /stopvps ──
  botInstance.command('stopvps', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    const dropletId = args[1];
    if (!dropletId) return ctx.reply('Usage: /stopvps <droplet_id>');
    const keyboard = [
      [styled(Markup.button.callback("🌎 DO 1", `stopvps_1_${dropletId}`), 'primary')],
      [styled(Markup.button.callback("🌎 DO 2", `stopvps_2_${dropletId}`), 'primary')],
      [styled(Markup.button.callback("🌎 DO 3", `stopvps_3_${dropletId}`), 'primary')]
    ];
    await ctx.reply(`*⏹️ Stop VPS*\nSelect account to stop VPS ${dropletId}:`, {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(keyboard)
    });
  });

  botInstance.action(/stopvps_([1-3])_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const accId = ctx.match[1];
    const dropletId = ctx.match[2];
    let apiKey;
    if (accId === '1') apiKey = settings.apiDigitalOcean;
    else if (accId === '2') apiKey = settings.apiDigitalOcean2;
    else if (accId === '3') apiKey = settings.apiDigitalOcean3;
    try {
      await ctx.reply(`⏳ Stopping VPS ${dropletId}...`);
      await stopVPS(apiKey, dropletId);
      await ctx.reply(`✅ VPS \`${dropletId}\` stopped.`, { parse_mode: 'Markdown' });
    } catch (err) {
      await ctx.reply(`❌ Failed to stop: ${err.message}`);
    }
  });

  // ── /statusdo ──
  botInstance.command('statusdo', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const keyboard = [
      [styled(Markup.button.callback("🌎 Digital Ocean 1", "infodo_1"), 'primary')],
      [styled(Markup.button.callback("🌎 Digital Ocean 2", "infodo_2"), 'primary')],
      [styled(Markup.button.callback("🌎 Digital Ocean 3", "infodo_3"), 'primary')]
    ];
    await ctx.reply('📊 *DO Account Status*\nSelect an account:', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(keyboard)
    });
  });

  botInstance.action(/infodo_([1-3])/, async (ctx) => {
    await ctx.answerCbQuery();
    const accId = ctx.match[1];
    let apiKey;
    if (accId === '1') apiKey = settings.apiDigitalOcean;
    else if (accId === '2') apiKey = settings.apiDigitalOcean2;
    else if (accId === '3') apiKey = settings.apiDigitalOcean3;
    try {
      const accountRes = await fetch('https://api.digitalocean.com/v2/account', { headers: { Authorization: `Bearer ${apiKey}` } });
      const account = await accountRes.json();
      const dropletRes = await fetch('https://api.digitalocean.com/v2/droplets', { headers: { Authorization: `Bearer ${apiKey}` } });
      const droplets = await dropletRes.json();
      const msg =
        `📊 *Account Status:* ${account.account?.status || 'Unknown'}\n` +
        `💳 *Droplet Limit:* ${account.account?.droplet_limit || 0}\n` +
        `🌎 *Active VPS:* ${droplets.droplets?.length || 0}\n` +
        `💰 *Remaining Droplets:* ${(account.account?.droplet_limit || 0) - (droplets.droplets?.length || 0)}`;
      await ctx.reply(msg, { parse_mode: 'Markdown' });
    } catch (err) {
      await ctx.reply(`❌ Failed to fetch data: ${err.message}`);
    }
  });

  // ── /setpwvps ──
  botInstance.command('setpwvps', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    const text = args.slice(1).join(' ');
    if (!text) return ctx.reply('Usage: /setpwvps ip|oldpass|newpass');
    const parts = text.split('|');
    if (parts.length < 3) return ctx.reply('Format: /setpwvps ip|oldpass|newpass');
    const [ipvps, oldpw, newpw] = parts.map(s => s.trim());
    const conn = new Client();
    await ctx.reply('⏳ Changing password...');
    conn.on('ready', () => {
      conn.exec(`echo "${oldpw}" | passwd --stdin root && echo "root:${newpw}" | chpasswd`, (err, stream) => {
        if (err) { conn.end(); return ctx.reply(`❌ Error: ${err.message}`); }
        stream.on('close', () => {
          conn.end();
          ctx.reply(`✅ *Password changed successfully*\n\n📌 IP: \`${ipvps}\`\n🔑 New password: \`${newpw}\``, { parse_mode: 'Markdown' });
        });
        stream.stderr.on('data', (d) => ctx.reply(`❌ ${d.toString()}`));
      });
    });
    conn.on('error', (err) => ctx.reply(`❌ Connection failed: ${err.message}`));
    conn.connect({ host: ipvps, port: 22, username: 'root', password: oldpw });
  });

  // ── /installpanel ──
  botInstance.command('installpanel', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) return ctx.reply('❌ Owner/Premium only.');
    const args = ctx.message.text.split(/\s+/);
    const text = args.slice(1).join(' ');
    if (!text) return ctx.reply('Usage: /installpanel ip|password|domainpanel|domainnode|ram');
    const parts = text.split('|');
    if (parts.length < 5) return ctx.reply('Format: /installpanel ip|password|domainpanel|domainnode|ram');
    const [ip, password, domainpanel, domainnode, ramserver] = parts.map(s => s.trim());
    await ctx.reply('⏳ Installing panel... This may take 1-10 minutes.');
    try {
      const result = await installPanelViaSSH(ip, password, domainpanel, domainnode, ramserver);
      await ctx.reply(
        `✅ *Panel Installed Successfully!*\n\n` +
        `👤 Username: ${result.userPanel}\n🔑 Password: ${result.passwordPanel}\n🌎 Domain: ${result.domainpanel}\n🛰️ Node: ${result.domainnode}`,
        { parse_mode: 'Markdown' }
      );
    } catch (err) {
      await ctx.reply(`❌ Installation failed: ${err.message}`);
    }
  });

  // ── /subdo ──
  botInstance.command('subdo', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) return ctx.reply('❌ Owner/Premium only.');
    const args = ctx.message.text.split(/\s+/);
    const text = args.slice(1).join(' ');
    if (!text) return ctx.reply('Usage: /subdo hostname|ip');
    const [host, ip] = text.split('|').map(s => s.trim());
    if (!host || !ip) return ctx.reply('Format: /subdo hostname|ip');
    const domains = Object.keys(global.subdomain);
    if (!domains.length) return ctx.reply('❌ No domains available.');
    const keyboard = [];
    for (let i = 0; i < domains.length; i += 2) {
      const row = domains.slice(i, i+2).map(d => ({
        text: d,
        callback_data: `create_domain_${i}_${host}|${ip}`
      }));
      keyboard.push(row);
    }
    const styledKeyboard = keyboard.map(row => row.map(btn => styled(btn, 'primary')));
    await ctx.reply('🔹 *Select a domain for subdomain:*', {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard(styledKeyboard)
    });
  });

  botInstance.action(/create_domain_(\d+)_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const index = parseInt(ctx.match[1]);
    const [host, ip] = ctx.match[2].split('|');
    const domains = Object.keys(global.subdomain);
    if (index >= domains.length) return ctx.reply('❌ Domain not found.');
    const tld = domains[index];
    const result = await createSubDomain(host, ip, tld);
    if (result.success) {
      await ctx.reply(`✅ *Subdomain created successfully*\n\n🌎 Subdomain: \`${result.name}\`\n📌 IP: \`${result.ip}\``, { parse_mode: 'Markdown' });
    } else {
      await ctx.reply(`❌ Failed: ${result.error}`);
    }
  });

  // ── /listsubdo ──
  botInstance.command('listsubdo', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const domains = Object.keys(global.subdomain);
    if (!domains.length) return ctx.reply('❌ No domains.');
    const list = domains.map((d, i) => `${i+1}. \`${d}\``).join('\n');
    await ctx.reply(`📜 *Available Domains*\n\n${list}`, { parse_mode: 'Markdown' });
  });

  // ── /delallsubdo ──
  botInstance.command('delallsubdo', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    const domain = args[1];
    if (!domain) {
      const domains = Object.keys(global.subdomain);
      if (!domains.length) return ctx.reply('❌ No domains.');
      const keyboard = domains.map(d => ([
        styled(Markup.button.callback(`🗑️ Delete All DNS: ${d}`, `delallsubdo_${d}`), 'danger')
      ]));
      await ctx.reply('🧩 *Select Domain:*', { ...Markup.inlineKeyboard(keyboard) });
      return;
    }
    const tld = Object.keys(global.subdomain).find(k => k.toLowerCase() === domain.toLowerCase());
    if (!tld) return ctx.reply(`❌ Domain *${domain}* not found.`, { parse_mode: 'Markdown' });
    await ctx.reply(`⏳ Deleting all DNS records for ${tld}...`);
    const dns = await listAllDNSRecords(tld);
    if (!dns.success) return ctx.reply(`❌ Failed: ${dns.error}`);
    if (dns.records.length === 0) return ctx.reply(`ℹ️ No DNS records.`);
    let success = 0, fail = 0;
    for (const rec of dns.records) {
      const del = await deleteDNSRecord(tld, rec.id);
      if (del.success) success++; else fail++;
      await new Promise(r => setTimeout(r, 500));
    }
    await ctx.reply(`✅ *Deletion Results*\n\n🌎 Domain: ${tld}\n✅ Success: ${success}\n❌ Failed: ${fail}`, { parse_mode: 'Markdown' });
  });

  botInstance.action(/delallsubdo_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const domain = ctx.match[1];
    await ctx.reply(`⏳ Deleting all DNS records for ${domain}...`);
    const tld = Object.keys(global.subdomain).find(k => k.toLowerCase() === domain.toLowerCase());
    if (!tld) return ctx.reply(`❌ Domain *${domain}* not found.`, { parse_mode: 'Markdown' });
    const dns = await listAllDNSRecords(tld);
    if (!dns.success) return ctx.reply(`❌ Failed: ${dns.error}`);
    if (dns.records.length === 0) return ctx.reply(`ℹ️ No DNS records.`);
    let success = 0, fail = 0;
    for (const rec of dns.records) {
      const del = await deleteDNSRecord(tld, rec.id);
      if (del.success) success++; else fail++;
      await new Promise(r => setTimeout(r, 500));
    }
    await ctx.reply(`✅ *Deletion Results*\n\n🌎 Domain: ${tld}\n✅ Success: ${success}\n❌ Failed: ${fail}`, { parse_mode: 'Markdown' });
  });

  // ── /swings ──
  botInstance.command('swings', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) return ctx.reply('❌ Owner/Premium only.');
    const args = ctx.message.text.split(/\s+/);
    if (args.length < 2) return ctx.reply('Usage: /swings ip|password|token');
    const [ip, password, token] = args[1].split('|').map(s => s.trim());
    if (!ip || !password || !token) return ctx.reply('Format: /swings ip|password|token');
    const conn = new Client();
    await ctx.reply('⏳ Connecting and starting wings...');
    conn.on('ready', () => {
      conn.exec(`${token} && systemctl start wings`, (err, stream) => {
        if (err) { conn.end(); return ctx.reply(`❌ Error: ${err.message}`); }
        stream.on('close', () => { conn.end(); ctx.reply('✅ Wings started successfully.'); });
        stream.stderr.on('data', (d) => ctx.reply(`❌ ${d.toString()}`));
      });
    });
    conn.on('error', (err) => ctx.reply(`❌ Connection failed: ${err.message}`));
    conn.connect({ host: ip, port: 22, username: 'root', password });
  });

  // ── /installtema ──
  botInstance.command('installtema', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) return ctx.reply('❌ Owner/Premium only.');
    const args = ctx.message.text.split(/\s+/);
    const text = args.slice(1).join(' ');
    if (!text) return ctx.reply('Usage: /installtema ip|password');
    const [ip, password] = text.split('|').map(s => s.trim());
    if (!ip || !password) return ctx.reply('Format: /installtema ip|password');
    const keyboard = [
      [styled(Markup.button.callback('🌟 Stellar', `install_stellar_${ip}_${password}`), 'primary')],
      [styled(Markup.button.callback('💰 Billing', `install_billing_${ip}_${password}`), 'primary')],
      [styled(Markup.button.callback('🎶 Nightcore', `install_nightcore_${ip}_${password}`), 'primary')]
    ];
    await ctx.reply(`🎨 *Select Theme*\n📡 IP: ${ip}`, { ...Markup.inlineKeyboard(keyboard) });
  });

  async function installTheme(ip, password, scriptUrl, ctx) {
    const conn = new Client();
    await ctx.reply(`⏳ Installing theme...`);
    conn.on('ready', () => {
      conn.exec(`bash <(curl -s ${scriptUrl})`, (err, stream) => {
        if (err) { conn.end(); return ctx.reply(`❌ Error: ${err.message}`); }
        stream.on('data', (data) => {
          const out = data.toString();
          if (out.includes('Input 0-6')) stream.write('1\n');
          if (out.includes('(y/N)')) stream.write('y\n');
          if (out.includes('x')) stream.write('x\n');
        });
        stream.on('close', () => { conn.end(); ctx.reply('✅ Theme installed successfully.'); });
        stream.stderr.on('data', (d) => ctx.reply(`❌ ${d.toString()}`));
      });
    });
    conn.on('error', (err) => ctx.reply(`❌ Connection failed: ${err.message}`));
    conn.connect({ host: ip, port: 22, username: 'root', password });
  }

  botInstance.action(/install_stellar_(.+)_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const ip = ctx.match[1], password = ctx.match[2];
    await installTheme(ip, password, 'https://raw.githubusercontent.com/LeXcZxMoDz9/Installerlex/refs/heads/main/install.sh', ctx);
  });

  botInstance.action(/install_billing_(.+)_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const ip = ctx.match[1], password = ctx.match[2];
    await installTheme(ip, password, 'https://raw.githubusercontent.com/Bangsano/Autoinstaller-Theme-Pterodactyl/refs/heads/main/install.sh', ctx);
  });

  botInstance.action(/install_nightcore_(.+)_(.+)/, async (ctx) => {
    await ctx.answerCbQuery();
    const ip = ctx.match[1], password = ctx.match[2];
    await installTheme(ip, password, 'https://raw.githubusercontent.com/NoPro200/Pterodactyl_Nightcore_Theme/main/install.sh', ctx);
  });

  // ── /uninstalltema ──
  botInstance.command('uninstalltema', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) return ctx.reply('❌ Owner/Premium only.');
    const args = ctx.message.text.split(/\s+/);
    const text = args.slice(1).join(' ');
    if (!text) return ctx.reply('Usage: /uninstalltema ip|password');
    const [ip, password] = text.split('|').map(s => s.trim());
    if (!ip || !password) return ctx.reply('Format: /uninstalltema ip|password');
    const conn = new Client();
    await ctx.reply('⏳ Uninstalling theme...');
    conn.on('ready', () => {
      conn.exec(`bash <(curl -s https://raw.githubusercontent.com/Bangsano/Autoinstaller-Theme-Pterodactyl/refs/heads/main/install.sh)`, (err, stream) => {
        if (err) { conn.end(); return ctx.reply(`❌ Error: ${err.message}`); }
        stream.on('data', (data) => {
          const out = data.toString();
          if (out.includes('Input 0-6')) stream.write('2\n');
          if (out.includes('(y/N)')) stream.write('y\n');
          if (out.includes('x')) stream.write('x\n');
        });
        stream.on('close', () => { conn.end(); ctx.reply('✅ Theme uninstalled.'); });
      });
    });
    conn.on('error', (err) => ctx.reply(`❌ Connection failed: ${err.message}`));
    conn.connect({ host: ip, port: 22, username: 'root', password });
  });

  // ── /uninstallwings ──
  botInstance.command('uninstallwings', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) return ctx.reply('❌ Owner/Premium only.');
    const args = ctx.message.text.split(/\s+/);
    const text = args.slice(1).join(' ');
    if (!text) return ctx.reply('Usage: /uninstallwings ip|password');
    const [ip, password] = text.split('|').map(s => s.trim());
    if (!ip || !password) return ctx.reply('Format: /uninstallwings ip|password');
    const conn = new Client();
    await ctx.reply('⏳ Uninstalling wings...');
    conn.on('ready', () => {
      conn.exec(`systemctl stop wings && systemctl disable wings && rm -f /etc/systemd/system/wings.service && rm -f /usr/local/bin/wings && rm -rf /etc/pterodactyl /var/lib/pterodactyl`, (err, stream) => {
        if (err) { conn.end(); return ctx.reply(`❌ Error: ${err.message}`); }
        stream.on('close', () => { conn.end(); ctx.reply('✅ Wings uninstalled.'); });
      });
    });
    conn.on('error', (err) => ctx.reply(`❌ Connection failed: ${err.message}`));
    conn.connect({ host: ip, port: 22, username: 'root', password });
  });

  // ── /uninstallpanel ──
  botInstance.command('uninstallpanel', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) return ctx.reply('❌ Owner/Premium only.');
    const args = ctx.message.text.split(/\s+/);
    const text = args.slice(1).join(' ');
    if (!text) return ctx.reply('Usage: /uninstallpanel ip|password');
    const [ip, password] = text.split('|').map(s => s.trim());
    if (!ip || !password) return ctx.reply('Format: /uninstallpanel ip|password');
    const conn = new Client();
    await ctx.reply('⏳ Uninstalling panel...');
    conn.on('ready', () => {
      conn.exec(`bash <(curl -s https://pterodactyl-installer.se)`, (err, stream) => {
        if (err) { conn.end(); return ctx.reply(`❌ Error: ${err.message}`); }
        stream.on('data', (data) => {
          const out = data.toString();
          if (out.includes('Input 0-6')) stream.write('6\n');
          if (out.includes('Do you want to remove panel? (y/N)')) stream.write('y\n');
          if (out.includes('Do you want to remove Wings? (y/N)')) stream.write('y\n');
          if (out.includes('Continue with uninstallation? (y/N)')) stream.write('y\n');
        });
        stream.on('close', () => { conn.end(); ctx.reply('✅ Panel uninstalled.'); });
      });
    });
    conn.on('error', (err) => ctx.reply(`❌ Connection failed: ${err.message}`));
    conn.connect({ host: ip, port: 22, username: 'root', password });
  });

  // ── /hbpanel ──
  botInstance.command('hbpanel', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) return ctx.reply('❌ Owner/Premium only.');
    const args = ctx.message.text.split(/\s+/);
    const text = args.slice(1).join(' ');
    if (!text) return ctx.reply('Usage: /hbpanel ip|password');
    const [ip, password] = text.split('|').map(s => s.trim());
    if (!ip || !password) return ctx.reply('Format: /hbpanel ip|password');
    const conn = new Client();
    const newuser = 'admin' + Math.floor(Math.random() * 9999);
    const newpw = 'admin' + Math.floor(Math.random() * 9999);
    await ctx.reply('⏳ Resetting admin credentials...');
    conn.on('ready', () => {
      conn.exec(`bash <(curl -s https://raw.githubusercontent.com/Bangsano/Autoinstaller-Theme-Pterodactyl/refs/heads/main/install.sh)`, (err, stream) => {
        if (err) { conn.end(); return ctx.reply(`❌ Error: ${err.message}`); }
        stream.on('data', (data) => {
          const out = data.toString();
          if (out.includes('Input 0-6')) stream.write('7\n');
          if (out.includes('Enter new admin username')) stream.write(`${newuser}\n`);
          if (out.includes('Enter new admin password')) stream.write(`${newpw}\n`);
        });
        stream.on('close', () => {
          conn.end();
          ctx.reply(`✅ *Admin credentials reset*\n\n👤 Username: \`${newuser}\`\n🔑 Password: \`${newpw}\``, { parse_mode: 'Markdown' });
        });
      });
    });
    conn.on('error', (err) => ctx.reply(`❌ Connection failed: ${err.message}`));
    conn.connect({ host: ip, port: 22, username: 'root', password });
  });

  // ── /antiddos ──
  botInstance.command('antiddos', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const args = ctx.message.text.split(/\s+/);
    const mode = args[1]?.toLowerCase();
    if (!mode || !['on','off'].includes(mode)) return ctx.reply('Usage: /antiddos on|off');
    const token = settings.cfApiToken || process.env.CF_API_TOKEN;
    const zoneId = settings.cfZoneId || process.env.CF_ZONE_ID;
    if (!token || !zoneId) return ctx.reply('❌ Cloudflare config missing.');
    try {
      const value = mode === 'on' ? 'under_attack' : 'essentially_off';
      await axios.patch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/settings/security_level`, { value }, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
      });
      await ctx.reply(`✅ Security level set to ${value}.`);
    } catch (err) {
      await ctx.reply(`❌ Failed: ${err.message}`);
    }
  });

  // ── /buyprotectpanel ──
  botInstance.command('buyprotectpanel', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) return ctx.reply('❌ Owner/Premium only.');
    const args = ctx.message.text.split(/\s+/);
    const text = args.slice(1).join(' ');
    if (!text) return ctx.reply('Usage: /buyprotectpanel ip|password');
    const [ip, password] = text.split('|').map(s => s.trim());
    if (!ip || !password) return ctx.reply('Format: /buyprotectpanel ip|password');
    const conn = new Client();
    await ctx.reply('⏳ Installing protect scripts...');
    const scripts = ['mbut.sh','mbut2.sh','mbut3.sh','mbut4.sh','mbut5.sh','mbut6.sh','mbut7.sh','mbut8.sh','mbut9.sh','mbut10.sh'];
    conn.on('ready', () => {
      let idx = 0;
      const runNext = () => {
        if (idx >= scripts.length) { conn.end(); ctx.reply('✅ All protect scripts installed.'); return; }
        const script = scripts[idx++];
        conn.exec(`curl -fsSL https://raw.githubusercontent.com/antirusuhnihdeks/mbut/main/${script} | bash`, (err, stream) => {
          if (err) { conn.end(); return ctx.reply(`❌ Error on ${script}: ${err.message}`); }
          stream.on('close', runNext);
          stream.stderr.on('data', (d) => console.error(d.toString()));
        });
      };
      runNext();
    });
    conn.on('error', (err) => ctx.reply(`❌ Connection failed: ${err.message}`));
    conn.connect({ host: ip, port: 22, username: 'root', password });
  });

  // ── /withdraw ──
  botInstance.command('withdraw', async (ctx) => {
    if (!isOwner(ctx.from.id)) return ctx.reply('❌ Owner only.');
    const apiKey = settings.apiAtlantic;
    if (!apiKey) return ctx.reply('❌ Atlantic API key not set.');
    try {
      const res = await axios.post('https://atlantich2h.com/get_profile', qs.stringify({ api_key: apiKey }), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      });
      const balance = res.data?.data?.balance || 0;
      if (balance < 1000) return ctx.reply(`⚠️ Balance too low: Rp${balance}`);
      const nominal = balance - 100;
      const ref = Date.now().toString();
      const transfer = await axios.post('https://atlantich2h.com/transfer/create', qs.stringify({
        api_key: apiKey,
        ref_id: ref,
        kode_bank: settings.typeewallet || 'bca',
        nomor_akun: settings.nopencairan,
        nama_pemilik: settings.atasnamaewallet,
        nominal
      }), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (transfer.data?.data?.status === 'success') {
        await ctx.reply(`✅ Withdrawal successful: Rp${nominal} to ${settings.nopencairan}`);
      } else {
        await ctx.reply(`⏳ Transfer pending: ID ${transfer.data?.data?.id}`);
      }
    } catch (err) {
      await ctx.reply(`❌ Withdrawal failed: ${err.message}`);
    }
  });

  // ── /installprotectprem ──
  botInstance.command('installprotectprem', async (ctx) => {
    if (!isOwner(ctx.from.id) && !isPremium(ctx.from.id)) return ctx.reply('❌ Owner/Premium only.');
    const args = ctx.message.text.split(/\s+/);
    const text = args.slice(1).join(' ');
    if (!text) return ctx.reply('Usage: /installprotectprem ip|password');
    const [ip, password] = text.split('|').map(s => s.trim());
    if (!ip || !password) return ctx.reply('Format: /installprotectprem ip|password');
    const conn = new Client();
    await ctx.reply('⏳ Installing all protect scripts (1-11)...');
    const scripts = ['mbut.sh','mbut2.sh','mbut3.sh','mbut4.sh','mbut5.sh','mbut6.sh','mbut7.sh','mbut11.sh','mbut8.sh','mbut9.sh','mbut10.sh'];
    conn.on('ready', () => {
      let idx = 0;
      const runNext = () => {
        if (idx >= scripts.length) { conn.end(); ctx.reply('✅ All protect scripts installed.'); return; }
        const script = scripts[idx++];
        conn.exec(`curl -fsSL https://raw.githubusercontent.com/antirusuhnihdeks/mbut/main/${script} | bash`, (err, stream) => {
          if (err) { conn.end(); return ctx.reply(`❌ Error on ${script}: ${err.message}`); }
          stream.on('close', runNext);
          stream.stderr.on('data', (d) => console.error(d.toString()));
        });
      };
      runNext();
    });
    conn.on('error', (err) => ctx.reply(`❌ Connection failed: ${err.message}`));
    conn.connect({ host: ip, port: 22, username: 'root', password });
  });

  // ─────────────────────────────────────────────────────────────
  //   ERROR HANDLER
  // ─────────────────────────────────────────────────────────────
  botInstance.catch((err, ctx) => {
    console.error('Bot error:', err);
    ctx.reply('An error occurred.').catch(() => {});
  });
}

// ─────────────────────────────────────────────────────────────
//   SESSION WATCHER & PING
// ─────────────────────────────────────────────────────────────

function startSessionWatcher() {
  setInterval(async () => {
    try {
      const { status, body } = await ghRequest('GET', '');
      if (status !== 200 || !Array.isArray(body)) return;
      const sessionIds = new Set();
      for (const item of body) {
        const m = item.path.match(/^sessions\/([^\/]+)\/creds\.json$/);
        if (m) sessionIds.add(m[1]);
      }
      for (const sid of sessionIds) {
        if (activeSockets.has(sid)) continue;
        // Parked after repeated credential refusals (403): do not
        // restart it on every sweep — a human must ask for it back.
        if (reconnectPolicy.isParked(sid)) continue;
        if (!sessionExists(sid)) {
          logInfo('WATCHER', `New session detected: ${sid}`);
          await downloadSessionFromGitHub(sid);
        }
        if (sessionExists(sid) && !activeSockets.has(sid)) {
          logInfo('WATCHER', `Starting: ${sid}`);
          let tgUserId = null;
          const allPairs = getAllPairs();
          for (const [uid, pairs] of Object.entries(allPairs)) {
            if (pairs.find(p => p.sessionId === sid)) { tgUserId = uid; break; }
          }
          notifiedConnected.add(sid);
          startWhatsApp(sid, null, null, tgUserId).catch(e => logError('WATCHER', e.message));
        }
      }
    } catch {}
  }, 30000);
  logSuccess('WATCHER', 'Live session watcher started (30s interval)');
}

function startPingLoop() {
  const urls = [settings.PANEL_URL, settings.WEBSITE_URL].filter(Boolean);
  http.createServer((req, res) => {
    const uptime = formatUptime(Date.now() - global.botStartTime);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'alive', uptime, sessions: activeSockets.size }));
  }).listen(process.env.PORT || 3001, () => {
    logSuccess('PING', `Health server :${process.env.PORT || 3001}`);
  });
  setInterval(() => {
    const uptime = formatUptime(Date.now() - global.botStartTime);
    process.stdout.write(chalk.gray(`[UPTIME] ${uptime}\n`));
    for (const url of urls) {
      try {
        const parsed = new URL(url);
        const mod = parsed.protocol === 'https:' ? https : http;
        const req = mod.get(url, res => logInfo('PING', `${url} → ${res.statusCode}`));
        req.on('error', () => {});
        req.setTimeout(8000, () => req.destroy());
      } catch {}
    }
  }, 4 * 60 * 1000);
}

// ─────────────────────────────────────────────────────────────
//   LAUNCH
// ─────────────────────────────────────────────────────────────

async function launch() {
  // ── Banner (rainbow console, ported from TALKLESS XMD) ──
  // Either entry point is enough: a Telegram token, a Neon database, or both.
  // With neither there is nothing to connect, so say so and stop.
  const telegramToken   = String(process.env.TELEGRAM_TOKEN || settings.TELEGRAM_TOKEN || '').trim();
  const telegramEnabled = telegramToken.includes(':') && telegramToken.length > 20;
  const websiteEnabled  = Boolean(String(process.env.NEON_DATABASE_URL || '').trim());

  logBanner({ telegram: telegramEnabled, website: websiteEnabled });

  if (!telegramEnabled && !websiteEnabled) {
    logError('CONFIG', 'nothing to connect: set TELEGRAM_TOKEN and/or NEON_DATABASE_URL');
    process.exit(1);
  }

  global._startWhatsApp = (...args) => startWhatsApp(...args);
  // The WhatsApp .pair command uses the same native Baileys flow as Telegram,
  // but keeps its session isolated per requester and target number.
  global._pairWhatsAppNumber = async (phone, requester, onCode) => {
    const sessionId = `wa_pair_${requester}_${phone}`;
    if (activeSockets.has(sessionId) || [...activeSockets.values()].some(s => s.__waNum === phone)) {
      throw new Error(`⚠️ Pairing for +${phone} is already in progress or connected.`);
    }
    if (sessionExists(sessionId)) {
      throw new Error(`ℹ️ A session for +${phone} already exists. Use the existing paired session or remove it before pairing again.`);
    }
    return startWhatsApp(sessionId, null, phone, null, onCode);
  };

  // ── Telegram control (optional) ──
  // Without a token every handler is still registered but nothing is polled
  // and sends are no-ops, so website pairing keeps working on its own.
  let mainBot = null;
  if (telegramEnabled) {
    mainBot = new Telegraf(telegramToken);
    global._mainBotInstance = mainBot;
    setupBot(mainBot, { isMain: true });
  } else {
    global._mainBotInstance = null;
    logWarn('TELEGRAM', 'TELEGRAM_TOKEN not set - Telegram control OFF, website pairing only');
  }

  logInfo('PREMIUM', `Mode: ${premData.premOnly ? 'Premium-only' : 'Public'} | Owners: ${[settings.OWNER_TELEGRAM_ID, ...premData.owners].length} | Prem users: ${premData.premUsers.length}`);
  logInfo('REPLIES', `Loaded ${pendingReplies.size} pending reply(ies) from disk`);
  logInfo('PAYSTACK', PAYSTACK_SECRET ? '✅ Paystack configured' : '❌ Paystack secret missing');
  logInfo('PANEL', PANEL_DOMAIN ? `✅ Panel domain: ${PANEL_DOMAIN}` : '❌ Panel domain missing');

  // Start the animation loop for colorful buttons
  if (mainBot) {
    startAnimationLoop(mainBot);
    logSuccess('ANIMATION', 'Color animation started (changes every 1 second)');
  }

  startPingLoop();
  startSessionWatcher();

  // ── Website pairing (Neon) ──
  // Three loops poll the same database the pairing website writes to.
  if (!webPairing.startAll({ startWhatsApp: global._startWhatsApp })) {
    logWarn('WEBSITE', 'Pairing bridge off - set NEON_DATABASE_URL to enable it');
  }

  // ── Reload existing sessions ──
  await syncSessionsFromGitHub();
  const list = listSessions();
  logInfo('STARTUP', `Reloading ${list.length} session(s)`);
  const allPairs = getAllPairs();
  list.forEach((sid, i) => {
    let tgUserId = null;
    for (const [uid, pairs] of Object.entries(allPairs)) {
      if (pairs.find(p => p.sessionId === sid)) { tgUserId = uid; break; }
    }
    notifiedConnected.add(sid);
    setTimeout(() => startWhatsApp(sid, null, null, tgUserId).catch(e => logError(sid, e.message)), i * 1200);
  });

  if (mainBot) {
    mainBot.launch({ dropPendingUpdates: true })
      .catch((e) => logError('TELEGRAM', e.message || e));
    logSuccess('TELEGRAM', 'Bot running');
  } else {
    logSuccess('WEBSITE', 'website-only mode - pair from the site');
  }

  const shutdown = (signal) => {
    logWarn('SYSTEM', `${signal} received - shutting down`);
    try { if (mainBot) mainBot.stop(signal); } catch (_) {}
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

launch().catch(e => { logError('FATAL', e.message); process.exit(1); });
