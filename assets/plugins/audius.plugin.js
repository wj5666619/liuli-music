/* 琉音内置 · Audius 全球音乐
 * 公开 API，可直接播放完整曲目；不需要账号。
 */
const axios = require('axios');
const APP = 'LiuliMusic';
const PAGE_SIZE = 20;

function coverOf(t) {
  const art = t.artwork || {};
  return art['480x480'] || art['150x150'] || art['1000x1000'] || '';
}

function formatTrack(t) {
  return {
    id: String(t.id),
    title: String(t.title || '未命名'),
    artist: String((t.user && t.user.name) || ''),
    album: String(t.album_name || ''),
    artwork: coverOf(t),
    duration: Number(t.duration) || 0,
    platform: 'Audius',
    url_slug: t.permalink || '',
  };
}

async function search(query, page = 1, type = 'music') {
  if (type !== 'music') return { isEnd: true, data: [] };
  const res = await axios.get('https://api.audius.co/v1/tracks/search', {
    params: {
      query: String(query || ''),
      limit: PAGE_SIZE,
      offset: (Math.max(1, Number(page) || 1) - 1) * PAGE_SIZE,
      app_name: APP,
    },
    timeout: 22000,
    headers: { 'user-agent': 'LiuliMusic/0.37', accept: 'application/json' },
  });
  const rows = Array.isArray(res.data && res.data.data) ? res.data.data : [];
  return { isEnd: rows.length < PAGE_SIZE, data: rows.map(formatTrack) };
}

async function getMediaSource(item) {
  if (!item || !item.id) throw new Error('缺少 Audius 曲目 ID');
  return { url: `https://api.audius.co/v1/tracks/${encodeURIComponent(item.id)}/stream?app_name=${APP}` };
}

module.exports = {
  platform: 'Audius',
  version: '0.1.0',
  author: '琉音',
  primaryKey: ['id'],
  cacheControl: 'no-cache',
  supportedSearchType: ['music'],
  srcUrl: 'assets/plugins/audius.plugin.js',
  search,
  getMediaSource,
};
