/* ============================================================
 * 琉璃音乐 · 全球电台（Radio Browser）
 * ------------------------------------------------------------
 * 数据来自 community radio-browser.info 公开 API：
 *   - 不需要 API Key，CORS 开放
 *   - 只取可直接播放的 http(s) 流，版权归各电台
 *   - 本项目不转发、不缓存音频
 * ============================================================ */

liuli.meta({
  name: '全球电台',
  version: '1.0',
  author: '琉璃音乐',
  desc: 'Radio Browser 公开电台 · 无需 Key · 可搜索台名 / 国家 / 风格'
});

const RB_HOSTS = [
  'https://de1.api.radio-browser.info',
  'https://nl1.api.radio-browser.info',
  'https://at1.api.radio-browser.info'
];

function rbClean(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

function rbFormat(station) {
  const codec = rbClean(station.codec).toUpperCase();
  if (codec.includes('MP3')) return 'MP3';
  if (codec.includes('AAC')) return 'AAC';
  if (codec.includes('OGG')) return 'OGG';
  return codec || 'STREAM';
}

function rbItems(list) {
  const out = [];
  for (const st of Array.isArray(list) ? list : []) {
    const url = rbClean(st.url_resolved || st.url);
    if (!/^https?:\/\//i.test(url)) continue;
    const name = rbClean(st.name) || '未命名电台';
    const country = rbClean(st.country) || rbClean(st.countrycode) || '未知地区';
    const tags = rbClean(st.tags).split(',').filter(Boolean).slice(0, 3).join(' / ');
    out.push({
      id: String(st.stationuuid || url),
      title: name,
      artist: country,
      album: tags || 'Radio Browser',
      year: '',
      duration: 0,
      format: rbFormat(st),
      url,
      cover: /^https?:\/\//i.test(rbClean(st.favicon)) ? rbClean(st.favicon) : null,
      license: '公开电台 · 版权归原电台',
      licenseUrl: '',
      pageUrl: rbClean(st.homepage) || 'https://www.radio-browser.info/'
    });
  }
  return out;
}

async function rbFetch(pathname, params) {
  const q = new URLSearchParams(params);
  let lastErr = null;
  for (const host of RB_HOSTS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(host + pathname + '?' + q.toString(), {
        signal: ctrl.signal, cache: 'no-store', headers: { Accept: 'application/json' }
      });
      if (!res.ok) throw new Error('Radio Browser 返回 HTTP ' + res.status);
      const json = await res.json();
      return rbItems(json);
    } catch (e) {
      lastErr = e.name === 'AbortError' ? new Error('电台请求超时，换一个网络再试') : e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('连不上 Radio Browser');
}

liuli.registerSource({
  id: 'radio-browser',
  name: '全球电台',
  desc: 'Radio Browser 公开电台 · 无需 Key · 可搜索台名 / 国家 / 风格',
  _cache: null,
  _cacheAt: 0,

  async list() {
    if (this._cache && Date.now() - this._cacheAt < 120000) return this._cache;
    const items = await rbFetch('/json/stations/search', {
      limit: '30', order: 'clickcount', reverse: 'true', hidebroken: 'true'
    });
    if (!items.length) throw new Error('Radio Browser 没有返回可播放的电台');
    this._cache = items;
    this._cacheAt = Date.now();
    return items;
  },

  async search(term) {
    const q = String(term || '').trim();
    if (!q) return this.list();
    const items = await rbFetch('/json/stations/search', {
      limit: '30', order: 'clickcount', reverse: 'true', hidebroken: 'true',
      name: q
    });
    if (!items.length) {
      const byTag = await rbFetch('/json/stations/search', {
        limit: '30', order: 'clickcount', reverse: 'true', hidebroken: 'true',
        tag: q
      });
      if (byTag.length) return byTag;
      throw new Error('没有找到「' + q + '」相关的电台');
    }
    this._cache = items;
    this._cacheAt = Date.now();
    return items;
  }
});
