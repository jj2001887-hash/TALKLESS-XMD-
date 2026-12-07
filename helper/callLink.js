'use strict';
/**
 * Adds sock.createCallLink(type) when the installed Baileys build does not ship it,
 * so .voicecall / .videocall work on any Baileys fork.
 *
 * WhatsApp multi-device libraries cannot place, answer or stream live calls. What they
 * can do is create a shareable call link and receive/decline incoming-call events.
 */
const { getBinaryNodeChild } = require('@whiskeysockets/baileys');

function installCallLink(sock) {
  if (!sock || typeof sock.createCallLink === 'function' || typeof sock.query !== 'function') return sock;
  sock.createCallLink = async (type = 'audio', event, timeoutMs) => {
    if (type !== 'audio' && type !== 'video') throw new Error('Call link type must be "audio" or "video".');
    const id = typeof sock.generateMessageTag === 'function'
      ? sock.generateMessageTag()
      : `calllink-${Date.now().toString(36)}`;
    const result = await sock.query({
      tag: 'call',
      attrs: { id, to: '@call' },
      content: [{
        tag: 'link_create',
        attrs: { media: type },
        content: event?.startTime
          ? [{ tag: 'event', attrs: { start_time: String(event.startTime) } }]
          : undefined,
      }],
    }, timeoutMs);
    const token = getBinaryNodeChild(result, 'link_create')?.attrs?.token;
    if (!token) throw new Error('WhatsApp did not return a call-link token. Please try again.');
    return token;
  };
  return sock;
}

module.exports = { installCallLink };
