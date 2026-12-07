'use strict';

const axios = require('axios');
const config = require('../../config');
const { searchMusic, searchVideo, cleanId, videoDownloadUrl } = require('../../utils/xcasperApis');

const ytUrl = value => {
  const id = cleanId(value);
  return id ? { id, url: `https://youtu.be/${id}` } : null;
};

module.exports = {
  name: 'musicvideo',
  aliases: ['songvideo', 'playvideo', 'mv'],
  category: 'media',
  description: 'Search and send a music video as MP4 using X CASPER',
  usage: '.musicvideo <song name or YouTube URL>',
  async execute(sock, msg, args, extra) {
    const query = args.join(' ').trim();
    if (!query) return extra.reply(`🎬 Usage: ${config.prefix || '.'}musicvideo <song name or YouTube URL>`);
    await extra.react?.('🎥');
    try {
      const result = ytUrl(query) || await searchVideo(query).catch(() => searchMusic(query));
      const title = result.title || 'Music video';
      const id = result.videoId || result.id || cleanId(result.url);
      if (!id) throw new Error('No playable video was found');
      const mediaUrl = videoDownloadUrl(id);
      const caption = `🎬 *${title}*\n👤 ${result.artist || result.author?.name || ''}`.trim();
      try {
        await sock.sendMessage(extra.from, { video: { url: mediaUrl }, mimetype: 'video/mp4', caption }, { quoted: msg });
      } catch (_) {
        const response = await axios.get(mediaUrl, { responseType: 'arraybuffer', timeout: 180000, headers: { 'User-Agent': 'TALKLESS-XMD/3.1' } });
        await sock.sendMessage(extra.from, { video: Buffer.from(response.data), mimetype: 'video/mp4', caption }, { quoted: msg });
      }
      await extra.react?.('✅');
    } catch (error) {
      console.error('[musicvideo] error:', error.message);
      await extra.react?.('❌');
      await extra.reply('❌ Music video download failed. Try a shorter title or a direct YouTube link.');
    }
  }
};
