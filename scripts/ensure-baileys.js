#!/usr/bin/env node
'use strict';
/**
 * ensure-baileys — makes sure the bot runs on PouCode's NxBaileys
 * (`@poucode/baileys`, from github.com/NazCodexID/NxBaileys), the LID-aware
 * Baileys 7 build auto-like status and the rest of this pack need.
 *
 * The actual library source is vendored at vendor/nxbaileys (no GitHub access
 * or `git` binary needed on the host to get it): package.json declares it as
 *   "@whiskeysockets/baileys": "file:vendor/nxbaileys"
 * so a plain `npm install` already puts it in node_modules/@whiskeysockets/baileys
 * and pulls its own dependencies from the npm registry. This script is a
 * health check + repair step for when that didn't happen cleanly (stale
 * node_modules, a lockfile out of sync, etc.) rather than the thing that
 * fetches the library in the first place.
 *
 * Usage (called automatically by "npm start"):
 *   node scripts/ensure-baileys.js            check, reinstall from vendor/ when missing/wrong
 *   node scripts/ensure-baileys.js --info     print the installed build and exit
 *   node scripts/ensure-baileys.js --force    reinstall from vendor/ even when it looks fine
 *
 * Environment:
 *   BAILEYS_SKIP_INSTALL=1  only warn, never run npm install
 *   BAILEYS_KEEP=1 (or a .keep-baileys file in the project root)
 *                           never touch an installed build that fails the check
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PKG_DIR = path.join(ROOT, 'node_modules', '@whiskeysockets', 'baileys');
const PKG_FILE = path.join(PKG_DIR, 'package.json');
const VENDOR_DIR = path.join(ROOT, 'vendor', 'nxbaileys');
const VENDOR_PKG_FILE = path.join(VENDOR_DIR, 'package.json');

// Primary source: the copy of NxBaileys vendored in this repo. No GitHub / git
// needed. Kept only as a label for logs — the actual install always uses the
// local vendor/ folder below.
const GITHUB_REPO = 'NazCodexID/NxBaileys';
const NPM_SPEC = 'file:vendor/nxbaileys';

const args = new Set(process.argv.slice(2));
const INFO_ONLY = args.has('--info') || args.has('-i');
const FORCE = args.has('--force') || args.has('-f');
const SKIP_INSTALL = process.env.BAILEYS_SKIP_INSTALL === '1';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function readInstalled() {
  return readJson(PKG_FILE);
}

function vendorAvailable() {
  return fs.existsSync(VENDOR_PKG_FILE) && fs.existsSync(path.join(VENDOR_DIR, 'lib', 'index.js'));
}

/**
 * A build is usable only when it is PouCode's NxBaileys (vendored copy, name
 * "@poucode/baileys", installed from file:vendor/nxbaileys). Every other build
 * (stock Baileys, wolfsocket, ...) is treated as the old Baileys and replaced.
 */
function inspect(pkg) {
  if (!pkg) return { ok: false, reason: 'not installed' };
  const name = pkg.name || '';
  const version = pkg.version || '0.0.0';
  const homepage = String(pkg.homepage || '');
  const repoText = JSON.stringify(pkg.repository || '');
  const isNx = name === '@poucode/baileys' || /nazcodexid\/nxbaileys/i.test(homepage) || /nazcodexid\/nxbaileys/i.test(repoText);
  if (isNx) return { ok: true, name, version, nx: true };
  return { ok: false, name, version, reason: `${name || 'unknown'} ${version} is not PouCode's NxBaileys` };
}

function runInstall(spec) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const argv = ['install', '--no-audit', '--no-fund', '--legacy-peer-deps', '--omit=dev',
    `@whiskeysockets/baileys@${spec}`];
  console.log(`[BAILEYS] installing ${spec}`);
  try {
    execFileSync(npm, argv, { cwd: ROOT, stdio: 'inherit', env: process.env });
    return true;
  } catch (error) {
    console.warn(`[BAILEYS] install failed (${error.status ?? error.message})`);
    return false;
  }
}

function canLoad() {
  try {
    // Load the library the same way index.js does: Node 20.19+ can require() ESM.
    const lib = require(path.join(PKG_DIR, 'lib', 'index.js'));
    return typeof (lib.default || lib.makeWASocket) === 'function';
  } catch (error) {
    console.warn(`[BAILEYS] installed build cannot be loaded: ${error.message}`);
    return false;
  }
}

function report(state) {
  const pkg = readInstalled();
  const { ok, name, version, nx, reason } = state;
  if (ok) {
    console.log(`[BAILEYS] ${name} ${version} — ${nx ? "PouCode's NxBaileys" : 'custom build'}`);
    if (pkg && pkg.dependencies) {
      const missing = ['ws', 'pino'].filter(dep => {
        try { require.resolve(dep, { paths: [PKG_DIR] }); return false; } catch (_) { return true; }
      });
      if (missing.length) console.warn(`[BAILEYS] warning: missing peer modules: ${missing.join(', ')} (run npm install)`);
    }
  } else {
    console.warn(`[BAILEYS] ${reason}`);
  }
}

// Put a different build in node_modules/@whiskeysockets/baileys by hand and create an empty
// file named .keep-baileys in the project folder (or set BAILEYS_KEEP=1): it is then never replaced.
function keepInstalled() {
  return process.env.BAILEYS_KEEP === '1' || fs.existsSync(path.join(ROOT, '.keep-baileys'));
}

function main() {
  let installed = inspect(readInstalled());
  if (!installed.ok && installed.reason !== 'not installed' && keepInstalled() && !FORCE && !INFO_ONLY) {
    console.log(`[BAILEYS] ${installed.name} ${installed.version} kept as it is (.keep-baileys / BAILEYS_KEEP=1).`);
    installed = { ...installed, ok: true };
    if (canLoad()) return;
  }

  if (INFO_ONLY) {
    report(installed);
    console.log(`[BAILEYS] expected: PouCode's NxBaileys from vendor/nxbaileys (github.com/${GITHUB_REPO})`);
    if (!vendorAvailable()) console.warn('[BAILEYS] warning: vendor/nxbaileys is missing from this copy of the project — re-download it.');
    process.exit(installed.ok ? 0 : 1);
  }

  if (installed.ok && installed.nx && !FORCE) {
    report(installed);
    return;
  }

  if (SKIP_INSTALL) {
    console.warn('[BAILEYS] BAILEYS_SKIP_INSTALL=1: not installing.');
    return;
  }

  if (!installed.ok && installed.reason !== 'not installed') {
    console.log(`[BAILEYS] replacing ${installed.name} ${installed.version}: ${installed.reason}`);
  }

  let ok = false;
  if (vendorAvailable()) {
    ok = runInstall(NPM_SPEC);
  } else {
    console.error('[BAILEYS] vendor/nxbaileys is missing — cannot install NxBaileys from this copy of the project.');
  }

  const after = inspect(readInstalled());
  if (ok && after.ok && canLoad()) {
    report(after);
    return;
  }
  console.error('[BAILEYS] could not install a usable Baileys build.');
  console.error('[BAILEYS] Manual fix: npm install @whiskeysockets/baileys@' + NPM_SPEC);
  console.error('[BAILEYS] (vendor/nxbaileys must be present in the project folder)');
  // Do not kill the bot here: the require() in index.js reports the real error.
}

if (require.main === module) main();

module.exports = { inspect, readInstalled, NPM_SPEC, GITHUB_REPO, vendorAvailable };
