'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { installCallLink } = require('../helper/callLink');

test('installCallLink adds createCallLink and sends a link_create query for voice and video', async () => {
  const queries = [];
  const sock = {
    generateMessageTag: () => 'tag1',
    query: async node => { queries.push(node); return { tag: 'iq', content: [{ tag: 'link_create', attrs: { token: 'ABC123' } }] }; },
  };
  installCallLink(sock);
  assert.equal(await sock.createCallLink('audio'), 'ABC123');
  assert.equal(await sock.createCallLink('video'), 'ABC123');
  assert.equal(queries[0].content[0].tag, 'link_create');
  assert.equal(queries[0].content[0].attrs.media, 'audio');
  assert.equal(queries[1].content[0].attrs.media, 'video');
  await assert.rejects(() => sock.createCallLink('text'));
});

test('installCallLink keeps a native createCallLink untouched', () => {
  const native = async () => 'native';
  const sock = { createCallLink: native, query: async () => ({}) };
  installCallLink(sock);
  assert.equal(sock.createCallLink, native);
});
