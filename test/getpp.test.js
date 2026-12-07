'use strict';

// getpp — one canonical implementation, no duplicate registration.
// Stubs @whiskeysockets/baileys (jidDecode/jidEncode) and axios, following
// the Module._load pattern used by test/autolikestatus.test.js, because
// this machine has no node_modules installed.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;

function jidDecode(jid) {
  if (!jid || typeof jid !== 'string') return null;
  const at = jid.indexOf('@');
  if (at <= 0) return null;
  const userPart = jid.slice(0, at);
  const server = jid.slice(at + 1);
  if (!userPart || !server) return null;
  return { user: userPart.split(':')[0], server };
}
function jidEncode(user, server) {
  return `${user}@${server}`;
}

const baileysStub = { jidDecode, jidEncode };

let axiosGetImpl = async () => { throw new Error('axios stub: no impl set'); };
const axiosStub = { get: (...args) => axiosGetImpl(...args) };

let getpp;
let setppShim;

function withStubs(fn) {
  Module._load = function (request, parent, isMain) {
    if (request === '@whiskeysockets/baileys') return baileysStub;
    if (request === 'axios') return axiosStub;
    return originalLoad.call(this, request, parent, isMain);
  };
  return Promise.resolve().then(fn).finally(() => { Module._load = originalLoad; });
}

// Fake socket: profilePictureUrl answers per-JID, like the real one
// (URL on success, Boom-style error otherwise).
function makeSock({ ppUrlByJid = {}, failJids = {}, lidToPn = {}, ws = undefined, sessionId = undefined, hangProfilePicture = false } = {}) {
  const sends = [];
  const ppCalls = [];
  return {
    sends,
    ppCalls,
    user: { id: '254700000001@s.whatsapp.net' },
    // `ws`/`__sessionId` let tests simulate a live, dead or reconnecting
    // serving session; omitted for the older tests (no registry, no id).
    ...(ws !== undefined ? { ws } : {}),
    ...((sessionId !== undefined) ? { __sessionId: sessionId } : {}),
    signalRepository: {
      lidMapping: {
        getPNForLID: async jid => lidToPn[jid] || null
      }
    },
    profilePictureUrl: async (jid, _type) => {
      ppCalls.push(jid);
      if (hangProfilePicture) return new Promise(() => {});
      if (failJids[jid]) {
        const err = new Error(failJids[jid].message || 'boom');
        err.output = { statusCode: failJids[jid].code };
        throw err;
      }
      if (ppUrlByJid[jid]) return ppUrlByJid[jid];
      const err = new Error('item-not-found');
      err.output = { statusCode: 404 };
      throw err;
    },
    sendMessage: async (...args) => {
      sends.push(args);
      return { key: { id: 'sent' } };
    }
  };
}

function makeExtra({ from = '254711111111@s.whatsapp.net', sender = '254711111111@s.whatsapp.net', groupMetadata = null } = {}) {
  const replies = [];
  return {
    extra: {
      from,
      sender,
      groupMetadata,
      reply: async text => { replies.push(text); },
      react: async () => {}
    },
    replies
  };
}

function makeMsg({ remoteJid = '254711111111@s.whatsapp.net', participant, message = {} } = {}) {
  return { key: { remoteJid, participant, id: 'msg1' }, message };
}

const PP_URL = 'https://pps.whatsapp.net/v/t61.24694-24/abc.jpg?oe=1';

test('setup: load the command with baileys + axios stubbed', async () => {
  await withStubs(async () => {
    getpp = require('../talkless/commands/general/getpp');
    setppShim = require('../talkless/commands/general/setpp');
    assert.equal(getpp.name, 'getpp');
  });
});

test('no duplicate registration: setpp.js re-exports the same getpp command', async () => {
  await withStubs(async () => {
    assert.strictEqual(setppShim, getpp, 'both files must resolve to the same command object');
  });
});

test('all historic aliases converge on the one implementation', async () => {
  await withStubs(async () => {
    assert.deepEqual(
      [...getpp.aliases].sort(),
      ['getdp', 'getpic', 'gp', 'pfp', 'pp', 'profilepic'].sort(),
      'old getpp.js aliases (profilepic/pp/pfp) + old setpp.js aliases (gp/getpic/getdp)'
    );
  });
});

test('.getpp <number> fetches THAT number, not the sender (old copy ignored args)', async () => {
  await withStubs(async () => {
    const sock = makeSock({ ppUrlByJid: { '254722222222@s.whatsapp.net': PP_URL } });
    axiosGetImpl = async () => ({ data: Buffer.from('fake-image-bytes') });
    const { extra, replies } = makeExtra({ sender: '254711111111@s.whatsapp.net' });
    const msg = makeMsg({});
    await getpp.execute(sock, msg, ['254722222222'], extra);
    assert.equal(replies.length, 0, 'should succeed, not reply with an error');
    assert.equal(sock.sends.length, 1);
    const [to, content] = sock.sends[0];
    assert.equal(to, '254711111111@s.whatsapp.net');
    assert.ok(Buffer.isBuffer(content.image), 'image sent as a downloaded buffer');
    assert.match(content.caption, /254722222222/);
    assert.ok(content.mentions.includes('254722222222@s.whatsapp.net'));
  });
});

