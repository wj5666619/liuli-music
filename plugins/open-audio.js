/* ============================================================
 * 琉璃音乐 · 开源音频源
 * ------------------------------------------------------------
 * 数据来自 Wikimedia Commons：
 *   - 只取自由许可 / 公共领域的音频文件
 *   - 不需要 API Key，不在本项目里转发或缓存音频
 *   - 音频直链由 upload.wikimedia.org 提供，支持 Range 拖动
 *
 * 搜索框会按曲名、乐器、风格去 Commons 里找；默认列出音乐类音频。
 * 每条结果都带 LicenseShortName 和来源页，方便查看署名要求。
 * ============================================================ */

liuli.meta({
  name: '开源音频源',
  version: '1.0',
  author: '琉璃音乐',
  desc: 'Wikimedia Commons 自由许可音乐 · 无 Key · 可直接播放'
});

const WM_API = 'https://commons.wikimedia.org/w/api.php';
const CACHE_MS = 120000;

function wmText(v) {
  return String(v == null ? '' : v)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function wmFormat(mime, name) {
  const m = String(mime || '').toLowerCase();
  if (m === 'audio/mpeg' || m === 'audio/mp3') return 'MP3';
  if (m === 'audio/ogg' || m === 'audio/vorbis') return 'OGG';
  if (m === 'audio/wav' || m === 'audio/x-wav') return 'WAV';
  if (m === 'audio/flac' || m === 'audio/x-flac') return 'FLAC';
  if (m === 'audio/mp4' || m === 'audio/x-m4a') return 'M4A';
  if (m === 'audio/webm') return 'WEBM';
  const ext = String(name || '').split('.').pop().toUpperCase();
  return /^[A-Z0-9]{2,5}$/.test(ext) ? ext : 'AUDIO';
}

function wmYear(meta) {
  const raw = wmText(meta?.DateTimeOriginal?.value || meta?.DateTime?.value || '');
  const m = raw.match(/(?:^|\D)((?:19|20)\d{2})(?:\D|$)/);
  return m ? m[1] : '';
}

function wmItems(payload) {
  const pages = payload?.query?.pages;
  if (!pages) return [];
  const arr = Array.isArray(pages) ? pages : Object.values(pages);
  const out = [];
  for (const page of arr) {
    const info = page?.imageinfo?.[0];
    if (!info || !info.url) continue;
    const mime = String(info.mime || '').toLowerCase();
    if (!mime.startsWith('audio/') || mime.includes('midi')) continue;
    const src = String(info.url).split('?')[0];
    if (!/\.(mp3|ogg|oga|wav|flac|m4a|aac|opus|webm)$/i.test(src)) continue;
    const meta = info.extmetadata || {};
    const rawTitle = String(page.title || '').replace(/^File:/i, '');
    const title = rawTitle.replace(/\.[^.]+$/, '') || rawTitle;
    const duration = Math.max(0, Math.round(Number(info.duration) || 0));
    if (duration && duration < 8) continue;
    const artist = wmText(meta.Artist?.value || meta.Credit?.value) || 'Wikimedia Commons';
    const license = wmText(meta.LicenseShortName?.value || meta.License?.value) || '自由许可';
    const licenseUrl = wmText(meta.LicenseUrl?.value || '');
    out.push({
      id: String(page.pageid || src),
      title,
      artist,
      album: 'Wikimedia Commons',
      year: wmYear(meta),
      duration,
      format: wmFormat(mime, src),
      url: src,
      cover: null,
      license,
      licenseUrl,
      pageUrl: info.descriptionurl || ('https://commons.wikimedia.org/wiki/' + encodeURIComponent(page.title || ''))
    });
  }
  return out;
}

async function wmQuery(term, limit = 20) {
  const q = String(term || '').trim();
  const params = new URLSearchParams({
    action: 'query',
    generator: 'search',
    gsrsearch: 'filetype:audio ' + (q || 'music -interview -speech -podcast'),
    gsrnamespace: '6',
    gsrlimit: String(Math.max(5, Math.min(30, limit))),
    prop: 'imageinfo',
    iiprop: 'url|extmetadata|mime|size',
    format: 'json',
    origin: '*'
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 18000);
  try {
    const res = await fetch(WM_API + '?' + params.toString(), {
      signal: ctrl.signal,
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) throw new Error('Wikimedia 返回 HTTP ' + res.status);
    const json = await res.json();
    return wmItems(json);
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Wikimedia 请求超时，请检查网络后重试');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

liuli.registerSource({
  id: 'wikimedia',
  name: '维基共享 · 自由音频',
  desc: 'Wikimedia Commons 自由许可音乐 · 无 API Key · 支持搜索',
  _cache: null,
  _cacheAt: 0,

  async list() {
    if (this._cache && Date.now() - this._cacheAt < CACHE_MS) return this._cache;
    const results = await Promise.allSettled([
      wmQuery('music -interview -speech -podcast', 20),
      wmQuery('piano', 12),
      wmQuery('jazz', 12)
    ]);
    const seen = new Set();
    const items = [];
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      for (const item of r.value) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
    }
    if (!items.length) {
      const firstError = results.find(r => r.status === 'rejected')?.reason;
      throw firstError || new Error('Wikimedia Commons 没有返回可播放的音频');
    }
    this._cache = items.slice(0, 30);
    this._cacheAt = Date.now();
    return this._cache;
  },

  async search(q) {
    const term = String(q || '').trim();
    if (!term) return this.list();
    const items = await wmQuery(term, 24);
    if (!items.length) throw new Error('没有找到「' + term + '」相关的自由许可音频');
    this._cache = items;
    this._cacheAt = Date.now();
    return items;
  }
});
