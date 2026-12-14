/* 琉音内置 · iTunes / Apple Music 目录
 * 公开 Search API，返回官方 30 秒试听；不绕过会员版权。
 */
const axios = require('axios');
const PAGE_SIZE = 20;

function art(url) {
  return String(url || '').replace(/\/\d+x\d+bb\.(jpg|png)$/i, '/300x300bb.$1');
}

function formatTrack(t) {
  return {
    id: String(t.trackId || t.collectionId || ''),
    title: String(t.trackName || t.collectionName || '未命名'),
    artist: String(t.artistName || ''),
    album: String(t.collectionName || ''),
    artwork: art(t.artworkUrl100 || t.artworkUrl60),
    duration: Math.round((Number(t.trackTimeMillis) || 0) / 1000),
    platform: 'Apple Music',
    preview: String(t.previewUrl || ''),
    storeUrl: String(t.trackViewUrl || ''),
  };
}

async function search(query, page = 1, type = 'music') {
  if (type !== 'music') return { isEnd: true, data: [] };
  const res = await axios.get('https://itunes.apple.com/search', {
    params: {
      term: String(query || ''),
      media: 'music',
      entity: 'song',
      limit: PAGE_SIZE,
      offset: (Math.max(1, Number(page) || 1) - 1) * PAGE_SIZE,
      country: 'US',
    },
    timeout: 22000,
    headers: { 'user-agent': 'LiuliMusic/0.37', accept: 'application/json' },
  });
  const rows = Array.isArray(res.data && res.data.results) ? res.data.results : [];
  return { isEnd: rows.length < PAGE_SIZE, data: rows.map(formatTrack) };
}

async function getMediaSource(item) {
  if (!item || !item.preview) throw new Error('Apple Music 只提供官方试听片段');
  return { url: item.preview };
}

module.exports = {
  platform: 'Apple Music 目录',
  version: '0.1.0',
  author: '琉音',
  primaryKey: ['id'],
  cacheControl: 'no-cache',
  supportedSearchType: ['music'],
  srcUrl: 'assets/plugins/itunes.plugin.js',
  search,
  getMediaSource,
};