test('mention target wins over everything else', async () => {
  await withStubs(async () => {
    const sock = makeSock({ ppUrlByJid: { '254733333333@s.whatsapp.net': PP_URL } });
    axiosGetImpl = async () => ({ data: Buffer.from('img') });
    const { extra } = makeExtra({ from: '120363000000000000@g.us', sender: '254711111111@s.whatsapp.net' });
    const msg = makeMsg({
      remoteJid: '120363000000000000@g.us',
      participant: '254711111111@s.whatsapp.net',
      message: { extendedTextMessage: { text: '.getpp', contextInfo: { mentionedJid: ['254733333333@s.whatsapp.net'] } } }
    });
    await getpp.execute(sock, msg, [], extra);
    assert.equal(sock.sends.length, 1);
    assert.match(sock.sends[0][1].caption, /254733333333/);
  });
});

test('reply to a message in a group fetches the quoted sender, not the group', async () => {
  await withStubs(async () => {
    const sock = makeSock({ ppUrlByJid: { '254744444444@s.whatsapp.net': PP_URL } });
    axiosGetImpl = async () => ({ data: Buffer.from('img') });
    const { extra } = makeExtra({ from: '120363000000000000@g.us', sender: '254711111111@s.whatsapp.net' });
    const msg = makeMsg({
      remoteJid: '120363000000000000@g.us',
      participant: '254711111111@s.whatsapp.net',
      message: {
        extendedTextMessage: {
          text: '.getpp',
          contextInfo: {
            stanzaId: 'q1',
            participant: '254744444444@s.whatsapp.net',
            remoteJid: '120363000000000000@g.us',
            quotedMessage: { conversation: 'hello' }
          }
        }
      }
    });
    await getpp.execute(sock, msg, [], extra);
    assert.equal(sock.sends.length, 1);
    // The old copy used contextInfo.remoteJid as a fallback, which in a
    // group is the group JID — it would have fetched the group picture.
    assert.match(sock.sends[0][1].caption, /254744444444/);
    assert.ok(!sock.sends[0][1].caption.includes('120363000000000000'));
  });
});

test('reply to a sticker also resolves the quoted sender', async () => {
  await withStubs(async () => {
    const sock = makeSock({ ppUrlByJid: { '254755555555@s.whatsapp.net': PP_URL } });
    axiosGetImpl = async () => ({ data: Buffer.from('img') });
    const { extra } = makeExtra({ from: '120363000000000000@g.us', sender: '254711111111@s.whatsapp.net' });
    const msg = makeMsg({
      remoteJid: '120363000000000000@g.us',
      participant: '254711111111@s.whatsapp.net',
      message: {
        stickerMessage: {
          contextInfo: {
            stanzaId: 'q2',
            participant: '254755555555@s.whatsapp.net',
            quotedMessage: { stickerMessage: {} }
          }
        }
      }
    });
    await getpp.execute(sock, msg, [], extra);
    assert.equal(sock.sends.length, 1);
    assert.match(sock.sends[0][1].caption, /254755555555/);
  });
});

test('DM reply resolves the quoted peer via remoteJid', async () => {
  await withStubs(async () => {
    const sock = makeSock({ ppUrlByJid: { '254766666666@s.whatsapp.net': PP_URL } });
    axiosGetImpl = async () => ({ data: Buffer.from('img') });
    const { extra } = makeExtra({ from: '254766666666@s.whatsapp.net', sender: '254700000001@s.whatsapp.net' });
    const msg = makeMsg({
      remoteJid: '254766666666@s.whatsapp.net',
      message: {
        extendedTextMessage: {
          text: '.getpp',
          contextInfo: {
            stanzaId: 'q3',
            remoteJid: '254766666666@s.whatsapp.net',
            quotedMessage: { conversation: 'hi' }
          }
        }
      }
    });
    await getpp.execute(sock, msg, [], extra);
    assert.equal(sock.sends.length, 1);
    assert.match(sock.sends[0][1].caption, /254766666666/);
  });
});

test('no arg, no mention, no quote fetches the sender (own picture)', async () => {
  await withStubs(async () => {
    const sock = makeSock({ ppUrlByJid: { '254711111111@s.whatsapp.net': PP_URL } });
    axiosGetImpl = async () => ({ data: Buffer.from('img') });
    const { extra } = makeExtra({ sender: '254711111111@s.whatsapp.net' });
    await getpp.execute(sock, makeMsg({}), [], extra);
    assert.equal(sock.sends.length, 1);
    assert.match(sock.sends[0][1].caption, /254711111111/);
  });
});

