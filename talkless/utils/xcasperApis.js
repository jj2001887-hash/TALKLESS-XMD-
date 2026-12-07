'use strict';

const axios = require('axios');

const MUSIC_BASE = 'https://ytm.xcasper.space';
const VIDEO_BASE = 'https://ytv.xcasper.space';
const HEADERS = {
  'User-Agent': 'TALKLESS-XMD/3.1',
  Accept: 'application/json, */*'
};
const SEARCH_TTL = 2 * 60 * 1000;
const searchCache = new Map();
const searchInflight = new Map();

function cleanId(value) {
  const text = String(value || '').trim();
  const match = text.match(/(?:youtu\.be\/|[?&]v=|youtube\.com\/(?:shorts\/|embed\/))([A-Za-z0-9_-]{11})/i);
  return match ? match[1] : (/^[A-Za-z0-9_-]{11}$/.test(text) ? text : null);
}

function secondsFromDuration(value) {
  if (typeof value === 'number') return value;
  const parts = String(value || '').split(':').map(Number);
  if (!parts.length || parts.some(Number.isNaN)) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

async function getJson(url, params, timeout = 15000) {
  const response = await axios.get(url, { params, timeout, headers: HEADERS });
  if (!response.data?.success) throw new Error('X CASPER API returned no result');
  return response.data;
}

async function searchMusic(query) {
  const key = String(query || '').trim().toLowerCase();
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < SEARCH_TTL) return cached.value;
  if (searchInflight.has(key)) return searchInflight.get(key);
  const request = (async () => {
    const body = await getJson(`${MUSIC_BASE}/api/search`, { q: query }, 8000);
    const item = body.results?.find(result => result?.type === 'song' && (result.videoId || result.id)) || body.topResult;
    const id = cleanId(item?.videoId || item?.id);
    if (!item || !id) throw new Error('X CASPER music search returned no playable song');
    const artist = item.artists?.map(artistItem => artistItem.name).filter(Boolean).join(', ') || item.subtitle?.split(' • ')[1] || '';
    const value = {
      url: `https://youtu.be/${id}`,
      videoId: id,
      title: item.title || query,
      artist,
      duration: item.duration || item.subtitle?.match(/\d+:[0-9]{2}/)?.[0] || '',
      seconds: item.duration_seconds || secondsFromDuration(item.duration),
      thumb: item.thumbnail || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
    };
    searchCache.set(key, { at: Date.now(), value });
    return value;
  })().finally(() => searchInflight.delete(key));
  searchInflight.set(key, request);
  return request;
}

function musicDownloadUrl(videoId) {
  const id = cleanId(videoId);
  if (!id) throw new Error('Invalid YouTube video id');
  return `${MUSIC_BASE}/api/download/${id}`;
}

async function searchVideo(query) {
  const body = await getJson(`${VIDEO_BASE}/api/search`, { q: query, type: 'video', tab: 'all' });
  const item = body.results?.find(result => result?.type === 'video' && (result.id || result.videoId));
  const id = cleanId(item?.id || item?.videoId);
  if (!item || !id) throw new Error('X CASPER video search returned no playable video');
  return {
    url: `https://youtu.be/${id}`,
    videoId: id,
    title: item.title || query,
    artist: item.channel || '',
    author: { name: item.channel || '' },
    duration: item.duration || '',
    seconds: item.duration_seconds || secondsFromDuration(item.duration),
    thumb: item.thumbnail || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    views: item.views || ''
  };
}

function videoDownloadUrl(videoId, quality = 720) {
  const id = cleanId(videoId);
  if (!id) throw new Error('Invalid YouTube video id');
  return `${VIDEO_BASE}/api/download/${id}?format=mp4&quality=${encodeURIComponent(quality)}`;
}

module.exports = {
  MUSIC_BASE,
  VIDEO_BASE,
  cleanId,
  searchMusic,
  musicDownloadUrl,
  searchVideo,
  videoDownloadUrl,
  secondsFromDuration
};
