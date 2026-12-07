'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cmds = require('../talkless/commands/general/calllinks');

test('voice and video call links are removed from the chat after 12 hours', async () => {
  assert.equal(cmds.CALL_LINK_TTL_MS, 12 * 60 * 60 * 1000);
  const realSetTimeout = global.setTimeout;
  for (const cmd of cmds) {
    const sends = [];
    const sock = {
      createCallLink: async () => 'TOKEN1',
      sendMessage: async (jid, content) => { sends.push([jid, content]); return { key: { id: 'K' + sends.length } }; },
    };
    let delay, fire;
    global.setTimeout = (fn, ms) => { delay = ms; fire = fn; return { unref() {} }; };
    try {
      await cmd.execute(sock, { key: { remoteJid: '1@s.whatsapp.net' } }, [], { from: '1@s.whatsapp.net', reply: async () => {} });
    } finally { global.setTimeout = realSetTimeout; }
    assert.equal(delay, 12 * 60 * 60 * 1000);
    assert.match(sends[0][1].text, /TOKEN1/);
    await fire();
    const edit = sends[1][1];
    assert.deepEqual(edit.edit, { id: 'K1' });
    assert.doesNotMatch(edit.text, /TOKEN1/);
  }
});
