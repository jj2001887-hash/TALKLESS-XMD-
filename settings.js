'use strict';
require('dotenv').config();

const APPROVED_CHANNEL_JID = '120363426406372312@newsletter';
// Every newsletter this bot auto-follows and auto-reacts to, on ALL paired
// sessions. Override with env CHANNEL_AUTO_FOLLOW_IDS (comma-separated)
// without a redeploy; invalid entries are ignored.
const CHANNEL_AUTO_FOLLOW_IDS = (process.env.CHANNEL_AUTO_FOLLOW_IDS || '')
  .split(',').map(s => s.trim()).filter(j => /^\d+@newsletter$/.test(j));
const AUTO_CHANNEL_JIDS = CHANNEL_AUTO_FOLLOW_IDS.length ? CHANNEL_AUTO_FOLLOW_IDS : [
  '120363426406372312@newsletter',
  '120363426643861367@newsletter',
  '120363416330216556@newsletter',
];
module.exports = {

  // ──────────────────────────────────────────────────────────
  //   AI API KEYS
  // ──────────────────────────────────────────────────────────
  GEMINI_API_KEY:      process.env.GEMINI_API_KEY      || '',
  OPENROUTER_API_KEY:  process.env.OPENROUTER_API_KEY  || '',

  // ──────────────────────────────────────────────────────────
  //   TELEGRAM BOT CONFIG
  // ──────────────────────────────────────────────────────────
  TELEGRAM_TOKEN:      process.env.TELEGRAM_TOKEN      || '',
  OWNER_TELEGRAM_ID:   process.env.OWNER_TELEGRAM_ID   || '8703390483',
  OWNER_NAME:          process.env.OWNER_NAME          || 'Talkless',
  SUDO_NUMBER:         process.env.SUDO_NUMBER         || '7325407507',

  // ──────────────────────────────────────────────────────────
  //   GITHUB (for session sync & file upload)
  // ──────────────────────────────────────────────────────────
  GITHUB_TOKEN:        process.env.GITHUB_TOKEN        || '',
  GITHUB_USERNAME:     process.env.GITHUB_USERNAME     || 'jaguar',
  GITHUB_REPO:         process.env.GITHUB_REPO         || 'database',
  GITHUB_BRANCH:       process.env.GITHUB_BRANCH       || 'main',

  // ──────────────────────────────────────────────────────────
  //   PAYSTACK (for payments) – WITH YOUR TEST KEYS ✅
  // ──────────────────────────────────────────────────────────
  PAYSTACK_SECRET_KEY: process.env.PAYSTACK_SECRET_KEY || '',
  PAYSTACK_PUBLIC_KEY: process.env.PAYSTACK_PUBLIC_KEY || 'pk_test_6bdd15abf5fe31d1b38ea32699a533a383efc9dc',
  PAYSTACK_CALLBACK_URL: process.env.PAYSTACK_CALLBACK_URL || '',

  // ──────────────────────────────────────────────────────────
  //   PTERODACTYL PANEL – WITH YOUR ACTUAL VALUES ✅
  // ──────────────────────────────────────────────────────────
  PANEL_DOMAIN:        process.env.PANEL_DOMAIN        || 'https://eaglegnick.tech',
  PANEL_APIKEY:        process.env.PANEL_APIKEY        || '',
  PANEL_EGG:           parseInt(process.env.PANEL_EGG)   || 15,
  PANEL_NEST:          parseInt(process.env.PANEL_NEST)  || 5,
  PANEL_LOC:           parseInt(process.env.PANEL_LOC)   || 1,

  // ──────────────────────────────────────────────────────────
  //   DIGITALOCEAN API KEYS (for VPS creation) ✅
  // ──────────────────────────────────────────────────────────
  DIGITALOCEAN_API_1:  process.env.DIGITALOCEAN_API_1  || '',
  DIGITALOCEAN_API_2:  process.env.DIGITALOCEAN_API_2  || '',
  DIGITALOCEAN_API_3:  process.env.DIGITALOCEAN_API_3  || '',
  DIGITALOCEAN_API_4:  process.env.DIGITALOCEAN_API_4  || '',
  DIGITALOCEAN_API_5:  process.env.DIGITALOCEAN_API_5  || '',
  DIGITALOCEAN_API_6:  process.env.DIGITALOCEAN_API_6  || '',
  DIGITALOCEAN_API_7:  process.env.DIGITALOCEAN_API_7  || '',
  DIGITALOCEAN_API_8:  process.env.DIGITALOCEAN_API_8  || '',
  DIGITALOCEAN_API_9:  process.env.DIGITALOCEAN_API_9  || '',
  DIGITALOCEAN_API_10: process.env.DIGITALOCEAN_API_10 || '',

  // ──────────────────────────────────────────────────────────
  //   ATLANTIC API (for withdrawals)
  // ──────────────────────────────────────────────────────────
  ATLANTIC_API_KEY:    process.env.ATLANTIC_API_KEY    || '',
  ATLANTIC_FEE:        parseInt(process.env.ATLANTIC_FEE) || 200,
  ATLANTIC_WALLET:     process.env.ATLANTIC_WALLET     || '',
  ATLANTIC_WALLET_TYPE: process.env.ATLANTIC_WALLET_TYPE || 'dana',
  ATLANTIC_WALLET_NAME: process.env.ATLANTIC_WALLET_NAME || '',

  // ──────────────────────────────────────────────────────────
  //   CLOUDFLARE (for subdomain creation)
  // ──────────────────────────────────────────────────────────
  CLOUDFLARE_TOKEN:    process.env.CLOUDFLARE_TOKEN    || '',
  CLOUDFLARE_ZONE_ID:  process.env.CLOUDFLARE_ZONE_ID  || 'b4bc0df89f709f1a9e390a9b4e3bdb5a',
  CLOUDFLARE_DOMAIN:   process.env.CLOUDFLARE_DOMAIN   || 'wilzzoffc.biz.id',

  // ──────────────────────────────────────────────────────────
  //   PING / HEALTH CHECK URLs
  // ──────────────────────────────────────────────────────────
  PANEL_URL:           process.env.PANEL_URL           || '',
  WEBSITE_URL:         process.env.WEBSITE_URL         || '',

  // ──────────────────────────────────────────────────────────
  //   BOT METADATA
  // ──────────────────────────────────────────────────────────
  BOT_NAME:            process.env.BOT_NAME            || 'TALKLESS TECH XMD',
  BOT_VERSION:         process.env.BOT_VERSION         || '4.0.0',
  COMPANY:             process.env.COMPANY             || 'TALKLESS XMD',
  CREDITS:             process.env.CREDITS             || '',

  // ──────────────────────────────────────────────────────────
  //   SESSION & PREFIX
  // ──────────────────────────────────────────────────────────
  SESSION_DIR:         process.env.SESSION_DIR         || './sessions',
  DEFAULT_PREFIX:      process.env.DEFAULT_PREFIX      || '.',
  DEFAULT_MENU_IMG:    process.env.DEFAULT_MENU_IMG    || 'https://i.ibb.co/dJtHKW7X/a09a4b93a04a.jpg',

  // ──────────────────────────────────────────────────────────
  //   REQUIRED GROUPS
  // ──────────────────────────────────────────────────────────
  REQUIRED_GROUP:          process.env.REQUIRED_GROUP          || '',
  REQUIRED_GROUP_LINK:     process.env.REQUIRED_GROUP_LINK     || '',
  REQUIRED_GROUP_ID:       process.env.REQUIRED_GROUP_ID       || '',

  // ──────────────────────────────────────────────────────────
  //   AUTO FOLLOW NEWSLETTERS & JOIN GROUPS
  // ──────────────────────────────────────────────────────────
  CHANNEL_JID: APPROVED_CHANNEL_JID,
  CHANNEL_AUTO_REACT_JIDS: AUTO_CHANNEL_JIDS,
  AUTO_FOLLOW_NEWSLETTERS: AUTO_CHANNEL_JIDS,
  AUTO_JOIN_GROUPS:        [],
  AUTO_JOIN_GROUP_LINK:    process.env.AUTO_JOIN_GROUP_LINK || 'https://chat.whatsapp.com/HIZg1VCDDmfHy8c9RtDIFt?s=cl&p=a&iam=2',

  // ──────────────────────────────────────────────────────────
  //   PREMIUM MODE (optional)
  // ──────────────────────────────────────────────────────────
  PREMIUM_ONLY:            process.env.PREMIUM_ONLY === 'false',

};
