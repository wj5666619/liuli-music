/* ============================================================
 * 琉璃音乐 · 公共电台精选
 * ------------------------------------------------------------
 * 只收录明确公开、可直接连流的电台：
 *   Radio Paradise（5 个混音频道）、KEXP、WFMU
 * 不需要 API Key，不经过本项目服务器；版权归各电台。
 * ============================================================ */

liuli.meta({
  name: '公共电台精选',
  version: '1.0',
  author: '琉璃音乐',
  desc: 'Radio Paradise / KEXP / WFMU 等公开电台，7 个精选流'
});

const STATIONS = [
  {
    id: 'rp-main', title: 'Radio Paradise · Main Mix', artist: 'Radio Paradise',
    album: 'eclectic mix · 192k', url: 'https://stream.radioparadise.com/mp3-192',
    pageUrl: 'https://radioparadise.com/', format: 'MP3 流（192k）'
  },
  {
    id: 'rp-global', title: 'Radio Paradise · Global Mix', artist: 'Radio Paradise',
    album: 'world / global · 192k', url: 'https://stream.radioparadise.com/global-192',
    pageUrl: 'https://radioparadise.com/', format: 'MP3 流（192k）'
  },
  {
    id: 'rp-rock', title: 'Radio Paradise · Rock Mix', artist: 'Radio Paradise',
    album: 'rock / alternative · 192k', url: 'https://stream.radioparadise.com/rock-192',
    pageUrl: 'https://radioparadise.com/', format: 'MP3 流（192k）'
  },
  {
    id: 'rp-mellow', title: 'Radio Paradise · Mellow Mix', artist: 'Radio Paradise',
    album: 'mellow / ambient · 192k', url: 'https://stream.radioparadise.com/mellow-192',
    pageUrl: 'https://radioparadise.com/', format: 'MP3 流（192k）'
  },
  {
    id: 'rp-eclectic', title: 'Radio Paradise · Eclectic Mix', artist: 'Radio Paradise',
    album: 'eclectic / deep cuts · 192k', url: 'https://stream.radioparadise.com/eclectic-192',
    pageUrl: 'https://radioparadise.com/', format: 'MP3 流（192k）'
  },
  {
    id: 'kexp', title: 'KEXP 90.3 FM', artist: 'KEXP · Seattle',
    album: 'independent music · 128k', url: 'https://kexp-mp3-128.streamguys1.com/kexp128.mp3',
    pageUrl: 'https://www.kexp.org/', format: 'MP3 流（128k）'
  },
  {
    id: 'wfmu', title: 'WFMU Freeform', artist: 'WFMU · New Jersey',
    album: 'freeform radio · 128k', url: 'https://stream0.wfmu.org/freeform-128k',
    pageUrl: 'https://wfmu.org/', format: 'MP3 流（128k）'
  }
].map(s => ({
  ...s,
  duration: 0,
  license: '公开电台流 · 版权归原电台',
  licenseUrl: '',
  cover: null
}));

liuli.registerSource({
  id: 'public-radio',
  name: '公共电台精选',
  desc: 'Radio Paradise / KEXP / WFMU · 7 个公开精选流',

  async list() {
    return STATIONS;
  },

  async search(q) {
    const key = String(q || '').trim().toLowerCase();
    if (!key) return STATIONS;
    return STATIONS.filter(t => (t.title + ' ' + t.artist + ' ' + t.album).toLowerCase().includes(key));
  }
});