test('LID target resolves to its phone number before fetching', async () => {
  await withStubs(async () => {
    const sock = makeSock({
      ppUrlByJid: { '254777777777@s.whatsapp.net': PP_URL },
      lidToPn: { '123456789@lid': '254777777777@s.whatsapp.net' }
    });
    axiosGetImpl = async () => ({ data: Buffer.from('img') });
    const { extra } = makeExtra({ from: '120363000000000000@g.us', sender: '254711111111@s.whatsapp.net' });
    const msg = makeMsg({
      remoteJid: '120363000000000000@g.us',
      participant: '254711111111@s.whatsapp.net',
      message: { extendedTextMessage: { text: '.getpp', contextInfo: { mentionedJid: ['123456789@lid'] } } }
    });
    await getpp.execute(sock, msg, [], extra);
    assert.equal(sock.sends.length, 1);
    assert.match(sock.sends[0][1].caption, /254777777777/);
  });
});

test('no picture set replies clearly instead of the generic error', async () => {
  await withStubs(async () => {
    const sock = makeSock({}); // every JID 404s
    const { extra, replies } = makeExtra({});
    await getpp.execute(sock, makeMsg({}), ['254722222222'], extra);
    assert.equal(sock.sends.length, 0);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /No profile picture set/);
  });
});

test('private picture (401) replies clearly', async () => {
  await withStubs(async () => {
    const sock = makeSock({ failJids: { '254722222222@s.whatsapp.net': { code: 401, message: 'not-authorized' } } });
    const { extra, replies } = makeExtra({});
    await getpp.execute(sock, makeMsg({}), ['254722222222'], extra);
    assert.equal(sock.sends.length, 0);
    assert.match(replies[0], /private/);
  });
});

test('download failure falls back to sending the picture URL string', async () => {
  await withStubs(async () => {
    const sock = makeSock({ ppUrlByJid: { '254722222222@s.whatsapp.net': PP_URL } });
    axiosGetImpl = async () => { throw new Error('network down'); };
    const { extra, replies } = makeExtra({});
    await getpp.execute(sock, makeMsg({}), ['254722222222'], extra);
    assert.equal(replies.length, 0, 'should not error when the download fails');
    assert.equal(sock.sends.length, 1);
    // Plain URL string — the form Baileys' media preparer handles most
    // reliably in this fork (was `{ url }` object before the silent-fix).
    assert.equal(sock.sends[0][1].image, PP_URL);
  });
});

// ── Silent-failure fix (2026-12-07): hangs are bounded, failures reply ──

test('profilePictureUrl that never resolves times out and replies instead of hanging', async () => {
  await withStubs(async () => {
    const sock = makeSock({ ppUrlByJid: { '254722222222@s.whatsapp.net': PP_URL } });
    // A stalled session: the Baileys query never settles.
    sock.profilePictureUrl = () => new Promise(() => {});
    const { extra, replies } = makeExtra({});
    const prev = getpp._timeouts.FETCH_MS;
    getpp._timeouts.FETCH_MS = 50;
    try {
      await getpp.execute(sock, makeMsg({}), ['254722222222'], extra);
    } finally {
      getpp._timeouts.FETCH_MS = prev;
    }
    assert.equal(sock.sends.length, 0, 'no picture sent');
    assert.equal(replies.length, 1, 'user gets a reply instead of silence');
    assert.match(replies[0], /Timed out/);
  });
});

test('image send that never resolves times out and falls back to the URL text', async () => {
  await withStubs(async () => {
    const sock = makeSock({ ppUrlByJid: { '254722222222@s.whatsapp.net': PP_URL } });
    axiosGetImpl = async () => ({ data: Buffer.from('img') });
    // A stalled session: sendMessage never settles.
    sock.sendMessage = (...args) => { sock.sends.push(args); return new Promise(() => {}); };
    const { extra, replies } = makeExtra({});
    const prev = getpp._timeouts.SEND_MS;
    getpp._timeouts.SEND_MS = 50;
    try {
      await getpp.execute(sock, makeMsg({}), ['254722222222'], extra);
    } finally {
      getpp._timeouts.SEND_MS = prev;
    }
    assert.equal(replies.length, 1, 'user still gets the picture URL as text');
    assert.match(replies[0], /Profile picture/);
    assert.match(replies[0], /pps\.whatsapp\.net/);
  });
});

