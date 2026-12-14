/* 琉音内置 · 全球网络电台
 * Radio Browser：全球公开电台目录，点击即放直播流；没有固定时长。
 */
const axios = require('axios');
const PAGE_SIZE = 20;
const HOST = 'https://de1.api.radio-browser.info';

function formatStation(s, index) {
  return {
    id: String(s.stationuuid || `${Date.now()}-${index}`),
    title: String(s.name || '未命名电台').trim(),
    artist: [s.country || '', s.language || ''].filter(Boolean).join(' · ') || '网络电台',
    album: String(s.tags || '').split(',').slice(0, 3).join(' / '),
    artwork: String(s.favicon || ''),
    duration: 0,
    platform: '网络电台',
    streamUrl: String(s.url_resolved || s.url || ''),
    homepage: String(s.homepage || ''),
    isRadio: true,
  };
}

async function search(query, page = 1, type = 'music') {
  if (type !== 'music') return { isEnd: true, data: [] };
  const res = await axios.get(`${HOST}/json/stations/search`, {
    params: {
      name: String(query || ''),
      limit: PAGE_SIZE,
      offset: (Math.max(1, Number(page) || 1) - 1) * PAGE_SIZE,
      hidebroken: 'true',
      order: 'clickcount',
      reverse: 'true',
    },
    timeout: 22000,
    headers: { 'user-agent': 'LiuliMusic/0.37', accept: 'application/json' },
  });
  const rows = Array.isArray(res.data) ? res.data : [];
  return { isEnd: rows.length < PAGE_SIZE, data: rows.map(formatStation) };
}

async function getMediaSource(item) {
  if (!item || !item.streamUrl) throw new Error('电台没有可用的直播地址');
  return { url: item.streamUrl };
}

module.exports = {
  platform: '全球网络电台',
  version: '0.1.0',
  author: '琉音',
  primaryKey: ['id'],
  cacheControl: 'no-cache',
  supportedSearchType: ['music'],
  srcUrl: 'assets/plugins/radio-browser.plugin.js',
  search,
  getMediaSource,
};
