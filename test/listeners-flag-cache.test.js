'use strict';

// listeners.js group-flag cache — the reply-speed work caches getGroupFlag
// for 10s instead of reading + parsing the flag JSON from disk on every
// group message. Stubs axios + chalk (Module._load pattern, as in
// test/getpp.test.js) because this machine has no node_modules installed.
// The test writes a real flag file under database/ and restores it after.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const originalLoad = Module._load;
const axiosStub = { get: async () => { throw new Error('axios stub: no network in tests'); } };
const chalkStub = new Proxy({}, { get: () => (s) => s });

const FLAG_FILE = path.join(__dirname, '..', 'database', 'antilink.json');
const GROUP = '120363100000050@g.us';

let listeners;
function withStubs(fn) {
  Module._load = function (request, parent, isMain) {
    if (request === 'axios') return axiosStub;
    if (request === 'chalk') return chalkStub;
    return originalLoad.call(this, request, parent, isMain);
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => { Module._load = originalLoad; });
}

test('getGroupFlag caches the disk read for 10s; setGroupFlag invalidates', async () => {
  // Save whatever flag file already exists (none in a fresh local copy).
  const hadFile = fs.existsSync(FLAG_FILE);
  const original = hadFile ? fs.readFileSync(FLAG_FILE, 'utf8') : null;
  try {
    await withStubs(async () => {
      listeners = require('../helper/listeners');
      const { getGroupFlag, setGroupFlag } = listeners;

      assert.equal(getGroupFlag('antilink.json', GROUP), false, 'no flag yet');
      setGroupFlag('antilink.json', GROUP, true);
      assert.equal(getGroupFlag('antilink.json', GROUP), true, 'set then read');

      // Remove the flag on disk behind the cache's back: a cached read must
      // still say true (proves the second call did not re-read the file).
      fs.writeFileSync(FLAG_FILE, JSON.stringify({}));
      assert.equal(getGroupFlag('antilink.json', GROUP), true, 'cached within TTL');

      // Writing through setGroupFlag invalidates the cache immediately.
      setGroupFlag('antilink.json', GROUP, false);
      assert.equal(getGroupFlag('antilink.json', GROUP), false, 'invalidated by set');
      setGroupFlag('antilink.json', GROUP, true);
      assert.equal(getGroupFlag('antilink.json', GROUP), true, 'set again works');
    });
  } finally {
    // Restore the flag file exactly as it was (or remove it if it is new).
    if (hadFile) fs.writeFileSync(FLAG_FILE, original);
    else if (fs.existsSync(FLAG_FILE)) fs.unlinkSync(FLAG_FILE);
    const bak = `${FLAG_FILE}.bak`;
    if (fs.existsSync(bak) && !hadFile) { try { fs.unlinkSync(bak); } catch (_) {} }
  }
});