test('image send that throws falls back to the URL text', async () => {
  await withStubs(async () => {
    const sock = makeSock({ ppUrlByJid: { '254722222222@s.whatsapp.net': PP_URL } });
    axiosGetImpl = async () => ({ data: Buffer.from('img') });
    sock.sendMessage = async () => { throw new Error('send failed'); };
    const { extra, replies } = makeExtra({});
    await getpp.execute(sock, makeMsg({}), ['254722222222'], extra);
    assert.equal(replies.length, 1, 'user still gets the picture URL as text');
    assert.match(replies[0], /pps\.whatsapp\.net/);
  });
});

// ── Flapping-session resilience (2026-12-07): the serving socket may be
// dead or mid-reconnect — wait for it, else borrow a healthy session ──

test('flapping session: dead serving socket, session reconnects — fetch + send use the fresh socket', async () => {
  await withStubs(async () => {
    const prevRegistry = global._activeSockets;
    try {
      const fresh = makeSock({
        ppUrlByJid: { '254722222222@s.whatsapp.net': PP_URL },
        ws: { isOpen: true },
        sessionId: 'wa_web_254700000001'
      });
      global._activeSockets = new Map([['wa_web_254700000001', fresh]]);
      // The old socket object never revives: if the code asked IT for the
      // picture, this throws and the test fails.
      const serving = makeSock({
        ws: { isOpen: false },
        sessionId: 'wa_web_254700000001',
        failJids: { '254722222222@s.whatsapp.net': { code: 500, message: 'must not be called' } }
      });
      axiosGetImpl = async () => ({ data: Buffer.from('img') });
      const { extra, replies } = makeExtra({});
      await getpp.execute(serving, makeMsg({}), ['254722222222'], extra);
      assert.equal(serving.ppCalls.length, 0, 'dead socket must never be asked for the picture');
      assert.equal(fresh.ppCalls.length, 1, 'fresh socket fetched it');
      assert.equal(fresh.ppCalls[0], '254722222222@s.whatsapp.net');
      assert.equal(serving.sends.length, 0, 'nothing sent on the dead socket');
      assert.equal(fresh.sends.length, 1, 'picture sent via the fresh socket');
      assert.equal(replies.length, 0, 'no error reply');
    } finally {
      global._activeSockets = prevRegistry;
    }
  });
});

test('flapping session: serving session stays down — fetch falls back to another healthy session', async () => {
  await withStubs(async () => {
    const prevRegistry = global._activeSockets;
    const prevWait = getpp._timeouts.RECONNECT_WAIT_MS;
    getpp._timeouts.RECONNECT_WAIT_MS = 50;
    try {
      const helper = makeSock({
        ppUrlByJid: { '254722222222@s.whatsapp.net': PP_URL },
        ws: { isOpen: true },
        sessionId: 'wa_web_254799999999'
      });
      global._activeSockets = new Map([['wa_web_254799999999', helper]]);
      const serving = makeSock({
        ws: { isOpen: false },
        sessionId: 'wa_web_254700000001',
        failJids: { '254722222222@s.whatsapp.net': { code: 408, message: 'Connection Closed' } }
      });
      axiosGetImpl = async () => ({ data: Buffer.from('img') });
      const { extra, replies } = makeExtra({});
      await getpp.execute(serving, makeMsg({}), ['254722222222'], extra);
      assert.equal(serving.ppCalls.length, 1, 'serving fetch was attempted first');
      assert.equal(helper.ppCalls.length, 1, 'healthy session fetched it on retry');
      assert.equal(helper.ppCalls[0], '254722222222@s.whatsapp.net');
      assert.equal(replies.length, 0, 'no error reply');
      assert.equal(serving.sends.length, 1, 'picture sent (fake dead socket records the send)');
      assert.match(serving.sends[0][1].caption, /254722222222/);
    } finally {
      global._activeSockets = prevRegistry;
      getpp._timeouts.RECONNECT_WAIT_MS = prevWait;
    }
  });
});

test('flapping session: serving down and no healthy session — clear disconnected reply', async () => {
  await withStubs(async () => {
    const prevRegistry = global._activeSockets;
    const prevWait = getpp._timeouts.RECONNECT_WAIT_MS;
    const prevFetch = getpp._timeouts.FETCH_MS;
    getpp._timeouts.RECONNECT_WAIT_MS = 50;
    getpp._timeouts.FETCH_MS = 50;
    try {
      global._activeSockets = new Map();
      const serving = makeSock({
        ws: { isOpen: false },
        sessionId: 'wa_web_254700000001',
        hangProfilePicture: true
      });
      const { extra, replies } = makeExtra({});
      await getpp.execute(serving, makeMsg({}), ['254722222222'], extra);
      assert.equal(serving.sends.length, 0, 'no picture sent');
      assert.equal(replies.length, 1, 'user gets a reply instead of silence');
      assert.match(replies[0], /disconnected/);
    } finally {
      global._activeSockets = prevRegistry;
      getpp._timeouts.RECONNECT_WAIT_MS = prevWait;
      getpp._timeouts.FETCH_MS = prevFetch;
    }
  });
});
