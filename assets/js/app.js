/* ============================================================
 * 琉音 · app.js
 * 播放引擎 + 界面编排。功能取向来自参考项目：
 *   LX Music        → 本地优先、快捷键、系统媒体键、播放模式
 *   AlgerMusicPlayer→ 封面取色毛玻璃、迷你播放器、滚动歌词
 *   YesPlayMusic    → 沉浸歌词页、点词跳转
 *   MusicPlayer2    → 频谱、当前行逐字渐变
 *   MusicFree       → 预留音源插件位（不内置任何版权音源）
 * ============================================================ */

import {
  AUDIO_EXT, LRC_EXT, uid, fmtTime, esc, extOf, baseName, guessFromName, decodeKrc, decodeQrc, decodeTextBytes,
  readTags, parseLRC, extractPalette, hashPalette, clamp,
  openDB, dbAll, dbGet, dbPut, dbBulkPut, dbDelete, dbGetSettings, dbSetSetting
} from './core.js';
import { HOT_CHART, buildHotTracks } from './hot.js';
import { PLUGIN_CATALOG, PLUGIN_CATALOG_VERSION, pluginMirrors } from './plugin-catalog.js';

const scriptLoads = new Map();
function loadScriptOnce(src) {
  if (scriptLoads.has(src)) return scriptLoads.get(src);
  const p = new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.async = true;
    el.onload = () => resolve(true);
    el.onerror = () => reject(new Error(`加载 ${src} 失败`));
    document.head.appendChild(el);
  }).catch(e => { scriptLoads.delete(src); throw e; });
  scriptLoads.set(src, p);
  return p;
}

/* 只有插件真的 require 这几个库时才加载，避免给首屏加 170KB 解析。
 * he / dayjs / crypto-js 在 app 自身里几乎没有直接调用：he.decode 0 次、
 * dayjs() 0 次，CryptoJS 只在 Last.fm 签名和插件 require 里用到。 */
const VENDOR_LIBS = {
  'big-integer': { file: 'assets/vendor/big-integer.min.js', ready: () => !!window.bigInt },
  qs: { file: 'assets/vendor/qs.min.js', ready: () => !!window.Qs },
  he: { file: 'assets/vendor/he.min.js', ready: () => !!window.he },
  dayjs: { file: 'assets/vendor/dayjs.min.js', ready: () => !!window.dayjs },
  'crypto-js': { file: 'assets/vendor/crypto-js.min.js', ready: () => !!window.CryptoJS }
};

async function ensureVendorLib(name) {
  const lib = VENDOR_LIBS[name];
  if (!lib) return false;
  if (lib.ready()) return true;
  await loadScriptOnce(lib.file);
  return lib.ready();
}

/* 0.41.7 的「按代码特征猜依赖」在混淆插件上会漏判（例如 require 的参数被字符串拼接），
 * 结果整条音源报「需要 crypto-js」。插件解析本来就发生在空闲阶段、不在首屏关键路径上，
 * 所以改成在这个阶段一次性预热全部五个库：只多花一次 180KB 的解析，换来不再漏判。 */
async function ensureAllVendorLibs() {
  await Promise.all(Object.keys(VENDOR_LIBS).map(name => ensureVendorLib(name).catch(() => false)));
}

async function ensurePluginDeps(code) {
  const src = String(code || '');
  const loads = [];
  const need = (name, re) => {
    if (!VENDOR_LIBS[name].ready() && re.test(src)) loads.push(ensureVendorLib(name));
  };
  need('big-integer', /require\(\s*['"]big-integer['"]\s*\)|big-integer/);
  need('qs', /require\(\s*['"]qs['"]\s*\)|\bQs\./);
  // 有些插件不走 require，直接用全局的 he / dayjs / CryptoJS，所以按名字兜底。
  need('he', /require\(\s*['"]he['"]\s*\)|\bhe\.(?:decode|encode|unescape)/);
  need('dayjs', /require\(\s*['"]dayjs['"]\s*\)|\bdayjs\s*\(/);
  need('crypto-js', /require\(\s*['"]crypto-js['"]\s*\)|CryptoJS|crypto-js|HmacSHA|\bMD5\b|\bAES\b/);
  if (loads.length) await Promise.all(loads);
}

/* ---------- 0. 老运行库兜底 ----------
 * 目标下限：Chromium 86 / Safari 14（iOS 15、macOS 10.11 的 Electron 20、老安卓 WebView）。
 * 下面的 API 在这些环境里可能是 undefined，一旦缺失就是整条链路报错，所以统一补一层。
 */
if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout !== 'function') {
  // Chrome 103 / Safari 16 才有。缺了会让所有带超时的 fetch 直接抛 TypeError。
  AbortSignal.timeout = ms => {
    const ctrl = new AbortController();
    const wait = Math.max(1, Number(ms) || 0);
    const timer = setTimeout(() => ctrl.abort(new DOMException('请求超时', 'TimeoutError')), wait);
    if (typeof ctrl.signal.addEventListener === 'function') {
      ctrl.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    }
    return ctrl.signal;
  };
}
if (typeof Promise.any !== 'function') {
  // Chrome 85 / Safari 14
  Promise.any = promises => new Promise((resolve, reject) => {
    const list = Array.from(promises || []);
    const errors = new Array(list.length);
    let left = list.length;
    if (!left) { reject(new Error('全部线路都失败')); return; }
    list.forEach((p, i) => Promise.resolve(p).then(resolve, err => {
      errors[i] = err;
      left -= 1;
      if (!left) {
        const agg = new Error('全部线路都失败');
        agg.name = 'AggregateError';
        agg.errors = errors;
        reject(agg);
      }
    }));
  });
}
if (typeof Element !== 'undefined' && typeof Element.prototype.replaceChildren !== 'function') {
  // Chrome 86 / Safari 14
  Element.prototype.replaceChildren = function replaceChildren(...nodes) {
    while (this.firstChild) this.removeChild(this.firstChild);
    for (const n of nodes) if (n !== null && n !== undefined) this.append(n);
  };
}
if (typeof structuredClone !== 'function') {
  // Chrome 98 / Safari 15.4；这里只用于纯数据，JSON 往返足够
  globalThis.structuredClone = value => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
}

const $ = id => document.getElementById(id);
let audio = $('audio');
const APP_VERSION = '0.46.0';
const UA_TEXT = navigator.userAgent || '';
const DEVICE_MEMORY_GB = Number(navigator.deviceMemory || 8);
const CPU_CORES = Number(navigator.hardwareConcurrency || 4);
const IS_LEGACY_OS = (() => {
  if (/Windows NT (?:5\.|6\.)/.test(UA_TEXT)) return true;
  const android = UA_TEXT.match(/Android\s+([0-9]+)/);
  if (android && Number(android[1]) < 9) return true;
  const ios = UA_TEXT.match(/(?:iPhone|iPad|iPod).*?OS\s+([0-9]+)_/);
  if (ios && Number(ios[1]) < 15) return true;
  const mac = UA_TEXT.match(/Mac OS X\s+([0-9]+)[._]([0-9]+)/);
  if (mac && (Number(mac[1]) < 10 || (Number(mac[1]) === 10 && Number(mac[2]) < 15))) return true;
  return false;
})();
const LOW_END_DEVICE = (DEVICE_MEMORY_GB > 0 && DEVICE_MEMORY_GB <= 4)
  || CPU_CORES <= 2
  || !!(navigator.connection && navigator.connection.saveData);
const COMPAT_MODE = IS_LEGACY_OS || LOW_END_DEVICE;
const LOW_MEMORY_DEVICE = DEVICE_MEMORY_GB > 0 && DEVICE_MEMORY_GB <= 4;
// 和 index.html 里的首帧标记保持一致：老系统 / 低端机直接关毛玻璃与动效。
if (COMPAT_MODE) document.documentElement.classList.add('compat');
const RELEASE_API = 'https://api.github.com/repos/wj5666619/liuli-music/releases/latest';
const MOBILE_UPDATE_MANIFESTS = [
  'https://cdn.jsdelivr.net/gh/wj5666619/liuli-music@main/mobile-update.json',
  'https://gh-proxy.org/https://raw.githubusercontent.com/wj5666619/liuli-music/main/mobile-update.json',
  'https://raw.githubusercontent.com/wj5666619/liuli-music/main/mobile-update.json'
];
const BRAND_PALETTE = { accent: [265, 78, 66], accent2: [195, 85, 62] };
const THEME_PACKS = {
  liuli: { name: '琉璃紫', desc: '品牌主色 · 随封面呼吸', accent: [265, 78, 66], accent2: [195, 85, 62] },
  starry: { name: '星夜', desc: '深靛蓝 · 星云与银河', image: 'assets/backdrops/starry.webp', accent: [238, 66, 65], accent2: [272, 72, 64], blur: 26, opacity: .66 },
  sakura: { name: '樱花', desc: '暗梅紫 · 夜樱与花瓣', image: 'assets/backdrops/sakura.webp', accent: [335, 78, 68], accent2: [15, 82, 70], blur: 22, opacity: .62 },
  coast: { name: '海岸', desc: '深青 · 黄昏海面与薄雾', image: 'assets/backdrops/coast.webp', accent: [188, 76, 58], accent2: [212, 82, 62], blur: 24, opacity: .62 },
  aurora: { name: '极光', desc: '翠绿与紫 · 雪山湖面', image: 'assets/backdrops/aurora.webp', accent: [158, 72, 56], accent2: [270, 72, 64], blur: 24, opacity: .62 }
};
const DEFAULT_APPEARANCE = { pack: 'liuli', followCover: true, bgImage: '', bgOpacity: .6, bgBlur: 46 };

/* 键盘快捷键：可自定义。token 统一成「Mod+ArrowRight」「Space」这种写法，
 * Mod 代表 Ctrl（macOS 上是 Command），字母一律大写。 */
const DEFAULT_KEYMAP = {
  play: 'Space',
  seekBack: 'ArrowLeft',
  seekFwd: 'ArrowRight',
  prev: 'Mod+ArrowLeft',
  next: 'Mod+ArrowRight',
  volUp: 'ArrowUp',
  volDown: 'ArrowDown',
  mute: 'M',
  fav: 'F',
  lyrics: 'L',
  lrcEarlier: '[',
  lrcLater: ']'
};
const KEY_ACTIONS = [
  ['play', '播放 / 暂停'],
  ['prev', '上一首'],
  ['next', '下一首'],
  ['seekBack', '后退 5 秒'],
  ['seekFwd', '前进 5 秒'],
  ['volUp', '音量 +'],
  ['volDown', '音量 -'],
  ['mute', '静音'],
  ['fav', '喜欢当前歌'],
  ['lyrics', '全屏歌词'],
  ['lrcEarlier', '歌词提前 0.1 秒'],
  ['lrcLater', '歌词延后 0.1 秒']
];

const IS_MAC = /mac/i.test(`${navigator.platform || ''} ${navigator.userAgent || ''}`);

function keyToken(e) {
  let k = e.key === ' ' ? 'Space' : e.key;
  if (k.length === 1) k = k.toUpperCase();
  const mods = [];
  if (e.ctrlKey || e.metaKey) mods.push('Mod');
  if (e.altKey) mods.push('Alt');
  return mods.length ? `${mods.join('+')}+${k}` : k;
}

function keyLabel(token) {
  const t = String(token || '');
  return t
    .replace('Mod+', IS_MAC ? '⌘+' : 'Ctrl+')
    .replace('Alt+', IS_MAC ? '⌥+' : 'Alt+')
    .replace('Space', '空格')
    .replace('ArrowLeft', '←').replace('ArrowRight', '→')
    .replace('ArrowUp', '↑').replace('ArrowDown', '↓');
}

function keyActionFor(token) {
  for (const act of Object.keys(state.keymap)) {
    if (state.keymap[act] === token) return act;
  }
  return '';
}

function keyActionLabel(act) {
  const hit = KEY_ACTIONS.find(([a]) => a === act);
  return hit ? hit[1] : act;
}

/** 选项中心里的快捷键按钮：捕获中显示「按下新键…」 */
function renderKeymapButtons() {
  const wrap = document.getElementById('optKeys');
  if (!wrap) return;
  wrap.querySelectorAll('[data-key-act]').forEach(btn => {
    const act = btn.dataset.keyAct;
    const val = btn.querySelector('b');
    if (!val) return;
    const capturing = state.keyCapture === act;
    val.textContent = capturing ? '按下新键…' : keyLabel(state.keymap[act] || DEFAULT_KEYMAP[act] || '—');
    btn.classList.toggle('capturing', capturing);
  });
}

const state = {
  tracks: [],
  playlists: [],
  view: { type: 'home', id: null },
  browseMode: 'album',
  search: '',
  sort: 'added',
  wallSort: 'name',
  theme: 'dark',
  appearance: { ...DEFAULT_APPEARANCE },
  customThemes: [],
  themeMotion: true,
  currentId: null,
  queue: [],
  qIndex: -1,
  keymap: { ...DEFAULT_KEYMAP },
  keyCapture: '',
  podcasts: [],
  playing: false,
  mode: 'list',
  rate: 1,
  mfQuality: 'auto',
  volume: 0.8,
  muted: false,
  lastVolume: 0.8,
  overlay: false,
  stage: false,
  mini: false,
  lyrics: [],
  lyricIndex: -1,
  lyricEls: [],
  userScrollAt: 0,
  onlineSource: null,
  onlineList: [],
  onlineLoading: false,
  onlineProgress: null,
  aggregateOnline: false,
  selectMode: false,
  selectedIds: new Set(),
  watchFolder: '',
  watchSyncing: false,
  plugins: [],
  accounts: [],
  eqEnabled: true,
  eqPreset: 'flat',
  eqGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  lowMemory: COMPAT_MODE,
  cacheLimitMB: 120,
  rgEnabled: true,
  webdav: { url: '', user: '', pass: '', file: 'liuli-backup.json' },
  downloads: {
    dir: '',
    template: '{artist} - {title}',
    concurrency: 2,
    quality: 'lossless',
    embedCover: true,
    embedLyrics: true,
    autoWebdav: false,
    webdavDir: 'liuli-music'
  },
  downloadQueue: [],
  downloadRunning: 0,
  sleepMinutes: 0,
  sleepEnd: 0,
  sleepTrackEnd: false,
  sleepFade: 1,
  shufflePool: [],
  abA: null,
  abB: null,
  abActive: false,
  crossfade: true,
  gapless: true,
  skipSilence: false,
  loudNorm: false,
  paraEq: [],
  searchHistory: [],
  connections: {
    lastfm: { enabled: true, apiKey: '', sharedSecret: '', sessionKey: '', username: '', token: '' },
    listenbrainz: { enabled: true, token: '', username: '' },
    discord: { enabled: true, clientId: '' }
  },
  stats: null,
  reportOpen: false
};

const STATS_KEY = 'listenStats';
const STATS_TICK_MS = 10000;
const STATS_SAVE_MS = 6000;
const DL_QUEUE_KEY = 'liuli-download-queue-v1';
const ACCOUNT_SETTING = 'musicAccounts';

const EQ_BANDS = [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const LYRICS_STYLE_KEY = 'liuli-lyrics-style';
const LYRIC_TRANS_KEY = 'liuli-lyric-trans';
const LYRIC_ROMA_KEY = 'liuli-lyric-roma';
const LYRIC_FONT_KEY = 'liuli-lyric-font-scale';
const LYRIC_FOLLOW_KEY = 'liuli-lyric-follow';
const DEFAULT_LYRICS_STYLE = { fontSize: 34, opacity: 1, color: 'accent', lines: 'triple', mode: 'panel', align: 'center', stroke: false, strokeWidth: .65, strokeColor: '#0b0d12' };
const LYRICS_COLORS = {
  accent: null,
  white: '#f4f6fb',
  warm: '#ffd8a8',
  mint: '#9fe8d8',
  rose: '#ffb3d9'
};

function normalizeLyricsStyle(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const fontSize = clamp(Number(s.fontSize) || DEFAULT_LYRICS_STYLE.fontSize, 20, 64);
  const opacity = clamp(Number(s.opacity) || DEFAULT_LYRICS_STYLE.opacity, 0.35, 1);
  return {
    fontSize: Math.round(fontSize),
    opacity: Math.round(opacity * 100) / 100,
    color: Object.prototype.hasOwnProperty.call(LYRICS_COLORS, s.color) ? s.color : 'accent',
    lines: ['triple', 'double', 'single'].includes(s.lines) ? s.lines : 'triple',
    mode: s.mode === 'text' ? 'text' : 'panel',
    align: ['center', 'left'].includes(s.align) ? s.align : 'center',
    stroke: s.stroke === true,
    strokeWidth: clamp(Number(s.strokeWidth) || DEFAULT_LYRICS_STYLE.strokeWidth, .5, 3),
    strokeColor: /^#[0-9a-f]{6}$/i.test(String(s.strokeColor || '')) ? String(s.strokeColor) : DEFAULT_LYRICS_STYLE.strokeColor
  };
}

function readLyricsStyle() {
  try {
    return normalizeLyricsStyle(JSON.parse(localStorage.getItem(LYRICS_STYLE_KEY) || '{}'));
  } catch (e) {
    return { ...DEFAULT_LYRICS_STYLE };
  }
}

let lyricsStyle = readLyricsStyle();
let lyricTransOn = localStorage.getItem(LYRIC_TRANS_KEY) === '1';
let lyricRomaOn = localStorage.getItem(LYRIC_ROMA_KEY) === '1';
let lyricFontScale = clamp(Number(localStorage.getItem(LYRIC_FONT_KEY)) || 1, 0.8, 1.3);
let lyricFollow = localStorage.getItem(LYRIC_FOLLOW_KEY) !== '0';
const EQ_PRESETS = {
  flat: { label: '平直', gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  pop: { label: '流行', gains: [0, 1, 2, 1, 0, 0, 1, 2, 1, 0] },
  rock: { label: '摇滚', gains: [3, 4, 3, 1, -2, -1, 1, 3, 4, 2] },
  electronic: { label: '电子', gains: [3, 4, 3, 2, 0, -1, 1, 3, 3, 2] },
  vocal: { label: '人声', gains: [-2, -1, 0, 1, 3, 4, 3, 1, -1, -2] },
  warm: { label: '深夜', gains: [-2, -1, 0, 1, 2, 1, 0, -1, -2, -3] },
  bass: { label: '低音增强', gains: [5, 5, 4, 2, 1, 0, 0, 0, 0, 0] }
};

const coverURLs = new Map();
let coverLimit = COMPAT_MODE ? 16 : LOW_MEMORY_DEVICE ? 22 : 36;
let onlineLimit = COMPAT_MODE ? 120 : LOW_MEMORY_DEVICE ? 160 : 260;
let coverDataLimit = COMPAT_MODE ? 4 : LOW_MEMORY_DEVICE ? 6 : 10;
let audioSrcUrl = null;
let actx = null, analyser = null, gainNode = null, freqData = null, graphReady = false;
const mediaSources = new WeakMap();
let palette = [265, 78, 66];
let specGrad = null, specGradKey = '';
let pendingSeek = 0;
const viewScroll = new Map();
let viewShiftTimer = 0;
let lastProgCur = '';
let lastProgDur = '';
let progRowId = '';
let progRowEl = null;
function cssId(v) {
  return window.CSS && CSS.escape ? CSS.escape(v) : String(v).replace(/["\\]/g, '\\$&');
}
function setDrawer(open) {
  document.body.classList.toggle('drawer-open', !!open);
  const btn = $('btnMenu');
  if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
}
let vlist = null, vlistFrame = 0;
const VLIST_LIMIT = 200;
let toastTimer = null;
let saveTimer = null;
let homeMixShift = 0;

/* 在线音源：单独一个 audio 元素，避免 MediaElementSource 的跨域静音限制 */
let streamAudio = new Audio();
streamAudio.preload = 'auto';
let remoteMode = false;
const player = () => (remoteMode ? streamAudio : audio);

/* 远程近无缝：用第二个流元素预缓冲下一首，播完瞬间切换引用，避免重新建连的空白。 */
let remoteSpare = new Audio();
remoteSpare.preload = 'auto';
remoteSpare.volume = 0;
let remoteNextId = '';
let remoteNextUrl = '';
let remoteReady = false;
let remoteHandoff = false;
let remoteKeepPosition = false;

/* 本地无缝播放：两个 audio deck 共用一条 Web Audio 图。
   下一首在空闲 deck 预加载，尾部 45ms 微交叉，避免切歌时出现静音缝隙。 */
let spareAudio = new Audio();
spareAudio.preload = 'auto';
spareAudio.crossOrigin = 'anonymous';
spareAudio.volume = 0;
let gaplessTimer = null;
let gaplessRaf = 0;
let gaplessNextId = '';
let gaplessUrl = '';
let gaplessReady = false;
let gaplessSwap_busy = false;
let loadTrackSeq = 0;
let remotePrefetchTimer = null;
const fadeTimers = new WeakMap();

/* 在线播放提速：URL 短缓存、并发去重、流媒体域名预热。
   同一首歌在预取和真正切歌之间只解析一次，已解析的直链 5 分钟内直接复用。 */
const REMOTE_RESOLVE_TTL = 5 * 60 * 1000;
const REMOTE_RESOLVE_CACHE_MAX = 80;
const remoteResolveCache = new Map();
const preconnectedOrigins = new Set();

/* 浏览器和 Capacitor 都只能解 MP3 / AAC / FLAC / OGG / WAV 这类普通音频。
 * QQ 的 .mgg、酷狗的 .kgm、网易的 .mflac 都是加密容器，地址能下载却播不了；
 * 以前只要插件返回一个非空 URL 就算成功，结果播放器连不上又去重试同一个地址。
 * 这里在解析阶段直接把它们判死，让换源逻辑继续找下一个候选。 */
const UNSUPPORTED_STREAM_EXT = /\.(mgg|mgg1|mflac|mflac0|qflac|kgm|kgma|kwm|vpr|tm2|qtag|m4s|wma)(?:$|\?)/i;
const PREVIEW_STREAM_HINT = /(audiopreview|itunes-assets|mzaf_|\.plus\.aac\.p\.m4a)/i;

function inspectStreamUrl(url) {
  let s = String(url || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s, location.href);
    if (u.pathname === '/__liuli_proxy') {
      const inner = u.searchParams.get('url') || '';
      if (inner) s = inner;
    }
  } catch (e) { /* 非法地址交给后面的播放器报错 */ }
  return s;
}

function isUnsupportedStreamUrl(url) {
  return UNSUPPORTED_STREAM_EXT.test(inspectStreamUrl(url));
}

function isPreviewStreamUrl(url) {
  const s = inspectStreamUrl(url);
  return PREVIEW_STREAM_HINT.test(s);
}

function isPreviewOnlySource(src) {
  const label = `${src?.platform || ''} ${src?.pluginName || ''} ${src?.name || ''}`;
  return /itunes|apple\s*music|苹果音乐/i.test(label);
}

function normalizeStreamUrl(url) {
  let s = String(url || '').trim();
  if (!s) return '';
  /* https 页面里塞 http 音频会被浏览器直接按混合内容拦掉。
   * 国内 CDN 基本都支持 https，先升级；失败的候选再交给换源。 */
  if (location.protocol === 'https:' && /^http:\/\//i.test(s)) s = `https://${s.slice(7)}`;
  return s;
}

function remoteResolveKey(t) {
  return `${t?.id || ''}|${t?.title || ''}|${t?.artist || ''}`.toLowerCase();
}

function pruneRemoteResolveCache() {
  const now = Date.now();
  for (const [key, row] of remoteResolveCache) {
    if (!row || now - row.at > REMOTE_RESOLVE_TTL) remoteResolveCache.delete(key);
  }
  while (remoteResolveCache.size > REMOTE_RESOLVE_CACHE_MAX) {
    remoteResolveCache.delete(remoteResolveCache.keys().next().value);
  }
}

function readRemoteResolveCache(t) {
  const key = remoteResolveKey(t);
  const row = remoteResolveCache.get(key);
  if (!row) return null;
  if (Date.now() - row.at > REMOTE_RESOLVE_TTL) {
    remoteResolveCache.delete(key);
    return null;
  }
  return row;
}

function rememberRemoteResolve(t, r) {
  if (!t || !r?.url) return;
  remoteResolveCache.set(remoteResolveKey(t), {
    url: r.url,
    format: r.format || t.format || '',
    quality: r.quality || t.quality || '',
    sourceId: t.sourceId || '',
    sourceName: t.sourceName || '',
    platform: t.platform || '',
    mfItem: t.mfItem || null,
    at: Date.now()
  });
  pruneRemoteResolveCache();
}

function applyCachedResolve(t) {
  const row = readRemoteResolveCache(t);
  if (!row?.url) return false;
  t.url = row.url;
  t.needsResolve = false;
  t._prefetchedAt = row.at;
  if (row.format) t.format = row.format;
  if (row.quality) t.quality = row.quality;
  if (row.sourceId) t.sourceId = row.sourceId;
  if (row.sourceName) t.sourceName = row.sourceName;
  if (row.platform) t.platform = row.platform;
  if (row.mfItem) t.mfItem = row.mfItem;
  preconnectStream(row.url);
  return true;
}

function preconnectStream(url) {
  if (!url || typeof url !== 'string') return;
  try {
    const u = new URL(url, location.href);
    if (!/^https?:$/.test(u.protocol) || u.origin === location.origin) return;
    if (preconnectedOrigins.has(u.origin) || preconnectedOrigins.size > 24) return;
    preconnectedOrigins.add(u.origin);
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = u.origin;
    link.crossOrigin = 'anonymous';
    document.head.appendChild(link);
    const dns = document.createElement('link');
    dns.rel = 'dns-prefetch';
    dns.href = u.origin;
    document.head.appendChild(dns);
  } catch (e) { /* URL 不合法时忽略 */ }
}

function fadeElement(el, to, ms, onDone) {
  if (!el) { if (onDone) onDone(); return; }
  const prev = fadeTimers.get(el);
  if (prev) { clearInterval(prev); fadeTimers.delete(el); }
  if (!(ms > 0)) { el.volume = to; if (onDone) onDone(); return; }
  const from = el.volume;
  const start = performance.now();
  const timer = setInterval(() => {
    const p = clamp((performance.now() - start) / ms, 0, 1);
    el.volume = clamp(from + (to - from) * p, 0, 1);
    if (p >= 1) {
      clearInterval(timer);
      fadeTimers.delete(el);
      if (onDone) onDone();
    }
  }, 16);
  fadeTimers.set(el, timer);
}
function applyCrossfadeButton() {
  const btn = $('nbFade');
  if (!btn) return;
  btn.classList.toggle('active', !!state.crossfade);
  btn.title = state.crossfade ? '淡入淡出：开' : '淡入淡出：关';
}

const onlineMap = new Map();       // 在线条目 id -> item
const pluginSources = new Map();   // sourceId -> source（含插件元信息）
let pluginErrors = [];
let lastPluginError = '';
const pluginHealth = new Map();
const PLUGIN_HEALTH_KEY = 'liuli-plugin-health-v1';
const PLUGIN_FAIL_KEY = 'liuli-plugin-fails-v1';
const PLUGIN_COOLDOWN_MS = 10 * 60 * 1000;
let pluginHealthSaveTimer = null;

function pluginHealthKeyForDef(def) {
  return String(def?.catalogId || def?.marketId || def?.id || '');
}

function pluginHealthKeyForSource(src) {
  if (!src) return '';
  const def = state.plugins.find(p => p.id === src.pluginId);
  return pluginHealthKeyForDef(def) || String(src.pluginId || '');
}

function readPluginFailStreaks() {
  try {
    const raw = JSON.parse(localStorage.getItem(PLUGIN_FAIL_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch (e) { return {}; }
}

let pluginFailStreaks = readPluginFailStreaks();

function loadPluginHealth() {
  pluginHealth.clear();
  try {
    const rows = JSON.parse(localStorage.getItem(PLUGIN_HEALTH_KEY) || '[]');
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (row?.id && typeof row.ok === 'boolean') pluginHealth.set(String(row.id), row);
      }
    }
  } catch (e) { /* 旧的或损坏的体检记录直接忽略 */ }
  pluginFailStreaks = readPluginFailStreaks();
}

function persistPluginHealthSoon() {
  clearTimeout(pluginHealthSaveTimer);
  pluginHealthSaveTimer = setTimeout(() => {
    try {
      const rows = [...pluginHealth.values()]
        .sort((a, b) => (Number(b.checkedAt) || 0) - (Number(a.checkedAt) || 0))
        .slice(0, 80);
      localStorage.setItem(PLUGIN_HEALTH_KEY, JSON.stringify(rows));
      localStorage.setItem(PLUGIN_FAIL_KEY, JSON.stringify(pluginFailStreaks));
    } catch (e) { /* 存储满时忽略，体检结果不影响播放 */ }
  }, 1200);
}

function setPluginHealth(id, patch) {
  if (!id) return;
  const old = pluginHealth.get(id) || {};
  pluginHealth.set(id, { ...old, ...patch, id, checkedAt: Number(patch.checkedAt) || Date.now() });
  persistPluginHealthSoon();
}

function pluginSuccess(id) {
  if (!id) return;
  pluginFailStreaks[id] = 0;
  const old = pluginHealth.get(id) || {};
  setPluginHealth(id, { ok: true, error: '', coolUntil: 0, lastOkAt: Date.now(), playable: old.playable });
}

function pluginFailure(id, error = '') {
  if (!id) return;
  const streak = (Number(pluginFailStreaks[id]) || 0) + 1;
  pluginFailStreaks[id] = streak;
  const coolUntil = streak >= 3 ? Date.now() + PLUGIN_COOLDOWN_MS : 0;
  setPluginHealth(id, {
    ok: false,
    playable: false,
    error: String(error || '调用失败').slice(0, 160),
    failStreak: streak,
    coolUntil,
    checkedAt: Date.now()
  });
}

function pluginCooling(id, at = Date.now()) {
  const row = pluginHealth.get(id);
  return !!(row?.coolUntil && Number(row.coolUntil) > at);
}

function sourceCooling(src) {
  return pluginCooling(pluginHealthKeyForSource(src));
}
const PLUGIN_MARKET = PLUGIN_CATALOG;
const DEFAULT_PLUGIN_MARKET = PLUGIN_MARKET.filter(entry => !entry.extended);
const GLOBAL_PLUGIN_MARKET = PLUGIN_MARKET.filter(entry => entry.region === 'global');
const CORE_GLOBAL_IDS = ['audius', 'itunes', 'radio-browser'];
const CORE_GLOBAL_PLUGIN_MARKET = GLOBAL_PLUGIN_MARKET.filter(entry => CORE_GLOBAL_IDS.includes(entry.id));
const EXTENDED_PLUGIN_MARKET = PLUGIN_MARKET.filter(entry => entry.extended && entry.region !== 'global');
let pluginCatalogTask = null;
let pluginExtraTask = null;
let pluginGlobalTask = null;

const lyricsChan = 'BroadcastChannel' in window ? new BroadcastChannel('liuli-lyrics') : null;
let lyricsWin = null;
let lyricsActive = false;
let lyricsTimer = null;
let sceneMode = '';

/* 游戏 / 听歌悬浮层的可调外观。数值越小越克制，默认值偏向“不挡视野”。 */
const SCENE_DEFAULT = {
  game: { align: 'top', offset: 9, width: 90, scale: 1, glass: .65, lines: 2, meta: 1, cover: 0, progress: 0, stroke: 1 },
  listen: { align: 'bottom', offset: 6, width: 88, scale: 1, glass: .8, lines: 3, meta: 1, cover: 1, progress: 1, stroke: .65 }
};
const SCENE_LIMITS = {
  offset: [2, 24], width: [56, 100], scale: [.8, 1.5], glass: [0, 1], lines: [1, 3], stroke: [0, 3]
};
function normalizeSceneSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const one = mode => {
    const d = SCENE_DEFAULT[mode];
    const s = source[mode] && typeof source[mode] === 'object' ? source[mode] : {};
    const pick = (key, fallback) => {
      const n = Number(s[key]);
      return Number.isFinite(n) ? clamp(n, SCENE_LIMITS[key][0], SCENE_LIMITS[key][1]) : fallback;
    };
    return {
      align: ['top', 'center', 'bottom'].includes(s.align) ? s.align : d.align,
      offset: Math.round(pick('offset', d.offset)),
      width: Math.round(pick('width', d.width)),
      scale: Math.round(pick('scale', d.scale) * 100) / 100,
      glass: Math.round(pick('glass', d.glass) * 100) / 100,
      lines: Math.round(pick('lines', d.lines)),
      meta: s.meta === undefined ? d.meta : (s.meta ? 1 : 0),
      cover: s.cover === undefined ? d.cover : (s.cover ? 1 : 0),
      progress: s.progress === undefined ? d.progress : (s.progress ? 1 : 0),
      stroke: Math.round(pick('stroke', d.stroke) * 100) / 100
    };
  };
  return { game: one('game'), listen: one('listen') };
}
let sceneSettings = normalizeSceneSettings(null);
let sceneTuneMode = '';

/* ---------------- 小工具 ---------------- */
const icon = (name, cls = 'ic') => `<svg class="${cls}"><use href="#i-${name}"/></svg>`;
async function copyText(text, okMsg = '已复制') {
  try { await navigator.clipboard.writeText(String(text || '')); toast(okMsg); }
  catch (e) { toast('复制失败，请手动选择内容', true); }
}
const trackById = id => state.tracks.find(t => t.id === id) || onlineMap.get(id) || null;
let lastLoadedTrack = null;
let pendingLastTrack = null;
function currentTrack() {
  return trackById(state.currentId);
}

function normalizeLastTrack(raw) {
  if (!raw || !raw.id || !/^on:/.test(String(raw.id))) return null;
  const title = String(raw.title || '').trim();
  if (!title) return null;
  return {
    id: String(raw.id),
    remote: true,
    title,
    artist: String(raw.artist || ''),
    album: String(raw.album || ''),
    year: String(raw.year || ''),
    duration: Number(raw.duration) || 0,
    format: String(raw.format || 'STREAM'),
    cover: typeof raw.cover === 'string' ? raw.cover : '',
    url: '',
    lrc: null,
    pageUrl: String(raw.pageUrl || ''),
    colors: raw.colors || hashPalette(title),
    variants: null,
    quality: String(raw.quality || ''),
    platform: String(raw.platform || ''),
    needsResolve: true,
    mfItem: raw.mfItem || null,
    fav: false, plays: 0, lastPlayed: 0,
    sourceId: String(raw.sourceId || ''),
    sourceName: String(raw.sourceName || '')
  };
}

function lastTrackSnapshot(t) {
  if (!t || t.file) return null;
  const snap = {
    id: t.id, title: t.title, artist: t.artist, album: t.album, year: t.year,
    duration: Number(t.duration) || 0, format: t.format, cover: typeof t.cover === 'string' ? t.cover : '',
    pageUrl: t.pageUrl || '', colors: t.colors || null, quality: t.quality || '',
    platform: t.platform || '', sourceId: t.sourceId || '', sourceName: t.sourceName || '',
    mfItem: t.mfItem || null
  };
  try {
    if (JSON.stringify(snap).length > 200 * 1024) snap.mfItem = null;
  } catch (e) {
    snap.mfItem = null;
  }
  return snap;
}

function persistLastTrack(t) {
  dbSetSetting('lastTrack', lastTrackSnapshot(t)).catch(err => {
    console.warn('[琉音] 上次播放曲目写入失败', err);
  });
}

/* ---- 播放队列落盘 ----------------------------------------------------
 * 以前只记「上次播的那一首」，退出再打开队列就退回整个曲库。
 * 现在把队列 id / 在线曲目快照 / 当前位置一起存下来：本地曲目只存 id，
 * 在线曲目存轻量快照（URL 反正会过期，恢复时再解析）。
 */
const QUEUE_KEY = 'savedQueue';
const QUEUE_MAX = 1200;
let queueSaveTimer = 0;

function queueSnapshotNow() {
  const ids = [];
  const online = [];
  for (const id of state.queue || []) {
    if (ids.length >= QUEUE_MAX) break;
    const t = trackById(id);
    if (!t) continue;
    if (t.file) { ids.push(id); continue; }
    const snap = lastTrackSnapshot(t);
    if (!snap) continue;
    snap.id = id;
    online.push(snap);
    ids.push(id);
  }
  if (!ids.length) return null;
  const el = player();
  const pos = el && el.src && !el.paused ? Number(el.currentTime) || 0 : 0;
  return {
    v: 1,
    ids,
    online: online.slice(0, 400),
    currentId: state.currentId || '',
    pos: Math.round(pos * 10) / 10,
    at: Date.now()
  };
}

function persistQueue(immediate = false) {
  const write = () => {
    const snap = queueSnapshotNow();
    if (snap) dbSetSetting(QUEUE_KEY, snap).catch(() => {});
  };
  if (immediate) {
    if (queueSaveTimer) { clearTimeout(queueSaveTimer); queueSaveTimer = 0; }
    write();
    return;
  }
  if (queueSaveTimer) return;
  queueSaveTimer = setTimeout(() => { queueSaveTimer = 0; write(); }, 2500);
}

function normalizeSavedQueue(raw) {
  if (!raw || !Array.isArray(raw.ids) || !raw.ids.length) return null;
  if (raw.ids.length > 2000) return null;
  const at = Number(raw.at) || 0;
  if (at && Date.now() - at > 30 * 24 * 3600 * 1000) return null; // 一个月前的队列就别翻了
  return {
    ids: raw.ids.map(String),
    online: Array.isArray(raw.online) ? raw.online : [],
    currentId: String(raw.currentId || ''),
    pos: Math.max(0, Number(raw.pos) || 0)
  };
}

function coverURL(t) {
  if (!t) return '';
  if (typeof t.cover === 'string') return t.cover;
  if (!t.cover) return '';
  if (coverURLs.has(t.id)) {
    // 命中后移到队尾，让最近看过的封面最后被淘汰
    const hit = coverURLs.get(t.id);
    coverURLs.delete(t.id);
    coverURLs.set(t.id, hit);
    return hit;
  }
  const url = URL.createObjectURL(t.cover);
  coverURLs.set(t.id, url);
  if (coverURLs.size > coverLimit) scheduleCoverTrim();
  return url;
}

/* 大列表 / 专辑墙只给当前视口附近的封面创建 object URL。
   之前一次性给上千张封面建 URL，Blob 和图片解码缓存会一直留在内存里。 */
const lazyCoverNodes = new Set();
const COVER_PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
let coverObserver = null;
let coverUnloadObserver = null;
if ('IntersectionObserver' in window) {
  coverObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) loadLazyCover(entry.target);
    }
  }, { rootMargin: '320px 0px' });
  // 离开视口更远后卸掉封面，DOM 里留着 3000 张专辑磁贴也不会一直占着解码图。
  // 两个 rootMargin 留出滞回区，避免在边界来回滚动时反复加载。
  coverUnloadObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) unloadLazyCover(entry.target);
    }
  }, { rootMargin: '1200px 0px' });
}
function coverTag(t, attrs = '') {
  if (!t || !t.cover) return '';
  if (typeof t.cover === 'string') return `<img decoding="async" src="${esc(t.cover)}" ${attrs}>`;
  return `<img decoding="async" data-cover-id="${esc(t.id)}" ${attrs}>`;
}
function loadLazyCover(img) {
  const id = img.dataset.coverId;
  if (!id || img.dataset.coverLoaded === '1') return;
  const t = trackById(id);
  const url = t ? coverURL(t) : '';
  if (url) {
    img.src = url;
    img.dataset.coverLoaded = '1';
  }
}
function unloadLazyCover(img) {
  if (img.dataset.coverLoaded !== '1') return;
  delete img.dataset.coverLoaded;
  img.src = COVER_PLACEHOLDER;
  scheduleCoverTrim();
}
function hydrateLazyCovers(root = document) {
  const nodes = root.querySelectorAll ? root.querySelectorAll('img[data-cover-id]') : [];
  for (const img of nodes) {
    if (img.dataset.coverBound) continue;
    img.dataset.coverBound = '1';
    if (!coverObserver) { loadLazyCover(img); continue; }
    lazyCoverNodes.add(img);
    coverObserver.observe(img);
    if (coverUnloadObserver) coverUnloadObserver.observe(img);
  }
  for (const img of lazyCoverNodes) {
    if (!img.isConnected) {
      coverObserver.unobserve(img);
      if (coverUnloadObserver) coverUnloadObserver.unobserve(img);
      lazyCoverNodes.delete(img);
    }
  }
}

let coverTrimQueued = false;
function scheduleCoverTrim() {
  if (coverTrimQueued) return;
  coverTrimQueued = true;
  requestAnimationFrame(() => {
    coverTrimQueued = false;
    trimCoverCache();
  });
}

// 只回收当前页面没有引用的封面，避免大专辑墙里已渲染的封面被误撤销
function trimCoverCache() {
  if (coverURLs.size <= coverLimit) return;
  const used = new Set();
  document.querySelectorAll('img').forEach(img => {
    const src = img.currentSrc || img.src;
    if (src) used.add(src);
  });
  // 当前视图引用的必须保留；其余只留 8 张余量，离开大视图后尽快回落
  const target = Math.min(coverLimit, used.size + (state.lowMemory ? 4 : 8));
  for (const [id, url] of coverURLs) {
    if (coverURLs.size <= target) break;
    if (used.has(url)) continue;
    coverURLs.delete(id);
    try { URL.revokeObjectURL(url); } catch (e) {}
  }
}

function clearCoverCache() {
  for (const url of coverURLs.values()) {
    try { URL.revokeObjectURL(url); } catch (e) {}
  }
  coverURLs.clear();
}

function desktopPathFor(file) {
  try { return (window.liuliDesktop && window.liuliDesktop.pathForFile && window.liuliDesktop.pathForFile(file)) || ''; } catch (e) { return ''; }
}

function sourceIssue(raw, label = '音源') {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  const same = text.match(/same-song check rejected all (\d+) candidates/i);
  if (same) return `${label}：没有同名同版本原曲（${same[1]} 个候选为翻唱或改编）`;
  if (/只提供\s*30\s*秒试听|只有试听片段|试听片段/i.test(text)) return `${label}：只有 30 秒试听，已跳过`;
  if (/加密容器|格式不支持|无法解码|mgg|mflac|kgm/i.test(text)) return `${label}：返回了播放器不支持的加密格式`;
  if (/会员|付费|版权|下架|VIP|试听/i.test(text)) return `${label}：会员或版权受限`;
  if (/聚合取链失败|所有可用源均未取得播放链接/.test(text)) return `${label}：没有返回可用链接`;
  if (/没有返回播放地址|没有播放地址|未返回播放地址/.test(text)) return `${label}：没有返回可用地址`;
  if (/HTTP\s*(?:4\d\d|5\d\d)|地址已失效|被拒绝|403|404/i.test(text)) return `${label}：播放地址已失效或被 CDN 拒绝`;
  if (/超时|timeout|network|failed to fetch|fetch failed/i.test(text)) return `${label}：网络请求失败`;
  if (/没有搜索结果|没有匹配/.test(text)) return `${label}：${text.slice(0, 60)}`;
  return `${label}：${text.slice(0, 70)}${text.length > 70 ? '…' : ''}`;
}

function summarizeErrorText(raw) {
  const text = String(raw || '').replace(/\r/g, '').trim();
  const same = text.match(/same-song check rejected all (\d+) candidates/i);
  if (same) return `没有找到同名同版本的原曲：${same[1]} 个候选都是翻唱、Remix 或改编，已跳过该音源。`;
  const first = text.split('\n').map(s => s.trim()).filter(Boolean)[0] || '';
  if (first.length > 160) return first.slice(0, 160).replace(/[；;，,]\s*$/, '') + '…';
  if (text.length > 180) return text.slice(0, 180).replace(/[；;，,]\s*$/, '') + '…';
  return text;
}

function openErrorLog(text, title = '音源错误') {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card error-log-card';
  card.innerHTML = `
    <h3>${title}</h3>
    <p>完整诊断已保留。可以复制后反馈，不需要把长日志直接弹在主界面上。</p>
    <pre class="error-log"></pre>
    <div class="modal-actions">
      <button class="btn" data-copy-error>复制详情</button>
      <button class="btn primary" data-close>知道了</button>
    </div>`;
  card.querySelector('.error-log').textContent = String(text || '');
  const close = () => {
    $('modal').hidden = true;
    $('modal').onclick = null;
    card.className = 'modal-card';
  };
  card.querySelector('[data-close]').onclick = close;
  card.querySelector('[data-copy-error]').onclick = () => copyText(text, '错误详情已复制');
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
}

function toast(msg, isError = false, ms = 2200, detail = '') {
  const el = $('toast');
  const raw = String(msg ?? '');
  const brief = summarizeErrorText(raw);
  const extra = String(detail || '');
  const long = raw.length > 180 || raw.split('\n').length > 3 || (isError && !!extra);
  el.replaceChildren();
  const text = document.createElement('span');
  text.className = 'toast-text';
  text.textContent = brief;
  el.append(text);
  if (long && isError) {
    const detailBtn = document.createElement('button');
    detailBtn.type = 'button';
    detailBtn.className = 'toast-detail';
    detailBtn.textContent = '详情';
    detailBtn.onclick = ev => { ev.stopPropagation(); openErrorLog(extra || raw); };
    el.append(detailBtn);
    console.warn('[琉音] 音源错误详情：', extra || raw);
  }
  el.classList.toggle('error', !!isError);
  el.classList.toggle('long', long);
  el.classList.add('show');
  clearTimeout(toastTimer);
  if (ms > 0) toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

let settingWriteWarned = false;
function saveSetting(k, v) {
  dbSetSetting(k, v).catch(err => {
    console.warn(`[琉音] 设置写入失败 ${k}`, err);
    if (settingWriteWarned) return;
    settingWriteWarned = true;
    toast(`设置保存失败：${err?.message || '本机数据库暂时不可写'}。本次修改重启后可能丢失`, true, 6200);
  });
}

/* ---------------- 听歌统计 ---------------- */
function emptyStats() {
  return { totalSeconds: 0, days: {}, hours: Array(24).fill(0), tracks: {}, firstAt: 0, updatedAt: 0 };
}

function normalizeStats(raw) {
  const base = emptyStats();
  if (!raw || typeof raw !== 'object') return base;
  base.totalSeconds = Math.max(0, Number(raw.totalSeconds) || 0);
  base.firstAt = Number(raw.firstAt) || 0;
  base.updatedAt = Number(raw.updatedAt) || 0;
  if (raw.days && typeof raw.days === 'object') {
    for (const [k, v] of Object.entries(raw.days)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(k)) base.days[k] = Math.max(0, Number(v) || 0);
    }
  }
  if (Array.isArray(raw.hours)) {
    for (let i = 0; i < 24; i++) base.hours[i] = Math.max(0, Number(raw.hours[i]) || 0);
  }
  if (raw.tracks && typeof raw.tracks === 'object') {
    for (const [k, v] of Object.entries(raw.tracks)) {
      if (!v || typeof v !== 'object') continue;
      base.tracks[k] = {
        title: String(v.title || '未命名').slice(0, 120),
        artist: String(v.artist || '未知歌手').slice(0, 80),
        plays: Math.max(0, Math.floor(Number(v.plays) || 0)),
        seconds: Math.max(0, Number(v.seconds) || 0),
        last: Number(v.last) || 0,
        remote: !!v.remote
      };
    }
  }
  return base;
}

function statDayKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function statTrackKey(t) {
  return t && t.file ? `local:${t.id}` : `remote:${t.url || t.id || ''}`;
}

function fmtStatSpan(sec, short = false) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if (h) return `${h} 小时${m ? ` ${m} 分` : ''}`;
  if (m) return `${m} 分钟`;
  return short ? '0 分钟' : `${s} 秒`;
}

const statSession = { key: '', lastTick: 0, counted: false };
let statSaveTimer = 0;

function statEnsureTrack(key, t) {
  const stats = state.stats;
  let rec = stats.tracks[key];
  if (!rec) {
    rec = stats.tracks[key] = { title: '', artist: '', plays: 0, seconds: 0, last: 0, remote: false };
  }
  if (t) {
    rec.title = String(t.title || t.name || '未命名').slice(0, 120);
    rec.artist = String(t.artist || '未知歌手').slice(0, 80);
    rec.remote = !t.file;
  }
  return rec;
}

function statPersistSoon() {
  clearTimeout(statSaveTimer);
  statSaveTimer = setTimeout(() => {
    state.stats.updatedAt = Date.now();
    saveSetting(STATS_KEY, state.stats);
  }, STATS_SAVE_MS);
}

function statPrune() {
  const rows = Object.entries(state.stats.tracks);
  if (rows.length <= 600) return;
  rows.sort((a, b) => (b[1].last || 0) - (a[1].last || 0));
  const keep = new Set(rows.slice(0, 500).map(([k]) => k));
  for (const k of Object.keys(state.stats.tracks)) if (!keep.has(k)) delete state.stats.tracks[k];
}

function statOnPlay() {
  const t = currentTrack();
  if (!t) return;
  const key = statTrackKey(t);
  if (statSession.key !== key) {
    statSession.key = key;
    statSession.lastTick = 0;
    statSession.counted = false;
  }
  const stats = state.stats;
  if (!stats.firstAt) stats.firstAt = Date.now();
  const rec = statEnsureTrack(key, t);
  if (!statSession.counted) {
    statSession.counted = true;
    rec.plays += 1;
    rec.last = Date.now();
    if (t.file) {
      t.plays = (t.plays || 0) + 1;
      t.lastPlayed = Date.now();
      dbPut('tracks', t).catch(() => {});
    }
    statPrune();
    statPersistSoon();
    renderReportBadge();
  }
  statSession.lastTick = Date.now();
}

function statTick() {
  if (!state.playing || !statSession.key) {
    statSession.lastTick = 0;
    return;
  }
  const now = Date.now();
  if (!statSession.lastTick) { statSession.lastTick = now; return; }
  let sec = (now - statSession.lastTick) / 1000;
  statSession.lastTick = now;
  if (!(sec > 0)) return;
  if (sec > 60) sec = 60;
  const stats = state.stats;
  if (!stats.firstAt) stats.firstAt = now;
  stats.totalSeconds += sec;
  const day = statDayKey(now);
  stats.days[day] = (stats.days[day] || 0) + sec;
  const hour = new Date(now).getHours();
  stats.hours[hour] = (stats.hours[hour] || 0) + sec;
  const t = currentTrack();
  const rec = t ? statEnsureTrack(statTrackKey(t), t) : stats.tracks[statSession.key];
  if (rec) rec.seconds += sec;
  scrobbleTick(sec);
  stats.updatedAt = now;
  statPersistSoon();
  renderReportBadge();
}

function statFlush() {
  if (state.playing && statSession.key) statTick();
  statSession.lastTick = 0;
}

/* ---------------- 外部记录：Last.fm / ListenBrainz ---------------- */
const LASTFM_API = 'https://ws.audioscrobbler.com/2.0/';
const LISTENBRAINZ_API = 'https://api.listenbrainz.org/1/';
const SCROBBLE_QUEUE_KEY = 'liuli-scrobble-queue-v1';
let scrobbleQueueBusy = false;
let scrobbleQueueTimer = null;
let scrobble = { id: '', track: null, startedAt: 0, played: 0, submitted: false, nowPlayingAt: 0 };

function readScrobbleQueue() {
  try {
    const rows = JSON.parse(localStorage.getItem(SCROBBLE_QUEUE_KEY) || '[]');
    return Array.isArray(rows) ? rows.filter(x => x && (x.service === 'lastfm' || x.service === 'listenbrainz')) : [];
  } catch (e) { return []; }
}

function writeScrobbleQueue(rows) {
  try { localStorage.setItem(SCROBBLE_QUEUE_KEY, JSON.stringify(rows.slice(-300))); } catch (e) { /* 空间不足时下次再试 */ }
}

function queueScrobble(item, error = '') {
  const rows = readScrobbleQueue();
  const key = `${item.service}:${JSON.stringify(item.params || item.body || {}).slice(0, 200)}`;
  if (rows.some(x => x.key === key)) return;
  rows.push({
    ...item,
    key,
    attempts: 0,
    error: String(error || '').slice(0, 120),
    createdAt: Date.now()
  });
  writeScrobbleQueue(rows);
}

function scheduleScrobbleFlush(delay = 2500) {
  clearTimeout(scrobbleQueueTimer);
  scrobbleQueueTimer = setTimeout(() => { flushScrobbleQueue().catch(() => {}); }, delay);
}

async function listenbrainzSubmitBody(body) {
  const lb = state.connections.listenbrainz;
  if (!lb.enabled || !listenbrainzReady()) throw new Error('ListenBrainz 未配置');
  const res = await netText(`${LISTENBRAINZ_API}submit-listens`, {
    method: 'POST',
    headers: { Authorization: `Token ${lb.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeout: 20000
  });
  if (!res || res.ok === false) throw new Error(res?.error || 'ListenBrainz 请求失败');
  if (res.status >= 400) throw new Error(res.text || 'ListenBrainz 拒绝了记录');
}

async function flushScrobbleQueue() {
  if (scrobbleQueueBusy) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const rows = readScrobbleQueue();
  if (!rows.length) return;
  scrobbleQueueBusy = true;
  try {
    let stop = false;
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      if (item.attempts >= 20) {
        rows.splice(i, 1);
        i -= 1;
        writeScrobbleQueue(rows);
        continue;
      }
      try {
        if (item.service === 'lastfm' && lastfmReady()) {
          await lastfmCall('track.scrobble', item.params || {});
        } else if (item.service === 'listenbrainz' && listenbrainzReady()) {
          await listenbrainzSubmitBody(item.body || {});
        } else {
          continue;
        }
        rows.splice(i, 1);
        i -= 1;
        writeScrobbleQueue(rows);
      } catch (e) {
        item.attempts = (Number(item.attempts) || 0) + 1;
        item.error = String(e.message || e).slice(0, 120);
        stop = true;
        writeScrobbleQueue(rows);
        break;
      }
    }
    if (stop) scheduleScrobbleFlush(90 * 1000);
  } finally {
    scrobbleQueueBusy = false;
  }
}


function normalizeConnections(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const lf = r.lastfm && typeof r.lastfm === 'object' ? r.lastfm : {};
  const lb = r.listenbrainz && typeof r.listenbrainz === 'object' ? r.listenbrainz : {};
  const dc = r.discord && typeof r.discord === 'object' ? r.discord : {};
  return {
    lastfm: {
      enabled: lf.enabled !== false,
      apiKey: String(lf.apiKey || ''),
      sharedSecret: String(lf.sharedSecret || ''),
      sessionKey: String(lf.sessionKey || ''),
      username: String(lf.username || ''),
      token: String(lf.token || '')
    },
    listenbrainz: {
      enabled: lb.enabled !== false,
      token: String(lb.token || ''),
      username: String(lb.username || '')
    },
    discord: {
      enabled: dc.enabled !== false,
      clientId: String(dc.clientId || '')
    }
  };
}

function saveConnections() {
  saveSetting('connections', state.connections);
  updateConnectionBadge();
  applyPresenceConfig();
}

function lastfmReady() {
  const lf = state.connections.lastfm;
  return !!(lf.apiKey && lf.sharedSecret && lf.sessionKey);
}

function listenbrainzReady() {
  return !!state.connections.listenbrainz.token;
}

function updateConnectionBadge() {
  const el = $('connBadge');
  if (!el) return;
  const n = [lastfmReady(), listenbrainzReady(), !!(window.liuliDesktop && state.connections.discord.clientId)].filter(Boolean).length;
  el.textContent = n ? `已配置 ${n}` : '未连接';
  el.classList.toggle('on', n > 0);
}

async function netText(url, options = {}) {
  if (window.liuliDesktop?.fetchText) {
    return window.liuliDesktop.fetchText({
      url,
      method: options.method || 'GET',
      headers: options.headers || {},
      body: options.body,
      timeout: options.timeout || 30000
    });
  }
  const res = await fetch(url, options);
  return { ok: true, status: res.status, text: await res.text() };
}

function lastfmSignature(params, secret) {
  const keys = Object.keys(params)
    .filter(k => k !== 'format' && k !== 'callback' && k !== 'api_sig' && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort();
  const md5 = window.CryptoJS?.MD5;
  if (!md5) throw new Error('签名组件没有加载');
  return md5(keys.map(k => k + String(params[k])).join('') + secret).toString();
}

async function lastfmCall(method, params = {}) {
  const lf = state.connections.lastfm;
  if (!lf.apiKey || !lf.sharedSecret) throw new Error('先填写 Last.fm API Key 和 Shared Secret');
  // 签名要 MD5，crypto-js 只在真的用 Last.fm 时才拉，不占首屏。
  await ensureVendorLib('crypto-js');
  const p = { ...params, api_key: lf.apiKey, method, format: 'json' };
  if (lf.sessionKey) p.sk = lf.sessionKey;
  p.api_sig = lastfmSignature(p, lf.sharedSecret);
  const res = await netText(LASTFM_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(p).toString(),
    timeout: 20000
  });
  if (!res || res.ok === false) throw new Error(res?.error || '连不上 Last.fm');
  let data = {};
  try { data = JSON.parse(res.text || '{}'); } catch (e) { throw new Error('Last.fm 返回内容无法解析'); }
  if (data.error) throw new Error(data.message || `Last.fm 错误 ${data.error}`);
  return data;
}

function lastfmAuthUrl() {
  const lf = state.connections.lastfm;
  return `https://www.last.fm/api/auth/?api_key=${encodeURIComponent(lf.apiKey)}&token=${encodeURIComponent(lf.token)}`;
}

async function lastfmBeginAuth() {
  const lf = state.connections.lastfm;
  if (!lf.apiKey || !lf.sharedSecret) throw new Error('先填写 API Key 和 Shared Secret');
  const data = await lastfmCall('auth.getToken', {});
  if (!data.token) throw new Error('Last.fm 没有返回授权 token');
  lf.token = String(data.token);
  lf.sessionKey = '';
  lf.username = '';
  saveConnections();
  window.open(lastfmAuthUrl(), '_blank', 'noopener');
  return lf.token;
}

async function lastfmFinishAuth() {
  const lf = state.connections.lastfm;
  if (!lf.token) throw new Error('先生成授权链接，并在浏览器里完成授权');
  const data = await lastfmCall('auth.getSession', { token: lf.token });
  if (!data.session?.key) throw new Error('Last.fm 还没有确认授权，稍后再试');
  lf.sessionKey = String(data.session.key);
  lf.username = String(data.session.name || '');
  lf.token = '';
  saveConnections();
  return lf.username;
}

async function listenbrainzValidate() {
  const lb = state.connections.listenbrainz;
  if (!lb.token) throw new Error('先填写 ListenBrainz token');
  const res = await netText(`${LISTENBRAINZ_API}validate-token`, {
    headers: { Authorization: `Token ${lb.token}` },
    timeout: 15000
  });
  if (!res || res.ok === false) throw new Error(res?.error || '连不上 ListenBrainz');
  const data = JSON.parse(res.text || '{}');
  if (!data.valid) throw new Error(data.message || 'token 无效');
  lb.username = String(data.user_name || '');
  saveConnections();
  return lb.username;
}

async function submitNowPlaying() {
  const t = scrobble.track || currentTrack();
  if (!t || !state.playing) return;
  const artist = String(t.artist || '未知歌手').trim() || '未知歌手';
  const title = String(t.title || '').trim();
  if (!title) return;
  const duration = Math.round(trackDuration(t) || t.duration || 0);
  const lb = state.connections.listenbrainz;
  const lf = state.connections.lastfm;
  scrobble.nowPlayingAt = Date.now();
  if (lf.enabled && lastfmReady()) {
    lastfmCall('track.updateNowPlaying', {
      artist, track: title, album: t.album || '', duration
    }).catch(e => console.warn('Last.fm now playing', e.message));
  }
  if (lb.enabled && listenbrainzReady()) {
    listenbrainzSubmit('playing_now', t, 0).catch(e => console.warn('ListenBrainz now playing', e.message));
  }
}

function scrobbleNowPlaying() {
  if (!scrobble.track || !state.playing) return;
  if (scrobble.nowPlayingAt && Date.now() - scrobble.nowPlayingAt < 15000) return;
  submitNowPlaying();
}

function scrobbleThreshold(t) {
  const d = Number(trackDuration(t) || t?.duration || 0);
  if (!d) return 120;
  return Math.min(240, Math.max(30, d * 0.5));
}

function scrobbleStart(t) {
  if (!t) return;
  if (scrobble.id !== t.id || scrobble.submitted) {
    scrobble = { id: t.id, track: t, startedAt: Date.now(), played: 0, submitted: false, nowPlayingAt: 0 };
  } else if (!scrobble.track) {
    scrobble.track = t;
  }
  if (state.playing) submitNowPlaying();
}

function scrobbleTick(seconds) {
  if (!state.playing || !scrobble.track || scrobble.submitted) return;
  if (!lastfmReady() && !listenbrainzReady()) return;
  scrobble.played += Math.max(0, Number(seconds) || 0);
  if (scrobble.played >= scrobbleThreshold(scrobble.track)) scrobbleFinalize();
}

async function listenbrainzSubmit(type, t, listenedAt) {
  const lb = state.connections.listenbrainz;
  if (!lb.enabled || !listenbrainzReady()) return;
  const payload = [{
    track_metadata: {
      artist_name: String(t.artist || '未知歌手'),
      track_name: String(t.title || ''),
      release_name: String(t.album || '') || undefined,
      additional_info: {
        submission_client: '琉音',
        duration: Math.round(trackDuration(t) || t.duration || 0) || undefined
      }
    }
  }];
  if (type !== 'playing_now') payload[0].listened_at = listenedAt || Math.floor(Date.now() / 1000);
  await listenbrainzSubmitBody({ listen_type: type, payload });
}

function scrobbleFinalize() {
  const t = scrobble.track;
  if (!t || scrobble.submitted) return;
  const threshold = scrobbleThreshold(t);
  if (scrobble.played + 0.5 < threshold) return;
  scrobble.submitted = true;
  const artist = String(t.artist || '未知歌手');
  const title = String(t.title || '');
  if (!title) return;
  const duration = Math.round(trackDuration(t) || t.duration || 0);
  const lf = state.connections.lastfm;
  const lb = state.connections.listenbrainz;
  const listenedAt = Math.floor((scrobble.startedAt || Date.now()) / 1000);
  const lfParams = { artist, track: title, album: t.album || '', duration, timestamp: listenedAt };
  const lbBody = {
    listen_type: 'single',
    payload: [{
      track_metadata: {
        artist_name: artist,
        track_name: title,
        release_name: String(t.album || '') || undefined,
        additional_info: { submission_client: '琉音', duration: duration || undefined }
      },
      listened_at: listenedAt
    }]
  };
  if (lf.enabled && lastfmReady()) {
    lastfmCall('track.scrobble', lfParams).catch(e => {
      console.warn('Last.fm scrobble', e.message);
      queueScrobble({ service: 'lastfm', params: lfParams }, e.message);
      scheduleScrobbleFlush();
    });
  }
  if (lb.enabled && listenbrainzReady()) {
    listenbrainzSubmitBody(lbBody).catch(e => {
      console.warn('ListenBrainz scrobble', e.message);
      queueScrobble({ service: 'listenbrainz', body: lbBody }, e.message);
      scheduleScrobbleFlush();
    });
  }
  // 服务器曲目回传给 Navidrome / Airsonic，播放次数和「最近播放」才跟得上
  const srvId = srvSongId(t);
  if (srvId) srvWrite(`scrobble?id=${encodeURIComponent(srvId)}&submission=true&time=${listenedAt * 1000}`);
}

/* ---------------- Discord Presence ---------------- */
let presenceTimer = null;
let presenceInterval = null;
let presenceConnected = false;

function presenceActivity() {
  const t = currentTrack();
  if (!t) return null;
  const artist = String(t.artist || '未知歌手').slice(0, 128);
  const album = t.album ? ` · ${String(t.album).slice(0, 80)}` : '';
  const base = {
    details: String(t.title || '未在播放').slice(0, 128),
    state: (state.playing ? `${artist}${album}` : `已暂停 · ${artist}${album}`).slice(0, 128),
    instance: false
  };
  if (state.playing) {
    const pos = Math.max(0, Number(player().currentTime) || 0);
    const dur = trackDuration();
    base.timestamps = { start: Date.now() - Math.round(pos * 1000) };
    if (dur > pos) base.timestamps.end = Date.now() + Math.round((dur - pos) * 1000);
  }
  return base;
}

async function pushPresence() {
  if (!window.liuliDesktop?.presenceActivity) return;
  const cfg = state.connections.discord;
  if (!cfg.enabled || !cfg.clientId) {
    try { await window.liuliDesktop.presenceActivity(null); } catch (e) { /* ignore */ }
    return;
  }
  try { await window.liuliDesktop.presenceActivity(presenceActivity()); } catch (e) { /* ignore */ }
}

function schedulePresence(delay = 0) {
  if (!window.liuliDesktop?.presenceActivity) return;
  clearTimeout(presenceTimer);
  presenceTimer = setTimeout(pushPresence, Math.max(0, delay));
}

async function applyPresenceConfig() {
  if (!window.liuliDesktop?.presenceConfigure) return;
  const cfg = state.connections.discord;
  try {
    const st = await window.liuliDesktop.presenceConfigure({ clientId: cfg.clientId, enabled: cfg.enabled });
    presenceConnected = !!st?.connected;
    const el = $('presenceStatus');
    if (el) el.textContent = presenceConnected ? '已连接 Discord' : (cfg.clientId ? (st?.error || '等待 Discord 客户端') : '未配置 Client ID');
  } catch (e) { /* ignore */ }
  schedulePresence(0);
}

function statPeriodText() {
  if (!state.stats.firstAt) return '还没有播放记录';
  const d = new Date(state.stats.firstAt);
  return `自 ${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日开始记录`;
}

function statStreak() {
  let n = 0;
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  for (let i = 0; i < 365; i++) {
    const key = statDayKey(d.getTime());
    if ((state.stats.days[key] || 0) > 0) n++;
    else if (i > 0) break;
    d.setDate(d.getDate() - 1);
  }
  return n;
}

function renderReportBadge() {
  const el = $('reportBadge');
  if (el) el.textContent = fmtStatSpan(state.stats.totalSeconds, true);
}

state.stats = normalizeStats(null);

/* ---------------- 配色 ---------------- */
function hslToRgbTriple(h, s, l) {
  s /= 100; l /= 100;
  const k = n => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)].join(', ');
}

function applyPalette(t) {
  const ap = state.appearance || DEFAULT_APPEARANCE;
  const pack = themePack(ap.pack) || THEME_PACKS.liuli;
  let p;
  if (ap.followCover && t) p = t.colors || (t.accent ? t : null) || hashPalette(t.title || t.name || 'liuli');
  else if (!ap.followCover) p = pack;
  else p = BRAND_PALETTE;
  const a = Array.isArray(p) ? p : Array.isArray(p?.accent) ? p.accent : BRAND_PALETTE.accent;
  const a2 = Array.isArray(p?.accent2) ? p.accent2 : [(a[0] + 42) % 360, a[1], clamp(a[2] + 8, 46, 70)];
  palette = a;
  const root = document.documentElement.style;
  root.setProperty('--accent', `hsl(${a[0]} ${a[1]}% ${a[2]}%)`);
  root.setProperty('--accent-2', `hsl(${a2[0]} ${a2[1]}% ${a2[2]}%)`);
  root.setProperty('--accent-glow', `hsla(${a[0]}, ${a[1]}%, ${a[2]}%, .5)`);
  root.setProperty('--accent-soft', `hsla(${a[0]}, ${a[1]}%, ${a[2]}%, .15)`);
  root.setProperty('--accent-rgb', hslToRgbTriple(a[0], a[1], a[2]));
  root.setProperty('--accent2-rgb', hslToRgbTriple(a2[0], a2[1], a2[2]));
  root.setProperty('--accent-h', String(a[0]));
  root.setProperty('--accent2-h', String(a2[0]));
  applyCustomVars(pack);
  applyAppearanceBackdrop(t, a, a2);
}

function applyAppearanceBackdrop(t, a, a2) {
  const ap = state.appearance || DEFAULT_APPEARANCE;
  const pack = themePack(ap.pack) || THEME_PACKS.liuli;
  const bg = $('bgCover');
  if (!bg) return;
  const light = document.documentElement.dataset.theme === 'light';
  const root = document.documentElement.style;
  let image = '';
  let opacity = .72;
  let filter = light ? 'blur(48px) saturate(150%) brightness(1.2)' : 'blur(40px) saturate(160%) brightness(.7)';
  const dynamic = themeIsDynamic(pack) && !themeMotionPaused();
  const importedArt = !!(pack.vars || themeIsDynamic(pack));
  if (ap.bgImage) {
    image = `url("${ap.bgImage}")`;
    opacity = clamp(Number(ap.bgOpacity) || .6, .15, .9);
    filter = `blur(${clamp(Number(ap.bgBlur) || 46, 6, 120)}px) saturate(145%) brightness(${light ? 1.18 : .72})`;
  } else if (dynamic) {
    // 动态主题本身就是背景画面，不要再叠一张重度模糊的封面图；
    // 只保留极淡的底色，iframe 才能清楚、能动。
    image = '';
    opacity = 0;
    filter = 'none';
  } else if (pack.image && !(ap.followCover && t)) {
    image = `url("${pack.image}")`;
    if (importedArt) {
      opacity = light ? .82 : .9;
      filter = `blur(${light ? 8 : 5}px) saturate(138%) brightness(${light ? 1.1 : .92})`;
    } else {
      opacity = light ? clamp((pack.opacity || .62) * .72, .25, .7) : (pack.opacity || .62);
      filter = `blur(${pack.blur || 24}px) saturate(150%) brightness(${light ? 1.25 : .68})`;
    }
  } else {
    const url = t ? coverURL(t) : '';
    image = url
      ? `url("${url}")`
      : `radial-gradient(circle at 30% 25%, hsl(${a[0]} ${a[1]}% ${a[2]}%), hsl(${a2[0]} ${a2[1]}% 14%))`;
    opacity = light ? .42 : .72;
    filter = light ? 'blur(84px) saturate(150%) brightness(1.35)' : 'blur(76px) saturate(180%) brightness(.62)';
  }
  document.documentElement.classList.toggle('has-theme-art', !!image && importedArt && !themeIsDynamic(pack));
  root.setProperty('--bg-cover-opacity', String(opacity));
  root.setProperty('--bg-cover-filter', filter);
  bg.style.backgroundImage = image;
}

/* ---------------- 数据视图 ---------------- */
function trackAlbum(t) { return (t.album || '').trim() || '未知专辑'; }
function trackArtist(t) { return (t.artist || '').trim() || '未知歌手'; }
function trackFolder(t) {
  const p = String(t.path || t.name || '').replace(/\\/g, '/');
  const parts = p.split('/').filter(Boolean);
  if (parts.length <= 1) return '根目录';
  const raw = parts.slice(0, -1).join('/');
  return raw === 'builtin' ? '内置音乐' : raw;
}

function smartMatches(pl) {
  if (!pl || !pl.smart) return [];
  const r = pl.rules || {};
  const q = String(r.q || '').trim().toLowerCase();
  const ex = new Set(Array.isArray(r.excludeIds) ? r.excludeIds : []);
  let list = state.tracks.filter(t => !ex.has(t.id));
  if (r.favOnly) list = list.filter(t => t.fav);
  if (q) list = list.filter(t => `${t.title} ${t.artist} ${t.album} ${t.path || ''}`.toLowerCase().includes(q));
  const s = r.sort || 'added';
  list.sort((a, b) => {
    if (s === 'title') return String(a.title).localeCompare(String(b.title), 'zh');
    if (s === 'artist') return String(a.artist).localeCompare(String(b.artist), 'zh');
    if (s === 'duration') return (b.duration || 0) - (a.duration || 0);
    if (s === 'played') return (b.plays || 0) - (a.plays || 0);
    return (a.addedAt || 0) - (b.addedAt || 0);
  });
  return list;
}

function viewBaseTracks() {
  switch (state.view.type) {
    case 'favorites': return state.tracks.filter(t => t.fav);
    case 'recent': return state.tracks.filter(t => t.lastPlayed > 0)
      .sort((a, b) => b.lastPlayed - a.lastPlayed).slice(0, 60);
    case 'playlist': {
      const pl = state.playlists.find(p => p.id === state.view.id);
      if (pl && pl.smart) return smartMatches(pl);
      return pl ? playlistTracks(pl) : [];
    }
    case 'smart': {
      const pl = state.playlists.find(p => p.id === state.view.id);
      return pl ? smartMatches(pl) : [];
    }
    case 'queue': return state.queue.map(trackById).filter(Boolean);
    case 'album': return state.tracks.filter(t => trackAlbum(t) === state.view.id);
    case 'artist': return state.tracks.filter(t => trackArtist(t) === state.view.id);
    case 'folder': return state.tracks.filter(t => trackFolder(t) === state.view.id);
    default: return state.tracks.slice();
  }
}

/* 按歌词搜：搜索框输入「词:xxx」（也认 詞/lyric/lyrics）就在全库歌词里找。
 * 歌词原文按曲缓存成纯文本，避免每敲一个字都重新剥时间轴。 */
const LYRIC_TEXT_CACHE = new Map();
function lyricPlainText(t) {
  if (!t || !t.lrc) return '';
  const cached = LYRIC_TEXT_CACHE.get(t.id);
  if (cached && cached.src === t.lrc) return cached.text;
  const text = String(t.lrc)
    .replace(/\[\d{1,2}:\d{1,2}(?:[.:]\d{1,3})?\]/g, ' ')
    .replace(/^\[[a-z]+:.*\]$/gim, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  LYRIC_TEXT_CACHE.set(t.id, { src: t.lrc, text });
  return text;
}
function lyricQueryOf(q) {
  const m = /^(?:词|詞|lyric|lyrics)\s*[:：]\s*([\s\S]*)$/.exec(String(q || ''));
  return m ? m[1].trim() : '';
}

function visibleTracks() {
  const q = state.search.trim().toLowerCase();
  const lq = lyricQueryOf(q);
  if (lq) {
    return state.tracks.filter(t => lyricPlainText(t).includes(lq));
  }
  let list = viewBaseTracks();
  if (q) list = list.filter(t => mqMatch(t, q));

  const keepOrder = q || state.view.type === 'playlist' || state.view.type === 'smart' || state.view.type === 'recent' || state.view.type === 'queue';
  if (!keepOrder) {
    const s = state.sort;
    list.sort((a, b) => {
      if (s === 'title') return String(a.title).localeCompare(String(b.title), 'zh');
      if (s === 'artist') return String(a.artist).localeCompare(String(b.artist), 'zh');
      if (s === 'album') return String(a.album || '未分专辑').localeCompare(String(b.album || '未分专辑'), 'zh');
      if (s === 'duration') return (b.duration || 0) - (a.duration || 0);
      if (s === 'played') return (b.plays || 0) - (a.plays || 0);
      if (s === 'recent') return (b.lastPlayed || 0) - (a.lastPlayed || 0);
      return (b.addedAt || 0) - (a.addedAt || 0);
    });
  }
  return list;
}

function browseGroups(mode) {
  const keyOf = mode === 'artist' ? trackArtist : mode === 'folder' ? trackFolder : trackAlbum;
  const q = state.search.trim().toLowerCase();
  const map = new Map();
  for (const t of state.tracks) {
    if (q && !mqMatch(t, q)) continue;
    const key = keyOf(t);
    let g = map.get(key);
    if (!g) {
      g = { key, tracks: [], duration: 0, cover: null, plays: 0, addedAt: 0 };
      map.set(key, g);
    }
    g.tracks.push(t);
    g.duration += t.duration || 0;
    g.plays = (g.plays || 0) + (Number(t.plays) || 0);
    g.addedAt = Math.max(g.addedAt || 0, t.addedAt || 0);
    if (!g.cover && t.cover) g.cover = t;
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key, 'zh'));
}


/* ---------------- 渲染 ---------------- */
function renderNav() {
  const browseTypes = ['browse', 'album', 'artist', 'folder', 'wall', 'coverflow'];
  document.querySelectorAll('[data-view]').forEach(b => {
    const active = b.dataset.view === state.view.type
      || (b.dataset.view === 'browse' && browseTypes.includes(state.view.type));
    b.classList.toggle('active', active);
  });
  $('cntLibrary').textContent = state.tracks.length;
  $('cntFav').textContent = state.tracks.filter(t => t.fav).length;
  $('cntBrowse').textContent = new Set(state.tracks.map(trackAlbum)).size;
  if ($('dupBadge')) {
    const dup = duplicateExtraCount();
    $('dupBadge').textContent = dup ? `${dup} 可清理` : '无重复';
    $('dupBadge').classList.toggle('warn', dup > 0);
  }
  $('cntOnline').textContent = pluginSources.size;
  const cntQueue = $('cntQueue');
  if (cntQueue) cntQueue.textContent = state.queue.length;
  const badge = $('pluginBadge');
  if (badge) {
    const n = state.plugins.filter(p => p.enabled !== false).length;
    badge.textContent = n ? `${n} 个插件` : '未安装';
    badge.classList.toggle('on', n > 0);
  }
  renderReportBadge();
}

function plKeyText(s) {
  return String(s || '').toLowerCase()
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[\s\-_·.,，。:：()（）[\]【】《》'"“”‘’]/g, '');
}

// 同一首歌可能同时以本地文件和在线快照存在；标题、歌手与时长接近时视为同一条目。
function playlistSameTrack(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id && a.id === b.id) return true;
  const at = plKeyText(a.title || a.name);
  const bt = plKeyText(b.title || b.name);
  if (!at || !bt || at !== bt) return false;
  const aa = plKeyText(a.artist);
  const ba = plKeyText(b.artist);
  if (aa && ba && aa !== ba) return false;
  const ad = Number(a.duration) || 0;
  const bd = Number(b.duration) || 0;
  return !ad || !bd || Math.abs(ad - bd) <= 6;
}

function playlistTracks(p) {
  if (!p) return [];
  if (p.smart) return smartMatches(p);
  const local = (p.trackIds || []).map(trackById).filter(Boolean);
  const remotes = (p.remoteTracks || []).filter(t => t && t.id).map(t => {
    if (!onlineMap.has(t.id)) onlineMap.set(t.id, { ...t, remote: true, colors: t.colors || hashPalette(t.title || 'online') });
    return onlineMap.get(t.id);
  });
  // 本地优先；同一首歌的在线快照不再重复出现。
  const out = [];
  for (const t of local.concat(remotes)) {
    if (!out.some(x => playlistSameTrack(x, t))) out.push(t);
  }
  return out;
}

function removePlaylistEntry(pl, t) {
  if (!pl || !t) return 0;
  const before = (pl.trackIds || []).length + (pl.remoteTracks || []).length;
  pl.trackIds = (pl.trackIds || []).filter(id => id !== t.id && !playlistSameTrack(trackById(id), t));
  pl.remoteTracks = (pl.remoteTracks || []).filter(x => x && x.id !== t.id && !playlistSameTrack(x, t));
  return before - ((pl.trackIds || []).length + (pl.remoteTracks || []).length);
}

function playlistArtHTML(p, cls = 'pl-art') {
  const list = playlistTracks(p);
  const covers = list.filter(t => t.cover).slice(0, 4);
  if (!covers.length) {
    return `<span class="${cls} empty">${icon(p && p.smart ? 'eq' : 'music')}</span>`;
  }
  return `<span class="${cls} n${covers.length}">${covers.map(t =>
    `<img decoding="async" src="${esc(coverURL(t))}" alt="" loading="lazy">`).join('')}</span>`;
}

/* renderAll() 有四十多个调用点，切歌、点喜欢都会走到这里。
 * 侧栏歌单本来没变化时没必要重建整块 DOM（还要重挂懒加载封面），
 * 用内容签名挡一道，变了才重画。 */
let plListSig = '';
function renderPlaylists(force = false) {
  const box = $('plList');
  const activeId = ['playlist', 'smart'].includes(state.view.type) ? state.view.id : '';
  const sig = state.playlists.length
    ? state.playlists.map(p => {
      const list = playlistTracks(p);
      return `${p.id}:${p.name}:${list.length}:${list[0]?.id || ''}`;
    }).join('|') + `#${activeId}`
    : '#empty';
  if (!force && sig === plListSig && box.childElementCount) return;
  plListSig = sig;
  if (!state.playlists.length) {
    box.innerHTML = `<div class="pl-empty">还没有歌单<br>点右上角 + 新建一个</div>`;
    return;
  }
  box.innerHTML = state.playlists.map(p => `
    <div class="pl-item ${['playlist', 'smart'].includes(state.view.type) && state.view.id === p.id ? 'active' : ''}" data-pl="${p.id}" data-smart="${p.smart ? 1 : 0}">
      ${playlistArtHTML(p)}
      <span class="name">${esc(p.name)}</span>
      <span class="n">${playlistTracks(p).length}</span>
    </div>`).join('');
}

function selectionContextTracks() {
  if (state.view.type === 'online') return Array.isArray(state.onlineList) ? state.onlineList : [];
  return visibleTracks();
}

function selectionContextIds() {
  return new Set(selectionContextTracks().map(t => t && t.id).filter(Boolean));
}

function syncSelectionUI() {
  document.querySelectorAll('.row[data-id], .online-row[data-oid]').forEach(el => {
    const id = el.dataset.id || el.dataset.oid;
    const on = state.selectedIds.has(id);
    el.classList.toggle('selected', on);
    el.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  updateBulkBar();
}

function updateBulkBar() {
  const bar = $('bulkBar');
  document.body.classList.toggle('selecting', state.selectMode);
  if (!bar) return;
  bar.hidden = !state.selectMode;
  if (!state.selectMode) return;
  const count = state.selectedIds.size;
  const tracks = [...state.selectedIds].map(trackById).filter(Boolean);
  const remote = tracks.filter(t => t.remote).length;
  const inPlaylist = state.view.type === 'playlist';
  if ($('bulkCount')) $('bulkCount').textContent = count ? `已选 ${count} 首` : '点曲目开始选择';
  if ($('bulkAll')) $('bulkAll').textContent = count && count >= selectionContextIds().size ? '取消全选' : '全选';
  if ($('mobileSelectCount')) $('mobileSelectCount').textContent = count;
  if ($('bulkFav')) $('bulkFav').hidden = !tracks.some(t => !t.remote);
  if ($('bulkNext')) $('bulkNext').hidden = !count;
  if ($('bulkDownload')) $('bulkDownload').hidden = !remote;
  if ($('bulkRemove')) $('bulkRemove').hidden = !(inPlaylist && count);
}

function setSelectMode(on) {
  state.selectMode = !!on;
  if (!on) state.selectedIds.clear();
  syncSelectionUI();
  renderMain();
}

function resetSelection() {
  state.selectMode = false;
  state.selectedIds.clear();
  document.body.classList.remove('selecting');
  const bar = $('bulkBar');
  if (bar) bar.hidden = true;
}

function toggleSelected(id, force) {
  if (!id) return;
  const on = force === undefined ? !state.selectedIds.has(id) : !!force;
  if (on) state.selectedIds.add(id);
  else state.selectedIds.delete(id);
  syncSelectionUI();
}

function bulkSelectAll() {
  const ids = selectionContextIds();
  const all = ids.size > 0 && [...ids].every(id => state.selectedIds.has(id));
  state.selectedIds.clear();
  if (!all) ids.forEach(id => state.selectedIds.add(id));
  syncSelectionUI();
}

function selectedTracksInOrder() {
  return selectionContextTracks().filter(t => t && state.selectedIds.has(t.id));
}

function addTrackToPlaylist(pl, t) {
  if (!pl || !t) return false;
  if (t.remote) {
    pl.remoteTracks = Array.isArray(pl.remoteTracks) ? pl.remoteTracks : [];
    if (pl.remoteTracks.some(x => x && x.id === t.id)) return false;
    pl.remoteTracks.push(remoteTrackSnapshot(t));
    onlineMap.set(t.id, { ...t, remote: true, colors: t.colors || hashPalette(t.title || 'online') });
  } else {
    pl.trackIds = Array.isArray(pl.trackIds) ? pl.trackIds : [];
    if (pl.trackIds.includes(t.id)) return false;
    pl.trackIds.push(t.id);
  }
  return true;
}

async function openBulkPlaylistPicker() {
  const tracks = selectedTracksInOrder();
  if (!tracks.length) { toast('先选中曲目', true); return; }
  const card = $('modalCard');
  $('modal').hidden = false;
  card.innerHTML = `
    <h3>加入歌单</h3>
    <p>把已选的 <strong>${tracks.length}</strong> 首放到：</p>
    <div class="modal-list" id="plPick">
      ${state.playlists.filter(p => !p.smart).map(p => `<button data-pick="${p.id}">${icon('music')}<span>${esc(p.name)}</span><span class="n">${(p.trackIds || []).length + (p.remoteTracks || []).length}</span></button>`).join('') || '<div class="pl-empty">还没有歌单</div>'}
    </div>
    <div class="modal-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" data-newpl>新建歌单并加入</button>
    </div>`;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; };
  card.querySelector('[data-close]').onclick = close;
  card.onclick = async e => {
    const pick = e.target.closest('[data-pick]');
    if (pick) {
      const pl = state.playlists.find(p => p.id === pick.dataset.pick);
      if (pl) {
        let added = 0;
        for (const t of tracks) if (addTrackToPlaylist(pl, t)) added++;
        await persistPlaylist(pl);
        setSelectMode(false);
        renderAll();
        toast(added ? `已把 ${added} 首加入「${pl.name}」` : `「${pl.name}」里已经都有这些歌`);
      }
      close();
      return;
    }
    if (e.target.closest('[data-newpl]')) {
      close();
      const name = await promptModal({ title: '新建歌单并加入', desc: `为这 ${tracks.length} 首歌起个名字。`, placeholder: '例如：通勤 / 深夜循环', confirm: '创建并加入' });
      if (!name) return;
      const pl = { id: uid(), name: name.trim().slice(0, 40), trackIds: [], remoteTracks: [], createdAt: Date.now() };
      for (const t of tracks) addTrackToPlaylist(pl, t);
      state.playlists.push(pl);
      await dbPut('playlists', pl);
      setSelectMode(false);
      renderAll();
      toast(`已创建「${pl.name}」并加入 ${tracks.length} 首`);
    }
  };
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
}

function queueSelectedNext() {
  const tracks = selectedTracksInOrder().filter(t => t.id !== state.currentId);
  if (!tracks.length) { toast('选中的歌已经在播放或为空', true); return; }
  const ids = tracks.map(t => t.id);
  const keep = state.queue.filter(id => !ids.includes(id));
  const cur = keep.indexOf(state.currentId);
  keep.splice(cur >= 0 ? cur + 1 : 0, 0, ...ids);
  state.queue = keep;
  state.qIndex = state.currentId ? keep.indexOf(state.currentId) : -1;
  if (state.mode === 'shuffle') resetShufflePool();
  renderNav();
  if (state.view.type === 'queue') renderMain();
  setSelectMode(false);
  toast(`已把 ${ids.length} 首排到当前歌曲之后`);
}

async function bulkFavSelected() {
  const tracks = selectedTracksInOrder().filter(t => !t.remote);
  if (!tracks.length) { toast('在线曲目不能直接加入「我喜欢」', true); return; }
  let changed = 0;
  for (const t of tracks) {
    if (!t.fav) { t.fav = true; changed++; }
    await dbPut('tracks', t).catch(() => {});
  }
  setSelectMode(false);
  renderAll();
  toast(changed ? `已喜欢 ${tracks.length} 首` : '这些歌已经在「我喜欢」里');
}

function bulkDownloadSelected() {
  const tracks = selectedTracksInOrder().filter(t => t.remote);
  if (!tracks.length) { toast('选中的曲目里没有在线歌曲', true); return; }
  setSelectMode(false);
  queueDownloads(tracks, { open: true });
  toast(`已把 ${tracks.length} 首加入下载队列`);
}

async function bulkRemoveSelected() {
  if (state.view.type !== 'playlist') return;
  const pl = state.playlists.find(p => p.id === state.view.id);
  const tracks = selectedTracksInOrder();
  if (!pl || !tracks.length) return;
  const before = (pl.trackIds || []).length + (pl.remoteTracks || []).length;
  pl.trackIds = (pl.trackIds || []).filter(id => {
    const row = trackById(id);
    return !tracks.some(t => t.id === id || playlistSameTrack(row, t));
  });
  pl.remoteTracks = (pl.remoteTracks || []).filter(row => !tracks.some(t => t.id === row.id || playlistSameTrack(row, t)));
  await persistPlaylist(pl);
  setSelectMode(false);
  renderAll();
  toast(`已从「${pl.name}」移出 ${before - (pl.trackIds.length + (pl.remoteTracks || []).length)} 首`);
}

function handleBulkAction(kind) {
  if (kind === 'all') bulkSelectAll();
  else if (kind === 'clear') { state.selectedIds.clear(); syncSelectionUI(); }
  else if (kind === 'exit') setSelectMode(false);
  else if (kind === 'playlist') openBulkPlaylistPicker();
  else if (kind === 'fav') bulkFavSelected();
  else if (kind === 'next') queueSelectedNext();
  else if (kind === 'download') bulkDownloadSelected();
  else if (kind === 'remove') bulkRemoveSelected();
}


function heroHTML(list) {
  const t = list[0];
  const total = list.reduce((s, x) => s + (x.duration || 0), 0);
  const titleMap = { library: '音乐库', favorites: '我喜欢', recent: '最近播放', queue: '播放队列', browse: '专辑 · 歌手 · 文件夹', wall: '专辑墙', coverflow: '3D 封面流', smart: '智能歌单' };
  const eyebrowMap = { library: 'LOCAL LIBRARY', favorites: 'MY FAVORITES', recent: 'RECENTLY PLAYED', queue: 'PLAY QUEUE', browse: 'BROWSE', wall: 'ALBUM WALL', coverflow: 'COVERFLOW', smart: 'SMART PLAYLIST' };
  const detailLabel = { album: '专辑', artist: '歌手', folder: '文件夹' }[state.view.type];
  const pl = ['playlist', 'smart'].includes(state.view.type) ? state.playlists.find(p => p.id === state.view.id) : null;
  const name = pl ? pl.name : detailLabel ? state.view.id : (titleMap[state.view.type] || '音乐库');
  const eyebrow = pl ? (pl.smart ? 'SMART PLAYLIST' : 'PLAYLIST') : detailLabel ? `BROWSE · ${detailLabel}` : (eyebrowMap[state.view.type] || 'LOCAL LIBRARY');
  const cover = pl
    ? playlistArtHTML(pl, 'hero-mosaic')
    : t && t.cover
    ? `<img decoding="async" src="${coverURL(t)}" alt="">`
    : icon('music');
  const back = detailLabel ? `<button class="pill-btn" data-hero="browse">${icon('grid')}返回浏览</button>` : '';
  const missing = pl && Array.isArray(pl.entries) ? pl.entries.filter(e => !e.id).length : 0;
  const relink = missing ? `<button class="pill-btn" data-hero="relink">${icon('import')}重定位缺失 ${missing}</button>` : '';
  const bgTrack = pl ? playlistTracks(pl).find(x => x.cover) : t;
  const ambient = bgTrack && bgTrack.cover
    ? `<div class="hero-ambient" style="background-image:url('${esc(coverURL(bgTrack))}')"></div>`
    : '';
  const selectBtn = `<button class="pill-btn ${state.selectMode ? 'primary' : ''}" data-hero="select">${icon('check')}${state.selectMode ? '退出多选' : '多选'}</button>`;
  const actions = state.view.type === 'queue'
    ? `${selectBtn}<button class="pill-btn" data-hero="exportm3u">${icon('export')}导出 M3U</button>
       <button class="pill-btn" data-hero="clearqueue">${icon('trash')}清空队列</button>
       <button class="pill-btn primary" data-hero="playall">${icon('play')}从头播放</button>`
    : pl
    ? `${selectBtn}<button class="pill-btn" data-hero="rename">${icon('edit')}重命名</button>
       <button class="pill-btn" data-hero="removepl">${icon('trash')}删除歌单</button>
       ${relink}
       <button class="pill-btn" data-hero="exportm3u">${icon('export')}导出 M3U</button>
       <button class="pill-btn primary" data-hero="playall">${icon('play')}播放全部</button>`
    : `${selectBtn}${back}<button class="pill-btn primary" data-hero="playall">${icon('play')}播放全部</button>
       <button class="pill-btn" data-hero="shuffle">${icon('music')}随机一首</button>
       <button class="pill-btn" data-hero="exportm3u">${icon('export')}导出 M3U</button>`;
  return `
    ${ambient}
    <div class="hero-veil"></div>
    <div class="hero-cover">${cover}</div>
    <div class="hero-text">
      <span class="hero-eyebrow">${eyebrow}</span>
      <h2>${esc(name)}</h2>
      <div class="hero-stats">
        <span><b>${list.length}</b> 首</span>
        <span><b>${fmtTime(total)}</b> 总时长</span>
        <span>${list.length && list.every(x => x.remote) ? '在线音源' : list.some(x => x.remote) ? '本地 + 在线' : '本地音源'}</span>
      </div>
    </div>
    <div class="hero-actions">${actions}</div>`;
}

function rowHTML(t, i, top = null) {
  const cover = t.cover ? coverTag(t, 'alt="" loading="lazy"') : icon('music');
  const inPlaylist = state.view.type === 'playlist';
  const inSmart = state.view.type === 'smart';
  const inQueue = state.view.type === 'queue';
  const canDrag = inQueue && !state.search;
  const pp = t.duration > 0 && t.pos > 3 ? Math.min(100, (t.pos / t.duration) * 100) : 0;
  const variants = trackVariants(t);
  const bestVariant = variants.slice().sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality))[0];
  const qualityBadge = bestVariant ? `<span class="q-badge ${qualityRank(bestVariant.quality) >= 4 ? 'lossless' : ''}">${qualityLabel(bestVariant.quality)}</span>` : '';
  const selecting = !!state.selectMode;
  const picked = selecting && state.selectedIds.has(t.id);
  return `
  <div class="row ${t.id === state.currentId ? 'playing' : ''}${top === null ? '' : ' vrow'}${canDrag ? ' queue-drag' : ''}${selecting ? ' selectable' : ''}${picked ? ' selected' : ''}" data-id="${t.id}" data-i="${i}" draggable="${canDrag}" aria-selected="${picked ? 'true' : 'false'}" title="${canDrag ? '拖动调整队列顺序' : selecting ? '点按选择' : ''}"${top === null ? '' : ` style="top:${top}px"`}>
    <div class="row-num">${i + 1}</div>
    <div class="row-cover">${cover}
      <span class="row-check">${icon('check')}</span>
      <span class="row-prog"><i style="width:${pp.toFixed(1)}%"></i></span>
      <div class="eq"><div class="eq-bars"><i></i><i></i><i></i><i></i></div></div>
    </div>
    <div class="row-main">
      <span class="row-title">${esc(t.title)}</span>
      <span class="row-sub">${esc(t.artist || '未知歌手')}${t.year ? ' · ' + t.year : ''}${qualityBadge ? ' ' + qualityBadge : ''}</span>
    </div>
    <div class="row-album">${esc(t.album || '—')}</div>
    <div class="row-dur">${fmtTime(t.duration)}</div>
    <div class="row-tools">
      ${t.remote ? '' : `<button class="icon-btn fav-btn ${t.fav ? 'faved' : ''}" data-act="fav" title="喜欢">${icon('heart')}</button>`}
      ${inQueue ? '' : `<button class="icon-btn" data-act="next" title="下一首播放">${icon('queue')}</button>`}
      ${t.remote ? `<button class="icon-btn" data-act="odownload" title="下载到本地曲库">${icon('import')}</button>` : `<button class="icon-btn" data-act="add" title="加入歌单">${icon('plus')}</button>`}
      <button class="icon-btn" data-act="del" title="${inQueue ? '从队列移除' : inPlaylist ? '从歌单移除' : inSmart ? '从智能歌单排除' : t.remote ? '从歌单移除' : '从音乐库移除'}">${icon('trash')}</button>
    </div>
  </div>`;
}

function emptyLibraryHTML() {
  return `
  <div class="empty">
    <div class="empty-orb">${icon('music')}</div>
    <h3>把音乐放进来</h3>
    <p>拖入音频文件或整个文件夹，自动读取 ID3 标签、内嵌封面与同名 <kbd>.lrc</kbd> / <kbd>.krc</kbd> / <kbd>.qrc</kbd> 歌词。全部保存在本机，不上传、不联网。</p>
    <div class="empty-actions">
      <button class="pill-btn primary" data-empty="import">${icon('import')}导入音乐</button>
      <button class="pill-btn" data-empty="folder">${icon('import')}选择文件夹</button>
      ${hotPlaylist() ? `<button class="pill-btn" data-empty="hot">${icon('play')}打开华语热歌榜（Top ${HOT_CHART.tracks.length}）</button>` : ''}
    </div>
  </div>`;
}

function emptyFilteredHTML() {
  if (state.view.type === 'playlist') {
    return `<div class="empty"><div class="empty-orb">${icon('music')}</div><h3>歌单还是空的</h3><p>在音乐库里点曲目右侧的 + 就能加进来。</p></div>`;
  }
  if (state.view.type === 'smart') {
    return `<div class="empty"><div class="empty-orb">${icon('eq')}</div><h3>这个智能歌单暂时没有匹配</h3><p>曲库变化后会自动更新；也可以新建一个关键词更宽的歌单。</p></div>`;
  }
  if (state.view.type === 'queue') {
    return `<div class="empty"><div class="empty-orb">${icon('queue')}</div><h3>播放队列是空的</h3><p>去音乐库点「播放全部」，或在曲目右侧点队列图标设为下一首。</p></div>`;
  }
  if (state.view.type === 'album') {
    return `<div class="empty"><div class="empty-orb">${icon('music')}</div><h3>这张专辑还没有歌</h3><p>曲目可能已经被移除，返回浏览看看其他专辑。</p></div>`;
  }
  if (state.view.type === 'artist') {
    return `<div class="empty"><div class="empty-orb">${icon('music')}</div><h3>这位歌手还没有歌</h3><p>曲目可能已经被移除，返回浏览看看其他歌手。</p></div>`;
  }
  if (state.view.type === 'folder') {
    return `<div class="empty"><div class="empty-orb">${icon('music')}</div><h3>这个文件夹还没有歌</h3><p>文件可能已经被移动，返回浏览看看其他文件夹。</p></div>`;
  }
  return `<div class="empty"><div class="empty-orb">${icon('search')}</div><h3>这里还没有歌</h3><p>换个关键词，或先导入一些音频文件。</p></div>`;
}

function browseHTML() {
  const mode = state.browseMode || 'album';
  const labels = { album: '专辑', artist: '歌手', folder: '文件夹' };
  const counts = {
    album: new Set(state.tracks.map(trackAlbum)).size,
    artist: new Set(state.tracks.map(trackArtist)).size,
    folder: new Set(state.tracks.map(trackFolder)).size
  };
  const tabs = ['album', 'artist', 'folder'].map(k =>
    `<button data-browse-mode="${k}" class="${k === mode ? 'active' : ''}">${labels[k]} <em>${counts[k]}</em></button>`
  ).join('');
  const groups = browseGroups(mode);
  const cards = groups.map(g => {
    const first = g.tracks[0];
    const sub = mode === 'album'
      ? `${esc(trackArtist(first))} · ${g.tracks.length} 首`
      : mode === 'artist'
      ? `${new Set(g.tracks.map(trackAlbum)).size} 张专辑 · ${g.tracks.length} 首`
      : `${g.tracks.length} 首 · ${fmtTime(g.duration)}`;
    return `<div class="browse-card" data-browse="${mode}" data-key="${esc(g.key)}" role="button" tabindex="0">
      <div class="browse-cover">${g.cover ? coverTag(g.cover, 'alt="" loading="lazy"') : icon('music')}<span>${g.tracks.length} 首</span></div>
      <div class="browse-meta"><strong>${esc(g.key)}</strong><span>${sub}</span></div>
    </div>`;
  }).join('');
  return `
    <section class="browse-head">
      <div class="browse-title">
        <span class="hero-eyebrow">BROWSE</span>
        <h2>专辑 · 歌手 · 文件夹</h2>
        <p>按标签或文件目录重新组织曲库，点一张卡片进入详情；这里不影响原文件位置。</p>
      </div>
      <div class="browse-actions">
        <button class="wall-open-btn" data-wall-open title="用封面墙浏览专辑">${icon('grid')}<span>专辑墙</span></button>
        <button class="wall-open-btn cf-open-btn" data-coverflow title="3D 封面流浏览专辑">${icon('disc')}<span>3D 封面流</span></button>
        <div class="browse-tabs">${tabs}</div>
      </div>
    </section>
    ${cards ? `<div class="browse-grid">${cards}</div>` : `<div class="empty" style="padding:34px 0"><div class="empty-orb">${icon('search')}</div><h3>没有匹配的${labels[mode]}</h3><p>换个关键词，或先导入音乐。</p></div>`}`;
}

/* Folia 式封面墙：大小不一的专辑磁贴，正在播放单独占一张 */
const WALL_SORTS = [
  { id: 'name', label: '专辑名' },
  { id: 'recent', label: '最近添加' },
  { id: 'artist', label: '按歌手' },
  { id: 'plays', label: '播放最多' },
  { id: 'count', label: '歌曲数量' },
];

function sortWallGroups(list) {
  const byName = (a, b) => String(a.key).localeCompare(String(b.key), 'zh');
  return list.slice().sort((a, b) => {
    if (state.wallSort === 'recent') return (b.addedAt || 0) - (a.addedAt || 0) || byName(a, b);
    if (state.wallSort === 'artist') {
      const aa = trackArtist(a.tracks[0] || {}), ba = trackArtist(b.tracks[0] || {});
      return String(aa).localeCompare(String(ba), 'zh') || byName(a, b);
    }
    if (state.wallSort === 'plays') return (b.plays || 0) - (a.plays || 0) || byName(a, b);
    if (state.wallSort === 'count') return b.tracks.length - a.tracks.length || byName(a, b);
    return byName(a, b);
  });
}

function wallHTML() {
  const groups = sortWallGroups(browseGroups('album'));
  const now = currentTrack();
  const ratios = ['4 / 3', '1 / 1', '3 / 4', '16 / 10', '5 / 4'];
  const nowCard = now ? `
    <div class="wall-tile wall-now" data-wall-now role="button" tabindex="0">
      <div class="wall-now-art">
        ${now.cover ? coverTag(now, 'alt="" loading="lazy"') : `<span class="wall-now-fallback">${icon('music')}</span>`}
        <span class="wall-now-glow"></span>
      </div>
      <div class="wall-now-copy">
        <span class="wall-now-eyebrow">NOW PLAYING</span>
        <strong>${esc(now.title || '未命名')}</strong>
        <span>${esc(trackArtist(now))}${now.album ? ` · ${esc(now.album)}` : ''}</span>
        <span class="wall-now-hint">点击进入沉浸歌词</span>
      </div>
      <div class="wall-now-bars" aria-hidden="true">${Array.from({ length: 18 }, (_, i) => `<i style="--i:${i}"></i>`).join('')}</div>
    </div>` : '';
  const tiles = groups.map((g, i) => {
    const ratio = ratios[hash32(g.key + i) % ratios.length];
    const first = g.tracks[0];
    return `
      <div class="wall-tile" data-browse="album" data-key="${esc(g.key)}" role="button" tabindex="0" style="--ar:${ratio}">
        <div class="wall-art">
          ${g.cover ? coverTag(g.cover, 'alt="" loading="lazy"') : `<span class="wall-art-fallback">${icon('music')}</span>`}
          <span class="wall-count">${g.tracks.length} 首</span>
          <span class="wall-play">${icon('play')}</span>
        </div>
        <div class="wall-copy"><strong>${esc(g.key)}</strong><span>${esc(trackArtist(first))} · ${fmtTime(g.duration)}</span></div>
      </div>`;
  }).join('');
  const sortOptions = WALL_SORTS.map(o =>
    `<option value="${o.id}"${state.wallSort === o.id ? ' selected' : ''}>${o.label}</option>`
  ).join('');
  return `
    <section class="wall-head">
      <div class="wall-title">
        <span class="hero-eyebrow">ALBUM WALL</span>
        <h2>专辑墙</h2>
        <p>把封面拼成一面墙，点任意一张进入专辑；正在播放的封面会单独占一格。共 ${groups.length} 张专辑。</p>
      </div>
      <div class="wall-head-actions">
        <label class="sort-wrap wall-sort-wrap">
          <select data-wall-sort aria-label="专辑墙排序">${sortOptions}</select>
        </label>
        <button class="wall-back-btn" data-wall-back>${icon('queue')}<span>列表视图</span></button>
      </div>
    </section>
    ${groups.length ? `<div class="wall-grid">${nowCard}${tiles}</div>` : `<div class="empty" style="padding:34px 0"><div class="empty-orb">${icon('grid')}</div><h3>还没有专辑</h3><p>先导入一些音乐，封面墙会自动按专辑标签排好。</p><div class="empty-actions"><button class="pill-btn" data-empty="import">${icon('import')}导入音乐</button></div></div>`}`;
}

/* 3D 封面流：只渲染当前附近的 7 张卡片，避免一次性把全库封面都塞进 DOM */
let cfGroups = [];
let cfIndex = 0;
let cfWheelAt = 0;

function coverflowCardsHTML() {
  const total = cfGroups.length;
  if (!total) return '';
  const span = 7;
  const start = Math.max(0, Math.min(cfIndex - 3, total - span));
  const end = Math.min(total, start + span);
  return cfGroups.slice(start, end).map((g, k) => {
    const i = start + k;
    const off = i - cfIndex;
    const abs = Math.abs(off);
    const scale = off === 0 ? 1 : abs === 1 ? .86 : abs === 2 ? .72 : .6;
    const dim = off === 0 ? 0 : abs === 1 ? .3 : abs === 2 ? .58 : .78;
    const first = g.tracks[0] || {};
    return `<div class="cf-card ${off === 0 ? 'is-active' : ''}" data-browse="album" data-key="${esc(g.key)}" role="button" tabindex="0"
      style="--off:${off};--scale:${scale};--z:${30 - abs};--dim:${dim}">
      <div class="cf-art">
        ${g.cover ? `<img decoding="async" src="${coverURL(g.cover)}" alt="" draggable="false">` : `<span class="cf-fallback">${icon('music')}</span>`}
        <span class="cf-vignette"></span>
        <span class="cf-count">${g.tracks.length} 首</span>
        ${off === 0 ? `<span class="cf-play">${icon('play')}</span>` : ''}
      </div>
      <div class="cf-copy"><strong>${esc(g.key)}</strong><span>${esc(trackArtist(first))}</span></div>
    </div>`;
  }).join('');
}

function coverflowHTML() {
  cfGroups = sortWallGroups(browseGroups('album'));
  if (cfIndex >= cfGroups.length) cfIndex = Math.max(0, cfGroups.length - 1);
  const total = cfGroups.length;
  const sortOptions = WALL_SORTS.map(o =>
    `<option value="${o.id}"${state.wallSort === o.id ? ' selected' : ''}>${o.label}</option>`
  ).join('');
  return `
    <section class="cf-head">
      <div class="cf-title">
        <span class="hero-eyebrow">COVERFLOW</span>
        <h2>3D 封面流</h2>
        <p>用滚轮、方向键或两侧按钮翻专辑；只加载附近的封面，浏览大曲库也不吃内存。共 ${total} 张专辑。</p>
      </div>
      <div class="cf-tools">
        <label class="sort-wrap cf-sort-wrap"><select data-wall-sort aria-label="封面流排序">${sortOptions}</select></label>
        <div class="cf-nav">
          <button class="cf-nav-btn" data-cf-prev ${cfIndex <= 0 ? 'disabled' : ''} aria-label="上一张">${icon('prev')}</button>
          <span data-cf-count>${total ? cfIndex + 1 : 0} / ${total}</span>
          <button class="cf-nav-btn" data-cf-next ${cfIndex >= total - 1 ? 'disabled' : ''} aria-label="下一张">${icon('next')}</button>
        </div>
        <button class="wall-back-btn" data-wall-back>${icon('queue')}<span>列表视图</span></button>
      </div>
    </section>
    ${total ? `<div class="cf-stage" id="cfStage"><div class="cf-ambient"></div><div class="cf-track">${coverflowCardsHTML()}</div></div>
      <div class="cf-hint">滚轮 / 方向键切换 · 点击封面进入专辑</div>`
      : `<div class="empty" style="padding:34px 0"><div class="empty-orb">${icon('disc')}</div><h3>还没有专辑</h3><p>先导入一些音乐，封面流会自动按专辑标签排好。</p><div class="empty-actions"><button class="pill-btn" data-empty="import">${icon('import')}导入音乐</button></div></div>`}`;
}

function refreshCoverflow() {
  const stage = $('cfStage');
  if (!stage) return;
  const track = stage.querySelector('.cf-track');
  if (track) track.innerHTML = coverflowCardsHTML();
  const total = cfGroups.length;
  const count = document.querySelector('[data-cf-count]');
  if (count) count.textContent = total ? `${cfIndex + 1} / ${total}` : '0 / 0';
  const prev = document.querySelector('[data-cf-prev]');
  const next = document.querySelector('[data-cf-next]');
  if (prev) prev.disabled = cfIndex <= 0;
  if (next) next.disabled = cfIndex >= total - 1;
}

function moveCoverflow(delta) {
  if (state.view.type !== 'coverflow') return;
  const total = cfGroups.length;
  if (!total) return;
  const next = clamp(cfIndex + delta, 0, total - 1);
  if (next === cfIndex) return;
  cfIndex = next;
  refreshCoverflow();
}

function bindCoverflowStage() {
  const stage = $('cfStage');
  if (!stage || stage.dataset.bound) return;
  stage.dataset.bound = '1';
  stage.addEventListener('wheel', e => {
    if (Math.abs(e.deltaY) < 2 && Math.abs(e.deltaX) < 2) return;
    e.preventDefault();
    const now = Date.now();
    if (now - cfWheelAt < 180) return;
    cfWheelAt = now;
    moveCoverflow((e.deltaY || e.deltaX) > 0 ? 1 : -1);
  }, { passive: false });
}

function playlistsGridHTML() {
  const cards = state.playlists.map(p => {
    return `<div class="row" data-pl-open="${p.id}" style="grid-template-columns:46px 1fr 84px">
      <div class="row-cover">${playlistArtHTML(p, 'grid-art')}</div>
      <div class="row-main"><span class="row-title">${esc(p.name)}</span><span class="row-sub">${playlistTracks(p).length} 首${p.smart ? ' · 智能歌单' : ''}</span></div>
      <div class="row-dur">${icon('play')}</div>
    </div>`;
  }).join('');
  return `${cards}<div class="empty" style="padding:28px 0">
    <div class="empty-actions"><button class="pill-btn" data-empty="newpl">${icon('plus')}新建歌单</button></div>
  </div>`;
}

/* ---------------- 首页：继续收听 / 每日推荐 / 常听歌手 ---------------- */
function hash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a += 0x6D2B79F5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function daySeed() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function dayLabel() {
  const d = new Date();
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function dailyMix(limit = 8) {
  const pool = state.tracks.filter(t => !t.hidden);
  if (!pool.length) return [];
  const rnd = seededRandom(hash32(`liuli-daily-${daySeed()}-${homeMixShift}`));
  const now = Date.now();
  const ranked = pool.map(t => {
    const daysAgo = t.lastPlayed ? (now - t.lastPlayed) / 86400000 : 99;
    const recent = Math.max(0, 4 - daysAgo / 3);
    const plays = Math.min(4, (Number(t.plays) || 0) * 0.75);
    const fav = t.fav ? 3.2 : 0;
    const hasPos = t.pos > 3 ? 1.2 : 0;
    return { t, score: fav + plays + recent + hasPos + rnd() * 4.5 };
  }).sort((a, b) => b.score - a.score);

  // 同一位歌手最多两首，避免整页推荐都被一个人占满；若曲库本身只有一两位歌手，再补齐剩余。
  const byArtist = new Map();
  const picks = [];
  const pickedIds = new Set();
  for (const item of ranked) {
    const artist = trackArtist(item.t);
    const count = byArtist.get(artist) || 0;
    if (count >= 2) continue;
    byArtist.set(artist, count + 1);
    pickedIds.add(item.t.id);
    picks.push(item.t);
    if (picks.length >= limit) break;
  }
  if (picks.length < limit) {
    for (const item of ranked) {
      if (pickedIds.has(item.t.id)) continue;
      picks.push(item.t);
      if (picks.length >= limit) break;
    }
  }
  return picks;
}

function homeContinue(limit = 4) {
  const unfinished = state.tracks
    .filter(t => t.lastPlayed > 0 && t.pos > 5 && (!t.duration || t.pos < t.duration - 5))
    .sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0))
    .slice(0, limit);
  if (unfinished.length) return unfinished;
  return state.tracks
    .filter(t => t.lastPlayed > 0)
    .sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0))
    .slice(0, limit);
}

function homeNewTracks(limit = 6) {
  return state.tracks.slice()
    .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
    .slice(0, limit);
}

function homeArtists(limit = 5) {
  const map = new Map();
  for (const t of state.tracks) {
    const key = trackArtist(t);
    if (key === '未知歌手') continue;
    let g = map.get(key);
    if (!g) {
      g = { key, tracks: [], plays: 0, cover: null };
      map.set(key, g);
    }
    g.tracks.push(t);
    g.plays += Number(t.plays) || 0;
    if (!g.cover && t.cover) g.cover = t;
  }
  return [...map.values()]
    .sort((a, b) => (b.plays - a.plays) || (b.tracks.length - a.tracks.length) || a.key.localeCompare(b.key, 'zh'))
    .slice(0, limit);
}

function greetingText() {
  const h = new Date().getHours();
  if (h < 5) return '夜深了';
  if (h < 9) return '早上好';
  if (h < 12) return '上午好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

function homeCover(t, cls = '') {
  return t && t.cover
    ? coverTag(t, `class="${cls}" alt="" loading="lazy"`)
    : `<span class="home-cover-empty ${cls}">${icon('music')}</span>`;
}

function homeTrackCard(t, kind, index) {
  const progress = kind === 'continue' && t.duration > 0
    ? Math.min(100, (Number(t.pos) || 0) / t.duration * 100)
    : 0;
  return `<button class="home-track-card${t.id === state.currentId ? ' current' : ''}" data-home="song" data-home-kind="${kind}" data-home-id="${esc(t.id)}" data-home-index="${index}" style="--i:${index}">
    <span class="home-track-art">${homeCover(t)}
      <span class="home-play">${icon('play')}</span>
      <span class="home-current"><i></i><i></i><i></i><b>当前</b></span>
      ${progress > 0 ? `<span class="home-card-progress"><i style="width:${progress.toFixed(1)}%"></i></span>` : ''}
    </span>
    <span class="home-track-meta"><strong>${esc(t.title)}</strong><em>${esc(t.artist || '未知歌手')}</em></span>
  </button>`;
}

function homeArtistCard(g) {
  return `<button class="home-artist-card" data-home="artist" data-home-key="${esc(g.key)}">
    <span class="home-artist-art">${g.cover ? homeCover(g.cover) : `<span class="home-cover-empty">${icon('music')}</span>`}</span>
    <span class="home-artist-name">${esc(g.key)}</span>
    <span class="home-artist-sub">${g.tracks.length} 首 · ${g.plays} 次播放</span>
  </button>`;
}

function homeSection(title, eyebrow, more, body) {
  return `<section class="home-section">
    <div class="home-section-head">
      <div><span class="hero-eyebrow">${eyebrow}</span><h3>${title}</h3></div>
      ${more || ''}
    </div>
    ${body}
  </section>`;
}

function hotHomeHTML(pl) {
  const list = playlistTracks(pl);
  const firstCover = list.find(t => t.cover) || list[0];
  const mosaic = list.slice(0, 4).map(t => `<span class="home-mosaic-cell">${homeCover(t)}</span>`).join('');
  return `<div class="home">
    <section class="home-hero">
      <div class="home-hero-bg" style="background-image:url('${esc(firstCover ? coverURL(firstCover) : '')}')"></div>
      <div class="home-hero-glow"></div>
      <div class="home-hero-copy">
        <span class="hero-eyebrow">LIULI CHART · ${HOT_CHART.updatedAt}</span>
        <h2>华语热歌榜，<br><em>今天最火的 ${HOT_CHART.tracks.length} 首。</em></h2>
        <p>榜单来自网易云音乐「热歌榜」。琉璃只保存榜单元数据，不随包分发版权录音；国内平台音源会自动安装，播放时自动换到可用平台。</p>
        <div class="home-hero-actions">
          <button class="pill-btn primary" data-home="hot">${icon('play')}播放热歌榜</button>
          <button class="pill-btn" data-home="hotopen">${icon('disc')}打开歌单</button>
        </div>
        <div class="home-hero-stats">
          <span><b>${list.length}</b> 首热歌</span>
          <span><b>${HOT_CHART.source}</b></span>
          <span>在线音源</span>
        </div>
      </div>
      <div class="home-hero-art">
        <div class="home-mosaic">${mosaic || `<span class="home-cover-empty">${icon('music')}</span>`}</div>
        <span class="home-hero-caption">HOT TOP 10</span>
      </div>
    </section>

    ${homeSection(HOT_CHART.name, 'NETEASE HOT CHART',
      `<button class="mini-link" data-home="hotopen">${icon('disc')}查看歌单</button>`,
      `<div class="home-track-grid">${list.map((t, i) => homeTrackCard(t, 'hot', i)).join('')}</div>`)}
  </div>`;
}

function homeHTML() {
  if (!state.tracks.length) {
    const hot = hotPlaylist();
    return hot ? hotHomeHTML(hot) : `<div class="home-empty">${emptyLibraryHTML()}</div>`;
  }
  const mix = dailyMix(8);
  const cont = homeContinue(4);
  const fresh = homeNewTracks(6);
  const artists = homeArtists(5);
  const firstCover = mix.find(t => t.cover) || state.tracks.find(t => t.cover) || state.tracks[0];
  const mixArt = mix.slice(0, 4).map(t => `<span class="home-mosaic-cell">${homeCover(t)}</span>`).join('');
  const totalMinutes = Math.round(state.tracks.reduce((s, t) => s + (Number(t.duration) || 0), 0) / 60);

  return `<div class="home">
    <section class="home-hero">
      <div class="home-hero-bg" style="background-image:url('${esc(firstCover ? coverURL(firstCover) : '')}')"></div>
      <div class="home-hero-glow"></div>
      <div class="home-hero-copy">
        <span class="hero-eyebrow">LIULI DAILY · ${dayLabel()}</span>
        <h2>${greetingText()}，<br><em>今天听点不一样的。</em></h2>
        <p>从你的收藏、常听和最近播放里，挑了 ${mix.length} 首做成今日推荐。每天换一次，不合口味可以立刻换一批。</p>
        <div class="home-hero-actions">
          <button class="pill-btn primary" data-home="playmix">${icon('play')}播放今日推荐</button>
          <button class="pill-btn" data-home="reshuffle">${icon('refresh')}换一批</button>
          <button class="pill-btn" data-home="library">${icon('disc')}打开曲库</button>
        </div>
        <div class="home-hero-stats">
          <span><b>${state.tracks.length}</b> 首曲目</span>
          <span><b>${totalMinutes}</b> 分钟</span>
          <span><b>${state.tracks.filter(t => t.fav).length}</b> 首收藏</span>
        </div>
      </div>
      <div class="home-hero-art">
        <div class="home-mosaic">${mixArt || `<span class="home-cover-empty">${icon('music')}</span>`}</div>
        <span class="home-hero-caption">TODAY'S MIX</span>
      </div>
    </section>

    ${cont.length ? homeSection('继续收听', 'CONTINUE LISTENING',
      `<button class="mini-link" data-home="playcontinue">${icon('play')}播放全部</button>`,
      `<div class="home-track-grid">${cont.map((t, i) => homeTrackCard(t, 'continue', i)).join('')}</div>`) : ''}

    ${homeSection('今日推荐', 'MADE FOR YOU',
      `<button class="mini-link" data-home="reshuffle">${icon('refresh')}换一批</button>`,
      `<div class="home-track-grid">${mix.map((t, i) => homeTrackCard(t, 'mix', i)).join('')}</div>`)}

    ${fresh.length ? homeSection('最近添加', 'NEW IN LIBRARY',
      `<button class="mini-link" data-home="library">${icon('disc')}查看全部</button>`,
      `<div class="home-track-grid">${fresh.map((t, i) => homeTrackCard(t, 'new', i)).join('')}</div>`) : ''}

    ${artists.length ? homeSection('常听歌手', 'YOUR ARTISTS',
      `<button class="mini-link" data-home="browse">${icon('grid')}查看全部</button>`,
      `<div class="home-artist-grid">${artists.map(homeArtistCard).join('')}</div>`) : ''}
  </div>`;
}

function playHomeMix(index = 0) {
  const mix = dailyMix(8);
  if (!mix.length) { toast('曲库里还没有可推荐的歌', true); return; }
  const at = clamp(index, 0, mix.length - 1);
  playQueue(mix.map(t => t.id), at);
  toast(`今日推荐：${mix[at].title}`);
}

function playHomeContinue(index = 0) {
  const list = homeContinue(4);
  if (!list.length) { toast('还没有继续收听的曲目', true); return; }
  const at = clamp(index, 0, list.length - 1);
  playQueue(list.map(t => t.id), at);
}

function handleHomeAction(btn) {
  const kind = btn.dataset.home;
  if (kind === 'playmix') { playHomeMix(0); return; }
  if (kind === 'reshuffle') { homeMixShift++; renderMain(); toast('已经换了一批今日推荐'); return; }
  if (kind === 'library') { setView('library'); return; }
  if (kind === 'browse') { setView('browse'); return; }
  if (kind === 'playcontinue') { playHomeContinue(0); return; }
  if (kind === 'hot') { playHotChart(0); return; }
  if (kind === 'hotopen') { openHotPlaylist(); return; }
  if (kind === 'artist') { setView('artist', btn.dataset.homeKey); return; }
  if (kind === 'song') {
    const id = btn.dataset.homeId;
    const index = Number(btn.dataset.homeIndex) || 0;
    if (btn.dataset.homeKind === 'mix') { playHomeMix(index); return; }
    if (btn.dataset.homeKind === 'continue') { playHomeContinue(index); return; }
    if (btn.dataset.homeKind === 'hot') { playHotChart(index); return; }
    if (btn.dataset.homeKind === 'new') {
      const list = homeNewTracks(6);
      const at = list.findIndex(t => t.id === id);
      if (at >= 0) playQueue(list.map(t => t.id), at);
      else { const t = trackById(id); if (t) playQueue([t.id], 0); }
    }
  }
}

function rowStep() {
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--row-h'));
  return (v || 62) + 6;
}

function updateVlist(force = false) {
  if (!vlist) return;
  const main = $('main');
  const boxTop = vlist.box.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
  const viewTop = main.scrollTop - boxTop;
  const start = clamp(Math.floor(viewTop / vlist.step) - 10, 0, vlist.list.length - 1);
  const end = clamp(Math.ceil((viewTop + main.clientHeight) / vlist.step) + 10, start + 1, vlist.list.length);
  if (!force && start === vlist.start && end === vlist.end) return;
  vlist.start = start;
  vlist.end = end;
  vlist.rows.innerHTML = vlist.list
    .slice(start, end)
    .map((t, k) => rowHTML(t, start + k, (start + k) * vlist.step))
    .join('');
  hydrateLazyCovers(vlist.rows);
}

function renderMainView() {
  pruneOnlineMap();
  if (coverURLs.size > coverLimit) scheduleCoverTrim();
  const hero = $('hero');
  const listBox = $('trackList');
  const sortWrap = $('sort') && $('sort').closest('.sort-wrap');
  if (sortWrap) sortWrap.style.display = state.view.type === 'home' ? 'none' : '';
  if (state.view.type === 'home') {
    hero.style.display = 'none';
    hero.innerHTML = '';
    listBox.innerHTML = homeHTML();
    vlist = null;
    return;
  }
  if (state.view.type === 'online') {
    hero.style.display = 'none';
    hero.innerHTML = '';
    listBox.innerHTML = onlineHTML();
    vlist = null;
    return;
  }
  if (state.view.type === 'playlists') {
    hero.style.display = 'none';
    hero.innerHTML = '';
    listBox.innerHTML = playlistsGridHTML();
    vlist = null;
    return;
  }
  if (state.view.type === 'browse') {
    hero.style.display = 'none';
    hero.innerHTML = '';
    listBox.innerHTML = state.tracks.length ? browseHTML() : emptyLibraryHTML();
    vlist = null;
    return;
  }
  if (state.view.type === 'wall') {
    hero.style.display = 'none';
    hero.innerHTML = '';
    listBox.innerHTML = state.tracks.length ? wallHTML() : emptyLibraryHTML();
    vlist = null;
    return;
  }
  if (state.view.type === 'coverflow') {
    hero.style.display = 'none';
    hero.innerHTML = '';
    listBox.innerHTML = state.tracks.length ? coverflowHTML() : emptyLibraryHTML();
    vlist = null;
    bindCoverflowStage();
    return;
  }
  hero.style.display = '';
  if (!state.tracks.length && !visibleTracks().length) {
    hero.innerHTML = '';
    hero.style.display = 'none';
    listBox.innerHTML = emptyLibraryHTML();
    return;
  }
  const list = visibleTracks();
  hero.innerHTML = heroHTML(list);
  if (!list.length) {
    listBox.innerHTML = emptyFilteredHTML();
    vlist = null;
    return;
  }
  const header = `${mobileSelectToolsHTML()}<div class="list-head"><span></span><span></span><span>标题</span><span class="h-album">专辑</span><span>时长</span><span style="text-align:right">操作</span></div>`;
  if (list.length <= VLIST_LIMIT) {
    vlist = null;
    listBox.innerHTML = header + list.map(rowHTML).join('');
    return;
  }
  vlist = null;
  const step = rowStep();
  listBox.innerHTML = `${header}<div class="vlist" id="vlist" style="height:${list.length * step - 6}px"><div id="vrows"></div></div>`;
  vlist = { list, step, start: -1, end: -1, box: $('vlist'), rows: $('vrows') };
  updateVlist(true);
}


let coverHydrateQueued = false;
function scheduleCoverHydration() {
  if (coverHydrateQueued) return;
  coverHydrateQueued = true;
  const run = () => {
    coverHydrateQueued = false;
    hydrateLazyCovers($('trackList'));
    hydrateLazyCovers($('hero'));
  };
  // 先把文字和骨架排出来，封面解码放到空档，首屏不等图片。
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 400 });
  else requestAnimationFrame(run);
}

function renderMain() {
  renderMainView();
  scheduleCoverHydration();
}

function setPlayIcons() {
  const name = state.playing ? 'pause' : 'play';
  document.body.classList.toggle('is-playing', !!state.playing);
  ['nbPlay', 'ovPlay', 'mpPlay', 'mPlay'].forEach(id => {
    const b = $(id); if (!b) return;
    const u = b.querySelector('use'); if (u) u.setAttribute('href', `#i-${name}`);
  });
}

function modeLabel() {
  return state.mode === 'one' ? '单曲' : state.mode === 'shuffle' ? '随机' : '循环';
}

const MF_QUALITY_ORDER = ['auto', 'lossless', 'high', 'medium', 'low'];
const MF_QUALITY_TEXT = { auto: '自动', lossless: '无损', high: '高', medium: '中', low: '低' };
function mfQualityText(q) {
  return `音质·${MF_QUALITY_TEXT[q] || '自动'}`;
}

async function cycleTrackQuality() {
  const t = currentTrack();
  if (!t?.mfItem) { toast('当前曲目没有可选音质的在线音源', true); return; }
  const before = t.mfQuality || 'auto';
  const next = MF_QUALITY_ORDER[(MF_QUALITY_ORDER.indexOf(before) + 1) % MF_QUALITY_ORDER.length];
  t.mfQuality = next;
  const src = sourceForTrack(t);
  const wasPlaying = state.playing;
  const pos = Number(player().currentTime) || 0;
  try {
    if (src && typeof src.resolve === 'function') {
      const r = await withTimeout(Promise.resolve().then(() => src.resolve(t)), MF_RESOLVE_TIMEOUT, '切换音质超时');
      if (!r?.url) throw new Error('音源没有返回这个音质的播放地址');
      t.url = r.url;
      t.quality = r.quality || '';
      t.format = r.format || t.format || '';
      if (r.lrc) t.lrc = r.lrc;
      if (r.transLrc) t.transLrc = r.transLrc;
      if (r.romaLrc) t.romaLrc = r.romaLrc;
      t.needsResolve = false;
      await loadTrack(t, wasPlaying, true);
    } else {
      t.needsResolve = true;
      delete t.url;
      await loadTrack(t, wasPlaying, true);
    }
    if (pos > 0.5) {
      const seek = () => { try { player().currentTime = pos; } catch (e) { /* ignore */ } };
      if (player().readyState >= 1) seek();
      else player().addEventListener('loadedmetadata', seek, { once: true });
    }
    renderNow();
    toast(`这首切到${MF_QUALITY_TEXT[next] === '自动' ? '跟随设置' : '「' + MF_QUALITY_TEXT[next] + '」'}音质`);
  } catch (e) {
    t.mfQuality = before;
    renderNow();
    toast('切换音质失败：' + (e.message || '音源不支持这个音质'), true, 4200);
  }
}

function renderNow() {
  const t = currentTrack();
  const nbCover = $('nbCover');
  const mpCover = $('mpCover');
  if (t) {
    const url = coverURL(t);
    nbCover.innerHTML = url ? `<img decoding="async" src="${url}" alt="">` : icon('music');
    mpCover.innerHTML = url ? `<img decoding="async" src="${url}" alt="">` : icon('music');
    $('nbTitle').textContent = t.title;
    $('nbArtist').textContent = t.artist || '未知歌手';
    $('mpTitle').textContent = t.title;
    document.title = `${t.title} · 琉音`;
  } else {
    nbCover.innerHTML = icon('music');
    mpCover.innerHTML = icon('music');
    $('nbTitle').textContent = '未在播放';
    $('nbArtist').textContent = '拖入音乐开始';
    $('mpTitle').textContent = '未在播放';
    document.title = '琉音 · LUCENT';
    $('nbFill').style.width = '0%'; $('nbKnob').style.left = '0%';
    $('ovFill').style.width = '0%'; $('ovKnob').style.left = '0%';
    $('mpFill').style.width = '0%';
    $('nbCur').textContent = '0:00'; $('nbDur').textContent = '0:00';
    $('ovCur').textContent = '0:00'; $('ovDur').textContent = '0:00';
    $('mpTime').textContent = '0:00 / 0:00';
  }
  $('nbFav').classList.toggle('faved', !!(t && t.fav));
  $('nbFav').style.display = t && t.remote ? 'none' : '';
  $('nbMode').textContent = modeLabel();
  $('ovMode').textContent = modeLabel();
  $('nbRate').textContent = `${state.rate}×`;
  $('ovRate').textContent = `${state.rate}×`;
  if ($('ovQuality')) {
    $('ovQuality').hidden = !(t && t.mfItem);
    if (t && t.mfItem) {
      const effectiveQuality = t.mfQuality && t.mfQuality !== 'auto' ? t.mfQuality : state.mfQuality;
      $('ovQuality').textContent = mfQualityText(effectiveQuality);
      $('ovQuality').classList.toggle('active', !!effectiveQuality && effectiveQuality !== 'auto');
    }
  }
  renderLrcOffset();
  renderAB();
  setPlayIcons();
  renderOverlayMeta();
  markPlaying();
  if (!$('eqPop').hidden) paintEqUi();
}

function renderOverlayMeta() {
  const t = currentTrack();
  const img = $('ovCoverImg');
  const box = $('ovCover');
  if (t) {
    const url = coverURL(t);
    if (url) { img.src = url; img.hidden = false; } else { img.hidden = true; img.removeAttribute('src'); }
    $('ovArtist').textContent = t.artist || '未知歌手';
    $('ovTitle').textContent = t.title;
    $('ovAlbum').textContent = t.album || '';
    $('ovYear').textContent = t.year || '';
    $('ovChips').innerHTML = [
      t.format, fmtTime(t.duration), `${t.plays || 0} 次播放`
    ].filter(Boolean).map(x => `<span class="chip">${esc(x)}</span>`).join('');
  } else {
    img.hidden = true; img.removeAttribute('src');
    $('ovArtist').textContent = '—';
    $('ovTitle').textContent = '未在播放';
    $('ovAlbum').textContent = '';
    $('ovYear').textContent = '';
    $('ovChips').innerHTML = '';
  }
  const editBtn = $('btnEditTags');
  if (editBtn) editBtn.hidden = !t || !!t.remote;
  const links = $('ovLinks');
  if (links) {
    links.hidden = !t || !t.remote;
    const src = sourceForTrack(t);
    if ($('btnTrackComments')) $('btnTrackComments').hidden = !src || typeof src.comments !== 'function';
    if ($('btnTrackPage')) $('btnTrackPage').hidden = !trackPageURL(t);
  }
  $('ovCover').style.setProperty('--x', '0');
}

function markPlaying() {
  // 只改“上一首 / 当前这首”对应的节点，避免每次播放状态变化都扫描整页曲目。
  document.querySelectorAll('.row.playing, .online-row.playing, .home-track-card.current').forEach(el => {
    el.classList.remove('playing', 'current');
  });
  const id = state.currentId;
  if (!id) return;
  const safe = cssId(id);
  document.querySelectorAll(`.row[data-id="${safe}"], .online-row[data-oid="${safe}"]`).forEach(el => el.classList.add('playing'));
  document.querySelectorAll(`.home-track-card[data-home-id="${safe}"]`).forEach(el => el.classList.add('current'));
}

function renderAll() {
  renderNav();
  renderPlaylists();
  renderMain();
  renderNow();
  updateProgress();
}

/* ---------------- 在线音源 / 插件 ---------------- */
function activeSources() {
  return [...pluginSources.values()];
}
function sourceById(id) {
  return pluginSources.get(id) || null;
}
function sourceForTrack(t) {
  const direct = t?.sourceId ? sourceById(t.sourceId) : null;
  if (direct) return direct;
  const platform = String(t?.platform || '').toLowerCase();
  if (!platform) return null;
  return activeSources().find(s => s.platform && String(s.platform).toLowerCase() === platform) || null;
}

function normOnline(item, src) {
  const raw = item.id != null ? item.id : (item.url || item.title || Math.random());
  const id = `on:${src.sourceId}:${raw}`;
  const t = {
    id,
    remote: true,
    title: item.title || item.name || '未命名',
    artist: item.artist || src.name,
    album: item.album || '',
    year: item.year || '',
    duration: Number(item.duration) || 0,
    format: item.format || 'STREAM',
    cover: typeof item.cover === 'string' ? item.cover : null,
    url: item.url || '',
    lrc: item.lrc || null,
    license: item.license || '',
    licenseUrl: item.licenseUrl || '',
    pageUrl: item.pageUrl || '',
    colors: item.colors || hashPalette(item.title || item.name || src.name),
    variants: item.variants || item.qualities || null,
    quality: item.quality || '',
    platform: item.platform || '',
    needsResolve: !!item.needsResolve,
    mfItem: item.mfItem || null,
    fav: false, plays: 0, lastPlayed: 0,
    sourceId: src.sourceId,
    sourceName: src.name
  };
  onlineMap.set(id, t);
  return t;
}

// 在线条目只保留“当前列表 + 队列 + 正在播放”，避免跨平台搜索越用越占内存
function pruneOnlineMap() {
  if (onlineMap.size <= onlineLimit) return;
  const keep = new Set();
  if (state.currentId) keep.add(state.currentId);
  for (const id of state.queue || []) keep.add(id);
  for (const t of state.onlineList || []) keep.add(t.id);
  for (const id of onlineMap.keys()) {
    if (onlineMap.size <= onlineLimit) break;
    if (!keep.has(id)) onlineMap.delete(id);
  }
}

function onlineRowsHTML() {
  const rows = state.onlineList.map((t, i) => `
    <div class="row online-row ${t.id === state.currentId ? 'playing' : ''}${state.selectMode ? ' selectable' : ''}${state.selectMode && state.selectedIds.has(t.id) ? ' selected' : ''}" data-oid="${t.id}" data-i="${i}" aria-selected="${state.selectedIds.has(t.id) ? 'true' : 'false'}">
      <div class="row-num">${icon('play')}</div>
      <div class="row-cover">${t.cover ? `<img decoding="async" src="${esc(t.cover)}" alt="" loading="lazy">` : icon('globe')}<span class="row-check">${icon('check')}</span></div>
      <div class="row-main">
        <span class="row-title">${esc(t.title)}</span>
        <span class="row-sub">${[t.artist, t.license, t.format].filter(Boolean).map(esc).join(' · ')}${trackVariants(t).length ? ` <span class="q-badge ${qualityRank(trackVariants(t).sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality))[0].quality) >= 4 ? 'lossless' : ''}">${qualityLabel(trackVariants(t).sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality))[0].quality)}</span>` : ''}</span>
      </div>
      <div class="row-album">${esc(t.album || t.sourceName || '在线音源')}</div>
      <div class="row-dur">${t.duration ? fmtTime(t.duration) : '直播'}</div>
      <div class="row-tools">
        ${t.pageUrl ? `<button class="icon-btn" data-act="opage" title="查看来源与许可">${icon('globe')}</button>` : ''}
        <button class="icon-btn" data-act="odownload" title="下载到本地曲库（离线可播）">${icon('import')}</button>
        <button class="icon-btn" data-act="oplay" title="播放">${icon('play')}</button>
      </div>
    </div>`).join('');
  const active = sourceById(state.onlineSource);
  if (!rows && active?.searchOnly) {
    const q = String(state.search || '').trim();
    return `<div class="empty"><div class="empty-orb">${icon('search')}</div><h3>${q ? `没有找到「${esc(q)}」` : '输入歌名或歌手搜索'}</h3><p>${q ? '换个关键词，或切换另一个音源试试。' : '这个音源首页不提供榜单，搜索后才会显示结果；也可以点“浏览专辑 / 榜单”查看分类。'}</p></div>`;
  }
  return rows || `<div class="empty"><div class="empty-orb">${icon('globe')}</div><h3>这个音源没有内容</h3><p>换个音源，或点右上角刷新。</p></div>`;
}

function mobileSelectToolsHTML() {
  return `<div class="mobile-list-tools">
    <button class="mini-select ${state.selectMode ? 'active' : ''}" data-hero="select">${icon('check')}${state.selectMode ? '完成' : '多选'}</button>
    ${state.selectMode ? `<span>已选 <b id="mobileSelectCount">${state.selectedIds.size}</b> 首</span>` : '<span>批量加入歌单、喜欢、下载</span>'}
  </div>`;
}

function openOnlineMore() {
  const active = sourceById(state.onlineSource);
  if (!active) return;
  const card = $('modalCard');
  $('modal').hidden = false;
  card.innerHTML = `
    <h3>${esc(active.name)} · 更多</h3>
    <p>手机端只保留常用入口，其余操作收在这里。</p>
    <div class="modal-list">
      <button data-more="reload">${icon('import')}<span>刷新当前音源</span></button>
      <button data-more="link">${icon('link')}<span>链接解析</span></button>
      <button data-more="account">${icon('user')}<span>账号</span></button>
      ${state.onlineList?.length ? `<button data-more="downloadall">${icon('import')}<span>下载当前全部（${state.onlineList.length}）</span></button>` : ''}
      <button data-more="manage">${icon('plug')}<span>管理音源插件</span></button>
    </div>
    <div class="modal-actions"><button class="btn" data-close>关闭</button></div>`;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; };
  card.querySelector('[data-close]').onclick = close;
  card.onclick = e => {
    const b = e.target.closest('[data-more]');
    if (!b) return;
    close();
    const kind = b.dataset.more;
    if (kind === 'reload') loadOnlineSource(state.onlineSource, true);
    if (kind === 'link') openLinkModal();
    if (kind === 'account') openAccountModal();
    if (kind === 'downloadall') queueDownloads(state.onlineList, { open: true });
    if (kind === 'manage') openPluginManager();
  };
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
}


function onlineHTML() {
  const sources = activeSources();
  if (!sources.length) {
    return `<div class="empty">
      <div class="empty-orb">${icon('plug')}</div>
      <h3>还没有音源</h3>
      <p>国内音乐平台音源正在自动安装。也可以粘贴 MusicFree 插件地址手动安装。</p>
      <div class="empty-actions">
        <button class="pill-btn primary" data-online="plugins">${icon('plug')}安装国内平台音源（${PLUGIN_MARKET.length}）</button>
        <button class="pill-btn" data-online="manage">${icon('plus')}管理插件</button>
      </div>
      ${pluginErrors.length ? `<p class="err-note">有 ${pluginErrors.length} 个插件加载失败，详情见插件管理</p>` : ''}
    </div>`;
  }

  let active = sourceById(state.onlineSource);
  if (!active) {
    active = sources[0];
    state.onlineSource = active.sourceId;
  }
  if (active.items === undefined && !active.loading) loadOnlineSource(active.sourceId);

  const chips = sources.map(s => `
    <button class="src-chip ${s.sourceId === active.sourceId ? 'active' : ''}" data-src="${s.sourceId}">
      <span>${esc(s.name)}</span>${s.items?.length ? `<em>${s.items.length}</em>` : ''}
    </button>`).join('');

  const playlistReady = playlistSearchSources().length;
  const scan = state.onlineLoading && state.onlineProgress;
  const scanDone = scan ? Math.min(scan.done, scan.total) : 0;
  const scanPct = scan?.total ? Math.round(scanDone / scan.total * 100) : 0;
  const countText = state.onlineList?.length
    ? `${state.onlineList.length} 条内容${scan ? ` · 已扫描 ${scanDone}/${scan.total} 源` : ''}`
    : (scan ? `已扫描 ${scanDone}/${scan.total} 源` : (active.loading ? '加载中…' : (active.searchOnly ? '搜索后出结果' : '待加载')));

  const head = `
    <div class="online-head">
      <div class="oh-text">
        <span class="hero-eyebrow">SOURCES</span>
        <h2>${esc(active.name)}</h2>
        <div class="hero-stats">
          <span><b>${sources.length}</b> 个音源</span>
          <span>${countText}</span>
          <span>${esc(active.desc || '本地插件提供')}</span>
        </div>
      </div>
      <div class="hero-actions online-actions">
        <button class="pill-btn om-core ${state.selectMode ? 'primary' : ''}" data-online="select" title="批量选择">${icon('check')}<span class="om-label">${state.selectMode ? '完成' : '多选'}</span></button>
        <button class="pill-btn om-core ${state.aggregateOnline ? 'primary' : ''}" data-online="aggregate" title="一次搜索全部音源">${icon('search')}<span class="om-label">${state.aggregateOnline ? '聚合已开' : '聚合搜索'}</span></button>
        ${playlistReady ? `<button class="pill-btn om-core" data-online="sheet" title="跨音源搜索歌单">${icon('queue')}<span class="om-label">搜歌单</span></button>` : ''}
        ${active.mf ? `<button class="pill-btn om-core" data-online="browse" title="浏览专辑与榜单">${icon('chart')}<span class="om-label">浏览专辑 / 榜单</span></button>` : ''}
        <button class="pill-btn om-core" data-online="more" title="更多音源操作">${icon('more')}<span class="om-label">更多</span></button>
      </div>
    </div>
    <div class="src-chips">${chips}</div>
    ${active.searchOnly ? `<div class="genre-chips">${ONLINE_GENRES.map(g => `<button class="genre-chip" data-genre="${esc(g)}">${esc(g)}</button>`).join('')}</div>` : ''}`;

  if ((state.onlineLoading && !state.onlineList.length) || active.loading) {
    return `${head}<div class="empty" style="padding:48px 0"><p>正在向音源取内容…</p></div>`;
  }
  if (active.error && !state.onlineList.length) {
    return `${head}<div class="empty" style="padding:48px 0">
      <div class="empty-orb">${icon('globe')}</div>
      <h3>这个音源没取到内容</h3>
      <p>${esc(active.error)}</p>
      <div class="empty-actions"><button class="pill-btn" data-online="reload">${icon('import')}再试一次</button></div>
    </div>`;
  }
  return `${head}${scan ? `<div class="online-scan"><span>正在并行搜索 ${scan.total} 个音源</span><span class="online-scan-track"><i style="width:${scanPct}%"></i></span><em>${scanDone}/${scan.total}</em></div>` : ''}<div class="list">
    <div class="list-head"><span></span><span></span><span>标题</span><span class="h-album">来源</span><span>时长</span><span style="text-align:right">操作</span></div>
    ${onlineRowsHTML()}</div>`;
}

async function loadOnlineSource(sourceId, force = false) {
  const src = sourceById(sourceId);
  if (!src) return;
  onlineSearchToken += 1;
  if (src.loading) return;
  state.onlineSource = sourceId;
  if (src.items && !force) {
    state.onlineList = src.items;
    renderMain();
    return;
  }
  src.loading = true;
  src.error = null;
  state.onlineLoading = true;
  renderMain();
  try {
    const fn = typeof src.list === 'function' ? src.list : (src.mf ? null : (typeof src.search === 'function' ? () => src.search('') : null));
    if (!fn) {
      src.loading = false;
      state.onlineLoading = false;
      src.items = [];
      state.onlineList = [];
      // MusicFree 音源通常只有 search() 没有 list()；拿空关键词去 search 会返回 0 条，
      // 以前会误报成“音源没内容”。这里直接显示搜索引导，不再发无意义的空查询。
      if (!src.searchOnly) src.error = '这个音源不支持首页内容，请直接搜索歌名';
      renderMain();
      return;
    }
    const res = await fn.call(src);
    const items = (Array.isArray(res) ? res : []).map(x => normOnline(x, src)).filter(t => !!t.url);
    if (!items.length) throw new Error('音源返回了 0 条内容（检查插件的 list()/search()）');
    src.items = items;
    state.onlineList = items;
  } catch (e) {
    src.error = e.message || '请求失败';
    state.onlineList = [];
  } finally {
    src.loading = false;
    state.onlineLoading = false;
    renderMain();
    renderNav();
  }
}

const ONLINE_LIST_MAX = 200;
const ONLINE_GENRES = ['华语流行', '摇滚', '民谣', '电子', '说唱', 'R&B', '爵士', '古典', 'ACG', '纯音乐'];
let onlineSearchToken = 0;

/* 搜索结果缓存：同一关键词在短时间内重复搜索时直接复用，切源/改错字不再重打全部接口。 */
const ONLINE_SEARCH_CACHE_TTL = 5 * 60 * 1000;
const ONLINE_SEARCH_CACHE_MAX = 28;
const PLAYLIST_SEARCH_CACHE_TTL = 8 * 60 * 1000;
const PLAYLIST_SEARCH_CACHE_MAX = 24;
const onlineSearchCache = new Map();
const playlistSearchCache = new Map();
let onlineRenderTimer = null;

function normalizeOnlineQuery(q) {
  return String(q || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function compactSearchText(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function searchTokens(value) {
  return String(value || '').normalize('NFKC').toLowerCase().split(/\s+/).map(compactSearchText).filter(Boolean);
}

function simplifyOnlineQuery(q) {
  const value = normalizeOnlineQuery(q)
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, ' ')
    .replace(/[·\-—–_/|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return value.length >= 2 && value !== normalizeOnlineQuery(q) ? value : '';
}

function searchCacheKey(src, q, page = 1) {
  return `${src?.sourceId || ''}|${page}|${normalizeOnlineQuery(q).toLowerCase()}`;
}

function cacheGet(map, key, ttl) {
  const row = map.get(key);
  if (!row) return null;
  if (Date.now() - row.at > ttl) { map.delete(key); return null; }
  return row.value;
}

function cacheSet(map, key, value, max) {
  map.set(key, { at: Date.now(), value });
  while (map.size > max) map.delete(map.keys().next().value);
}

function onlineRowKey(t) {
  return `${t.id || ''}|${t.title || ''}|${t.artist || ''}|${t.album || ''}|${String(t.url || '').split('?')[0]}`;
}

function addOnlineRows(rows, src, seen) {
  let added = 0;
  for (const item of rows) {
    const t = normOnline(item, src);
    if (!t.url) continue;
    const key = onlineRowKey(t);
    if (seen.has(key)) continue;
    seen.add(key);
    state.onlineList.push(t);
    added += 1;
    if (state.onlineList.length >= ONLINE_LIST_MAX) break;
  }
  return added;
}

function onlineMatchScore(t, q) {
  const needle = compactSearchText(q);
  if (!needle) return 0;
  const title = compactSearchText(t.title);
  const artist = compactSearchText(t.artist);
  const album = compactSearchText(t.album);
  const haystack = `${title} ${artist} ${album}`;
  let score = 0;
  if (title === needle) score += 130;
  else if (title.startsWith(needle)) score += 100;
  else if (title.includes(needle)) score += 72;
  else if (needle.includes(title) && title.length >= 2) score += 48;
  if (artist === needle) score += 60;
  else if (artist.includes(needle)) score += 30;
  if (album.includes(needle)) score += 8;
  const tokens = searchTokens(q);
  if (tokens.length > 1 && tokens.every(token => haystack.includes(token))) score += 16;
  if (String(t.format || '').toUpperCase() === 'LOSSLESS') score += 3;
  return score;
}

function sortOnlineRowsByRelevance(q) {
  if (!state.onlineList?.length) return;
  const scored = state.onlineList.map((t, i) => ({ t, i, score: onlineMatchScore(t, q) }));
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  state.onlineList = scored.map(row => row.t);
}

function scheduleOnlineProgressiveRender() {
  if (onlineRenderTimer || !state.onlineLoading) return;
  onlineRenderTimer = setTimeout(() => {
    onlineRenderTimer = null;
    if (state.onlineLoading) renderMain();
  }, 110);
}

/* 单个音源取数：统一缓存、超时、健康记录。搜索接口和 list() 音源都走这里。 */
async function collectOnlineSource(src, q, timeoutMs = 8000) {
  const key = searchCacheKey(src, q);
  const cached = cacheGet(onlineSearchCache, key, ONLINE_SEARCH_CACHE_TTL);
  if (cached) return { src, rows: cached, cached: true };
  try {
    let rows = [];
    if (typeof src.search === 'function') {
      rows = await withTimeout(Promise.resolve(src.search.call(src, q)), timeoutMs, '搜索超时');
    } else if (typeof src.list === 'function') {
      rows = src.items || await withTimeout(Promise.resolve(src.list.call(src)), timeoutMs, '读取列表超时');
      const needle = compactSearchText(q);
      rows = (rows || []).filter(x => compactSearchText(`${x.title || ''} ${x.artist || ''} ${x.album || ''}`).includes(needle));
    }
    rows = Array.isArray(rows) ? rows : (rows?.data || []);
    pluginSuccess(pluginHealthKeyForSource(src));
    cacheSet(onlineSearchCache, key, rows, ONLINE_SEARCH_CACHE_MAX);
    return { src, rows };
  } catch (e) {
    pluginFailure(pluginHealthKeyForSource(src), e.message || String(e));
    return { src, rows: [], error: e };
  }
}

/* 第 2 页只补“更多版本/翻唱/Live”，首屏先出来，不让人干等。 */
async function loadMoreOnline(q, token, sources = activeSources()) {
  const moreSources = sources.filter(src => typeof src.searchType === 'function' && !sourceCooling(src));
  if (!moreSources.length) return;
  const results = await mapLimit(moreSources, 3, async src => {
    try {
      const r = await withTimeout(Promise.resolve().then(() => src.searchType.call(src, q, 2, 'music')), Math.min(MF_SEARCH_TIMEOUT, 8000), '读取第 2 页超时');
      pluginSuccess(pluginHealthKeyForSource(src));
      return { src, rows: Array.isArray(r) ? r : (r?.data || []) };
    } catch (e) {
      pluginFailure(pluginHealthKeyForSource(src), e.message || String(e));
      return null;
    }
  });
  if (token !== onlineSearchToken) return;
  if (state.view.type !== 'online' || normalizeOnlineQuery(state.search || '') !== normalizeOnlineQuery(q)) return;
  const seen = new Set((state.onlineList || []).map(onlineRowKey));
  let added = 0;
  for (const r of results) {
    if (!r) continue;
    added += addOnlineRows(r.rows, r.src, seen);
  }
  if (!added) return;
  sortOnlineRowsByRelevance(q);
  pruneOnlineMap();
  renderMain();
  toast(`又补了 ${added} 个版本 / 翻唱 / Live`, false, 2200);
}

async function searchAllOnline(q, token = ++onlineSearchToken) {
  const query = normalizeOnlineQuery(q);
  /* 聚合搜索要覆盖所有音源，所以等第二段插件解析完（首屏不被它拖住）。 */
  await ensurePluginsFullyBooted();
  if (token !== onlineSearchToken) return;
  const allSources = activeSources();
  if (!allSources.length) return;
  /* 并发只有 4，谁先进入队列很关键：当前选中音源 > 最近成功过的 > 没记录 > 失败的。
   * 以前按安装顺序排队，失败的源会占住前四个位置，把好源挤到后面。 */
  const healthRank = src => {
    if (src.sourceId && src.sourceId === state.onlineSource) return -1;
    const row = pluginHealth.get(pluginHealthKeyForSource(src));
    if (!row) return 10;
    if (row.ok) return 0;
    return 20 + Math.min(9, Number(row.failStreak) || 1);
  };
  const sources = allSources
    .filter(src => !sourceCooling(src))
    .map((src, i) => ({ src, i, rank: healthRank(src) }))
    .sort((a, b) => (a.rank - b.rank) || (a.i - b.i))
    .map(row => row.src);
  const cooling = allSources.length - sources.length;
  if (!sources.length) {
    toast('已安装音源都在冷却中，点“体检已装”或稍后再试', true, 4000);
    return;
  }
  const active = sourceById(state.onlineSource);
  if (active) active.error = null;
  state.onlineLoading = true;
  state.onlineList = [];
  state.onlineProgress = { done: 0, total: sources.length };
  renderMain();
  const seen = new Set();
  let failed = 0;
  let cachedHits = 0;
  const runSource = async src => {
    const result = await collectOnlineSource(src, query);
    if (token !== onlineSearchToken) return;
    state.onlineProgress.done += 1;
    if (result.error) failed += 1;
    else {
      if (result.cached) cachedHits += 1;
      addOnlineRows(result.rows, src, seen);
    }
    scheduleOnlineProgressiveRender();
  };
  /* 老机 / 低端机并发降到 3：少一条并发连接，JS 主线程少一次同时解包，滚动不至于卡顿。 */
  await mapLimit(sources, COMPAT_MODE ? 3 : 4, runSource);
  if (token !== onlineSearchToken) return;

  let altQuery = '';
  if (!state.onlineList.length) {
    altQuery = simplifyOnlineQuery(query);
    if (altQuery) {
      const altSources = sources.slice(0, Math.min(8, sources.length));
      state.onlineProgress = { done: 0, total: altSources.length };
      renderMain();
      await mapLimit(altSources, 4, async src => {
        const result = await collectOnlineSource(src, altQuery);
        if (token !== onlineSearchToken) return;
        state.onlineProgress.done += 1;
        if (!result.error) addOnlineRows(result.rows, src, seen);
        scheduleOnlineProgressiveRender();
      });
    }
  }
  if (token !== onlineSearchToken) return;
  state.onlineLoading = false;
  state.onlineProgress = null;
  sortOnlineRowsByRelevance(query);
  pruneOnlineMap();
  renderMain();
  const skip = cooling ? `，跳过 ${cooling} 个冷却源` : '';
  const altText = altQuery && state.onlineList.length ? `（原词无结果，用「${altQuery}」补搜）` : '';
  const cacheText = cachedHits ? `，${cachedHits} 个命中缓存` : '';
  toast(`聚合 ${sources.length} 个音源，找到 ${state.onlineList.length} 条${altText}${failed ? `，${failed} 个源失败` : ''}${cacheText}${skip}`, !state.onlineList.length, 3600);
  if (state.onlineList.length) loadMoreOnline(query, token, sources);
}

async function searchOnline(q) {
  const query = normalizeOnlineQuery(q);
  const src = sourceById(state.onlineSource) || activeSources()[0];
  if (!src) return;
  if (!query) { loadOnlineSource(src.sourceId, true); return; }
  const token = ++onlineSearchToken;
  if (state.aggregateOnline && activeSources().length) { await searchAllOnline(query, token); return; }
  if (typeof src.search !== 'function') {
    const needle = compactSearchText(query);
    const items = (src.items || []).filter(t => compactSearchText(`${t.title} ${t.artist} ${t.album}`).includes(needle));
    state.onlineList = items;
    renderMain();
    return;
  }
  const cached = cacheGet(onlineSearchCache, searchCacheKey(src, query), ONLINE_SEARCH_CACHE_TTL);
  if (cached?.length) {
    state.onlineList = cached.map(x => normOnline(x, src)).filter(t => !!t.url);
    src.items = state.onlineList;
    sortOnlineRowsByRelevance(query);
    state.onlineLoading = false;
    state.onlineProgress = null;
    renderMain();
    loadMoreOnline(query, token, [src]);
    return;
  }
  state.onlineLoading = true;
  state.onlineProgress = null;
  renderMain();
  if (sourceCooling(src)) toast('这个音源刚连续失败 3 次，正在冷却；本次是手动重试', false, 2800);
  try {
    const res = await withTimeout(Promise.resolve(src.search.call(src, query)), 12000, '搜索超时');
    if (token !== onlineSearchToken) return;
    const rows = Array.isArray(res) ? res : (res?.data || []);
    cacheSet(onlineSearchCache, searchCacheKey(src, query), rows, ONLINE_SEARCH_CACHE_MAX);
    state.onlineList = rows.map(x => normOnline(x, src)).filter(t => !!t.url);
    src.items = state.onlineList;
    src.error = null;
    pluginSuccess(pluginHealthKeyForSource(src));
  } catch (e) {
    pluginFailure(pluginHealthKeyForSource(src), e.message || String(e));
    toast('搜索失败：' + (e.message || '未知错误'), true);
    state.onlineList = [];
  } finally {
    state.onlineLoading = false;
    sortOnlineRowsByRelevance(query);
    pruneOnlineMap();
    renderMain();
    if (token === onlineSearchToken) loadMoreOnline(query, token, [src]);
  }
}

function playOnlineIndex(i) {
  const item = state.onlineList[i];
  if (!item) return;
  state.queue = state.onlineList.map(x => x.id);
  state.qIndex = i;
  renderNav();
  const warmNext = state.onlineList[i + 1];
  if (warmNext) prefetchRemoteTrack(warmNext);
  loadTrack(item, true);
}

function dlFileExt(t) {
  const urlExt = extOf(String(t.downloadUrl || t.url || '').split('?')[0]);
  const map = { MP3: 'mp3', OGG: 'ogg', OGA: 'oga', WAV: 'wav', FLAC: 'flac', M4A: 'm4a', M4S: 'm4a', MP4: 'm4a', AAC: 'aac', OPUS: 'opus', WEBM: 'webm' };
  return AUDIO_EXT.includes(urlExt) ? urlExt : (map[String(t.downloadFormat || t.format || '').toUpperCase()] || 'mp3');
}

const QUALITY_RANK = { lossless: 4, flac: 4, hires: 4, high: 3, '320': 3, medium: 2, '128': 2, low: 1, stream: 0 };

function qualityRank(q) {
  const key = String(q || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (QUALITY_RANK[key] != null) return QUALITY_RANK[key];
  if (/loss|flac|sq|无损/.test(key)) return 4;
  if (/320|high|hq|极高/.test(key)) return 3;
  if (/128|medium|标准/.test(key)) return 2;
  if (/low|64|流畅/.test(key)) return 1;
  return 0;
}

function qualityLabel(q, format) {
  const r = qualityRank(q);
  if (r >= 4) return '无损';
  if (r === 3) return '高音质';
  if (r === 2) return '标准';
  if (r === 1) return '省流';
  return String(format || q || '在线').toUpperCase();
}

function trackVariants(t) {
  const raw = t && (t.variants || t.qualities);
  const out = [];
  if (Array.isArray(raw)) {
    for (const v of raw) if (v && v.url) out.push({ quality: v.quality || v.label || v.format || 'high', url: v.url, format: v.format || '' });
  } else if (raw && typeof raw === 'object') {
    for (const [quality, v] of Object.entries(raw)) {
      if (typeof v === 'string') out.push({ quality, url: v, format: '' });
      else if (v && v.url) out.push({ quality, url: v.url, format: v.format || '' });
    }
  }
  return out.filter(v => /^https?:/i.test(v.url));
}

function pickDownloadVariant(t) {
  const pref = state.downloads.quality || 'lossless';
  const target = { lossless: 4, high: 3, medium: 2, low: 1 }[pref] || 4;
  const variants = trackVariants(t);
  const base = { quality: t.quality || t.format || 'source', format: t.format || '', url: t.url || '', note: '' };
  if (!variants.length) return base;
  let best = variants[0];
  let bestScore = 99;
  for (const v of variants) {
    const rank = qualityRank(v.quality);
    const score = Math.abs(rank - target) * 10 + (target >= rank ? 0 : 2) - rank * .01;
    if (score < bestScore) { bestScore = score; best = v; }
  }
  const chosenRank = qualityRank(best.quality);
  const note = target === 4 && chosenRank < 4 ? '该音源没有无损，已选最高可用音质' : '';
  return { quality: best.quality, format: best.format || t.format || '', url: best.url, note };
}

function dlCleanPart(s, fallback = '') {
  return String(s || fallback).replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim();
}

function downloadNameFor(t, index = 0) {
  const ext = dlFileExt(t);
  const vars = {
    title: dlCleanPart(t.title, '未命名'),
    artist: dlCleanPart(t.artist, '未知歌手'),
    album: dlCleanPart(t.album, '未知专辑'),
    year: dlCleanPart(t.year, ''),
    source: dlCleanPart(t.sourceName || (t.remote ? '在线' : '本地'), '在线'),
    index: String(index + 1).padStart(2, '0'),
    ext
  };
  let name = String(state.downloads.template || '{artist} - {title}')
    .replace(/\{(title|artist|album|year|source|index|ext)\}/gi, (_, key) => vars[String(key).toLowerCase()])
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 170) || `${vars.artist} - ${vars.title}`;
  if (!name.toLowerCase().endsWith(`.${ext}`)) name += `.${ext}`;
  return name;
}

function dlFindExisting(task) {
  return state.downloadQueue.find(x => x !== task && x.url === task.url && ['queued', 'downloading', 'paused'].includes(x.status));
}

function queueDownload(t, opts = {}) {
  if (!t) { toast('这条在线音频没有可下载地址', true); return null; }
  const variant = pickDownloadVariant(t);
  if (!variant.url) { toast('这条在线音频没有可下载地址', true); return null; }
  if (!t.duration && !/\.(mp3|flac|wav|ogg|oga|m4a|aac|opus|webm)(?:$|\?)/i.test(variant.url)) {
    toast('直播流不支持离线下载', true);
    return null;
  }
  const task = {
    id: `dl:${uid()}`,
    title: t.title || '在线音频',
    artist: t.artist || '',
    album: t.album || '',
    year: t.year || '',
    duration: Number(t.duration) || 0,
    format: variant.format || t.format || '',
    quality: variant.quality || '',
    qualityLabel: qualityLabel(variant.quality, variant.format || t.format),
    qualityNote: variant.note || '',
    url: variant.url,
    sourceId: t.sourceId || '',
    sourceName: t.sourceName || (t.remote ? '在线音源' : '本地'),
    license: t.license || '',
    licenseUrl: t.licenseUrl || '',
    pageUrl: t.pageUrl || '',
    status: 'queued',
    progress: 0,
    addedAt: Date.now(),
    error: '',
    filePath: '',
    webdavStatus: ''
  };
  const same = dlFindExisting(task);
  if (same) { toast('这首已经在下载队列里了', true); return null; }
  state.downloadQueue.push(task);
  downloadQueueSave();
  renderDownloadBadge();
  if (opts.open) openDownloadsModal();
  if (opts.silent !== true) toast(`已加入下载队列：${task.title}${task.qualityLabel ? ` · ${task.qualityLabel}` : ''}${task.qualityNote ? `（${task.qualityNote}）` : ''}`, false, 3000);
  pumpDownloads();
  return task;
}

async function queueDownloads(list, opts = {}) {
  const rows = (list || []).slice(0, 200);
  let added = 0;
  for (const t of rows) {
    if (t.needsResolve) {
      try { await hydrateMusicFreeTrack(t); }
      catch (e) { continue; }
    }
    if (queueDownload(t, { silent: true })) added++;
  }
  if (opts.open !== false) openDownloadsModal();
  toast(added ? `已加入 ${added} 首到下载队列` : '这些曲目都已经在队列里了', !added);
  return added;
}

async function downloadOnline(t) {
  if (t?.needsResolve) {
    try { await hydrateMusicFreeTrack(t); }
    catch (e) { toast(e.message || '拿不到下载地址', true, 5200, e.detail || ''); return null; }
  }
  return queueDownload(t, { open: true });
}

function downloadQueueSave() {
  try {
    const minimal = state.downloadQueue.slice(-120).map(x => ({
      id: x.id, title: x.title, artist: x.artist, album: x.album, year: x.year,
      duration: x.duration, format: x.format, quality: x.quality || '', qualityLabel: x.qualityLabel || '', qualityNote: x.qualityNote || '',
      url: x.url, sourceId: x.sourceId, sourceName: x.sourceName,
      license: x.license, licenseUrl: x.licenseUrl, pageUrl: x.pageUrl,
      status: ['done', 'error', 'canceled', 'paused'].includes(x.status) ? x.status : 'paused',
      progress: x.status === 'done' ? 100 : x.progress, addedAt: x.addedAt, error: x.error || '', filePath: x.filePath || '', webdavStatus: x.webdavStatus || ''
    }));
    localStorage.setItem(DL_QUEUE_KEY, JSON.stringify(minimal));
  } catch (e) { /* 隐私模式或配额不足就跳过 */ }
}

function downloadQueueLoad() {
  try {
    const rows = JSON.parse(localStorage.getItem(DL_QUEUE_KEY) || '[]');
    if (!Array.isArray(rows)) return;
    state.downloadQueue = rows.filter(x => x && x.url && /^https?:/i.test(x.url)).map(x => ({
      ...x,
      id: String(x.id || `dl:${uid()}`),
      status: ['done', 'error', 'canceled'].includes(x.status) ? x.status : 'paused',
      progress: Number(x.progress) || 0
    }));
  } catch (e) { state.downloadQueue = []; }
}

function renderDownloadBadge() {
  const active = state.downloadQueue.filter(x => ['queued', 'downloading', 'paused'].includes(x.status)).length;
  const el = $('dlBadge');
  if (el) el.textContent = active ? `${active} 首` : '空闲';
  const done = state.downloadQueue.filter(x => x.status === 'done').length;
  const btn = $('btnDownloads');
  if (btn) btn.title = `下载队列：${active} 待处理 · ${done} 已完成`;
  if ($('modal')?.hidden === false && $('dlList')) renderDownloadQueuePanel();
}

function pumpDownloads() {
  const max = Math.max(1, Math.min(3, Number(state.downloads.concurrency) || 2));
  while (state.downloadRunning < max) {
    const task = state.downloadQueue.find(x => x.status === 'queued');
    if (!task) break;
    task.status = 'downloading';
    task.progress = 0;
    state.downloadRunning++;
    downloadTaskRun(task).catch(e => {
      if (task.status !== 'paused' && task.status !== 'canceled') {
        task.status = 'error';
        task.error = e.message || '下载失败';
      }
    }).finally(() => {
      state.downloadRunning = Math.max(0, state.downloadRunning - 1);
      downloadQueueSave();
      renderDownloadBadge();
      pumpDownloads();
    });
  }
  downloadQueueSave();
  renderDownloadBadge();
}

function dlTaskTrack(task) {
  const t = trackById(task.id) || task._track || null;
  if (t) return t;
  return {
    ...task,
    id: task.id,
    remote: true,
    cover: null,
    colors: hashPalette(task.title)
  };
}

async function readDownloadBody(res, task) {
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || !res.body.getReader) {
    const blob = await res.blob();
    task.progress = 100;
    return blob;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (total) task.progress = Math.min(99, Math.round(received / total * 100));
    else task.progress = Math.min(96, Math.round((received / (1024 * 1024)) * 2));
    renderDownloadBadge();
  }
  return new Blob(chunks, { type: res.headers.get('content-type') || 'audio/mpeg' });
}

async function lookupDownloadLyrics(t) {
  if (t.lrc) return t.lrc;
  const queries = [`${t.title || ''} ${t.artist || ''}`.trim(), t.title || ''].filter(Boolean);
  let results = [];
  for (const q of queries) {
    try {
      const res = await withTimeout(fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(12000)
      }), 14000, '歌词请求超时');
      if (!res.ok) continue;
      const data = await res.json();
      if (Array.isArray(data) && data.length) { results = data; break; }
    } catch (e) { /* 换下一个查询 */ }
  }
  const synced = results.filter(x => x && x.syncedLyrics && !x.instrumental);
  if (!synced.length) return '';
  const nt = normMatch(t.title), na = normMatch(t.artist);
  const scored = synced.map(x => {
    let score = 0;
    if (normMatch(x.trackName) === nt) score += 100;
    else if (normMatch(x.trackName).includes(nt) || nt.includes(normMatch(x.trackName))) score += 45;
    if (na && normMatch(x.artistName) === na) score += 60;
    else if (na && (normMatch(x.artistName).includes(na) || na.includes(normMatch(x.artistName)))) score += 20;
    if (t.duration && x.duration) {
      const d = Math.abs(Number(x.duration) - Number(t.duration));
      if (d <= 2) score += 30;
      else if (d <= 8) score += 10;
      else score -= Math.min(30, d / 10);
    }
    return { x, score };
  }).sort((a, b) => b.score - a.score);
  return scored[0]?.x?.syncedLyrics || '';
}

async function lookupDownloadCover(t) {
  if (t.cover) {
    try {
      if (typeof t.cover === 'string') {
        const res = await withTimeout(fetch(t.cover, { mode: 'cors' }), 12000, '封面图片超时');
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size && blob.size < 6 * 1024 * 1024) return { data: new Uint8Array(await blob.arrayBuffer()), mime: blob.type || 'image/jpeg' };
        }
      } else if (t.cover instanceof Blob) {
        return { data: new Uint8Array(await t.cover.arrayBuffer()), mime: t.cover.type || 'image/jpeg' };
      }
    } catch (e) { /* 继续走 iTunes */ }
  }
  try {
    const term = [t.title, t.artist].filter(Boolean).join(' ').trim();
    const res = await withTimeout(fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=8`, {
      signal: AbortSignal.timeout(12000)
    }), 14000, '封面请求超时');
    if (!res.ok) return null;
    const data = await res.json();
    const results = Array.isArray(data.results) ? data.results : [];
    const best = results.find(x => x && x.artworkUrl100);
    if (!best) return null;
    const img = String(best.artworkUrl100).replace(/\/100x100bb(-\d+)?\./, '/600x600bb$1.');
    const ir = await fetch(img, { mode: 'cors' });
    if (!ir.ok) return null;
    const blob = await ir.blob();
    if (!blob.size || blob.size > 6 * 1024 * 1024) return null;
    return { data: new Uint8Array(await blob.arrayBuffer()), mime: blob.type || 'image/jpeg', url: img };
  } catch (e) {
    return null;
  }
}

async function copyLocalTrack(t) {
  if (!window.liuliDesktop?.copyDownload) { toast('只有桌面版支持另存', true); return; }
  const r = await window.liuliDesktop.chooseDownloadDir();
  if (!r?.ok) return;
  const ext = extOf(t.name || '') || dlFileExt(t);
  const name = t.name && extOf(t.name) ? t.name : downloadNameFor(t);
  const out = await window.liuliDesktop.copyDownload({ src: t.absPath, dir: r.dir, name });
  if (out?.ok) toast(`已另存：${out.filePath}`, false, 3600);
  else toast(out?.error || '另存失败', true);
}

function downloadWebdavBase() {
  return String(state.webdav.url || '').trim().replace(/\/+$/, '');
}

function downloadWebdavPath(fileName) {
  const dir = dlCleanPart(state.downloads.webdavDir || 'liuli-music').replace(/\\/g, '/');
  const base = downloadWebdavBase();
  return `${base}/${dir.split('/').map(encodeURIComponent).join('/')}/${encodeURIComponent(fileName)}`;
}

async function ensureDownloadWebdavDir() {
  const base = downloadWebdavBase();
  if (!base) throw new Error('还没有配置 WebDAV 地址');
  const dir = dlCleanPart(state.downloads.webdavDir || 'liuli-music').replace(/\\/g, '/');
  const segs = dir.split('/').filter(Boolean);
  let cur = base;
  for (const seg of segs) {
    cur += `/${encodeURIComponent(seg)}`;
    const r = await webdavRequest('MKCOL', cur, basicAuthHeader(state.webdav.user, state.webdav.pass));
    if (!r.ok) throw new Error(r.error || 'WebDAV 目录创建失败');
    if (![200, 201, 204, 301, 405].includes(Number(r.status))) throw new Error(`WebDAV 目录创建失败 · HTTP ${r.status}`);
  }
  return `${cur}/`;
}

async function uploadDownloadedTask(task) {
  if (!window.liuliDesktop?.webdavPutFile) return { ok: false, error: '网页版不能上传二进制文件' };
  if (!task.filePath) return { ok: false, error: '文件还没保存到磁盘' };
  if (!downloadWebdavBase()) return { ok: false, error: '还没有配置 WebDAV 地址' };
  const folder = await ensureDownloadWebdavDir();
  const url = `${folder}${encodeURIComponent(task.fileName || task.title)}`;
  const r = await window.liuliDesktop.webdavPutFile({
    url,
    filePath: task.filePath,
    headers: basicAuthHeader(state.webdav.user, state.webdav.pass),
    contentType: 'audio/mpeg'
  });
  if (r.ok && r.status < 400) return { ok: true, url };
  return { ok: false, error: r.ok ? `HTTP ${r.status}` : (r.error || '上传失败') };
}

async function downloadTaskRun(task) {
  if (!task || task.status !== 'downloading') return;
  const t = state.onlineList.find(x => x.id === task.id) || onlineMap.get(task.id) || dlTaskTrack(task);
  t.title = t.title || task.title;
  t.artist = t.artist || task.artist;
  t.downloadFormat = task.format || t.format;
  t.downloadUrl = task.url;
  task.fileName = downloadNameFor(t, state.downloadQueue.indexOf(task));
  task._track = t;
  const ac = new AbortController();
  task._ac = ac;
  const timer = setTimeout(() => ac.abort(), 300000);
  try {
    const res = await fetch(task.url, { mode: 'cors', signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await readDownloadBody(res, task);
    if (blob.size > 512 * 1024 * 1024) throw new Error('文件超过 512MB，已取消');
    if (!blob.size) throw new Error('下载结果为 0 字节');
    const file = new File([blob], task.fileName, { type: blob.type || 'audio/mpeg', lastModified: Date.now() });
    const cover = state.downloads.embedCover ? await lookupDownloadCover(t) : null;
    const lyrics = state.downloads.embedLyrics ? await lookupDownloadLyrics(t) : '';
    if (lyrics && !t.lrc) { t.lrc = lyrics; dbPut('tracks', t).catch(() => {}); }
    if (cover?.url && !t.cover) t.cover = cover.url;

    const track = await buildTrackFromFile(file, {
      title: t.title, artist: t.artist, album: t.album, year: t.year, duration: t.duration
    });
    track.path = `在线缓存/${task.fileName}`;
    track.remote = false;
    track.sourceId = t.sourceId || task.sourceId;
    track.sourceName = t.sourceName || task.sourceName;
    track.license = t.license || task.license;
    track.licenseUrl = t.licenseUrl || task.licenseUrl;
    track.pageUrl = t.pageUrl || task.pageUrl;
    const coverBlob = cover ? await optimizeCoverBlob(new Blob([cover.data], { type: cover.mime })) : null;
    track.cover = coverBlob;
    track.colors = t.colors || hashPalette(t.title || task.title);
    track.lrc = lyrics || t.lrc || null;

    let saveResult = null;
    if (window.liuliDesktop?.saveDownload) {
      const dir = state.downloads.dir || (await window.liuliDesktop.defaultDownloadDir())?.dir || '';
      saveResult = await window.liuliDesktop.saveDownload({
        dir,
        name: task.fileName,
        bytes: new Uint8Array(await blob.arrayBuffer()),
        tags: { title: track.title, artist: track.artist, album: track.album, year: track.year },
        cover: cover ? { data: cover.data, mime: cover.mime } : null,
        lyrics,
        embedCover: !!state.downloads.embedCover,
        embedLyrics: !!state.downloads.embedLyrics
      });
      if (saveResult?.ok) {
        track.absPath = saveResult.filePath;
        task.filePath = saveResult.filePath;
        task.warning = saveResult.warning || '';
        if (state.downloads.autoWebdav) {
          const up = await uploadDownloadedTask(task);
          task.webdavStatus = up.ok ? '已同步 WebDAV' : `WebDAV：${up.error}`;
        }
      } else {
        task.warning = saveResult?.error || '桌面临时目录保存失败，已保留在应用曲库';
      }
    } else {
      task.warning = '网页版只保留在应用曲库；桌面版才会保存文件并内嵌封面 / 歌词';
      try {
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = task.fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
      } catch (e) { /* ignore */ }
    }

    const dup = state.tracks.find(x => x.name === track.name && Math.abs(Number(x.size || 0) - track.size) < 1024);
    if (!dup) {
      await dbPut('tracks', track);
      state.tracks.push(track);
    }
    task.status = 'done';
    task.progress = 100;
    task.error = '';
    task.trackId = dup?.id || track.id;
    renderAll();
    toast(`下载完成：${track.title}${task.webdavStatus ? ' · ' + task.webdavStatus : ''}`, false, 3200);
  } catch (e) {
    if (task.status === 'paused' || task.status === 'canceled' || e.name === 'AbortError') {
      if (task.status === 'downloading') task.status = 'paused';
    } else {
      task.status = 'error';
      task.error = e.message || '下载失败';
      toast(`下载失败：${task.title} · ${task.error}`, true, 3600);
    }
  } finally {
    clearTimeout(timer);
    task._ac = null;
    renderDownloadBadge();
  }
}

function pauseDownloads() {
  for (const task of state.downloadQueue) {
    if (task.status === 'queued') task.status = 'paused';
    if (task.status === 'downloading' && task._ac) { task.status = 'paused'; task._ac.abort(); }
  }
  downloadQueueSave();
  renderDownloadBadge();
  toast('下载队列已暂停');
}

function resumeDownloads() {
  for (const task of state.downloadQueue) if (task.status === 'paused') task.status = 'queued';
  downloadQueueSave();
  renderDownloadBadge();
  pumpDownloads();
  toast('继续下载');
}

function retryDownload(task) {
  if (!task || task.status !== 'error') return;
  task.status = 'queued';
  task.error = '';
  task.progress = 0;
  downloadQueueSave();
  pumpDownloads();
}

function clearFinishedDownloads() {
  const keep = state.downloadQueue.filter(x => !['done', 'canceled'].includes(x.status));
  state.downloadQueue = keep;
  downloadQueueSave();
  renderDownloadBadge();
  if ($('dlList')) renderDownloadQueuePanel();
  toast('已清理完成的下载记录');
}

function removeDownloadTask(task) {
  if (!task) return;
  if (task.status === 'downloading' && task._ac) task._ac.abort();
  state.downloadQueue = state.downloadQueue.filter(x => x.id !== task.id);
  downloadQueueSave();
  renderDownloadBadge();
  // 面板开着的时候要同步重绘，否则会出现「提示已移除、列表里还在」
  renderDownloadQueuePanel();
}

function downloadStatusLabel(task) {
  if (task.status === 'queued') return '排队中';
  if (task.status === 'downloading') return task.progress ? `下载中 ${task.progress}%` : '下载中';
  if (task.status === 'paused') return '已暂停';
  if (task.status === 'done') return task.webdavStatus || '已完成';
  if (task.status === 'error') return '失败';
  return '已取消';
}

function normMatch(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_.,:;'"!?()[\]{}·/\\|]+/g, '').replace(/\s+/g, '');
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label || '请求超时')), ms))
  ]);
}

function mergeExtraLyricRows(rows, text, field = 'tr') {
  const extra = parseLRC(text);
  if (!extra.length) return rows;
  const used = new Set();
  let matched = 0;
  rows.forEach(row => {
    let best = -1, bestDiff = Infinity;
    extra.forEach((line, j) => {
      if (used.has(j)) return;
      const d = Math.abs(line.t - row.t);
      if (d < bestDiff) { bestDiff = d; best = j; }
    });
    if (best >= 0 && bestDiff <= 1.0 && extra[best].text && extra[best].text !== row.text) {
      row[field] = extra[best].text;
      used.add(best);
      matched++;
    }
  });
  // 本地歌词与平台时间轴完全对不上时，按行序兜底，避免有译文却一行都不显示。
  if (!matched) {
    const usable = extra.filter(line => line.text && line.text.trim());
    rows.forEach((row, i) => {
      if (!row[field] && usable[i]) row[field] = usable[i].text;
    });
  }
  return rows;
}

function mergeTranslationRows(rows, transText) {
  return mergeExtraLyricRows(rows, transText, 'tr');
}

function mergeRomaRows(rows, romaText) {
  return mergeExtraLyricRows(rows, romaText, 'roma');
}

/* 把 LRC 里同时间戳的第二行视作译文；也支持单独保存的 transLrc。 */
function buildLyricRows(t) {
  if (!t || !t.lrc) return [];
  const parsed = parseLRC(t.lrc);
  const rows = [];
  for (const row of parsed) {
    const prev = rows[rows.length - 1];
    if (prev && Math.abs(prev.t - row.t) < 0.12) {
      if (row.harmony) {
        if (!prev.harmony) prev.harmony = row.harmony;
        if (!row.text) continue;
      }
      if (row.text && row.text !== prev.text) {
        if (!prev.tr) prev.tr = row.text;
        else if (row.text !== prev.tr) rows.push(row);
      }
    } else if (row.text || row.harmony) {
      rows.push(row);
    }
  }
  if (t.transLrc) mergeTranslationRows(rows, t.transLrc);
  if (t.romaLrc) mergeRomaRows(rows, t.romaLrc);
  return rows;
}

function lrcHasLyrics(lrc) {
  return !!lrc && parseLRC(lrc).some(line => line.text && !/^暂无歌词$/.test(line.text.trim()));
}

function syncLyricTransButton() {
  const btn = $('btnLyricTrans');
  if (!btn) return;
  btn.classList.toggle('on', lyricTransOn);
  btn.setAttribute('aria-pressed', lyricTransOn ? 'true' : 'false');
  btn.title = lyricTransOn ? '关闭歌词翻译' : '显示歌词翻译（自动匹配中文翻译）';
}

function setLyricTrans(on) {
  lyricTransOn = !!on;
  try { localStorage.setItem(LYRIC_TRANS_KEY, lyricTransOn ? '1' : '0'); } catch (e) { /* ignore */ }
  const t = currentTrack();
  if (t) state.lyrics = buildLyricRows(t);
  renderLyrics();
  syncLyricTransButton();
  pushLyricsState(true);
}

function syncLyricRomaButton() {
  const btn = $('btnLyricRoma');
  if (!btn) return;
  btn.classList.toggle('on', lyricRomaOn);
  btn.setAttribute('aria-pressed', lyricRomaOn ? 'true' : 'false');
  btn.title = lyricRomaOn ? '关闭音译歌词' : '显示音译 / 罗马音歌词（自动匹配）';
}

function setLyricRoma(on) {
  lyricRomaOn = !!on;
  try { localStorage.setItem(LYRIC_ROMA_KEY, lyricRomaOn ? '1' : '0'); } catch (e) { /* ignore */ }
  const t = currentTrack();
  if (t) state.lyrics = buildLyricRows(t);
  renderLyrics();
  syncLyricRomaButton();
  pushLyricsState(true);
}

async function neteaseTranslationFor(t) {
  const q = [t.title, t.artist].filter(Boolean).join(' ').trim();
  if (!q) return null;
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Referer: 'https://music.163.com/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36'
  };
  const body = new URLSearchParams({ s: q, type: '1', offset: '0', total: 'true', limit: '8' }).toString();
  const res = await mfHttp('https://music.163.com/api/search/get/web', { method: 'POST', headers, body });
  let data = {};
  try { data = JSON.parse(res.text || '{}'); } catch (e) { return null; }
  const songs = data.result?.songs || data.songs || [];
  const nt = normMatch(t.title), na = normMatch(t.artist);
  const scored = songs.map(s => {
    let score = 0;
    const name = s.name || s.al || '';
    const artist = (s.ar || s.artists || []).map(a => a.name || a).join(' ');
    const nm = normMatch(name), am = normMatch(artist);
    if (nm === nt) score += 100;
    else if (nt && nm.includes(nt)) score += 35;
    if (na && am === na) score += 60;
    else if (na && am.includes(na)) score += 18;
    // 文件名常见「歌名 - 歌手」也可能被读成反过来，双向都算一遍
    let reverse = 0;
    if (nm === na) reverse += 100;
    else if (na && nm.includes(na)) reverse += 35;
    if (nt && am === nt) reverse += 60;
    else if (nt && am.includes(nt)) reverse += 18;
    score = Math.max(score, reverse);
    if (t.duration && s.dt) {
      const d = Math.abs(Number(s.dt) / 1000 - Number(t.duration));
      if (d <= 3) score += 25; else if (d <= 10) score += 8;
    }
    return { s, score };
  }).sort((a, b) => b.score - a.score);
  for (const { s, score } of scored.slice(0, 4)) {
    if (score < 80) continue;
    try {
      const lr = await mfHttp(`https://music.163.com/api/song/lyric?id=${encodeURIComponent(s.id)}&lv=-1&kv=-1&tv=-1&rv=-1&yv=-1`, {
        headers: { Referer: 'https://music.163.com/', 'User-Agent': headers['User-Agent'] }
      });
      const ld = JSON.parse(lr.text || '{}');
      const tr = String(ld.tlyric?.lyric || '').trim();
      const roma = String(ld.romalrc?.lyric || '').trim();
      if ((tr && parseLRC(tr).length) || (roma && parseLRC(roma).length)) {
        return { lrc: tr && parseLRC(tr).length ? tr : null, romaLrc: roma && parseLRC(roma).length ? roma : null, song: s };
      }
    } catch (e) { /* 继续试下一首 */ }
  }
  return null;
}

async function toggleLyricTranslation() {
  const t = currentTrack();
  if (!t) { toast('先选一首歌', true); return; }
  if (!state.lyrics.length) { toast('这首歌还没有歌词，先导入或匹配歌词', true); return; }
  if (lyricTransOn) { setLyricTrans(false); return; }
  if (state.lyrics.some(l => l.tr) || (t.transLrc && parseLRC(t.transLrc).length)) {
    setLyricTrans(true);
    return;
  }
  const btn = $('btnLyricTrans');
  if (btn) btn.disabled = true;
  toast('正在匹配歌词翻译…', false, 0);
  try {
    const found = await neteaseTranslationFor(t);
    if (!found) {
      toast('没有匹配到中文翻译；也可以导入带双语行的 .lrc', true, 4200);
      return;
    }
    if (found.lrc) {
      t.transLrc = found.lrc;
      t.transSource = `网易云翻译 · ${found.song.name || ''}`.trim();
    }
    if (found.romaLrc && !t.romaLrc) {
      t.romaLrc = found.romaLrc;
      t.romaSource = `网易云音译 · ${found.song.name || ''}`.trim();
    }
    await dbPut('tracks', t);
    if (currentTrack()?.id === t.id) {
      state.lyrics = buildLyricRows(t);
      if (found.lrc) setLyricTrans(true);
      else if (found.romaLrc) setLyricRoma(true);
    }
    toast(found.lrc ? `已添加歌词翻译：${found.song.name || t.title}` : `已添加音译歌词：${found.song.name || t.title}`);
  } catch (e) {
    toast('翻译匹配失败：' + (e.message || '网络错误'), true, 4200);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function toggleLyricRoma() {
  const t = currentTrack();
  if (!t) { toast('先选一首歌', true); return; }
  if (!state.lyrics.length) { toast('这首歌还没有歌词，先导入或匹配歌词', true); return; }
  if (lyricRomaOn) { setLyricRoma(false); return; }
  if (state.lyrics.some(l => l.roma) || (t.romaLrc && parseLRC(t.romaLrc).length)) {
    setLyricRoma(true);
    return;
  }
  const btn = $('btnLyricRoma');
  if (btn) btn.disabled = true;
  toast('正在匹配音译歌词…', false, 0);
  try {
    const found = await neteaseTranslationFor(t);
    if (!found?.romaLrc) {
      toast('没有匹配到音译 / 罗马音；也可以导入带音译行的 .lrc', true, 4200);
      return;
    }
    t.romaLrc = found.romaLrc;
    t.romaSource = `网易云音译 · ${found.song.name || ''}`.trim();
    await dbPut('tracks', t);
    if (currentTrack()?.id === t.id) {
      state.lyrics = buildLyricRows(t);
      setLyricRoma(true);
    }
    toast(`已添加音译歌词：${found.song.name || t.title}`);
  } catch (e) {
    toast('音译匹配失败：' + (e.message || '网络错误'), true, 4200);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function lrclibBestLyrics(t) {
  const queries = [`${t?.title || ''} ${t?.artist || ''}`.trim(), t?.title || ''].filter(Boolean);
  let results = [];
  for (const q of queries) {
    const res = await withTimeout(
      fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(12000)
      }),
      14000, '歌词请求超时'
    );
    if (!res.ok) throw new Error(`LRCLIB HTTP ${res.status}`);
    const data = await res.json();
    if (Array.isArray(data) && data.length) { results = data; break; }
  }
  const synced = results.filter(x => x && x.syncedLyrics && !x.instrumental);
  if (!synced.length) return null;
  const nt = normMatch(t?.title), na = normMatch(t?.artist);
  const scored = synced.map(x => {
    let score = 0;
    if (normMatch(x.trackName) === nt) score += 100;
    else if (normMatch(x.trackName).includes(nt) || nt.includes(normMatch(x.trackName))) score += 45;
    if (na && normMatch(x.artistName) === na) score += 60;
    else if (na && (normMatch(x.artistName).includes(na) || na.includes(normMatch(x.artistName)))) score += 20;
    if (t?.duration && x.duration) {
      const d = Math.abs(Number(x.duration) - Number(t.duration));
      if (d <= 2) score += 30;
      else if (d <= 8) score += 10;
      else score -= Math.min(30, d / 10);
    }
    return { x, score };
  }).sort((a, b) => b.score - a.score);
  return scored[0]?.x || null;
}

const remoteLyricsCache = new Map();
function queueRemoteLyricsFallback(t) {
  if (!t?.remote || t._lyricsFallback || lrcHasLyrics(t.lrc)) return;
  const key = `${normMatch(t.title)}|${normMatch(t.artist)}|${Math.round(Number(t.duration) || 0)}`;
  t._lyricsFallback = true;
  const apply = lrc => {
    if (!lrc || lrcHasLyrics(t.lrc)) return;
    t.lrc = lrc;
    t.lrcSource = t.lrcSource || 'LRCLIB · 自动补词';
    if (currentTrack()?.id === t.id) {
      state.lyrics = buildLyricRows(t);
      renderLyrics();
      pushLyricsState(true);
    }
  };
  if (remoteLyricsCache.has(key)) { apply(remoteLyricsCache.get(key)); return; }
  lrclibBestLyrics(t).then(best => {
    const lrc = best?.syncedLyrics || '';
    if (!lrc) return;
    remoteLyricsCache.set(key, lrc);
    if (remoteLyricsCache.size > 24) remoteLyricsCache.delete(remoteLyricsCache.keys().next().value);
    apply(lrc);
  }).catch(() => {});
}

async function fetchOnlineLyrics(t = currentTrack()) {
  if (!t) { toast('先选一首歌', true); return; }
  if (t.remote) { toast('在线曲目请先下载到本地再匹配歌词', true); return; }
  if (t.lrc) {
    const ok = await confirmModal('覆盖现有歌词？', '这首歌已经有歌词，匹配到的新歌词会替换当前歌词和偏移。');
    if (!ok) return;
  }
  toast('正在 LRCLIB 匹配歌词…', false, 0);
  try {
    const best = await lrclibBestLyrics(t);
    if (!best) {
      toast('LRCLIB 没有找到带时间轴的歌词，试试在搜索框手动找，或导入 .lrc', true, 4200);
      return;
    }
    t.lrc = best.syncedLyrics;
    t.lrcOffset = 0;
    t.transLrc = null;
    t.transSource = '';
    t.romaLrc = null;
    t.romaSource = '';
    t.lrcSource = `LRCLIB · ${best.artistName || ''}`.trim();
    await dbPut('tracks', t);
    if (currentTrack()?.id === t.id) {
      state.lyrics = buildLyricRows(t);
      renderLyrics();
      renderAll();
    }
    toast(`已匹配歌词：${best.trackName}${best.artistName ? ' · ' + best.artistName : ''}`);
  } catch (e) {
    toast('歌词匹配失败：' + (e.message || '网络错误'), true, 4200);
  }
}

/* 手动搜词与编辑：LRCLIB 搜索结果先填进编辑器，确认后再落库，避免误点覆盖。 */
async function lrclibSearch(query) {
  const q = String(query || '').trim();
  if (!q) return [];
  const res = await withTimeout(fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(12000)
  }), 14000, '歌词搜索超时');
  if (!res.ok) throw new Error(`LRCLIB HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data) ? data.filter(x => x && (x.syncedLyrics || x.plainLyrics)) : [];
}

function closeLyricsEditor() {
  $('modal').hidden = true;
  $('modal').onclick = null;
  $('modalCard').classList.remove('lyr-edit-card');
}

function openLyricsEditor(t = currentTrack()) {
  if (!t) { toast('先选一首歌', true); return; }
  if (t.remote) { toast('在线曲目请先下载到本地，再手动编辑歌词', true); return; }
  const card = $('modalCard');
  let hits = [];
  let picked = '';
  $('modal').hidden = false;
  card.classList.add('lyr-edit-card');
  card.innerHTML = `
    <h3>歌词搜索与编辑</h3>
    <p>先搜 LRCLIB，选中结果会填进下面的编辑器；确认无误再保存到「${esc(t.title || '当前曲目')}」。保存会覆盖现有歌词和偏移，翻译会一并清空。</p>
    <div class="lyr-edit-search">
      <input type="text" id="lySearchInput" value="${esc(`${t.title || ''} ${t.artist || ''}`.trim())}" placeholder="歌名 歌手，或只写歌名">
      <button class="btn primary" id="lySearchBtn">搜索</button>
    </div>
    <div class="lyr-search-list" id="lySearchList"><div class="lyr-edit-empty">输入关键词后点搜索；也可以直接在下方粘贴 LRC。</div></div>
    <label class="lyr-edit-label" for="lyEditor">歌词文本（支持 [mm:ss.xx] 时间轴）</label>
    <textarea id="lyEditor" class="lyr-editor" spellcheck="false" placeholder="[00:00.00] 第一句歌词&#10;[00:03.20] 第二句歌词">${esc(t.lrc || '')}</textarea>
    <div class="lyr-edit-status" id="lyStatus">${t.lrc ? `当前来源：${esc(t.lrcSource || '本地歌词')}` : '当前还没有歌词。'}</div>
    <div class="modal-actions">
      <button class="btn" data-clear>清空歌词</button>
      <button class="btn" data-close>取消</button>
      <button class="btn primary" data-save>保存到这首</button>
    </div>`;
  const list = $('lySearchList');
  const editor = $('lyEditor');
  const status = $('lyStatus');
  const setHits = () => {
    if (!hits.length) { list.innerHTML = '<div class="lyr-edit-empty">没有找到可用歌词，换个关键词，或直接粘贴 LRC。</div>'; return; }
    list.innerHTML = hits.slice(0, 12).map((hit, i) => `
      <div class="lyr-hit">
        <div class="lyr-hit-main"><b>${esc(hit.trackName || '未命名')}</b>
          <span>${esc(hit.artistName || '未知歌手')}${hit.albumName ? ' · ' + esc(hit.albumName) : ''}${hit.duration ? ' · ' + fmtTime(Number(hit.duration)) : ''}</span>
        </div>
        <span class="lyr-hit-tag">${hit.syncedLyrics ? '带时间轴' : '纯文本'}</span>
        <button class="mini-link" data-use="${i}">用这首</button>
      </div>`).join('');
  };
  const search = async () => {
    const q = $('lySearchInput').value.trim();
    if (!q) { toast('先输入歌名或歌手', true); return; }
    $('lySearchBtn').disabled = true;
    status.textContent = '正在搜索 LRCLIB…';
    try {
      hits = await lrclibSearch(q);
      setHits();
      status.textContent = hits.length ? `找到 ${hits.length} 条，点「用这首」填入编辑器。` : 'LRCLIB 没有返回歌词。';
    } catch (e) {
      hits = [];
      setHits();
      status.textContent = '搜索失败：' + (e.message || '网络错误');
    } finally {
      $('lySearchBtn').disabled = false;
    }
  };
  $('lySearchBtn').onclick = search;
  $('lySearchInput').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); search(); } };
  list.onclick = e => {
    const b = e.target.closest('[data-use]');
    if (!b) return;
    const hit = hits[Number(b.dataset.use)];
    if (!hit) return;
    const text = hit.syncedLyrics || hit.plainLyrics || '';
    editor.value = text;
    picked = `LRCLIB · ${hit.artistName || '手动搜索'}`;
    status.textContent = `已填入：${hit.trackName || ''}${hit.artistName ? ' · ' + hit.artistName : ''}${hit.syncedLyrics ? '（带时间轴）' : '（纯文本）'}。确认后点保存。`;
    editor.focus();
    editor.scrollTop = 0;
  };
  card.querySelector('[data-clear]').onclick = () => { editor.value = ''; picked = '手动清空'; status.textContent = '编辑器已清空，保存后这首歌将没有歌词。'; };
  card.querySelector('[data-close]').onclick = closeLyricsEditor;
  card.querySelector('[data-save]').onclick = async () => {
    const text = editor.value.trim();
    t.lrc = text;
    t.lrcOffset = 0;
    t.transLrc = null;
    t.transSource = '';
    t.romaLrc = null;
    t.romaSource = '';
    t.lrcSource = picked || (text ? '手动编辑' : '');
    try {
      await dbPut('tracks', t);
      if (currentTrack()?.id === t.id) {
        state.lyrics = buildLyricRows(t);
        renderLyrics();
        renderAll();
        pushLyricsState(true);
      }
      closeLyricsEditor();
      toast(text ? '歌词已保存到这首曲目' : '已清空这首曲目的歌词');
    } catch (e) {
      toast('歌词保存失败：' + (e.message || '数据库写入失败'), true);
    }
  };
  $('modal').onclick = e => { if (e.target === $('modal')) closeLyricsEditor(); };
  setTimeout(() => $('lySearchInput')?.focus(), 60);
}

function blobToDataURL(blob) {
  return new Promise(resolve => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => resolve('');
    fr.readAsDataURL(blob);
  });
}

async function fetchOnlineCover(t = currentTrack()) {
  if (!t) { toast('先选一首歌', true); return; }
  if (t.remote) { toast('在线曲目请先下载到本地再补封面', true); return; }
  toast('正在 iTunes 匹配封面和专辑信息…', false, 0);
  try {
    const term = [t.title, t.artist].filter(Boolean).join(' ').trim();
    const res = await withTimeout(
      fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=8`, {
        signal: AbortSignal.timeout(12000)
      }),
      14000, '封面请求超时'
    );
    if (!res.ok) throw new Error(`iTunes HTTP ${res.status}`);
    const data = await res.json();
    const results = Array.isArray(data.results) ? data.results : [];
    const nt = normMatch(t.title), na = normMatch(t.artist);
    const scored = results.map(x => {
      let score = 0;
      if (normMatch(x.trackName) === nt) score += 100;
      else if (normMatch(x.trackName).includes(nt) || nt.includes(normMatch(x.trackName))) score += 40;
      if (na && normMatch(x.artistName) === na) score += 60;
      else if (na && (normMatch(x.artistName).includes(na) || na.includes(normMatch(x.artistName)))) score += 20;
      return { x, score };
    }).sort((a, b) => b.score - a.score);
    const best = scored[0]?.x;
    if (!best || !best.artworkUrl100) { toast('iTunes 没有找到匹配封面', true); return; }
    let img = String(best.artworkUrl100).replace(/\/100x100bb(-\d+)?\./, '/600x600bb$1.');
    let stored = img;
    try {
      const ir = await withTimeout(fetch(img, { mode: 'cors' }), 12000, '封面图片超时');
      if (ir.ok) {
        const blob = await ir.blob();
        if (blob.size > 0 && blob.size < 3 * 1024 * 1024) stored = await blobToDataURL(blob);
      }
    } catch (e) { /* 跨域拿不到就直接存远程 URL */ }
    t.cover = stored || img;
    t.colors = hashPalette(t.title || 'cover');
    if (!t.album && best.collectionName) t.album = best.collectionName;
    if (!t.year && best.releaseDate) t.year = String(best.releaseDate).slice(0, 4);
    await dbPut('tracks', t);
    renderAll();
    toast(`已补封面：${best.trackName || t.title}${best.collectionName ? ' · ' + best.collectionName : ''}`);
  } catch (e) {
    toast('封面匹配失败：' + (e.message || '网络错误'), true, 4200);
  }
}

function cmpVersion(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map(n => Number(n) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map(n => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function fmtUpdateSize(n) {
  const v = Number(n) || 0;
  if (!v) return '';
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.round(v / 1024)} KB`;
}

function mobilePlatform() {
  const cap = window.Capacitor;
  if (cap?.isNativePlatform?.()) {
    const p = cap.getPlatform?.();
    if (p === 'android' || p === 'ios') return p;
  }
  const ua = String(navigator.userAgent || '').toLowerCase();
  if (ua.includes('android')) return 'android';
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  return '';
}

function capacitorPlugin(name) {
  const cap = window.Capacitor;
  if (!cap) return null;
  if (cap.Plugins?.[name]) return cap.Plugins[name];
  try {
    return typeof cap.registerPlugin === 'function' ? cap.registerPlugin(name) : null;
  } catch (e) {
    return null;
  }
}

/* ---- 手机端在线更新：启动静默检查、抽屉入口、角标 ---- */
const UPDATE_CHECK_AT_KEY = 'liuli-update-check-at';
const UPDATE_PENDING_KEY = 'liuli-update-pending';
const UPDATE_SEEN_KEY = 'liuli-update-seen';
const UPDATE_CHECK_EVERY = 6 * 3600 * 1000;

function updateDom() {
  return { tab: $('tabMine'), row: $('btnUpdate'), badge: $('updateBadge'), banner: $('updateBanner'), bannerVer: $('updateBannerVer') };
}

function clearUpdateBadge() {
  const { tab, row, badge, banner } = updateDom();
  if (tab) tab.classList.remove('has-update');
  if (row) row.classList.remove('has-update');
  if (badge) badge.textContent = 'v' + APP_VERSION;
  if (banner) banner.hidden = true;
}

function markUpdateAvailable(latest) {
  const { tab, row, badge, banner, bannerVer } = updateDom();
  if (!latest) { clearUpdateBadge(); return; }
  if (tab) tab.classList.add('has-update');
  if (row) row.classList.add('has-update');
  if (badge) badge.textContent = '新版 v' + latest;
  if (bannerVer) bannerVer.textContent = 'v' + latest;
  if (banner) banner.hidden = false;
}

function readPendingUpdate() {
  try { return JSON.parse(localStorage.getItem(UPDATE_PENDING_KEY) || 'null'); } catch (e) { return null; }
}

function writePendingUpdate(data) {
  try {
    if (data?.hasUpdate) localStorage.setItem(UPDATE_PENDING_KEY, JSON.stringify({ latest: data.latest, notes: data.notes || '' }));
    else localStorage.removeItem(UPDATE_PENDING_KEY);
  } catch (e) { /* 无痕模式忽略 */ }
}

async function autoCheckMobileUpdate(force = false) {
  if (!mobilePlatform()) return;
  const cached = readPendingUpdate();
  if (cached?.latest) markUpdateAvailable(cached.latest);

  let last = 0;
  try { last = Number(localStorage.getItem(UPDATE_CHECK_AT_KEY) || 0); } catch (e) { /* 忽略 */ }
  if (!force && Date.now() - last < UPDATE_CHECK_EVERY) return;

  let data = null;
  try { data = await fetchMobileUpdateManifest(); } catch (e) { data = null; }
  if (!data?.ok) return;
  try { localStorage.setItem(UPDATE_CHECK_AT_KEY, String(Date.now())); } catch (e) { /* 忽略 */ }

  state.pendingUpdate = data.hasUpdate ? data : null;
  writePendingUpdate(data);
  markUpdateAvailable(data.hasUpdate ? data.latest : '');

  if (data.hasUpdate) {
    let seen = '';
    try { seen = localStorage.getItem(UPDATE_SEEN_KEY) || ''; } catch (e) { /* 忽略 */ }
    if (seen !== data.latest) {
      try { localStorage.setItem(UPDATE_SEEN_KEY, data.latest); } catch (e) { /* 忽略 */ }
      setTimeout(() => {
        toast(`发现新版本 v${data.latest}，可到「我的 · 检查更新」里安装`, false, 6500);
      }, 1200);
    }
  }
}

/* ---- 桌面端在线更新：启动静默检查，有新版直接后台下载并拉起安装 ---- */
const DESKTOP_UPDATE_AT_KEY = 'liuli-desktop-update-at';
const DESKTOP_UPDATE_AUTO_KEY = 'liuli-desktop-auto-update';
const DESKTOP_UPDATE_EVERY = 6 * 3600 * 1000;

function desktopUpdateHost() {
  return window.liuliDesktop && window.liuliDesktop.checkUpdate ? window.liuliDesktop : null;
}

function desktopAutoUpdateEnabled() {
  try { return localStorage.getItem(DESKTOP_UPDATE_AUTO_KEY) !== '0'; } catch (e) { return true; }
}

function setDesktopAutoUpdate(on) {
  try { localStorage.setItem(DESKTOP_UPDATE_AUTO_KEY, on ? '1' : '0'); } catch (e) { /* 忽略 */ }
}

// 启动后调用：静默查一次最新版本（6 小时内不重复），有新版就自动下载并安装。
// 任何一步失败都只写日志，不弹错误——开机不该被网络问题打扰。
async function autoCheckDesktopUpdate(force = false, preset = null) {
  const host = desktopUpdateHost();
  if (!host || mobilePlatform()) return null;
  if (!force && !desktopAutoUpdateEnabled()) return null;
  if (!force) {
    let last = 0;
    try { last = Number(localStorage.getItem(DESKTOP_UPDATE_AT_KEY) || 0); } catch (e) { /* 忽略 */ }
    if (last && Date.now() - last < DESKTOP_UPDATE_EVERY) return null;
  }
  let data = preset;
  if (!data) {
    try { data = await host.checkUpdate(); } catch (e) { data = null; }
  }
  if (!data || !data.ok) return null;
  try { localStorage.setItem(DESKTOP_UPDATE_AT_KEY, String(Date.now())); } catch (e) { /* 忽略 */ }
  if (!data.hasUpdate) return data;
  const asset = chooseUpdateAsset(data);
  if (!asset) {
    toast(`发现新版本 v${data.latest}，但当前平台还没有可用安装包`, false, 4200);
    return data;
  }
  toast(`发现新版本 v${data.latest}，正在后台下载并安装…`, false, 3200);
  await checkForUpdates(false, data, { autoStart: true });
  return data;
}

async function openUpdateSheet() {
  let data = state.pendingUpdate;
  if (!data?.ok) {
    const { badge } = updateDom();
    if (badge) badge.textContent = '检查中…';
    try { data = await fetchMobileUpdateManifest(); } catch (e) { data = null; }
  }
  if (!data?.ok) {
    clearUpdateBadge();
    toast('检查更新失败，请确认网络后重试', true, 3600);
    return;
  }
  state.pendingUpdate = data.hasUpdate ? data : null;
  writePendingUpdate(data);
  markUpdateAvailable(data.hasUpdate ? data.latest : '');
  await checkForUpdates(true, data);
  // 面板已经打开过，红点先收掉；新版提示留在抽屉行里
  const { tab } = updateDom();
  if (tab) tab.classList.remove('has-update');
}

function updateAssetRows(asset, platform) {  if (!asset || !asset.url) return [];
  return [{
    ...asset,
    platform,
    name: asset.name || `liuli-music-${platform}`,
    size: Number(asset.size) || 0,
    routes: Array.isArray(asset.routes) ? asset.routes.filter(r => r?.url) : []
  }];
}

async function fetchMobileUpdateManifest() {
  let best = null;
  let bestVersion = '';
  for (const url of MOBILE_UPDATE_MANIFESTS) {
    try {
      const res = await withTimeout(fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } }), 7000, '更新清单超时');
      if (!res.ok) continue;
      const raw = await res.json();
      const latest = String(raw.version || raw.tag || '').replace(/^v/i, '');
      if (!latest) continue;
      if (best && cmpVersion(latest, bestVersion) <= 0) continue;
      best = raw;
      bestVersion = latest;
    } catch (e) { /* 换下一条线路 */ }
  }
  if (!best) return null;
  const assets = [
    ...updateAssetRows(best.assets?.android, 'android'),
    ...updateAssetRows(best.assets?.ios, 'ios')
  ];
  return {
    ok: true,
    current: APP_VERSION,
    latest: bestVersion,
    hasUpdate: cmpVersion(bestVersion, APP_VERSION) > 0,
    url: best.releaseUrl || `https://github.com/wj5666619/liuli-music/releases/tag/${best.tag || ('v' + bestVersion)}`,
    name: best.name || '',
    notes: best.notes || '',
    publishedAt: best.publishedAt || '',
    assets,
    manifest: true
  };
}

function updateRouteCandidates(asset) {
  const routes = [{ label: 'GitHub 直连', url: asset.url, domestic: false }];
  for (const r of asset.routes || []) {
    if (!r?.url || routes.some(x => x.url === r.url)) continue;
    routes.push({ label: r.label || '备用线路', url: r.url, domestic: !!r.domestic });
  }
  return routes;
}

async function probeUpdateRoute(route) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4500);
  const start = performance.now();
  try {
    const res = await fetch(route.url, {
      method: 'GET',
      headers: { Range: 'bytes=0-0' },
      cache: 'no-store',
      signal: ctrl.signal
    });
    const ok = res.ok || res.status === 206;
    if (!ok) return null;
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) return null;
    const len = Number(res.headers.get('content-length')) || 0;
    try { ctrl.abort(); } catch (e) { /* ignore */ }
    const ms = performance.now() - start;
    return { ...route, ms, len, ok: true };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function prefersDomesticRoutes() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    return /^(Asia\/(Shanghai|Chongqing|Urumqi|Hong_Kong|Taipei|Macau))$/.test(tz) || /^Asia\//.test(tz);
  } catch (e) { return true; }
}

async function chooseUpdateRoute(asset) {
  const routes = updateRouteCandidates(asset);
  if (!mobilePlatform()) return routes[0];
  if (routes.length === 1) return routes[0];
  const results = await Promise.all(routes.map(probeUpdateRoute));
  const ok = results.filter(Boolean).sort((a, b) => a.ms - b.ms);
  if (ok.length) return ok[0];
  return prefersDomesticRoutes()
    ? (routes.find(r => r.domestic) || routes[0])
    : routes[0];
}


function chooseUpdateAsset(data) {
  if (data?.asset?.url) return data.asset;
  const list = Array.isArray(data?.assets) ? data.assets : [];
  const find = part => list.find(a => String(a?.name || '').toLowerCase().includes(part));
  const mobile = mobilePlatform();
  if (mobile === 'android') return find('.apk') || null;
  if (mobile === 'ios') return find('.ipa') || null;
  const ua = String(navigator.userAgent || '').toLowerCase();
  if (ua.includes('windows')) return find('win-x64-setup.exe') || find('win-x64-portable.exe') || null;
  if (ua.includes('mac os') || ua.includes('macintosh')) {
    return find(ua.includes('arm64') ? 'arm64.dmg' : '-x64.dmg') || find('.dmg') || null;
  }
  if (ua.includes('linux')) return find('.appimage') || find('.deb') || null;
  return null;
}

function cleanUpdateNotes(raw) {
  return String(raw || '')
    .replace(/\r/g, '')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/```[a-zA-Z0-9_-]*/g, '')
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function checkForUpdates(manual = true, preloaded = null, opts = {}) {
  let data;
  try {
    if (preloaded?.ok) {
      data = preloaded;
    } else if (window.liuliDesktop?.checkUpdate) {
      data = await window.liuliDesktop.checkUpdate();
    } else {
      const mobile = mobilePlatform();
      if (mobile) {
        data = await fetchMobileUpdateManifest();
      }
      if (!data) {
        const res = await withTimeout(fetch(RELEASE_API, {
          headers: { Accept: 'application/vnd.github+json' }
        }), 12000, '更新检查超时');
        if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
        const rel = await res.json();
        const latest = String(rel.tag_name || '').replace(/^v/i, '');
        data = {
          ok: true, current: APP_VERSION, latest,
          hasUpdate: cmpVersion(latest, APP_VERSION) > 0,
          url: rel.html_url, name: rel.name, notes: rel.body || '', publishedAt: rel.published_at,
          assets: (rel.assets || []).map(a => ({ name: a.name, size: a.size, url: a.browser_download_url }))
        };
      }
    }
  } catch (e) {
    toast('检查更新失败：' + (e.message || '网络错误'), true, 3600);
    return;
  }
  if (!data || !data.ok) {
    toast(data?.error || '检查更新失败', true, 3600);
    return;
  }
  const has = data.hasUpdate;
  const asset = has ? chooseUpdateAsset(data) : null;
  const mobile = mobilePlatform();
  const assetLabel = !asset ? '当前平台暂无安装包'
    : mobile === 'android' ? '下载新版 APK'
    : mobile === 'ios' ? '下载新版 IPA'
    : '下载并安装';
  const installHint = mobile === 'ios'
    ? '下载后用 AltStore / Sideloadly 自签安装'
    : mobile === 'android'
      ? '下载后允许安装未知应用即可更新'
      : '下载后请运行安装包';
  const card = $('modalCard');
  $('modal').hidden = false;
  card.innerHTML = `
    <h3>${has ? '发现新版本' : '已经是最新版本'}</h3>
    ${has
      ? `<div class="update-vers"><span class="uv">当前 v${esc(data.current || APP_VERSION)}</span><span class="uv-arrow">→</span><span class="uv new">最新 v${esc(data.latest)}</span></div>`
      : `<p>当前版本 <strong>v${esc(data.current || APP_VERSION)}</strong></p>`}
    ${has ? `<div class="update-notes">${esc(cleanUpdateNotes(data.notes).slice(0, 1400))}</div>` : '<p class="muted">没有需要更新的内容。</p>'}
    ${has ? `<div class="update-progress" data-update-progress hidden>
      <div class="update-bar"><i data-update-bar style="width:0%"></i></div>
      <span class="update-status" data-update-status>准备下载…</span>
    </div>
    <p class="update-hint">${esc(installHint)}${asset?.size ? ` · 安装包 ${esc(fmtUpdateSize(asset.size))}` : ''}</p>` : ''}
    ${!mobile && has ? `<label class="update-auto"><input type="checkbox" data-auto-update${desktopAutoUpdateEnabled() ? ' checked' : ''}><span>每次启动时自动检查，有新版直接后台更新</span></label>` : ''}
    <div class="modal-actions">
      <button class="btn" data-cancel>关闭</button>
      ${has ? `<button class="btn primary" data-update-install${asset ? '' : ' disabled'}>${assetLabel}</button>` : ''}
    </div>`;
  const notes = card.querySelector('.update-notes');
  if (notes) notes.scrollTop = 0;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; };
  const cancel = card.querySelector('[data-cancel]');
  let downloading = false;
  let userCancelled = false;
  const dismiss = async () => {
    if (downloading) {
      downloading = false;
      userCancelled = true;
      try { await window.liuliDesktop?.cancelUpdate?.(); } catch (e) {}
    }
    close();
  };
  cancel.onclick = dismiss;
  const install = card.querySelector('[data-update-install]');
  const progress = card.querySelector('[data-update-progress]');
  const bar = card.querySelector('[data-update-bar]');
  const status = card.querySelector('[data-update-status]');
  const setProgress = (pct, text) => {
    if (progress) progress.hidden = false;
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    if (status) status.textContent = text;
  };
  if (install && asset) install.onclick = async () => {
    let target = asset;
    if (mobile) {
      install.disabled = true;
      install.textContent = '正在选择线路…';
      setProgress(0, '正在测试国内 / 海外更新线路…');
      target = await chooseUpdateRoute(asset);
      setProgress(0, `已选线路：${target.label}，正在打开系统浏览器…`);
      const nativeBrowser = capacitorPlugin('Browser');
      if (nativeBrowser?.open) {
        try {
          await nativeBrowser.open({ url: target.url });
          install.textContent = mobile === 'ios' ? '已在浏览器打开 IPA' : '已在浏览器打开 APK';
          setProgress(0, `${target.label} · ${asset.name}${asset.size ? ` · ${fmtUpdateSize(asset.size)}` : ''}，${installHint}`);
        } catch (e) {
          install.disabled = false;
          setProgress(0, `打开系统浏览器失败：${e.message || '未知错误'}`);
          toast('打开系统浏览器失败：' + (e.message || '未知错误'), true, 3600);
        }
        return;
      }
    }
    if (!window.liuliDesktop?.downloadUpdate) {
      const a = document.createElement('a');
      a.href = target.url;
      a.download = target.name;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      install.disabled = true;
      install.textContent = mobile ? '已开始下载新版安装包' : '已开始下载安装包';
      setProgress(0, `浏览器正在下载 ${target.name}${target.size ? ` · ${fmtUpdateSize(target.size)}` : ''}，${installHint}`);
      return;
    }
    install.disabled = true;
    downloading = true;
    userCancelled = false;
    install.textContent = '正在下载…';
    setProgress(0, `正在测速并选择最快线路…`);
    window.liuliDesktop.onUpdateProgress(p => {
      if (!p || userCancelled) return;
      if (p.phase === 'probe') {
        if (p.route) setProgress(0, `已选线路 ${p.route} · ${fmtUpdateSize(p.speed)}/s，开始分片下载…`);
        else setProgress(0, `正在测试 ${p.routes || 1} 条线路${p.proxy ? '（走系统代理）' : ''}…`);
        return;
      }
      if (p.phase === 'verify') { setProgress(100, '下载完成，正在校验 SHA256…'); return; }
      if (p.phase !== 'download') return;
      const pct = p.total ? Math.round((p.received / p.total) * 100) : 0;
      const rate = p.speed > 0 ? ` · ${fmtUpdateSize(p.speed)}/s` : '';
      const route = p.route ? ` · ${p.route}` : '';
      const workers = p.workers ? ` · ${p.workers} 线程` : '';
      setProgress(pct, `正在下载 ${pct}% · ${fmtUpdateSize(p.received)}${p.total ? ` / ${fmtUpdateSize(p.total)}` : ''}${rate}${route}${workers}`);
    });
    try {
      const dl = await window.liuliDesktop.downloadUpdate({ url: asset.url, name: asset.name, size: asset.size });
      if (userCancelled || dl.cancelled) throw new Error('已取消下载');
      if (!dl.ok) throw new Error(dl.error || '下载失败');
      setProgress(100, dl.verified ? 'SHA256 校验通过，正在启动安装程序…' : `${dl.warning || '未校验更新包'}，正在启动安装程序…`);
      install.textContent = '正在安装…';
      const inst = await window.liuliDesktop.installUpdate(dl.path);
      if (!inst.ok) throw new Error(inst.error || '启动安装程序失败');
      status.textContent = '安装程序已启动，应用即将退出；安装完成后重新打开即可。';
      install.textContent = '更新中…';
    } catch (e) {
      downloading = false;
      install.disabled = false;
      if (!userCancelled) cancel.disabled = false;
      install.textContent = mobile ? '重新下载新版安装包' : '重新下载并安装';
      if (userCancelled || e.message === '已取消下载') {
        setProgress(0, '已取消下载');
        return;
      }
      setProgress(0, `自动更新失败：${e.message || '未知错误'}`);
      toast(`自动更新失败：${e.message || '未知错误'}`, true, 4200);
    }
  };
  const autoBox = card.querySelector('[data-auto-update]');
  if (autoBox) autoBox.onchange = () => setDesktopAutoUpdate(autoBox.checked);
  // 启动自动更新：面板一出就点「下载并安装」，用户关掉面板即视为取消
  if (install && asset && opts.autoStart && !mobile) {
    setProgress(0, '开始自动更新…');
    setTimeout(() => { if (!install.disabled) install.click(); }, 400);
  }
  $('modal').onclick = e => { if (e.target === $('modal')) dismiss(); };
  if (!manual) toast(has ? `有新版本 v${data.latest}` : '当前已是最新版本');
}

/* ----- 插件运行时 ----- */
function execPlugin(def) {
  const captured = [];
  const api = {
    registerSource(s) {
      if (!s || typeof s !== 'object') throw new Error('registerSource 需要一个对象');
      if (!s.id) throw new Error('音源缺少 id');
      captured.push(s);
    },
    meta(m) { if (m && typeof m === 'object') Object.assign(def.meta, m); }
  };
  if (def.risk?.high && !def.riskAccepted) throw new Error(`插件包含高风险 API（${def.risk.labels.join('、')}），已阻止执行`);
  const shield = pluginGlobalShield(api);
  const fn = new Function('liuli', 'console', 'window', 'globalThis', 'self', 'document', 'localStorage', 'process', 'fetch', 'Function',
    `"use strict";\n${def.code}\n//# sourceURL=plugin-${def.id}.js`);
  fn(api, console, shield, shield, shield, undefined, undefined, undefined, safePluginFetch, undefined);
  return captured;
}

/* ----- MusicFree 插件兼容层 -----
 * MusicFree 插件是 CommonJS 模块；这里提供最小模块系统与常用依赖：
 * axios / cheerio / crypto-js / dayjs / he / webdav。
 * 代码仍在主页面执行，权限与琉璃插件相同，只安装可信来源。 */
function isMusicFreePlugin(code) {
  return !code.includes('liuli.registerSource') &&
    (/module\.exports|exports\./.test(code)) &&
    /platform\s*:|search\s*\(|getMediaSource/.test(code);
}

function mfB64(s) {
  try { return btoa(unescape(encodeURIComponent(String(s || '')))); } catch (e) { return ''; }
}

function mfProxyURL(url, headers = {}, userAgent = '') {
  if (!/^https?:\/\//i.test(url)) return url;
  if (!window.liuliDesktop?.isDesktop) return url;
  const h = { ...(headers || {}) };
  if (userAgent) h['User-Agent'] = userAgent;
  if (!Object.keys(h).length) return url;
  return `${location.origin}/__liuli_proxy?url=${encodeURIComponent(url)}&h=${encodeURIComponent(mfB64(JSON.stringify(h)))}`;
}

function mfCoverURL(url) {
  const s = String(url || '');
  if (!s) return '';
  if (/hdslb\.com|bilibili\.com|bilivideo\.cn/i.test(s)) {
    return mfProxyURL(s, {
      Referer: 'https://www.bilibili.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
    });
  }
  return s;
}

async function mfHttp(url, opts = {}) {
  if (!/^https?:\/\//i.test(url)) throw new Error('只支持 http(s) 地址');
  if (window.liuliDesktop?.fetchText) {
    const r = await window.liuliDesktop.fetchText({
      url,
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body,
      cookie: opts.cookie,
      timeout: opts.timeout || 30000
    });
    if (!r?.ok) throw new Error(r?.error || '网络请求失败');
    return r;
  }
  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers: opts.headers || {},
    body: opts.body,
    signal: AbortSignal.timeout(opts.timeout || 30000)
  });
  const text = await res.text();
  return {
    ok: true,
    status: res.status,
    text,
    headers: Object.fromEntries(res.headers.entries()),
    cookies: []
  };
}

function mfAxiosRequest(config = {}) {
  let url = String(config.url || '');
  if (config.baseURL) {
    try { url = new URL(url, config.baseURL).href; } catch (e) { /* keep */ }
  }
  if (config.params && typeof config.params === 'object') {
    const u = new URL(url);
    for (const [k, v] of Object.entries(config.params)) {
      if (v == null) continue;
      if (Array.isArray(v)) v.forEach(x => u.searchParams.append(k, String(x)));
      else u.searchParams.set(k, String(v));
    }
    url = u.href;
  }
  const headers = { ...(config.headers || {}) };
  let body = config.data;
  if (body != null && typeof body === 'object' && !(body instanceof FormData) && !(body instanceof URLSearchParams) && !(body instanceof ArrayBuffer)) {
    body = JSON.stringify(body);
    if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json';
  }
  return mfHttp(url, {
    method: String(config.method || 'get').toUpperCase(),
    headers,
    body: typeof body === 'string' || body instanceof URLSearchParams ? body : undefined,
    timeout: config.timeout || 30000
  }).then(res => {
    let data = res.text;
    const ct = String((res.headers || {})['content-type'] || '');
    if (config.responseType !== 'text' && (ct.includes('json') || /^[\s]*[\[{]/.test(data))) {
      try { data = JSON.parse(data); } catch (e) { /* keep text */ }
    }
    const response = {
      data,
      status: res.status,
      statusText: '',
      headers: res.headers || {},
      config,
      request: null
    };
    const validate = config.validateStatus || (s => s >= 200 && s < 300);
    if (!validate(res.status)) {
      const err = new Error(`Request failed with status code ${res.status}`);
      err.response = response;
      err.config = config;
      err.isAxiosError = true;
      throw err;
    }
    return response;
  });
}

function mfAxiosCreate(defaults = {}) {
  const instance = (a, b) => {
    let config;
    if (typeof a === 'string') config = { ...(b || {}), url: a };
    else config = { ...(a || {}) };
    return mfAxiosRequest({ ...defaults, ...config, headers: { ...(defaults.headers || {}), ...(config.headers || {}) } });
  };
  instance.request = cfg => mfAxiosRequest({ ...defaults, ...cfg, headers: { ...(defaults.headers || {}), ...(cfg.headers || {}) } });
  instance.get = (url, cfg = {}) => instance(url, { ...cfg, method: 'get' });
  instance.delete = (url, cfg = {}) => instance(url, { ...cfg, method: 'delete' });
  instance.head = (url, cfg = {}) => instance(url, { ...cfg, method: 'head' });
  instance.options = (url, cfg = {}) => instance(url, { ...cfg, method: 'options' });
  instance.post = (url, data, cfg = {}) => instance(url, { ...cfg, method: 'post', data });
  instance.put = (url, data, cfg = {}) => instance(url, { ...cfg, method: 'put', data });
  instance.patch = (url, data, cfg = {}) => instance(url, { ...cfg, method: 'patch', data });
  instance.create = d => mfAxiosCreate({ ...defaults, ...(d || {}) });
  instance.defaults = defaults;
  instance.interceptors = {
    request: { use() {}, eject() {} },
    response: { use() {}, eject() {} }
  };
  instance.default = instance;
  return instance;
}

/* cheerio 的最小 DOM 实现：绝大多数 MusicFree 插件只用到这些选择器与取值方法 */
function mfCheerio(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  const isEl = n => n && n.nodeType === 1;
  function wrap(nodes) {
    const arr = (Array.isArray(nodes) ? nodes : [nodes]).filter(Boolean);
    const q = {
      length: arr.length,
      toArray: () => arr.slice(),
      get: i => (i == null ? arr.slice() : arr[i]),
      eq: i => wrap([arr[i]]),
      first: () => wrap(arr.slice(0, 1)),
      last: () => wrap(arr.slice(-1)),
      find: sel => wrap(arr.flatMap(el => [...el.querySelectorAll(sel)])),
      children: sel => wrap(arr.flatMap(el => [...el.children].filter(c => !sel || c.matches(sel)))),
      parent: () => wrap(arr.map(el => el.parentElement).filter(Boolean)),
      parents: () => wrap(arr.flatMap(el => { const out = []; let p = el.parentElement; while (p) { out.push(p); p = p.parentElement; } return out; })),
      closest: sel => wrap(arr.map(el => el.closest(sel)).filter(Boolean)),
      next: () => wrap(arr.map(el => el.nextElementSibling).filter(Boolean)),
      prev: () => wrap(arr.map(el => el.previousElementSibling).filter(Boolean)),
      siblings: () => wrap(arr.flatMap(el => [...el.parentElement?.children || []].filter(c => c !== el))),
      each: fn => { arr.forEach((el, i) => fn.call(q, i, el)); return q; },
      map: fn => {
        const out = arr.map((el, i) => fn.call(q, i, el)).filter(v => v != null);
        return { length: out.length, get: i => out[i], toArray: () => out.slice(), map: f => out.map(f) };
      },
      filter: fn => wrap(arr.filter((el, i) => typeof fn === 'function' ? fn.call(q, i, el) : el.matches(fn))),
      not: sel => wrap(arr.filter(el => !el.matches(sel))),
      is: sel => arr.some(el => el.matches(sel)),
      has: sel => wrap(arr.filter(el => el.querySelector(sel))),
      text: v => {
        if (v == null) return arr.map(el => el.textContent || '').join('');
        arr.forEach(el => { el.textContent = String(v); });
        return q;
      },
      html: v => {
        if (v == null) return arr[0]?.innerHTML || '';
        arr.forEach(el => { el.innerHTML = String(v); });
        return q;
      },
      attr: (name, v) => {
        if (v == null) return arr[0]?.getAttribute(name) ?? undefined;
        arr.forEach(el => el.setAttribute(name, String(v)));
        return q;
      },
      removeAttr: name => { arr.forEach(el => el.removeAttribute(name)); return q; },
      val: v => {
        if (v == null) return arr[0]?.value ?? '';
        arr.forEach(el => { el.value = String(v); });
        return q;
      },
      hasClass: cls => arr.some(el => el.classList.contains(cls)),
      addClass: cls => { arr.forEach(el => el.classList.add(...String(cls).split(/\s+/))); return q; },
      removeClass: cls => { if (!cls) arr.forEach(el => el.removeAttribute('class')); else arr.forEach(el => el.classList.remove(...String(cls).split(/\s+/))); return q; },
      toggleClass: cls => { arr.forEach(el => el.classList.toggle(cls)); return q; },
      css: (k, v) => {
        if (v == null) return arr[0] ? getComputedStyle(arr[0])[k] : '';
        arr.forEach(el => { el.style[k] = v; });
        return q;
      },
      prop: (k, v) => {
        if (v == null) return arr[0]?.[k];
        arr.forEach(el => { el[k] = v; });
        return q;
      },
      data: (k, v) => {
        if (v == null) return arr[0]?.dataset?.[k];
        arr.forEach(el => { el.dataset[k] = String(v); });
        return q;
      },
      remove: () => { arr.forEach(el => el.remove()); return q; },
      append: v => { arr.forEach(el => { el.insertAdjacentHTML('beforeend', typeof v === 'string' ? v : v?.outerHTML || ''); }); return q; },
      prepend: v => { arr.forEach(el => { el.insertAdjacentHTML('afterbegin', typeof v === 'string' ? v : v?.outerHTML || ''); }); return q; },
      before: v => { arr.forEach(el => { el.insertAdjacentHTML('beforebegin', typeof v === 'string' ? v : v?.outerHTML || ''); }); return q; },
      after: v => { arr.forEach(el => { el.insertAdjacentHTML('afterend', typeof v === 'string' ? v : v?.outerHTML || ''); }); return q; },
      replaceWith: v => { arr.forEach(el => { el.outerHTML = typeof v === 'string' ? v : v?.outerHTML || ''; }); return q; },
      clone: () => wrap(arr.map(el => el.cloneNode(true)))
    };
    arr.forEach((el, i) => { if (!(i in q)) q[i] = el; });
    return q;
  }
  function select(selector, ctx = doc) {
    if (typeof selector !== 'string') {
      if (selector?.nodeType) return wrap([selector]);
      if (Array.isArray(selector)) return wrap(selector);
      return wrap([]);
    }
    const s = selector.trim();
    if (!s) return wrap([]);
    if (s.startsWith('<') && s.endsWith('>')) {
      const t = doc.createElement('template');
      t.innerHTML = s;
      return wrap([...t.content.children]);
    }
    let nodes = [];
    let rest = s;
    let eq = null;
    const eqm = rest.match(/:eq\((-?\d+)\)/);
    if (eqm) { eq = Number(eqm[1]); rest = rest.replace(eqm[0], ''); }
    const contains = rest.match(/:contains\((['"]?)(.*?)\1\)/);
    if (contains) { rest = rest.replace(contains[0], ''); }
    rest = rest.replace(/:first/g, ':nth-child(1)').replace(/:last/g, ':last-child');
    try { nodes = [...ctx.querySelectorAll(rest || '*')]; } catch (e) { nodes = []; }
    if (contains) nodes = nodes.filter(n => (n.textContent || '').includes(contains[2]));
    if (eq != null) nodes = eq < 0 ? nodes.slice(eq) : [nodes[eq]].filter(Boolean);
    return wrap(nodes);
  }
  const $ = (a, b) => {
    if (typeof a === 'function') { setTimeout(() => a($), 0); return wrap([]); }
    return select(a, b || doc);
  };
  $.html = (el) => el ? (el.outerHTML ?? String(el)) : doc.documentElement.outerHTML;
  $.root = () => wrap([doc.documentElement]);
  $.contains = (a, b) => a?.contains?.(b);
  $.parseHTML = h => { const t = doc.createElement('template'); t.innerHTML = String(h || ''); return [...t.content.children]; };
  return $;
}

/* ---------------- MusicFree webdav 模块适配 ----------------
 * 官方 WebDAV 插件只用到 createClient / getDirectoryContents / getFileDownloadLink。
 * 桌面端经主进程发 PROPFIND，避开浏览器 CORS；下载地址把 Basic Auth 登记下来，
 * 播放时由 mfProxyURL 带上 Authorization，私有 WebDAV 也能放。
 */
const webdavPluginAuth = new Map();
const WEBDAV_AUTH_TYPE = { Password: 'password', NoAuth: 'noauth', Anonymous: 'anonymous' };

function mfWebdavB64(user, pass) {
  try { return 'Basic ' + btoa(unescape(encodeURIComponent(`${user || ''}:${pass || ''}`))); }
  catch (e) { return ''; }
}

function mfWebdavUrl(base, path = '') {
  const root = String(base || '').replace(/\/+$/, '') + '/';
  const raw = String(path || '').trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  try { return new URL(raw.replace(/^\/+/, ''), root).href; }
  catch (e) { return root; }
}

function mfWebdavPath(base, href) {
  try {
    const root = new URL(String(base || '').replace(/\/+$/, '') + '/');
    const url = new URL(String(href || '/'), root);
    let path = decodeURIComponent(url.pathname || '/');
    let rootPath = decodeURIComponent(root.pathname || '/').replace(/\/+$/, '');
    if (rootPath && path.startsWith(rootPath)) path = path.slice(rootPath.length);
    return path.startsWith('/') ? path : '/' + path;
  } catch (e) { return String(href || '/'); }
}

function mfWebdavMime(name) {
  const ext = extOf(String(name || '').split('?')[0]).toLowerCase();
  const map = { mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4', m4b: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/opus', wav: 'audio/wav', webm: 'audio/webm' };
  return map[ext] || 'application/octet-stream';
}

function mfWebdavAuthFor(url) {
  const raw = String(url || '');
  if (!raw) return '';
  const clean = raw.split('#')[0];
  return webdavPluginAuth.get(clean) || webdavPluginAuth.get(clean.replace(/\/+$/, '')) || '';
}

async function mfWebdavRequest(method, url, body, headers = {}) {
  const h = { ...(headers || {}) };
  if (window.liuliDesktop?.webdavRequest) {
    const r = await window.liuliDesktop.webdavRequest({ method, url, headers: h, body });
    if (!r?.ok) throw new Error(r?.error || `WebDAV ${method} 失败`);
    return r;
  }
  const res = await fetch(url, { method, headers: h, body: body == null ? undefined : body });
  const text = await res.text();
  if (!res.ok) throw new Error(`WebDAV ${method} 失败：HTTP ${res.status}`);
  return { ok: true, status: res.status, text, headers: Object.fromEntries(res.headers.entries()) };
}

function mfWebdavClient(baseURL, options = {}) {
  const base = String(baseURL || '').trim();
  if (!base) throw new Error('WebDAV 地址为空');
  const authType = options.authType || WEBDAV_AUTH_TYPE.Password;
  const auth = authType !== WEBDAV_AUTH_TYPE.NoAuth && options.username
    ? mfWebdavB64(options.username, options.password)
    : '';
  const authHeaders = auth ? { Authorization: auth } : {};
  const request = (method, path, body, headers = {}) => mfWebdavRequest(method, mfWebdavUrl(base, path), body, { ...authHeaders, ...headers });

  const parseListing = (xml, path) => {
    const doc = new DOMParser().parseFromString(String(xml || ''), 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('WebDAV 返回的目录不是有效 XML');
    const nodes = [...doc.getElementsByTagName('*')];
    const responses = nodes.filter(n => n.localName === 'response');
    const target = path === '/' ? '/' : path.replace(/\/+$/, '');
    return responses.map(res => {
      const desc = [...res.getElementsByTagName('*')];
      const hrefEl = desc.find(n => n.localName === 'href');
      const prop = desc.find(n => n.localName === 'prop') || res;
      const child = tag => {
        const list = [...prop.getElementsByTagName('*')];
        const el = list.find(n => n.localName === tag);
        return el ? String(el.textContent || '').trim() : '';
      };
      const filename = mfWebdavPath(base, hrefEl?.textContent || '');
      const isDir = [...desc].some(n => n.localName === 'collection');
      const mime = (child('getcontenttype') || mfWebdavMime(filename)).toLowerCase();
      return {
        filename,
        basename: filename.split('/').filter(Boolean).pop() || '/',
        type: isDir ? 'directory' : 'file',
        mime,
        size: Number(child('getcontentlength')) || 0,
        lastmod: child('getlastmodified') || '',
        etag: child('getetag') || ''
      };
    }).filter(item => item.filename && !(item.type === 'directory' && (item.filename === target || item.filename.replace(/\/+$/, '') === target)));
  };

  return {
    async getDirectoryContents(path = '/') {
      const res = await request('PROPFIND', path, null, { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' });
      return parseListing(res.text, path);
    },
    getFileDownloadLink(path) {
      const url = mfWebdavUrl(base, path);
      if (auth) {
        webdavPluginAuth.set(url, auth);
        webdavPluginAuth.set(url.replace(/\/+$/, ''), auth);
      }
      return url;
    },
    async getFileContents(path) {
      const res = await request('GET', path, null, {});
      return res.text;
    },
    async putFileContents(path, data, options = {}) {
      const body = typeof data === 'string' ? data : String(data ?? '');
      const res = await request('PUT', path, body, { 'Content-Type': options.contentType || 'application/octet-stream' });
      return res.ok;
    },
    async exists(path) {
      try {
        const res = await request('PROPFIND', path, null, { Depth: '0' });
        return res.status >= 200 && res.status < 300;
      } catch (e) { return false; }
    },
    async createDirectory(path) {
      const res = await request('MKCOL', path, null, {});
      return res.ok;
    },
    async deleteFile(path) {
      const res = await request('DELETE', path, null, {});
      return res.ok;
    }
  };
}

function mfWebdavModule() {
  return {
    AuthType: WEBDAV_AUTH_TYPE,
    createClient: (url, options) => mfWebdavClient(url, options)
  };
}

function mfRequire(name) {
  if (name === 'axios') return mfAxiosCreate();
  if (name === 'cheerio') return { load: mfCheerio };
  if (name === 'crypto-js') {
    if (!window.CryptoJS) throw new Error('MusicFree 插件需要 crypto-js，但内置加密库没有加载');
    return window.CryptoJS;
  }
  if (name === 'dayjs') {
    if (!window.dayjs) throw new Error('MusicFree 插件需要 dayjs，但内置日期库没有加载');
    return window.dayjs;
  }
  if (name === 'he') {
    if (!window.he) throw new Error('MusicFree 插件需要 he，但内置转义库没有加载');
    return window.he;
  }
  if (name === 'big-integer') {
    if (!window.bigInt) throw new Error('MusicFree 插件需要 big-integer，但内置大整数库没有加载');
    return window.bigInt;
  }
  if (name === 'qs') {
    if (!window.Qs) throw new Error('MusicFree 插件需要 qs，但内置查询串库没有加载');
    return window.Qs;
  }
  if (name === 'webdav') return mfWebdavModule();
  throw new Error(`MusicFree 插件依赖「${name}」暂未内置`);
}

function pluginAccountVariables(def) {
  const label = `${def?.name || ''} ${def?.url || ''} ${def?.id || ''} ${def?.meta?.name || ''}`.toLowerCase();
  const platform = /kugou|酷狗/.test(label) ? 'kugou'
    : /qqmusic|qq音乐|y\.qq|qq\.com/.test(label) ? 'qq'
    : /netease|网易云|music\.163/.test(label) ? 'netease'
    : '';
  if (!platform) return {};
  const acc = accountFor(platform);
  if (!acc?.cookie) return {};
  const vars = { cookie: acc.cookie, Cookie: acc.cookie };
  if (platform === 'netease') {
    vars.MUSIC_U = cookieValue(acc.cookie, 'MUSIC_U');
    vars.__csrf = cookieValue(acc.cookie, '__csrf');
    vars.userId = acc.userId || '';
  } else if (platform === 'qq') {
    vars.uin = qqUinFromCookie(acc.cookie);
    vars.qqmusic_key = cookieValue(acc.cookie, 'qqmusic_key', 'qm_keyst');
  } else {
    vars.userid = acc.userId || cookieValue(acc.cookie, 'userid', 'KugouID', 'kugouid');
    vars.token = cookieValue(acc.cookie, 'token', 'KgAuthToken', 'kugou_token');
  }
  return vars;
}

const PLUGIN_RISK_RULES = [
  { re: /require\s*\(\s*['"](?:node:)?(?:fs|child_process|electron|original-fs|os|net|http|https|path|process)['"]/, label: 'Node / Electron 模块', high: true },
  { re: /window\.liuliDesktop|liuliDesktop/, label: '桌面主进程桥', high: true },
  { re: /ipcRenderer|contextBridge|desktopCapturer/, label: 'Electron IPC', high: true },
  { re: /\beval\s*\(|new\s+Function\s*\(|Function\s*\(\s*['"]/, label: '动态代码执行', high: true },
  { re: /\bprocess\s*(?:\.|\[)/, label: 'Node process', high: true },
  { re: /\bchild_process\b|execSync|spawnSync/, label: '子进程调用', high: true },
  { re: /document\.cookie|localStorage|sessionStorage|indexedDB/, label: 'Cookie / 本地存储', high: false },
  { re: /\bfetch\s*\(\s*['"]file:/, label: '本地文件读取', high: true },
  { re: /\bWebSocket\b|\bEventSource\b|\bWorker\b/, label: '后台连接 / 线程', high: false }
];

function pluginSecurityScan(code) {
  const findings = [];
  for (const rule of PLUGIN_RISK_RULES) if (rule.re.test(code)) findings.push({ label: rule.label, high: !!rule.high });
  const high = findings.some(f => f.high) || findings.length >= 3;
  return { findings, high, labels: findings.map(f => f.label) };
}

function safePluginFetch(input, init) {
  const url = String(typeof input === 'string' ? input : input?.url || '');
  if (!/^https?:\/\//i.test(url) && !/^data:/i.test(url)) throw new Error('插件只能访问 http(s) 或 data 地址');
  // 不许插件碰本机/内网服务（防止扫描本地端口或改本机接口）
  if (/^https?:\/\/(?:localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(url)) {
    throw new Error('插件不能访问本机或内网地址');
  }
  return fetch(input, init);
}

function pluginGlobalShield(liuli) {
  const allow = {
    liuli,
    console,
    setTimeout, clearTimeout, setInterval, clearInterval,
    atob, btoa, URL, URLSearchParams, TextEncoder, TextDecoder, crypto,
    fetch: safePluginFetch, AbortController, AbortSignal, Blob, File, FormData,
    XMLHttpRequest, DOMParser, structuredClone, queueMicrotask
  };
  const denied = new Set(['liuliDesktop', 'require', 'process', 'Buffer', 'global', 'root', 'top', 'parent', 'opener', 'electron', 'ipcRenderer', 'localStorage', 'sessionStorage', 'indexedDB', 'document', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker', 'eval', 'Function']);
  return new Proxy(allow, {
    get(t, k) {
      if (k === Symbol.unscopables) return undefined;
      if (k === 'window' || k === 'globalThis' || k === 'self') return t;
      if (denied.has(k)) return undefined;
      return t[k];
    },
    set(t, k, v) { if (denied.has(k)) return true; t[k] = v; return true; }
  });
}

async function confirmPluginRisk(name, risk) {
  if (!risk?.findings?.length) return true;
  const lines = risk.labels.join('、');
  return confirmModal('插件请求较高权限', `「${name || '这个插件'}」包含：${lines}。插件会在琉璃页面内执行，建议只安装你信任的作者；继续安装吗？`);
}

function execMusicFreePlugin(def) {
  const module = { exports: {} };
  const env = {
    getUserVariables: () => ({ ...(def.userVariables && typeof def.userVariables === 'object' ? def.userVariables : {}), ...pluginAccountVariables(def) }),
    getUserVariable: k => {
      const vars = { ...(def.userVariables || {}), ...pluginAccountVariables(def) };
      return vars[k] || '';
    },
    appVersion: APP_VERSION,
    os: 'web',
    lang: 'zh-CN',
    capabilities: { structuredLyric: true }
  };
  if (def.risk?.high && !def.riskAccepted) throw new Error(`插件包含高风险 API（${def.risk.labels.join('、')}），已阻止执行`);
  const liuliApi = window.liuli || {};
  const shield = pluginGlobalShield(liuliApi);
  const fn = new Function('module', 'exports', 'require', 'env', 'console', 'liuli',
    'window', 'globalThis', 'self', 'document', 'localStorage', 'sessionStorage', 'indexedDB', 'process', 'fetch', 'XMLHttpRequest', 'WebSocket', 'Function',
    `"use strict";\n${def.code}\n//# sourceURL=musicfree-${def.id}.js`);
  fn(module, module.exports, mfRequire, env, console, liuliApi,
    shield, shield, shield, undefined, undefined, undefined, undefined, undefined, safePluginFetch, XMLHttpRequest, undefined, undefined);
  let plugin = module.exports;
  if (plugin && plugin.default && (plugin.default.platform || plugin.default.search || plugin.default.getMediaSource)) plugin = plugin.default;
  if (!plugin || typeof plugin !== 'object') throw new Error('MusicFree 插件没有导出对象');
  if (!plugin.search && !plugin.getMediaSource && !plugin.getMusicInfo) throw new Error('MusicFree 插件没有 search / getMediaSource');
  return plugin;
}

function mfItemFromPlugin(item, plugin, sourceId) {
  const id = item?.id ?? item?.songId ?? item?.bvid ?? item?.hash ?? item?.mid ?? uid();
  const rawArtist = item?.artist ?? item?.artists ?? item?.singer ?? item?.author ?? '';
  const artist = Array.isArray(rawArtist) ? rawArtist.map(a => (typeof a === 'string' ? a : a?.name || '')).filter(Boolean).join(' / ') : (rawArtist?.name || rawArtist || '');
  const rawAlbum = item?.album ?? item?.albumName ?? item?.albumname ?? '';
  const album = typeof rawAlbum === 'string' ? rawAlbum : (rawAlbum?.name || '');
  const rawCover = item?.artwork ?? item?.cover ?? item?.pic ?? item?.coverUrl ?? item?.albumArt ?? '';
  const cover = typeof rawCover === 'string' ? rawCover : (rawCover?.url || '');
  let duration = Number(item?.duration ?? item?.interval ?? 0);
  if (!duration && typeof item?.durationText === 'string' && item.durationText.includes(':')) {
    const p = item.durationText.split(':').map(Number);
    duration = (p[0] || 0) * 60 + (p[1] || 0);
  }
  const platform = String(item?.platform || plugin.platform || 'MusicFree');
  let pageUrl = String(item?.pageUrl || '');
  if (!pageUrl && /bilibili/i.test(platform)) {
    if (item?.bvid) pageUrl = `https://www.bilibili.com/video/${item.bvid}`;
    else if (item?.aid) pageUrl = `https://www.bilibili.com/video/av${item.aid}`;
  }
  return {
    id: String(id),
    title: String(item?.title || item?.name || item?.songname || '未命名'),
    artist: String(artist || ''),
    album: String(album || ''),
    duration: Number.isFinite(duration) ? duration : 0,
    cover: mfCoverURL(cover),
    format: String(item?.format || '').toUpperCase() || '',
    platform,
    pageUrl,
    mfItem: item,
    needsResolve: true,
    url: `mf://${encodeURIComponent(sourceId)}/${encodeURIComponent(String(id))}`
  };
}

function mfLyricStamp(ms) {
  const centis = Math.max(0, Math.round((Number(ms) || 0) / 10));
  const m = Math.floor(centis / 6000);
  const s = Math.floor((centis % 6000) / 100);
  const cs = centis % 100;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function mfRawText(value) {
  if (typeof value === 'string') {
    const text = value.replace(/\s+/g, ' ').trim();
    return { text, segments: null };
  }
  if (!Array.isArray(value)) return { text: '', segments: null };
  const segments = [];
  for (const raw of value) {
    if (!raw) continue;
    const text = String(raw.text ?? '');
    if (!text) continue;
    const start = Number(raw.start);
    segments.push({ text, start: Number.isFinite(start) ? start : null });
  }
  const text = segments.map(segment => segment.text).join('').trim();
  return { text, segments: segments.some(segment => segment.start != null) ? segments : null };
}

function mfStructuredLineLrc(line, key = 'original') {
  const start = Number(line?.start);
  if (!Number.isFinite(start) || start < 0) return '';
  const { text, segments } = mfRawText(line?.[key]);
  if (!text) return '';
  const body = segments
    ? segments.map(segment => `${segment.start != null ? `<${mfLyricStamp(segment.start)}>` : ''}${segment.text}`).join('')
    : text;
  // MusicFree 1.0 用 isBackground 标记和声 / 叠句，转成琉音能解析的行首标记。
  // 译文和音译只带纯文本，避免把和声标记混进翻译行。
  const prefix = key === 'original' && line?.isBackground === true ? '【和声】' : '';
  return `[${mfLyricStamp(start)}]${prefix}${body}`;
}

/* 把 MusicFree 的结构化歌词（lines，毫秒 + 片段）转成琉璃已经能渲染的增强 LRC。 */
function mfLyricPayload(raw) {
  if (typeof raw === 'string') return { lrc: raw, transLrc: null };
  if (!raw || typeof raw !== 'object') return { lrc: null, transLrc: null };
  const lines = Array.isArray(raw.lines) ? raw.lines : null;
  if (lines?.length) {
    const lrc = lines.map(line => mfStructuredLineLrc(line, 'original')).filter(Boolean).join('\n');
    const trans = lines.map(line => mfStructuredLineLrc(line, 'translation')).filter(Boolean).join('\n');
    const roma = lines.map(line => mfStructuredLineLrc(line, 'romanization') || mfStructuredLineLrc(line, 'romaji')).filter(Boolean).join('\n');
    if (lrc) {
      const topTranslation = typeof raw.translation === 'string' ? raw.translation : null;
      const topRoma = typeof raw.romalrc === 'string' ? raw.romalrc
        : (typeof raw.romanization === 'string' ? raw.romanization
          : (typeof raw.roma === 'string' ? raw.roma : null));
      return { lrc, transLrc: trans || topTranslation, romaLrc: roma || topRoma };
    }
  }
  const lrc = typeof raw.rawLrc === 'string' ? raw.rawLrc
    : (typeof raw.lyric === 'string' ? raw.lyric : (typeof raw.lrc === 'string' ? raw.lrc : null));
  const transLrc = typeof raw.translation === 'string' ? raw.translation
    : (typeof raw.transLrc === 'string' ? raw.transLrc : (typeof raw.tlyric === 'string' ? raw.tlyric : null));
  const romaLrc = typeof raw.romalrc === 'string' ? raw.romalrc
    : (typeof raw.romanization === 'string' ? raw.romanization
      : (typeof raw.roma === 'string' ? raw.roma
        : (typeof raw.romaji === 'string' ? raw.romaji : (typeof raw.romaLrc === 'string' ? raw.romaLrc : null))));
  return { lrc, transLrc, romaLrc };
}

function mfPluginMethod(plugin, ...names) {
  for (const name of names) {
    if (plugin && typeof plugin[name] === 'function') return plugin[name].bind(plugin);
  }
  return null;
}

function mfResultRows(res, ...keys) {
  if (Array.isArray(res)) return res;
  for (const key of keys) {
    if (Array.isArray(res?.[key])) return res[key];
  }
  if (Array.isArray(res?.data)) return res.data;
  return [];
}

function mfEntityFromPlugin(item, kind, plugin, sourceId) {
  const raw = item || {};
  const id = String(raw.id ?? raw.songId ?? raw.playlistId ?? raw.albumId ?? raw.artistId ?? raw.mid ?? uid());
  const rawCover = raw.artwork ?? raw.cover ?? raw.pic ?? raw.coverUrl ?? raw.avatar ?? '';
  const cover = mfCoverURL(typeof rawCover === 'string' ? rawCover : (rawCover?.url || ''));
  const rawArtist = raw.artist ?? raw.artists ?? raw.singer ?? '';
  const artist = Array.isArray(rawArtist)
    ? rawArtist.map(a => (typeof a === 'string' ? a : a?.name || '')).filter(Boolean).join(' / ')
    : (rawArtist?.name || rawArtist || '');
  const count = Number(raw.playCount ?? raw.trackCount ?? raw.musicCount ?? raw.songCount ?? 0);
  return {
    id,
    kind,
    title: String(raw.title || raw.name || raw.albumName || '未命名'),
    artist: String(artist || ''),
    cover,
    description: String(raw.description || raw.desc || ''),
    count: Number.isFinite(count) ? count : 0,
    platform: String(raw.platform || plugin.platform || 'MusicFree'),
    mfItem: raw,
    sourceId,
    url: `mfentity://${encodeURIComponent(sourceId)}/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`
  };
}

function musicFreeSource(def, plugin) {
  const sourceId = `${def.id}:mf`;
  const name = String(plugin.platform || plugin.title || def.name || 'MusicFree 音源');
  const rawSupportedTypes = Array.isArray(plugin.supportedSearchType)
    ? plugin.supportedSearchType.map(t => String(t).toLowerCase())
    : [];
  const supportedTypes = () => {
    return rawSupportedTypes.length ? rawSupportedTypes.map(t => t === 'sheet' ? 'playlist' : t) : ['music'];
  };
  const canSearch = type => {
    const types = supportedTypes();
    return !types.length || types.includes(type) || (type === 'playlist' && types.includes('sheet'));
  };
  const searchPage = async (q, page = 1, type = 'music') => {
    if (typeof plugin.search !== 'function') throw new Error('这个 MusicFree 插件不支持搜索');
    if (!canSearch(type)) throw new Error(`这个 MusicFree 插件不支持${({ music: '单曲', album: '专辑', artist: '歌手', playlist: '歌单' })[type] || type}搜索`);
    const wireType = type === 'playlist' && rawSupportedTypes.includes('sheet') && !rawSupportedTypes.includes('playlist') ? 'sheet' : type;
    const res = await withTimeout(Promise.resolve(plugin.search.call(plugin, String(q || ''), Math.max(1, Number(page) || 1), wireType)), MF_SEARCH_TIMEOUT, `${name}搜索超时`);
    return { raw: mfResultRows(res), isEnd: res?.isEnd !== false };
  };
  const detailPage = async (kind, item, page = 1, artistType = 'music') => {
    const methodName = kind === 'album' ? 'getAlbumInfo'
      : kind === 'playlist' ? ['getPlaylistInfo', 'getMusicSheetInfo']
        : kind === 'artist' ? 'getArtistWorks'
          : kind === 'top' ? 'getTopListDetail' : '';
    const method = Array.isArray(methodName) ? mfPluginMethod(plugin, ...methodName) : mfPluginMethod(plugin, methodName);
    if (!method) throw new Error(`这个 MusicFree 插件没有提供${{ album: '专辑', playlist: '歌单', artist: '歌手', top: '榜单' }[kind] || kind}详情`);
    const rawItem = item?.mfItem || item;
    const res = kind === 'artist'
      ? await withTimeout(Promise.resolve(method(rawItem, Math.max(1, Number(page) || 1), artistType)), MF_SEARCH_TIMEOUT, `${name}读取歌手作品超时`)
      : await withTimeout(Promise.resolve(method(rawItem, Math.max(1, Number(page) || 1))), MF_SEARCH_TIMEOUT, `${name}读取详情超时`);
    const rows = mfResultRows(res, 'musicList', 'data');
    return {
      raw: rows,
      isEnd: res?.isEnd !== false,
      info: res?.albumItem || res?.playlistItem || res?.sheetItem || res?.topListItem || null
    };
  };

  return {
    id: 'mf',
    name,
    desc: `${plugin.author || 'MusicFree 插件'}${plugin.version ? ` · v${plugin.version}` : ''} · 单文件兼容`,
    platform: String(plugin.platform || ''),
    mf: true,
    searchOnly: true,
    _mfDef: def,
    _mfPlugin: plugin,
    mfTypes: supportedTypes,
    async search(q) {
      const res = await searchPage(q, 1, 'music');
      return res.raw.map(item => mfItemFromPlugin(item, plugin, sourceId));
    },
    async searchType(q, page, type) {
      const res = await searchPage(q, page, type);
      return {
        isEnd: res.isEnd,
        data: res.raw.map(item => type === 'music'
          ? mfItemFromPlugin(item, plugin, sourceId)
          : mfEntityFromPlugin(item, type, plugin, sourceId))
      };
    },
    async album(item, page) {
      const res = await detailPage('album', item, page);
      return { isEnd: res.isEnd, data: res.raw.map(x => mfItemFromPlugin(x, plugin, sourceId)), info: res.info ? mfEntityFromPlugin({ ...(item?.mfItem || {}), ...res.info, id: res.info.id || item?.id }, 'album', plugin, sourceId) : null };
    },
    async playlist(item, page) {
      const res = await detailPage('playlist', item, page);
      return { isEnd: res.isEnd, data: res.raw.map(x => mfItemFromPlugin(x, plugin, sourceId)), info: res.info ? mfEntityFromPlugin({ ...(item?.mfItem || {}), ...res.info, id: res.info.id || item?.id }, 'playlist', plugin, sourceId) : null };
    },
    async artist(item, page, type = 'music') {
      const res = await detailPage('artist', item, page, type);
      return {
        isEnd: res.isEnd,
        data: res.raw.map(x => type === 'album'
          ? mfEntityFromPlugin(x, 'album', plugin, sourceId)
          : mfItemFromPlugin(x, plugin, sourceId))
      };
    },
    async topLists() {
      const method = mfPluginMethod(plugin, 'getTopLists');
      if (!method) throw new Error('这个 MusicFree 插件没有提供排行榜');
      const raw = await withTimeout(Promise.resolve(method()), MF_SEARCH_TIMEOUT, `${name}读取排行榜超时`);
      const groups = Array.isArray(raw) ? raw : (Array.isArray(raw?.data) ? raw.data : []);
      return groups.map(group => ({
        title: String(group?.title || ''),
        data: (Array.isArray(group?.data) ? group.data : []).map(item => mfEntityFromPlugin(item, 'top', plugin, sourceId))
      })).filter(group => group.data.length);
    },
    async topDetail(item, page) {
      const res = await detailPage('top', item, page);
      return { isEnd: res.isEnd, data: res.raw.map(x => mfItemFromPlugin(x, plugin, sourceId)) };
    },
    async recommendTags() {
      const method = mfPluginMethod(plugin, 'getRecommendPlaylistTags', 'getRecommendSheetTags');
      if (!method) throw new Error('这个 MusicFree 插件没有提供推荐歌单');
      const raw = await withTimeout(Promise.resolve(method()), MF_SEARCH_TIMEOUT, `${name}读取推荐标签超时`);
      const pinned = Array.isArray(raw?.pinned) ? raw.pinned : [];
      const groups = Array.isArray(raw?.data) ? raw.data : [];
      return {
        pinned: pinned.map(tag => ({ id: String(tag?.id ?? ''), title: String(tag?.title || '') })).filter(tag => tag.id !== ''),
        groups: groups.map(group => ({
          title: String(group?.title || ''),
          data: (Array.isArray(group?.data) ? group.data : []).map(tag => ({ id: String(tag?.id ?? ''), title: String(tag?.title || '') })).filter(tag => tag.id !== '')
        })).filter(group => group.data.length)
      };
    },
    async recommendSheets(tag, page = 1) {
      const method = mfPluginMethod(plugin, 'getRecommendPlaylistsByTag', 'getRecommendSheetsByTag');
      if (!method) throw new Error('这个 MusicFree 插件没有提供推荐歌单');
      const res = await withTimeout(Promise.resolve(method(tag, Math.max(1, Number(page) || 1))), MF_SEARCH_TIMEOUT, `${name}读取推荐歌单超时`);
      return {
        isEnd: res?.isEnd !== false,
        data: mfResultRows(res, 'data').map(item => mfEntityFromPlugin(item, 'playlist', plugin, sourceId))
      };
    },
    async info(t) {
      const method = mfPluginMethod(plugin, 'getMusicInfo');
      if (!method || !t?.mfItem) return null;
      try {
        const raw = await withTimeout(Promise.resolve(method(t.mfItem)), MF_SEARCH_TIMEOUT, `${name}读取歌曲信息超时`);
        return raw && typeof raw === 'object' ? mfItemFromPlugin({ ...t.mfItem, ...raw, id: raw.id || t.mfItem.id }, plugin, sourceId) : null;
      } catch (e) { return null; }
    },
    async importItem(url) {
      const method = mfPluginMethod(plugin, 'importMusicItem');
      if (!method) throw new Error('这个 MusicFree 插件不支持单曲链接导入');
      const raw = await withTimeout(Promise.resolve(method(String(url || ''))), MF_SEARCH_TIMEOUT, `${name}导入单曲超时`);
      if (!raw || typeof raw !== 'object') throw new Error('链接没有解析到单曲');
      return mfItemFromPlugin(raw, plugin, sourceId);
    },
    async resolve(t) {
      if (!t?.mfItem) throw new Error('MusicFree 曲目信息已失效');
      if (typeof plugin.getMediaSource !== 'function') throw new Error('这个 MusicFree 插件没有 getMediaSource');
      const qmap = { lossless: 'super', high: 'high', medium: 'standard', low: 'low' };
      const pref = t.mfQuality && t.mfQuality !== 'auto' ? t.mfQuality : state.mfQuality;
      const wanted = pref === 'auto' ? 'high' : (qmap[pref] || 'high');
      /* 高音质经常返回 .mgg / .mflac 这种加密容器，播放器根本解不了。
       * 先按用户偏好取，再自动降到 standard / low 换普通 MP3，
       * 别把加密地址当成“已取到源”交给播放器。 */
      const qualities = [...new Set([wanted, 'standard', 'low', 'high'].filter(Boolean))];
      let media = null;
      let rejected = '';
      for (const q of qualities) {
        let got = null;
        try { got = await plugin.getMediaSource.call(plugin, t.mfItem, q); } catch (e) { got = null; }
        if (!got?.url) continue;
        if (isPreviewStreamUrl(got.url)) { rejected = '这个音源只提供 30 秒试听'; continue; }
        if (isUnsupportedStreamUrl(got.url)) { rejected = `音源返回了播放器不支持的加密格式（${extOf(String(got.url).split('?')[0]) || '未知'}）`; continue; }
        media = got;
        break;
      }
      if (!media?.url) throw new Error(rejected || '音源没有返回播放地址（可能是会员 / 付费 / 下架曲目）');
      let lrc = lrcHasLyrics(t.lrc) ? t.lrc : null;
      let transLrc = t.transLrc || null;
      let romaLrc = t.romaLrc || null;
      if (!lrc) {
        // 新插件把 KRC / QRC 这类逐字歌词放在 getWordByWordLyric 或 lines 里；
        // 先取逐字版，失败再退回普通 LRC，避免多打一次取词请求。
        const methods = ['getWordByWordLyric', 'getLyric'];
        for (const method of methods) {
          if (typeof plugin[method] !== 'function') continue;
          try {
            const raw = await plugin[method].call(plugin, t.mfItem);
            const payload = mfLyricPayload(raw);
            // 有的插件会把「暂无歌词」也包成 LRC，或返回解析不出行的结构化数据；
            // 这种结果不能挡住后面的 getLyric / LRCLIB 兜底。
            if (lrcHasLyrics(payload.lrc)) {
              lrc = payload.lrc;
              transLrc = payload.transLrc || transLrc;
              romaLrc = payload.romaLrc || romaLrc;
              break;
            }
          } catch (e) { /* 换下一个歌词方法，失败不影响播放 */ }
        }
      }
      const mediaHeaders = { ...(media.headers || {}) };
      const wdAuth = mfWebdavAuthFor(media.url);
      if (wdAuth && !mediaHeaders.Authorization) mediaHeaders.Authorization = wdAuth;
      const playUrl = mfProxyURL(media.url, mediaHeaders, media.userAgent || '');
      return {
        url: playUrl,
        lrc,
        transLrc,
        romaLrc,
        quality: media.quality || '',
        format: extOf(String(media.url).split('?')[0]).toUpperCase() || t.format || ''
      };
    },
    async importSheet(url) {
      const clean = String(url || '');
      let rows = [];
      const method = mfPluginMethod(plugin, 'importPlaylist', 'importMusicSheet');
      if (method) {
        try {
          const res = await method(clean);
          rows = mfResultRows(res, 'musicList', 'data');
        } catch (e) { /* 单视频等链接继续走下面的兜底 */ }
      }
      if (!rows.length && /bilibili/i.test(String(plugin.platform || '')) && /bilibili\.com|b23\.tv/i.test(clean)) {
        const bv = clean.match(/BV[0-9A-Za-z]+/)?.[0] || '';
        if (bv) {
          const res = await mfHttp(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bv)}`, {
            headers: { Referer: 'https://www.bilibili.com/', 'User-Agent': 'Mozilla/5.0' }
          });
          const data = JSON.parse(res.text)?.data;
          if (data?.bvid) {
            rows = [{
              id: data.bvid, aid: data.aid, bvid: data.bvid, cid: data.cid || data.pages?.[0]?.cid,
              title: data.title, artist: data.owner?.name || '', artwork: data.pic,
              duration: Number(data.duration) || 0, pageUrl: `https://www.bilibili.com/video/${data.bvid}`
            }];
          }
        }
      }
      if (!rows.length) throw new Error('这个链接没有解析到曲目');
      return rows.map(item => mfItemFromPlugin(item, plugin, sourceId));
    },
    async commentsPage(t, page = 1) {
      if (!t?.mfItem || typeof plugin.getMusicComments !== 'function') throw new Error('这个音源没有提供评论');
      const res = await withTimeout(Promise.resolve(plugin.getMusicComments.call(plugin, t.mfItem, Math.max(1, Number(page) || 1))), MF_SEARCH_TIMEOUT, `${name}读取评论超时`);
      const rows = Array.isArray(res) ? res : (res?.comments || res?.data || []);
      return {
        isEnd: res?.isEnd !== false,
        data: (Array.isArray(rows) ? rows : []).map(c => ({
          id: String(c.id || ''),
          user: String(c.nickName || c.userName || c.user || '匿名'),
          avatar: mfCoverURL(c.avatar),
          text: String(c.comment || c.content || ''),
          like: Number(c.like || 0),
          time: Number(c.createAt || c.time || 0),
          location: String(c.location || '')
        }))
      };
    },
    async comments(t) {
      return (await this.commentsPage(t, 1)).data;
    }
  };
}

async function mapLimit(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await worker(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

const MF_SEARCH_TIMEOUT = 10000;
const MF_RESOLVE_TIMEOUT = 12000;

function mfRetryableError(e) {
  /* 超时不重试：同一个慢接口再等一轮只会把“0:00”拖得更久，
   * 首包慢交给后面的候选音源并行接管。 */
  return /network|failed to fetch|fetch failed|连接|socket|ECONN|ENOTFOUND|ETIMEDOUT|503|502|429/i.test(String(e?.message || e || ''));
}

async function mfRetryOnce(fn, label) {
  try { return await fn(); }
  catch (e) {
    if (!mfRetryableError(e)) throw e;
    await new Promise(r => setTimeout(r, 280));
    try { return await fn(); }
    catch (e2) {
      if (e2 && !e2.message.includes(label)) e2.message = `${label}：${e2.message || e2}`;
      throw e2;
    }
  }
}

/* 预取与用户点击共用同一份解析 Promise：切歌时如果预取还在跑，
   不会重新发一轮搜索/取源，而是直接等同一个结果。 */
function ensureMusicFreeResolved(t, opts = {}) {
  if (!t?.needsResolve) return Promise.resolve(t);
  if (applyCachedResolve(t)) return Promise.resolve(t);
  /* 重试 / 换源会带 excludeSourceIds，不能复用上一轮不带排除条件的 Promise，
   * 否则会把刚刚判定失效的地址原样拿回来，再白等一轮。 */
  const resolveKey = [opts.excludeSourceId || '', ...(opts.excludeSourceIds || [])]
    .filter(Boolean).map(String).sort().join('|');
  if (t._resolvePromise && (t._resolveKey || '') === resolveKey) return t._resolvePromise;
  if (t._resolvePromise) t._resolveStale = true;
  const p = hydrateMusicFreeTrack(t, opts).finally(() => {
    if (t._resolvePromise === p) t._resolvePromise = null;
    if (t._resolveKey === resolveKey) t._resolveKey = '';
  });
  t._resolvePromise = p;
  t._resolveKey = resolveKey;
  return p;
}

async function hydrateMusicFreeTrack(t, opts = {}) {
  if (!t || !t.needsResolve) return t;
  if (applyCachedResolve(t)) return t;
  const strip = s => String(s || '').toLowerCase()
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, ' ')
    .replace(/[\s\-_·•・,，.。:：/\\()（）[\]【】《》<>「」『』'"!！?？+&]/g, '');
  const norm = strip;
  const wantTitle = strip(t.title);
  const artistParts = String(t.artist || '').toLowerCase()
    .split(/[\s,，、/&;；|]+/)
    .map(x => strip(x))
    .filter(x => x.length >= 2 && !/^(feat|ft|various|群星|未知)$/.test(x));
  const sources = activeSources();
  if (!sources.length) throw new Error('还没有可用的音源。请到「在线音源」安装国内平台插件，或导入本地音频。');

  const skipIds = new Set([opts.excludeSourceId, ...(opts.excludeSourceIds || [])]
    .filter(Boolean).map(String));
  const searchTimeout = Math.min(Number(opts.searchTimeout) || 7000, MF_SEARCH_TIMEOUT);
  const resolveTimeout = Math.min(Number(opts.resolveTimeout) || 9500, MF_RESOLVE_TIMEOUT);
  const failures = [];
  const rawFailures = [];
  const seenFailures = new Set();
  const failedSourceIds = new Set();
  const addFailure = (label, brief, raw, src) => {
    if (src?.sourceId) failedSourceIds.add(String(src.sourceId));
    if (seenFailures.has(label + brief)) return;
    seenFailures.add(label + brief);
    failures.push(`${label}：${brief}`);
    rawFailures.push(`[${label}] ${raw || brief}`);
  };

  const scoreHit = hit => {
    if (!hit || !wantTitle) return -1;
    const got = strip(hit.title);
    if (!got) return -1;
    if (got !== wantTitle) return -1;
    let score = 100;
    const candArtist = strip(hit.artist);
    const matched = artistParts.filter(a => candArtist.includes(a));
    if (matched.length) score += 20 + Math.min(10, matched.length * 5);
    else if (wantTitle.length <= 2 && artistParts.length) return -1;
    const a = Number(t.duration || 0);
    const b = Number(hit.duration || 0);
    if (a > 0 && b > 0) {
      const diff = Math.abs(a - b);
      score += Math.max(0, 15 - Math.floor(diff / 10));
      if (diff > 45) score -= 20;
    }
    return score;
  };

  const searchSource = async (src, query) => {
    const label = src.pluginName || src.name || '音源';
    if (typeof src.search !== 'function') throw new Error('这个音源不支持搜索');
    const rows = await mfRetryOnce(
      () => withTimeout(Promise.resolve().then(() => src.search.call(src, query)), searchTimeout, `${label}搜索超时`),
      `${label}搜索`
    );
    return Array.isArray(rows) ? rows : [];
  };

  const resolveSource = async (src, attempt) => {
    const label = src.pluginName || src.name || '音源';
    if (typeof src.resolve !== 'function') throw new Error('这个音源不支持取播放地址');
    const r = await mfRetryOnce(
      () => withTimeout(Promise.resolve().then(() => src.resolve.call(src, attempt)), resolveTimeout, `${label}取源超时`),
      `${label}取源`
    );
    if (!r?.url) throw new Error('音源没有返回播放地址');
    if (isPreviewStreamUrl(r.url)) throw new Error('这个音源只提供 30 秒试听');
    if (isUnsupportedStreamUrl(r.url)) throw new Error('音源返回了播放器不支持的加密容器');
    r.url = normalizeStreamUrl(r.url);
    return r;
  };

  const applySuccess = (attempt, r) => {
    if (attempt !== t) {
      t.sourceId = attempt.sourceId;
      t.sourceName = attempt.sourceName;
      t.platform = attempt.platform;
      t.mfItem = attempt.mfItem;
    }
    t.url = r.url;
    t.needsResolve = false;
    if (r.lrc && !t.lrc) t.lrc = r.lrc;
    if (r.transLrc && !t.transLrc) t.transLrc = r.transLrc;
    if (r.transSource && !t.transSource) t.transSource = r.transSource;
    if (r.format) t.format = r.format;
    if (r.quality) t.quality = r.quality;
    if (attempt.sourceName) t.sourceName = attempt.sourceName;
    rememberRemoteResolve(t, r);
    preconnectStream(r.url);
    return t;
  };

  const sourceLabel = src => `${src.platform || ''} ${src.pluginName || ''} ${src.name || ''}`;
  const isAudioBookSource = src => /ximalaya|qingting|lizhi|fanqie|missevan|喜马拉雅|蜻蜓|荔枝|番茄|猫耳/i.test(sourceLabel(src));
  const own = sourceForTrack(t);
  const searchableOthers = sources.filter(src => src !== own && !skipIds.has(String(src.sourceId)) && typeof src.search === 'function');
  const fullOthers = searchableOthers.filter(src => !isPreviewOnlySource(src));
  /* 自己就是“只给试听”的目录源（iTunes）时，别抢在完整音源前面播 30 秒片段。 */
  const ownIsPreview = !!own && isPreviewOnlySource(own);
  const direct = (async () => {
    if (!own || skipIds.has(String(own.sourceId))) return null;
    if (ownIsPreview && fullOthers.length) return null;
    const label = own.pluginName || own.name || '音源';
    try {
      const r = await resolveSource(own, t);
      if (!r?.url) throw new Error('音源没有返回播放地址');
      return { attempt: t, r };
    } catch (e) {
      const raw = e.message || String(e);
      addFailure(label, sourceIssue(raw, label).replace(`${label}：`, ''), raw, own);
      console.warn(`[琉音] ${label} 取源失败：`, e);
      return null;
    }
  })();

  const baseCandidates = searchableOthers;
  const musicCandidates = (fullOthers.length ? fullOthers : baseCandidates).filter(src => !isAudioBookSource(src));
  const searchHealthRank = src => {
    const row = pluginHealth.get(pluginHealthKeyForSource(src));
    if (!row) return 0;
    return (row.ok ? 2 : 0) + (row.playable ? 2 : 0) - (sourceCooling(src) ? 3 : 0);
  };
  /* 国内平台里酷我的普通 MP3 最稳，其次网易 / 咪咕 / 酷狗，QQ 的加密容器放到后面。
   * 这样第一波搜索就能拿到能播的地址，不用等 20 个插件全部超时。 */
  const sourcePlayPriority = src => {
    const label = sourceLabel(src);
    if (/酷我|kuwo/i.test(label)) return 0;
    if (/网易|netease/i.test(label)) return 1;
    if (/咪咕|migu/i.test(label)) return 2;
    if (/酷狗|kugou/i.test(label)) return 3;
    if (/QQ\s*音乐|qqmusic/i.test(label)) return 4;
    if (isPreviewOnlySource(src)) return 9;
    return 5;
  };
  const searchSources = (musicCandidates.length ? musicCandidates : baseCandidates)
    .slice()
    .sort((a, b) => (sourcePlayPriority(a) - sourcePlayPriority(b)) || (searchHealthRank(b) - searchHealthRank(a)));
  const hitQueue = [];
  let wakeResolver = null;
  let searchesDone = false;
  let stopped = false;
  /* 整轮取源必须有总时限：单个插件超时、20 个插件排三波时，
   * 最坏会把播放器停在 0:00 四五十秒。到点直接收尾，交给换源/重试。 */
  const overallTimeout = Math.min(Math.max(6000, Number(opts.overallTimeout) || 11000), 15000);
  const deadlineAt = Date.now() + overallTimeout;
  const deadlineTimer = setTimeout(() => {
    if (stopped) return;
    stopped = true;
    const wake = wakeResolver;
    wakeResolver = null;
    if (wake) wake();
  }, overallTimeout);
  const queueHit = item => {
    if (stopped) return;
    hitQueue.push(item);
    hitQueue.sort((a, b) => b.score - a.score);
    const wake = wakeResolver;
    wakeResolver = null;
    if (wake) wake();
  };

  const runSearchAll = async () => {
    await mapLimit(searchSources, 8, async src => {
      if (stopped) return null;
      const label = src.pluginName || src.name || '音源';
      try {
        let rows = await searchSource(src, [t.title, t.artist].filter(Boolean).join(' '));
        if (!rows.length) rows = await searchSource(src, t.title);
        if (stopped) return null;
        if (!rows.length) {
          addFailure(label, '没有搜索结果', '没有搜索结果', src);
          return null;
        }
        const scored = rows.map(hit => ({ src, hit, score: scoreHit(hit) }))
          .filter(x => x.score >= 35)
          .sort((a, b) => b.score - a.score);
        if (!scored.length) {
          addFailure(label, `没有匹配「${t.title}」`, `没有匹配「${t.title}」`, src);
          return null;
        }
        queueHit(scored[0]);
        /* 同一个平台的第一条经常是 VIP / 加密格式，留两条备选，
         * 第一条取链失败时还能在同一平台里继续找普通 MP3，不用整轮重搜。 */
        if (scored[1]) queueHit(scored[1]);
        return scored[0];
      } catch (e) {
        if (stopped) return null;
        const raw = e.message || String(e);
        addFailure(label, sourceIssue(raw, label).replace(`${label}：`, ''), raw, src);
        console.warn(`[琉音] ${label} 搜索失败：`, e);
        return null;
      }
    });
    searchesDone = true;
    const wake = wakeResolver;
    wakeResolver = null;
    if (wake) wake();
  };

  const runner = (async () => {
    while (!stopped) {
      if (!hitQueue.length) {
        if (searchesDone) return null;
        await new Promise(resolve => { wakeResolver = resolve; });
        continue;
      }
      const item = hitQueue.shift();
      const { src, hit } = item;
      const label = src.pluginName || src.name || '音源';
      const attempt = {
        ...t,
        sourceId: hit.sourceId || '',
        sourceName: hit.sourceName || src.name || '',
        platform: hit.platform || src.platform || '',
        mfItem: hit.mfItem || t.mfItem,
        url: hit.url || ''
      };
      try {
        const r = await resolveSource(src, attempt);
        if (!r?.url) throw new Error('音源没有返回播放地址');
        stopped = true;
        return { attempt, r };
      } catch (e) {
        const raw = e.message || String(e);
        addFailure(label, sourceIssue(raw, label).replace(`${label}：`, ''), raw, src);
        console.warn(`[琉音] ${label} 取源失败：`, e);
      }
    }
    return null;
  })();

  // 备用搜索 240ms 后就开始；原音源直链和备用搜索结果谁先可用就用谁，
  // 不再固定等原音源 2.2 秒才接受备用结果。
  let searchStarted = false;
  let searchAll = Promise.resolve();
  let searchTimer = null;
  const startSearch = () => {
    if (searchStarted || stopped) return searchAll;
    searchStarted = true;
    searchAll = runSearchAll().catch(() => {});
    return searchAll;
  };
  searchTimer = setTimeout(startSearch, Math.max(180, Number(opts.searchDelay) || 240));
  const first = await Promise.race([direct, runner]);
  if (first?.r) {
    stopped = true;
    if (searchTimer) clearTimeout(searchTimer);
    return applySuccess(first.attempt, first.r);
  }
  if (searchTimer) clearTimeout(searchTimer);
  startSearch();
  const winner = await runner;
  if (winner) return applySuccess(winner.attempt, winner.r);
  /* 总时限到了就不再继续等原音源和剩余搜索，快速给出失败/换源信号。 */
  const left = Math.max(0, deadlineAt - Date.now());
  const directLate = left > 0
    ? await Promise.race([direct, new Promise(r => setTimeout(() => r(null), Math.min(400, left)))])
    : null;
  if (directLate?.r) return applySuccess(directLate.attempt, directLate.r);
  if (left > 0) await Promise.race([searchAll, new Promise(r => setTimeout(r, left))]);

  const useful = failures.filter(x => /同名同版本|会员或版权|没有返回可用地址|没有返回可用链接|没有同名同版本原曲/.test(x));
  const rest = failures.filter(x => !useful.includes(x));
  const picked = [...useful, ...rest];
  const brief = picked.slice(0, 3).join('；');
  const notSearched = sources.filter(src => typeof src.search !== 'function' && src !== own).length;
  const more = picked.length > 3 ? `；另有 ${picked.length - 3} 个音源失败` : (notSearched ? `；另有 ${notSearched} 个音源不支持搜索` : '');
  const err = new Error(`没有找到可播放的同版本音源。${brief}${more}`);
  err.detail = rawFailures.join('\n\n');
  err.failedSourceIds = [...failedSourceIds];
  throw err;
}

const remoteRetryState = { id: '', count: 0 };

/* 在线流媒体出错后先等它真正能播，再宣布重试成功。
 * 只把 src 塞进去就提示「已接上」是假成功，用户会在 1 秒后再次听到失败提示。 */
function streamMediaError(el) {
  const me = el?.error;
  if (!me || me.code === 1) return null;
  const text = me.code === 4 ? '音源地址已失效或格式不支持'
    : me.code === 3 ? '音频格式无法解码'
    : me.code === 2 ? '网络中断或 CDN 拒绝连接'
    : '在线音源加载失败';
  const err = new Error(text);
  err.mediaCode = me.code;
  try {
    const host = new URL(el.currentSrc || el.src, location.href).host;
    err.detail = `地址：${host}\nMediaError：${me.code} ${me.message || ''}`;
  } catch (e) { /* ignore */ }
  return err;
}

function waitRemotePlayable(el, timeout = 5200) {
  return new Promise((resolve, reject) => {
    if (!el || !el.src) return reject(new Error('没有拿到播放地址'));
    /* error 可能在 loadTrack() 里就已经触发，等到这里再挂监听已经晚了。
     * 不先检查 el.error 会把一个 403 / 不支持格式硬等成“响应超时”。 */
    const early = streamMediaError(el);
    if (early) return reject(early);
    if (el.readyState >= 3) return resolve(el);
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(watch);
      el.removeEventListener('canplay', ok);
      el.removeEventListener('playing', ok);
      el.removeEventListener('error', fail);
      if (err) reject(err); else resolve(el);
    };
    /* 某些 CDN 首包较慢：canplay 还没到，但音频已经在走。
     * 这时不要再判超时，否则会把已经能听的歌误杀。 */
    const watch = setInterval(() => {
      const err = streamMediaError(el);
      if (err) finish(err);
      else if (!el.paused && Number(el.currentTime) > 0.08) finish();
    }, 100);
    const ok = () => finish();
    const fail = () => finish(streamMediaError(el) || new Error('这个在线音源连不上'));
    const timer = setTimeout(() => finish(new Error('在线音源响应超时')), timeout);
    el.addEventListener('canplay', ok, { once: true });
    el.addEventListener('playing', ok, { once: true });
    el.addEventListener('error', fail, { once: true });
  });
}

/* 取到地址不等于能播：CDN 可能返回 403、404，或者把错误页当音频返回。
 * 换源阶段先花很短时间探一次，确认坏了就立刻换下一个候选，别让播放器白等。 */
function probeStreamUrl(url, timeout = 1800) {
  return new Promise(resolve => {
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); try { ctrl.abort(); } catch (e) {} resolve(r); };
    const ctrl = new AbortController();
    const timer = setTimeout(() => finish({ ok: true, unknown: true, reason: '探测超时，交给播放器验证' }), timeout);
    fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-1' },
      cache: 'no-store',
      redirect: 'follow',
      signal: ctrl.signal
    }).then(res => {
      const type = String(res.headers.get('content-type') || '').toLowerCase();
      let ok = res.ok;
      let reason = '';
      if (!res.ok) reason = `HTTP ${res.status}`;
      else if (/text\/html|application\/json|text\/plain|text\/xml/.test(type)) {
        ok = false;
        reason = `HTTP ${res.status} 返回了 ${type.split(';')[0]}，不是音频`;
      }
      try { res.body?.cancel(); } catch (e) { /* ignore */ }
      finish({ ok, unknown: false, status: res.status, type, reason });
    }).catch(err => {
      /* 跨域限制读不到状态，不代表播放器播不了，不能因此误杀候选。 */
      finish({ ok: true, unknown: true, reason: err?.name === 'AbortError' ? '探测超时' : '跨域限制' });
    });
  });
}

async function retryRemoteTrack(t) {
  if (!t || (t.file && !t._useRemoteFallback) || t._retrying) return;
  t._retrying = true;
  const oldSourceId = String(t.sourceId || '');
  const tried = new Set();
  const trail = [];
  let lastErr = null;
  /* 重新拿到同一个地址时，只改 src 不触发新的网络请求，audio 会停在旧的
   * error 状态里，于是又误报「响应超时」。每次重试前先卸载，强制重连。 */
  const resetStream = () => {
    try {
      streamAudio.pause();
      streamAudio.removeAttribute('src');
      streamAudio.load();
    } catch (e) { /* ignore */ }
  };
  try {
    /* 原音源先刷一次；失败后把它的 sourceId 拉黑，下一轮直接换别的平台。
     * 两轮足够：第一轮刷新 + 第二轮排除所有已知坏源，避免长时间停在 0:00。 */
    for (let round = 0; round < 2; round++) {
      if (state.currentId !== t.id) return;
      t.needsResolve = true;
      t.url = '';
      remoteResolveCache.delete(remoteResolveKey(t));
      try {
        await ensureMusicFreeResolved(t, {
          excludeSourceIds: [...tried],
          searchDelay: round === 0 ? 160 : 120,
          searchTimeout: 6000,
          resolveTimeout: 7500,
          overallTimeout: 8500
        });
        if (!t.url) throw new Error('没有找到可用音源');
        const probe = await probeStreamUrl(t.url);
        if (!probe.ok) throw new Error(`音源地址失效（${probe.reason || '无法访问'}）`);
        resetStream();
        await loadTrack(t, true, true);
        await waitRemotePlayable(player(), 5200);
        remoteRetryState.id = t.id;
        remoteRetryState.count = 0;
        const switched = String(t.sourceId || '') !== oldSourceId;
        toast(switched
          ? `「${t.title}」已自动换到「${t.sourceName || t.platform || '其它音源'}」`
          : `「${t.title}」已重新接上音源`, false, 2600);
        return;
      } catch (e) {
        lastErr = e;
        trail.push(`${t.sourceName || t.platform || '当前音源'}：${(e && e.message) || '失败'}`);
        if (t.sourceId) tried.add(String(t.sourceId));
        for (const id of (e?.failedSourceIds || [])) tried.add(String(id));
      }
    }
    t.url = '';
    t.needsResolve = true;
    state.playing = false;
    setPlayIcons();
    const failedSrc = sourceForTrack(t);
    if (failedSrc) pluginFailure(pluginHealthKeyForSource(failedSrc), lastErr?.message || '播放失败');
    if (state.currentId === t.id) {
      const brief = trail.slice(-3).join('；');
      toast(`自动换源失败：${(lastErr && lastErr.message) || '没有可用音源'}`, true, 5600,
        [brief, lastErr?.detail || ''].filter(Boolean).join('\n'));
    }
  } finally {
    t._retrying = false;
  }
}
const bindRemoteError = el => {
  el.addEventListener('error', () => {
    if (el !== player()) return;
    /* 切歌 / 换 src 时浏览器会抛 code=1 的 ABORTED，这不是音源故障。 */
    if (el.error && el.error.code === 1) return;
    /* 旧地址的 error 晚到，不能拿它去重试已经切走的新歌。 */
    if (el._liuliLoadSeq && el._liuliLoadSeq !== loadTrackSeq) return;
    const t = lastLoadedTrack && lastLoadedTrack.id === state.currentId
      ? lastLoadedTrack
      : (trackById(state.currentId) || null);
    if (!t || t.id !== state.currentId) return;
    if ((t.file && !t._useRemoteFallback) || !t.url) return;
    if (remoteRetryState.id !== t.id) {
      remoteRetryState.id = t.id;
      remoteRetryState.count = 0;
    }
    if (remoteRetryState.count >= 3) return;
    remoteRetryState.count += 1;
    retryRemoteTrack(t);
  });
};
bindRemoteError(streamAudio);

/* 有些平台只给 30 秒试听片段，元数据却写着完整时长。
 * 这类地址播起来不报错，但用户会以为歌被截断了，所以按实际时长识别并换源。 */
function looksLikePreview(t, actual) {
  const a = Number(actual) || 0;
  const want = Number(t?.duration) || 0;
  if (!isFinite(a) || a <= 0) return false;
  if (want >= 120) return a < Math.min(95, want * 0.6);
  if (want >= 90) return a >= 5 && a < want * 0.55;
  return false;
}

async function recoverLocalTrack(t, opts = {}) {
  if (!t || t._localRecovering) return;
  t._localRecovering = true;
  const preview = !!opts.preview;
  toast(preview
    ? `本地文件只有 ${Math.round(Number(opts.actual) || 0)} 秒，正在寻找完整版本…`
    : '本地文件无法解码，正在寻找在线音源…', false, 3600);
  /* 用一份临时副本去搜索，避免把在线音源字段直接写进本地曲目，
   * 导致下次启动时本地条目被当成在线条目。 */
  const probe = {
    id: `probe:${t.id}`,
    title: t.title,
    artist: t.artist,
    album: t.album,
    duration: t.duration,
    needsResolve: true,
    remote: true,
    url: '',
    sourceId: '',
    sourceName: '',
    platform: ''
  };
  try {
    await ensureMusicFreeResolved(probe, { searchDelay: 150 });
    if (!probe.url) throw new Error('没有拿到播放地址');
    t.url = probe.url;
    t.sourceId = probe.sourceId || '';
    t.sourceName = probe.sourceName || '';
    t.platform = probe.platform || '';
    t.mfItem = probe.mfItem || t.mfItem;
    t.format = probe.format || t.format;
    t.quality = probe.quality || t.quality;
    t.needsResolve = false;
    t._useRemoteFallback = true;
    t._previewCheckedUrl = t.url;
    await loadTrack(t, true, true);
    await waitRemotePlayable(player(), 4200);
    toast(preview ? '本地文件是试听片段，已换到在线完整版本' : '本地文件无法解码，已切换到在线音源', false, 3200);
  } catch (e) {
    state.playing = false;
    setPlayIcons();
    toast(preview ? '本地文件只有试听片段，在线也没找到完整版本' : '本地文件无法播放，在线也没找到可用版本', true, 5200, e?.detail || '');
  } finally {
    t._localRecovering = false;
  }
}

async function repairRemotePreview(t, actual) {
  if (!t || t._previewRepairing) return;
  if (t._previewCheckedUrl && t._previewCheckedUrl === t.url) return;
  if ((t._previewRepairCount || 0) >= 2) {
    toast('这首歌在当前音源里只提供试听片段', false, 4200);
    return;
  }
  t._previewRepairing = true;
  t._previewCheckedUrl = t.url;
  const old = {
    url: t.url, sourceId: t.sourceId, sourceName: t.sourceName, platform: t.platform,
    mfItem: t.mfItem, format: t.format, quality: t.quality
  };
  toast(`当前音源只有 ${Math.round(Number(actual) || 0)} 秒试听，正在寻找完整版本…`, false, 3600);
  try {
    for (let i = 0; i < 2; i++) {
      t._previewRepairCount = (t._previewRepairCount || 0) + 1;
      t.needsResolve = true;
      t.url = '';
      remoteResolveCache.delete(remoteResolveKey(t));
      await ensureMusicFreeResolved(t, { excludeSourceId: t.sourceId, searchDelay: 140 });
      await loadTrack(t, true, true);
      await waitRemotePlayable(player(), 4200);
      const got = Number(player()?.duration) || 0;
      if (!looksLikePreview(t, got)) {
        t._previewCheckedUrl = t.url;
        t._previewRepairCount = 0;
        toast('已换到完整音源', false, 2400);
        return;
      }
    }
    t._previewCheckedUrl = t.url;
    toast('这首歌在可用音源里只有试听片段，已保留试听播放', false, 4600);
  } catch (e) {
    /* 换源失败时不要把用户正在听的试听片段也停掉，恢复旧地址继续播。 */
    Object.assign(t, old);
    t.needsResolve = false;
    try {
      await loadTrack(t, true, true);
      await waitRemotePlayable(player(), 4200);
    } catch (err) { /* ignore */ }
    t._previewCheckedUrl = t.url;
    toast('没有找到完整版本，先播放试听片段', false, 4600);
  } finally {
    t._previewRepairing = false;
  }
}
bindRemoteError(remoteSpare);

/* 在线音源统一中文显示名：插件内部仍用平台 id，界面不暴露英文 slug。 */
const SOURCE_NAME_ZH = {
  audius: '奥帝斯', itunes: '苹果音乐目录', apple: '苹果音乐', 'apple-music': '苹果音乐目录',
  'apple music 目录': '苹果音乐目录', 'radio-browser': '全球网络电台',
  netease: '网易云音乐', qq: 'QQ 音乐', kugou: '酷狗音乐', kuwo: '酷我音乐', migu: '咪咕音乐',
  qishui: '汽水音乐', qianqian: '千千音乐', huawei: '华为音乐', '5sing': '五星原创',
  bilibili: '哔哩哔哩', ximalaya: '喜马拉雅', qingting: '蜻蜓 FM', lizhi: '荔枝 FM',
  fanqie: '番茄畅听', missevan: '猫耳 FM', '猫耳fm': '猫耳 FM', kuaishou: '快手', yinyuetai: '音悦台',
  '1ting': '一听音乐', lting: '一听音乐', streetvoice: '街声', kuaiyin: '快音',
  jamendo: 'Jamendo 独立', ytmusic: '优兔音乐', youtube: '优兔视频', joox: 'JOOX 音乐',
  agg: '聚合音源', htqyy: '好听轻音乐', 'fanqie-audio': '番茄有声书', lrts: '懒人听书',
  lrcs: '懒人听书', bokantingshu: '博看听书', bookan: '博看听书', neteaseradio: '网易云电台',
  cctv: '央视听音', xiangsheng: '相声评书', djcsj: 'DJ 串烧集', djci: 'DJ 串烧集',
  pgdjz: '皮狗 DJ', djkk: 'DJKK 舞曲', ddddj: '清风 DJ', qqdjs: 'QQDJ 舞曲',
  '36dj': '36DJ 舞曲', '172mix': '172 混音', djyyy: 'DJ 耶耶耶', '54dj': '我是 DJ',
  dianyinge: '电音阁', mixdj: '混音电台', bobidj: '波比 DJ', djmei: '魅力 DJ',
  djyule: 'DJ 娱乐', audiomack: '奥迪马克'
};

function sourceDisplayName(raw, id, pluginId) {
  const candidates = [id, pluginId, raw].filter(Boolean).map(v => String(v).trim().toLowerCase());
  for (const c of candidates) {
    const parts = c.split(':');
    for (const key of [c, ...parts]) {
      if (SOURCE_NAME_ZH[key]) return SOURCE_NAME_ZH[key];
    }
  }
  return raw || id || pluginId || '在线音源';
}

function activatePlugin(def) {
  let list;
  if (def.kind === 'musicfree') {
    const plugin = execMusicFreePlugin(def);
    list = [musicFreeSource(def, plugin)];
  } else {
    list = execPlugin(def);
  }
  if (!list.length) throw new Error('插件没有注册任何音源');
  list.forEach(s => {
    const sourceId = `${def.id}:${s.id}`;
    pluginSources.set(sourceId, {
      ...s,
      sourceId,
      pluginId: def.id,
      pluginName: def.name,
      rawName: s.name || def.name,
      name: sourceDisplayName(s.name, s.id, def.id)
    });
  });
}

function deactivatePlugin(defId) {
  for (const key of [...pluginSources.keys()]) {
    if (key.startsWith(defId + ':')) pluginSources.delete(key);
  }
}

/* 插件解析要吃掉一百多毫秒。进「在线音源」时如果 19 个全解析完才出页面，
 * 用户会明显感到卡一下。所以分两段：
 *   第一段：当前选中音源 + 默认国内音源的顺序（最多 6 个），解析完立刻可用；
 *   第二段：剩下的一律在空闲时段每 3 个一批补齐，补完再刷新列表。
 * 聚合搜索会等第二段，保证结果覆盖所有音源。 */
function pluginBootRank(def) {
  const id = def.catalogId || def.marketId || '';
  if (id && id === state.onlineSource) return -1;
  const idx = DEFAULT_PLUGIN_MARKET.findIndex(entry => entry.id === id);
  return idx >= 0 ? idx : 100;
}

/* 依赖检测是「按源码特征猜」，混淆过的插件偶尔猜不中。
 * 真猜错时 activatePlugin 会抛出「需要 xxx，但内置库没有加载」，
 * 这里按报错补一次库再重试，避免整条音源因为 63KB 的 crypto-js 直接挂掉。 */
const VENDOR_BY_ERROR = [
  [/crypto-js/i, 'crypto-js'],
  [/dayjs/i, 'dayjs'],
  [/\bhe\b/i, 'he'],
  [/\bQs\b|\bqs\b/, 'qs'],
  [/big-integer/i, 'big-integer']
];

async function activatePluginDef(def) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ensurePluginDeps(def.code);
      activatePlugin(def);
      delete def.error;
      return;
    } catch (e) {
      const msg = String(e?.message || e || '');
      const hit = attempt === 0 ? VENDOR_BY_ERROR.find(pair => pair[0].test(msg)) : null;
      if (hit) {
        await ensureVendorLib(hit[1]).catch(() => {});
        continue;
      }
      def.error = msg || '加载失败';
      pluginErrors.push({ id: def.id, name: def.name, error: def.error });
      return;
    }
  }
}

let pluginsFullPromise = null;
let pluginsFullyBooted = false;

async function loadPluginsFast() {
  try {
    const defs = await dbAll('plugins');
    state.plugins = defs || [];
    pluginErrors = [];
    const enabled = state.plugins.filter(def => def.enabled !== false);
    const ranked = enabled
      .map((def, i) => ({ def, rank: pluginBootRank(def), i }))
      .sort((a, b) => (a.rank - b.rank) || (a.i - b.i))
      .map(row => row.def);
    const FAST_COUNT = 6;
    const first = ranked.slice(0, FAST_COUNT);
    const tail = ranked.slice(FAST_COUNT);
    if (ranked.length) await ensureAllVendorLibs();
    for (const def of first) await activatePluginDef(def);
    if (tail.length) {
      pluginsFullPromise = finishPluginBoot(tail);
    } else {
      pluginsFullyBooted = true;
      pluginsFullPromise = Promise.resolve(true);
    }
  } catch (e) {
    console.warn('插件读取失败', e);
    pluginsFullyBooted = true;
    pluginsFullPromise = Promise.resolve(false);
  }
}

async function finishPluginBoot(tail) {
  const idle = () => new Promise(resolve => {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), { timeout: 900 });
    else setTimeout(resolve, 20);
  });
  for (let i = 0; i < tail.length; i += 3) {
    await idle();
    for (const def of tail.slice(i, i + 3)) await activatePluginDef(def);
  }
  pluginsFullyBooted = true;
  try {
    renderNav();
    if (state.view.type === 'online') renderMain();
  } catch (e) { /* ignore */ }
  return true;
}

/* 插件只加载一次。首屏不等它：空闲时后台跑一遍，用户真进「在线音源」或
 * MusicFree 页面时再 ensurePluginsBooted() 等它，避免整套混淆代码和首屏抢主线程。 */
let pluginsBootPromise = null;
let pluginsBooted = false;

function ensurePluginsBooted() {
  if (!pluginsBootPromise) {
    pluginsBootPromise = loadPluginsFast().then(() => {
      pluginsBooted = true;
      return true;
    });
  }
  return pluginsBootPromise;
}

/* 需要「所有音源」的场景（聚合搜索、音源体检）等这一段。 */
function ensurePluginsFullyBooted() {
  ensurePluginsBooted();
  return pluginsFullPromise || pluginsBootPromise || Promise.resolve(true);
}

function schedulePluginBoot(task) {
  const run = () => ensurePluginsBooted()
    .then(task)
    .catch(err => console.warn('[plugins] 后台激活失败', err));
  if (typeof requestIdleCallback === 'function') requestIdleCallback(() => run(), { timeout: 1500 });
  else setTimeout(run, 80);
  return Promise.resolve();
}

async function installPluginText(code, fallbackName, extra = {}) {
  if (!code || !code.trim()) { lastPluginError = '插件文件是空的'; toast('插件文件是空的', true); return false; }
  lastPluginError = '';
  const risk = pluginSecurityScan(code);
  if (risk.findings.length && !extra.quiet) {
    const ok = await confirmPluginRisk(fallbackName, risk);
    if (!ok) { lastPluginError = '已取消安装'; toast('已取消安装', true); return false; }
  }
  await ensureAllVendorLibs();
  const def = {
    id: uid(),
    name: fallbackName || '未命名插件',
    version: '', author: '', desc: '',
    code, enabled: true, createdAt: Date.now(),
    meta: {},
    marketId: extra.marketId || '',
    catalogId: extra.catalogId || '',
    sourceUrl: extra.sourceUrl || '',
    risk,
    riskAccepted: !risk.high || !!extra.quiet
  };
  let list;
  try {
    if (!code.includes('liuli.registerSource')) {
      // 现代 MusicFree 插件大多是打包 / 混淆后的 CommonJS，不能靠源码里是否出现
      // module.exports 来判断。直接按 MusicFree 协议执行，失败后再尝试琉璃原生协议。
      try {
        def.kind = 'musicfree';
        const plugin = execMusicFreePlugin(def);
        list = [musicFreeSource(def, plugin)];
        def.meta.name = plugin.platform || plugin.title || fallbackName || 'MusicFree 音源';
        def.meta.version = plugin.version || '';
        def.meta.author = plugin.author || 'MusicFree 插件';
        def.meta.desc = plugin.description || 'MusicFree 单文件插件兼容';
        def.userVariablesDef = Array.isArray(plugin.userVariables) ? plugin.userVariables.map(v => ({
          key: String(v?.key || ''),
          name: String(v?.name || v?.key || ''),
          type: v?.type === 'password' ? 'password' : 'text'
        })).filter(v => v.key) : [];
      } catch (mfErr) {
        try {
          list = execPlugin(def);
        } catch (nativeErr) {
          throw new Error(`插件加载失败：${mfErr.message || mfErr}`);
        }
      }
    } else {
      list = execPlugin(def);
    }
    if (!list.length) throw new Error('插件没有注册任何音源（需要调用 liuli.registerSource）');
  } catch (e) {
    console.warn('[plugin] load failed:', e);
    lastPluginError = e.message || '代码有误';
    if (!extra.quiet) toast('插件加载失败：' + (e.message || '代码有误'), true);
    return false;
  }
  def.name = extra.displayName || def.meta.name || list[0].name || fallbackName || '未命名插件';
  def.version = def.meta.version || '';
  def.author = def.meta.author || '';
  def.desc = def.meta.desc || '';
  state.plugins.push(def);
  await dbPut('plugins', def);
  try {
    activatePlugin(def);
  } catch (e) { def.error = e.message; }
  if (extra.quiet) return true;
  renderAll();
  toast(`已安装「${def.name}」`);
  return true;
}

async function fetchPluginText(url) {
  if (!/^https?:\/\//i.test(url)) {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }
  if (window.liuliDesktop?.fetchText) {
    const r = await window.liuliDesktop.fetchText(url);
    if (!r?.ok) throw new Error(r?.error || '下载失败');
    if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
    return r.text;
  }
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function installCatalogEntry(entry, { quiet = false } = {}) {
  if (!entry) return { ok: false, error: '目录里没有这个音源' };
  let lastError = '';
  for (const url of pluginMirrors(entry)) {
    try {
      const code = await fetchPluginText(url);
      const ok = await installPluginText(code, entry.name, {
        quiet: true,
        marketId: entry.id,
        catalogId: entry.id,
        displayName: entry.name,
        sourceUrl: url
      });
      if (ok) return { ok: true, url };
      lastError = lastPluginError || '插件执行失败';
    } catch (e) {
      lastError = e.message || String(e);
    }
  }
  if (!quiet) toast(`安装「${entry.name}」失败：${lastError || '网络不可用'}`, true, 4200);
  return { ok: false, error: lastError || '网络不可用' };
}

async function removePluginDef(def) {
  if (!def) return;
  deactivatePlugin(def.id);
  await dbDelete('plugins', def.id).catch(() => {});
  state.plugins = state.plugins.filter(p => p.id !== def.id);
}

async function clearAllPlugins() {
  const old = state.plugins.slice();
  for (const def of old) await removePluginDef(def);
  state.plugins = [];
  pluginErrors = [];
  lastPluginError = '';
  return old.length;
}

function catalogVersionNewer(remote, local) {
  const a = String(remote || '').match(/\d+/g) || [];
  const b = String(local || '').match(/\d+/g) || [];
  if (!a.length) return false;
  if (!b.length) return true;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = Number(a[i] || 0);
    const y = Number(b[i] || 0);
    if (x !== y) return x > y;
  }
  return false;
}

async function installCatalogGroup(entries, { quiet = false, force = false, label = '音源', trackVersion = false } = {}) {
  let ok = 0, skip = 0, fail = 0;
  const errors = [];
  const failedEntries = [];
  await mapLimit(entries, 3, async entry => {
    const installed = state.plugins.find(p => p.catalogId === entry.id || p.marketId === entry.id);
    const stale = installed && !installed.error && catalogVersionNewer(entry.version, installed.version);
    if (!force && installed && !installed.error && !stale) {
      skip++;
      return;
    }
    if (installed) await removePluginDef(installed);
    const result = await installCatalogEntry(entry, { quiet: true });
    if (result.ok) ok++;
    else { fail++; failedEntries.push(entry); errors.push(`${entry.name}：${result.error}`); }
    if (!quiet) {
      const done = ok + skip + fail;
      toast(`正在安装${label} ${done}/${entries.length} · ${entry.name}`, fail > 0, 2400);
    }
  });
  if (failedEntries.length) {
    // 网络抖动很常见，失败项在整组结束后再补一轮，避免“一键安装”只差一两个。
    await mapLimit(failedEntries, 2, async entry => {
      const result = await installCatalogEntry(entry, { quiet: true });
      if (result.ok) { ok++; fail--; }
    });
  }
  if (trackVersion) {
    // 有失败项时不写目录版本，下次启动会继续只补失败/落后条目，避免一次网络抖动被永久跳过。
    if (!fail) await dbSetSetting('pluginCatalogVersion', PLUGIN_CATALOG_VERSION).catch(() => {});
    await dbSetSetting('pluginCatalogFailures', errors).catch(() => {});
    await dbSetSetting('pluginCatalogInstalledAt', Date.now()).catch(() => {});
  }
  renderAll();
  if (!quiet) {
    toast(`${label}：新增 ${ok} 个${skip ? `，已是最新 ${skip} 个` : ''}${fail ? `，失败 ${fail} 个` : ''}`, fail > 0, 4600);
  }
  return { ok, skip, fail, errors };
}

async function installAllDomesticPlugins({ quiet = false, force = false } = {}) {
  if (pluginCatalogTask) return pluginCatalogTask;
  pluginCatalogTask = installCatalogGroup(DEFAULT_PLUGIN_MARKET, {
    quiet, force, label: '国内平台音源', trackVersion: true
  }).finally(() => { pluginCatalogTask = null; });
  return pluginCatalogTask;
}

async function installExtendedPlugins({ quiet = false, force = false } = {}) {
  if (pluginExtraTask) return pluginExtraTask;
  pluginExtraTask = installCatalogGroup(EXTENDED_PLUGIN_MARKET, {
    quiet, force, label: '扩展音源'
  }).finally(() => { pluginExtraTask = null; });
  return pluginExtraTask;
}

async function installGlobalPlugins({ quiet = false, force = false } = {}) {
  if (pluginGlobalTask) return pluginGlobalTask;
  pluginGlobalTask = installCatalogGroup(GLOBAL_PLUGIN_MARKET, {
    quiet, force, label: '海外音源'
  }).finally(() => { pluginGlobalTask = null; });
  return pluginGlobalTask;
}

async function installEveryPlugin({ quiet = false, force = false } = {}) {
  const result = await installCatalogGroup(PLUGIN_MARKET, {
    quiet, force, label: '全部音源'
  });
  await dbSetSetting('pluginCatalogVersion', PLUGIN_CATALOG_VERSION).catch(() => {});
  return result;
}

function catalogTestQuery(entry) {
  if (entry.region === 'global') return 'love';
  if (/DJ|电音|串烧/.test(entry.badge || '')) return 'dj';
  if (/有声|电台|曲艺|听书/.test(entry.badge || '')) return '故事';
  return '周杰伦';
}

async function probeCatalogEntry(entry, queryOverride = '', { resolve = true } = {}) {
  const started = Date.now();
  const before = state.plugins.find(p => p.catalogId === entry.id || p.marketId === entry.id);
  let temporary = false;
  let def = before;
  let result;
  try {
    if (!def) {
      const installed = await installCatalogEntry(entry, { quiet: true });
      if (!installed.ok) throw new Error(installed.error || '安装失败');
      def = state.plugins.find(p => p.catalogId === entry.id || p.marketId === entry.id);
      temporary = true;
    }
    if (!def) throw new Error('插件没有载入');
    const prefix = def.id + ':';
    const sourceKey = [...pluginSources.keys()].find(key => key.startsWith(prefix));
    const source = pluginSources.get(sourceKey);
    if (!source || typeof source.search !== 'function') throw new Error('插件没有提供搜索');
    const queries = queryOverride ? [queryOverride] : [catalogTestQuery(entry), 'love'].filter(Boolean);
    let rows = [];
    let error = '';
    for (const query of queries) {
      try {
        rows = await withTimeout(Promise.resolve(source.search(query)), 10000, '搜索超时');
        if (rows?.length) break;
      } catch (e) {
        error = e.message || String(e);
      }
    }
    if (!rows?.length) throw new Error(error || '搜索没有返回结果');
    let playable = false;
    if (resolve && typeof source.resolve === 'function') {
      let lastError = '';
      // 首个结果常常是 VIP / 下架曲目，试前 5 个；只要有一个能取到直链就算音源可用。
      for (const row of rows.slice(0, 5)) {
        try {
          const resolved = await withTimeout(Promise.resolve(source.resolve(row)), 8000, '取链超时');
          const url = resolved?.url || (typeof resolved === 'string' ? resolved : '');
          if (url && !isUnsupportedStreamUrl(url) && !isPreviewStreamUrl(url)) { playable = true; break; }
        } catch (e) {
          lastError = e.message || String(e);
        }
      }
      if (!playable && lastError) throw new Error(`搜索有结果，但取链失败：${lastError}`);
    }
    result = { ok: true, count: rows.length, playable, ms: Date.now() - started, query: queries[0] };
  } catch (e) {
    result = { ok: false, count: 0, playable: false, ms: Date.now() - started, error: e.message || String(e) };
  } finally {
    if (temporary && def) await removePluginDef(def);
  }
  result.checkedAt = Date.now();
  if (result.ok) { pluginFailStreaks[entry.id] = 0; result.coolUntil = 0; }
  else { result.failStreak = (Number(pluginFailStreaks[entry.id]) || 0) + 1; pluginFailStreaks[entry.id] = result.failStreak; }
  setPluginHealth(entry.id, result);
  return result;
}

async function probeCatalogSources(entries = null, { quiet = false } = {}) {
  entries = entries || PLUGIN_MARKET.filter(entry => state.plugins.some(p => p.catalogId === entry.id || p.marketId === entry.id));
  if (!entries.length) { toast('还没有已安装音源，先安装几个再体检', true); return { healthy: [], total: 0 }; }
  const healthy = [];
  await mapLimit(entries, 3, async entry => {
    const result = await probeCatalogEntry(entry);
    if (result.ok) healthy.push(entry.id);
    if (!quiet) toast(`音源体检 ${healthy.length}/${entries.length} · ${entry.name}`, !result.ok, 2200);
  });
  renderAll();
  if (!quiet) {
    const bad = entries.length - healthy.length;
    toast(`音源体检完成：${healthy.length} 个可用${bad ? `，${bad} 个不可用` : ''}`, bad > 0, 5200);
  }
  return { healthy, total: entries.length };
}

async function ensureDomesticPlugins(savedSettings = {}) {
  const version = Number(savedSettings.pluginCatalogVersion) || 0;
  const coreReady = CORE_GLOBAL_PLUGIN_MARKET.every(entry => state.plugins.some(p => p.catalogId === entry.id || p.marketId === entry.id));
  if (version >= PLUGIN_CATALOG_VERSION) {
    // 已有用户的版本号可能已是 3，但仍要保证海外基础三个内置音源存在。
    if (!coreReady) await installCatalogGroup(CORE_GLOBAL_PLUGIN_MARKET, { quiet: true, label: '海外基础音源' });
    return;
  }
  // 增量升级：默认音源 + 用户已经装过的扩展音源一起检查版本；
  // 没装过的扩展不会偷偷下载，用户自己点“一键安装扩展”即可。
  const installedCatalogIds = new Set(state.plugins.map(p => p.catalogId || p.marketId).filter(Boolean));
  const targets = [
    ...DEFAULT_PLUGIN_MARKET,
    ...EXTENDED_PLUGIN_MARKET.filter(entry => installedCatalogIds.has(entry.id))
  ];
  const result = await installCatalogGroup(targets, { quiet: true, label: '音源目录', trackVersion: true });
  await installCatalogGroup(CORE_GLOBAL_PLUGIN_MARKET, { quiet: true, label: '海外基础音源' });
  if (result.ok) {
    toast(`音源目录已升级：更新/补齐 ${result.ok} 个音源${result.skip ? `，${result.skip} 个已是最新` : ''}`, false, 4600);
  } else if (result.fail) {
    toast(`有 ${result.fail} 个音源更新失败，下次启动会自动重试，也可在「音源插件」里手动安装`, true, 5200);
  }
}

async function updateStalePlugins() {
  const list = PLUGIN_MARKET.filter(entry => {
    const installed = state.plugins.find(p => p.catalogId === entry.id || p.marketId === entry.id);
    return !!installed && catalogVersionNewer(entry.version, installed.version);
  });
  if (!list.length) { toast('已装音源都是目录里的最新版本'); return { ok: 0, fail: 0 }; }
  toast(`开始更新 ${list.length} 个音源…`, false, 3200);
  let ok = 0;
  let fail = 0;
  for (const entry of list) {
    try {
      const installed = state.plugins.find(p => p.catalogId === entry.id || p.marketId === entry.id);
      if (installed) await removePluginDef(installed);
      const res = await installCatalogEntry(entry, { quiet: true });
      if (res?.ok) ok += 1;
      else fail += 1;
    } catch (e) {
      fail += 1;
    }
  }
  await dbSetSetting('pluginCatalogVersion', PLUGIN_CATALOG_VERSION).catch(() => {});
  renderAll();
  toast(`音源更新完成：成功 ${ok} 个${fail ? `，失败 ${fail} 个` : ''}`, fail > 0, 4200);
  return { ok, fail };
}

async function installMarketPlugin(id) {
  const entry = PLUGIN_MARKET.find(x => x.id === id);
  if (!entry) return;
  const installed = state.plugins.find(p => p.catalogId === entry.id || p.marketId === entry.id);
  if (installed) await removePluginDef(installed);
  const result = await installCatalogEntry(entry, { quiet: false });
  if (!result.ok) return;
  if (state.view.type === 'online') renderMain();
  else setView('online');
  toast(`已安装「${entry.name}」`);
}

/* MusicFree 1.0 的 musicfree://install/<url> 协议。支持一次带多个逗号分隔、
   也支持整段 URL 编码；解析后复用普通远程插件安装流程。 */
function pluginInstallTargets(text) {
  const value = String(text || '').trim();
  if (!value) return null;
  const match = /^(?:musicfree|liuli):\/\/install\/(.+)$/is.exec(value);
  if (!match) return null;
  const targets = [];
  for (const part of match[1].split(',')) {
    let url = part.trim();
    if (!url) continue;
    try { url = decodeURIComponent(url); } catch (e) { /* 保留原样 */ }
    url = url.replace(/^['"]|['"]$/g, '');
    if (/^https?:\/\//i.test(url)) targets.push(url);
  }
  return targets;
}

async function installPluginLinks(links, { confirmed = false } = {}) {
  const targets = [];
  for (const link of links || []) {
    const parsed = pluginInstallTargets(link);
    if (parsed) targets.push(...parsed);
    else if (/^https?:\/\//i.test(String(link || '').trim())) targets.push(String(link).trim());
  }
  const unique = [...new Set(targets)];
  if (!unique.length) {
    toast('MusicFree 链接里没有可安装的插件地址', true);
    return { ok: 0, fail: 0 };
  }
  if (!confirmed) {
    const ok = await confirmModal('安装 MusicFree 音源？', `将从链接安装 ${unique.length} 个插件。插件会以完整页面权限执行，请只安装你信任的作者。`);
    if (!ok) return { ok: 0, fail: 0 };
  }
  let ok = 0, skip = 0, fail = 0;
  for (const url of unique) {
    try {
      const r = await installPluginUrlAny(url, 'MusicFree 音源');
      ok += r?.ok || 0;
      skip += r?.skip || 0;
      fail += r?.fail || 0;
    } catch (e) {
      fail++;
      toast(`安装「${url}」失败：${e.message || e}`, true, 4200);
    }
  }
  renderAll();
  toast(`MusicFree 音源安装完成：新增 ${ok} 个${skip ? `，已安装 ${skip} 个` : ''}${fail ? `，失败 ${fail} 个` : ''}`, fail > 0, 4600);
  return { ok, skip, fail };
}

async function handlePluginOpenPayload(payload = {}) {
  const links = Array.isArray(payload.links) ? payload.links : [];
  const files = Array.isArray(payload.files) ? payload.files : [];
  if (!links.length && !files.length) return;
  if (links.length) await installPluginLinks(links, { confirmed: false });
  for (const file of files) {
    if (!file?.code) continue;
    await installPluginText(file.code, file.name || '打开的插件', { sourceUrl: `file://${file.path || file.name || ''}` });
  }
  if (state.plugins.length) openPluginManager();
}

async function installPluginFromUrl(url) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) { toast('请填 http(s) 插件地址', true); return; }
  const ok = await confirmModal('安装远程插件？', '插件会以完整页面权限执行，只安装你信任的作者。远程代码不会在本项目服务器上保存。');
  if (!ok) return;
  try {
    const code = await fetchPluginText(u);
    await installPluginText(code, '远程插件', { sourceUrl: u });
  } catch (e) {
    toast(`下载插件失败：${e.message || e}`, true, 4000);
  }
}

function absolutePluginUrl(url, base) {
  try { return new URL(url, base || location.href).href; } catch (e) { return String(url || ''); }
}

async function installSubscriptionData(data, base, label) {
  const items = Array.isArray(data) ? data : (data?.plugins || data?.sources || []);
  if (!Array.isArray(items) || !items.length) throw new Error('订阅里没有音源');
  let ok = 0, skip = 0, fail = 0;
  for (const item of items) {
    if (!item) { fail++; continue; }
    const rawUrl = typeof item === 'string' ? item : item.url;
    if (!rawUrl) { fail++; continue; }
    const url = absolutePluginUrl(rawUrl, base);
    const name = (typeof item === 'object' && item.name) || '订阅音源';
    const marketId = (typeof item === 'object' && (item.id || item.marketId)) || '';
    if (state.plugins.some(p => p.sourceUrl === url || (marketId && p.marketId === marketId))) {
      skip++;
      continue;
    }
    try {
      const code = await fetchPluginText(url);
      const installed = await installPluginText(code, name, { sourceUrl: url, marketId, quiet: true });
      if (installed) ok++; else fail++;
    } catch (e) {
      fail++;
      console.warn('订阅音源安装失败', name, e);
    }
  }
  renderAll();
  toast(`「${label || '插件订阅'}」导入完成：新增 ${ok} 个${skip ? `，跳过 ${skip} 个已安装` : ''}${fail ? `，失败 ${fail} 个` : ''}`, fail > 0, 4200);
  return { ok, skip, fail };
}

async function installPluginSubscription(url) {
  const abs = absolutePluginUrl(url);
  const text = await fetchPluginText(abs);
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error('订阅不是有效的 JSON'); }
  return installSubscriptionData(data, abs, data?.name || '插件订阅');
}

async function installPluginUrlAny(url, fallbackName = '远程音源') {
  const abs = absolutePluginUrl(url);
  if (state.plugins.some(p => p.sourceUrl === abs)) {
    toast('这个音源已经安装过了');
    return { ok: 0, skip: 1, fail: 0 };
  }
  const text = await fetchPluginText(abs);
  try {
    const data = JSON.parse(text);
    if (data && (Array.isArray(data.plugins) || Array.isArray(data.sources) || Array.isArray(data))) {
      return installSubscriptionData(data, abs, data.name || fallbackName);
    }
  } catch (e) { /* 不是订阅 JSON，按 JS 插件处理 */ }
  await installPluginText(text, fallbackName, { sourceUrl: abs });
  return { ok: 1, skip: 0, fail: 0 };
}

async function importPluginLine(line) {
  const text = String(line || '').trim();
  if (!text) { toast('先粘贴一行插件地址或订阅地址', true); return; }
  if (pluginInstallTargets(text)) {
    await installPluginLinks([text]);
    return;
  }
  if (text.includes('liuli.registerSource') || text.startsWith('liuli.')) {
    await installPluginText(text, '粘贴的音源');
    return;
  }
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const data = JSON.parse(text);
      await installSubscriptionData(data, location.href, data?.name || '粘贴的订阅');
    } catch (e) {
      toast('订阅 JSON 解析失败：' + (e.message || '格式有误'), true, 4200);
    }
    return;
  }
  const tokens = text.split(/\s+/).filter(Boolean);
  if (!tokens.length) { toast('没有可导入的地址', true); return; }
  const remote = tokens.some(t => /^https?:\/\//i.test(t));
  if (remote && !(await confirmModal('安装远程音源？', '插件会以完整页面权限执行，只安装你信任的作者。订阅会一次安装其中所有音源。'))) return;
  let total = { ok: 0, skip: 0, fail: 0 };
  for (const token of tokens) {
    try {
      const r = await installPluginUrlAny(token, '远程音源');
      total.ok += r.ok || 0;
      total.skip += r.skip || 0;
      total.fail += r.fail || 0;
    } catch (e) {
      total.fail++;
      toast(`导入「${token}」失败：${e.message || e}`, true, 4200);
    }
  }
  renderAll();
  if (!remote || tokens.length > 1) {
    toast(`导入完成：新增 ${total.ok} 个${total.skip ? `，跳过 ${total.skip} 个` : ''}${total.fail ? `，失败 ${total.fail} 个` : ''}`, total.fail > 0, 4200);
  }
}

async function installDemoPlugin() {
  await installAllDomesticPlugins({ quiet: false });
}

async function installOpenAudioPlugin() {
  await installAllDomesticPlugins({ quiet: false });
}

let mfBrowse = null;

function mfBrowseEntityLabel(kind) {
  return ({ album: '专辑', artist: '歌手', playlist: '歌单', top: '榜单', music: '单曲' })[kind] || '内容';
}

function mfBrowseCover(cover, fallback = 'disc') {
  return cover ? `<img decoding="async" src="${esc(cover)}" alt="" loading="lazy">` : icon(fallback);
}

function mfBrowseStatus(text, isError = false) {
  const body = $('mfBody');
  if (!body) return;
  body.innerHTML = `<div class="mf-status${isError ? ' error' : ''}">${esc(text)}</div>`;
}

function mfBrowseFoot(html = '') {
  const foot = $('mfFoot');
  if (foot) foot.innerHTML = html;
}

function mfBrowseSetMode(mode) {
  const card = $('modalCard');
  card?.querySelectorAll('[data-mf-mode]').forEach(btn => btn.classList.toggle('active', btn.dataset.mfMode === mode));
}

function mfBrowsePushCard(entity) {
  const idx = mfBrowse.cards.push(entity) - 1;
  const label = mfBrowseEntityLabel(entity.kind);
  const sub = [entity.artist, entity.count ? `${entity.count} 首` : '', entity.description].filter(Boolean).join(' · ');
  return `<button class="mf-card" data-mf-card="${idx}" title="${esc(entity.title)}">
    <span class="mf-card-cover">${mfBrowseCover(entity.cover)}</span>
    <span class="mf-card-main">
      <strong>${esc(entity.title)}</strong>
      <small>${esc(sub || label)}</small>
    </span>
    <span class="mf-card-kind">${label}</span>
  </button>`;
}

function mfBrowseTrackRows(tracks, key = 'dtrack') {
  return tracks.map((t, i) => `<div class="mf-song" data-mf-${key}="${i}" data-mf-queue="${key}">
    <span class="mf-song-num">${String(i + 1).padStart(2, '0')}</span>
    <span class="mf-song-cover">${mfBrowseCover(t.cover, 'music')}</span>
    <span class="mf-song-main">
      <strong>${esc(t.title)}</strong>
      <small>${esc([t.artist, t.album].filter(Boolean).join(' · ') || '未知歌手')}</small>
    </span>
    <span class="mf-song-dur">${t.duration ? fmtTime(t.duration) : '—'}</span>
    <span class="mf-song-tools">
      <button class="icon-btn" data-mf-download title="下载">${icon('import')}</button>
      <button class="icon-btn" data-mf-play title="播放">${icon('play')}</button>
    </span>
  </div>`).join('');
}

function mfBrowseTrackCards(tracks) {
  if (!tracks?.length) return '';
  return `<div class="mf-song-list">${tracks.map((t, i) => {
    const item = { ...t, kind: 'music' };
    const idx = mfBrowse.cards.push(item) - 1;
    return `<div class="mf-song" data-mf-card="${idx}" data-mf-queue="card">
      <span class="mf-song-num">${String(i + 1).padStart(2, '0')}</span>
      <span class="mf-song-cover">${mfBrowseCover(t.cover, 'music')}</span>
      <span class="mf-song-main"><strong>${esc(t.title)}</strong><small>${esc([t.artist, t.album].filter(Boolean).join(' · ') || '未知歌手')}</small></span>
      <span class="mf-song-dur">${t.duration ? fmtTime(t.duration) : '—'}</span>
      <span class="mf-song-tools">
        <button class="icon-btn" data-mf-download title="下载">${icon('import')}</button>
        <button class="icon-btn" data-mf-play title="播放">${icon('play')}</button>
      </span>
    </div>`;
  }).join('')}</div>`;
}

function mfBrowseAlbumCards(albums) {
  return albums.map((item, i) => {
    const sub = [item.artist, item.count ? `${item.count} 首` : '', item.description].filter(Boolean).join(' · ');
    return `<button class="mf-card" data-mf-album="${i}" title="${esc(item.title)}">
      <span class="mf-card-cover">${mfBrowseCover(item.cover)}</span>
      <span class="mf-card-main"><strong>${esc(item.title)}</strong><small>${esc(sub || '专辑')}</small></span>
      <span class="mf-card-kind">专辑</span>
    </button>`;
  }).join('');
}

function mfBrowseTagChips(tags, activeId) {
  if (!tags) return '';
  const all = [
    ...(tags.pinned || []),
    ...(tags.groups || []).flatMap(group => group.data || [])
  ];
  if (!all.length) return '';
  return `<div class="mf-tags">${all.map(tag => `<button class="mf-tag ${tag.id === activeId ? 'active' : ''}" data-mf-tag="${esc(tag.id)}">${esc(tag.title || '推荐')}</button>`).join('')}</div>`;
}

function mfBrowseRenderHome() {
  if (!mfBrowse) return;
  const src = mfBrowse.source;
  mfBrowse.cards = [];
  mfBrowseSetMode(mfBrowse.mode);
  let html = '';
  if (mfBrowse.mode === 'recommend') {
    html += mfBrowseTagChips(mfBrowse.tags, mfBrowse.activeTag?.id);
    if (mfBrowse.sheets?.length) {
      html += `<div class="mf-section-title">${esc(mfBrowse.activeTag?.title || '推荐歌单')}<em>${mfBrowse.sheets.length} 个</em></div><div class="mf-grid">${mfBrowse.sheets.map(item => mfBrowsePushCard(item)).join('')}</div>`;
    } else {
      html += `<div class="mf-status">这个标签下暂时没有歌单。</div>`;
    }
  } else if (mfBrowse.mode === 'top') {
    if (mfBrowse.topGroups?.length) {
      html += mfBrowse.topGroups.map(group => `<div class="mf-section-title">${esc(group.title || '排行榜')}</div><div class="mf-grid">${group.data.map(item => mfBrowsePushCard(item)).join('')}</div>`).join('');
    } else {
      html += `<div class="mf-status">这个插件没有返回排行榜。</div>`;
    }
  } else {
    if (mfBrowse.results?.length) {
      if (mfBrowse.type === 'music') html += mfBrowseTrackCards(mfBrowse.results);
      else html += `<div class="mf-grid">${mfBrowse.results.map(item => mfBrowsePushCard(item)).join('')}</div>`;
    } else {
      html += `<div class="mf-status">输入关键词，选择单曲、专辑、歌手或歌单后搜索。</div>`;
    }
  }
  const body = $('mfBody');
  if (body) body.innerHTML = html;
  mfBrowseFoot(mfBrowse.isEnd === false ? `<button class="btn" data-mf-more>加载更多</button>` : '');
}

function mfBrowseRenderDetail() {
  if (!mfBrowse?.detail) return;
  const d = mfBrowse.detail;
  const entity = { ...d.entity, ...(d.info || {}) };
  const kindLabel = mfBrowseEntityLabel(d.kind);
  const sub = [entity.artist, d.kind === 'artist' && d.artistType === 'album' ? '专辑' : '', entity.count ? `${entity.count} 首` : '', entity.description].filter(Boolean).join(' · ');
  let content = '';
  if (d.loading && !d.rows.length && !d.albums.length) {
    content = '<div class="mf-status">正在读取详情…</div>';
  } else if (d.error) {
    content = `<div class="mf-status error">${esc(d.error)}</div>`;
  } else if (d.kind === 'artist') {
    content += `<div class="mf-subtabs">
      <button class="mf-subtab ${d.artistType === 'music' ? 'active' : ''}" data-mf-artist-type="music">歌曲</button>
      <button class="mf-subtab ${d.artistType === 'album' ? 'active' : ''}" data-mf-artist-type="album">专辑</button>
    </div>`;
    if (d.artistType === 'album') {
      content += d.albums.length
        ? `<div class="mf-grid">${mfBrowseAlbumCards(d.albums)}</div>`
        : '<div class="mf-status">这个歌手暂时没有专辑作品。</div>';
    } else {
      content += d.rows.length ? `<div class="mf-song-list">${mfBrowseTrackRows(d.rows)}</div>` : '<div class="mf-status">这个歌手暂时没有歌曲作品。</div>';
    }
  } else {
    content += d.rows.length ? `<div class="mf-song-list">${mfBrowseTrackRows(d.rows)}</div>` : '<div class="mf-status">这里暂时没有歌曲。</div>';
  }
  $('mfBody').innerHTML = `<div class="mf-detail-head">
    <button class="mini-link" data-mf-back>${icon('next')} 返回</button>
    <span class="mf-detail-cover">${mfBrowseCover(entity.cover, 'disc')}</span>
    <div class="mf-detail-copy"><span class="mf-detail-kind">${kindLabel}</span><h4>${esc(entity.title || '未命名')}</h4><p>${esc(sub || '暂无简介')}</p></div>
    ${d.kind !== 'artist' && d.rows.length ? `<button class="btn primary" data-mf-playall>播放全部</button>` : ''}
  </div>${content}`;
  mfBrowseFoot(d.isEnd === false ? `<button class="btn" data-mf-more>加载更多</button>` : '');
}

async function mfBrowseLoadTags() {
  if (!mfBrowse) return;
  const token = mfBrowse.token;
  mfBrowse.mode = 'recommend';
  mfBrowseSetMode('recommend');
  mfBrowseStatus('正在读取推荐歌单…');
  mfBrowseFoot('');
  try {
    const tags = await mfBrowse.source.recommendTags();
    if (!mfBrowse || mfBrowse.token !== token) return;
    mfBrowse.tags = tags;
    const all = [...(tags.pinned || []), ...(tags.groups || []).flatMap(group => group.data || [])];
    const first = (tags.pinned || [])[0] || all[0] || { id: '', title: '推荐' };
    mfBrowse.activeTag = first;
    mfBrowse.sheets = [];
    mfBrowse.isEnd = true;
    await mfBrowseLoadSheets(first, 1, false);
  } catch (e) {
    if (mfBrowse && mfBrowse.token === token) mfBrowseStatus(e.message || '推荐歌单加载失败', true);
  }
}

async function mfBrowseLoadSheets(tag, page = 1, append = false) {
  if (!mfBrowse) return;
  const token = mfBrowse.token;
  mfBrowse.activeTag = tag;
  mfBrowse.mode = 'recommend';
  mfBrowse.loading = true;
  mfBrowseStatus('正在读取歌单…');
  mfBrowseFoot('');
  try {
    const res = await mfBrowse.source.recommendSheets(tag, page);
    if (!mfBrowse || mfBrowse.token !== token) return;
    mfBrowse.sheets = append ? [...(mfBrowse.sheets || []), ...(res?.data || [])] : (res?.data || []);
    mfBrowse.page = page;
    mfBrowse.isEnd = res?.isEnd !== false;
    mfBrowse.loading = false;
    mfBrowseRenderHome();
  } catch (e) {
    if (mfBrowse && mfBrowse.token === token) mfBrowseStatus(e.message || '推荐歌单加载失败', true);
  }
}

async function mfBrowseLoadTop() {
  if (!mfBrowse) return;
  const token = mfBrowse.token;
  mfBrowse.mode = 'top';
  mfBrowseSetMode('top');
  mfBrowseStatus('正在读取排行榜…');
  mfBrowseFoot('');
  try {
    const groups = await mfBrowse.source.topLists();
    if (!mfBrowse || mfBrowse.token !== token) return;
    mfBrowse.topGroups = groups;
    mfBrowse.isEnd = true;
    mfBrowseRenderHome();
  } catch (e) {
    if (mfBrowse && mfBrowse.token === token) mfBrowseStatus(e.message || '排行榜加载失败', true);
  }
}

async function mfBrowseLoadSearch(page = 1, append = false) {
  if (!mfBrowse) return;
  const token = mfBrowse.token;
  const input = $('mfQuery');
  const q = String(input?.value || '').trim();
  if (!q) { toast('先输入关键词', true); return; }
  mfBrowse.mode = 'search';
  mfBrowseSetMode('search');
  mfBrowse.query = q;
  mfBrowse.loading = true;
  mfBrowseStatus('正在搜索…');
  mfBrowseFoot('');
  try {
    const res = await mfBrowse.source.searchType(q, page, mfBrowse.type);
    if (!mfBrowse || mfBrowse.token !== token) return;
    mfBrowse.results = append ? [...(mfBrowse.results || []), ...(res?.data || [])] : (res?.data || []);
    mfBrowse.page = page;
    mfBrowse.isEnd = res?.isEnd !== false;
    mfBrowse.loading = false;
    mfBrowseRenderHome();
  } catch (e) {
    if (mfBrowse && mfBrowse.token === token) mfBrowseStatus(e.message || '搜索失败', true);
  }
}

async function mfBrowseOpenDetail(entity, kind) {
  if (!mfBrowse) return;
  const token = mfBrowse.token;
  const prev = mfBrowse.detail
    ? { detail: mfBrowse.detail }
    : { detail: null, mode: mfBrowse.mode, type: mfBrowse.type, query: $('mfQuery')?.value || '', cards: mfBrowse.cards, page: mfBrowse.page, isEnd: mfBrowse.isEnd, activeTag: mfBrowse.activeTag, status: mfBrowse.status };
  mfBrowse.viewStack = mfBrowse.viewStack || [];
  mfBrowse.viewStack.push(prev);
  mfBrowse.detail = {
    entity,
    kind,
    rows: [],
    albums: [],
    page: 0,
    isEnd: true,
    loading: true,
    error: '',
    info: null,
    artistType: 'music'
  };
  mfBrowseRenderDetail();
  await mfBrowseLoadDetail(1, false);
}

async function mfBrowseLoadDetail(page = 1, append = false) {
  if (!mfBrowse?.detail) return;
  const token = mfBrowse.token;
  const d = mfBrowse.detail;
  d.loading = true;
  d.error = '';
  mfBrowseRenderDetail();
  try {
    const res = d.kind === 'album' ? await mfBrowse.source.album(d.entity, page)
      : d.kind === 'playlist' ? await mfBrowse.source.playlist(d.entity, page)
        : d.kind === 'artist' ? await mfBrowse.source.artist(d.entity, page, d.artistType)
          : await mfBrowse.source.topDetail(d.entity, page);
    if (!mfBrowse || mfBrowse.token !== token || mfBrowse.detail !== d) return;
    const data = Array.isArray(res?.data) ? res.data : [];
    if (d.kind === 'artist' && d.artistType === 'album') {
      d.albums = append ? [...d.albums, ...data] : data;
    } else {
      d.rows = append ? [...d.rows, ...data] : data;
    }
    if (res?.info) d.info = res.info;
    d.page = page;
    d.isEnd = res?.isEnd !== false;
    d.loading = false;
    mfBrowseRenderDetail();
  } catch (e) {
    if (mfBrowse && mfBrowse.token === token && mfBrowse.detail === d) {
      d.loading = false;
      d.error = e.message || '详情加载失败';
      mfBrowseRenderDetail();
    }
  }
}

function mfBrowsePlayTracks(tracks, start = 0) {
  if (!mfBrowse || !Array.isArray(tracks) || !tracks.length) return;
  const list = tracks.map(t => normOnline(t, mfBrowse.source));
  const index = Math.max(0, Math.min(Number(start) || 0, list.length - 1));
  state.queue = list.map(t => t.id);
  state.qIndex = index;
  renderNav();
  loadTrack(list[index], true);
}

function mfBrowseDownloadTrack(track) {
  if (!mfBrowse || !track) return;
  downloadOnline(normOnline(track, mfBrowse.source));
}

/* ---------------- 跨音源歌单搜索 ---------------- */
let sheetFinder = null;
let sheetRenderTimer = null;

function playlistSearchSources() {
  return activeSources().filter(src => {
    if (!src.mf || typeof src.searchType !== 'function') return false;
    const types = typeof src.mfTypes === 'function' ? src.mfTypes() : ['music'];
    return types.includes('playlist');
  });
}

function scheduleSheetFinderRender() {
  if (sheetRenderTimer || !sheetFinder?.loading) return;
  sheetRenderTimer = setTimeout(() => {
    sheetRenderTimer = null;
    if (sheetFinder?.loading) renderSheetFinder();
  }, 120);
}

function sheetMatchScore(row, q) {
  const needle = compactSearchText(q);
  if (!needle) return 0;
  const title = compactSearchText(row.title);
  let score = title === needle ? 100 : title.startsWith(needle) ? 70 : title.includes(needle) ? 45 : 0;
  if (Number(row.count) > 0) score += Math.min(12, Math.log10(Number(row.count) + 1) * 3);
  return score;
}

function sheetFinderCards() {
  if (!sheetFinder?.rows?.length) return '';
  return `<div class="mf-grid gsheet-grid">${sheetFinder.rows.map((row, i) => `
    <button class="mf-card gsheet-item" data-gsheet-open="${i}" title="${esc(row.title)}">
      <span class="mf-card-cover">${mfBrowseCover(row.cover)}</span>
      <span class="mf-card-main">
        <strong>${esc(row.title || '未命名歌单')}</strong>
        <small>${esc([row.sourceName, row.count ? `${row.count} 首` : '', row.description].filter(Boolean).join(' · ') || '歌单')}</small>
      </span>
      <span class="mf-card-kind">歌单</span>
    </button>`).join('')}</div>`;
}

function renderSheetFinder() {
  if (!sheetFinder) return;
  const body = $('gsheetBody');
  const foot = $('gsheetFoot');
  const meta = $('gsheetMeta');
  if (!body) return;
  const state = sheetFinder;
  const done = Math.min(state.progress?.done || 0, state.progress?.total || 0);
  const total = state.progress?.total || 0;
  if (meta) {
    meta.innerHTML = `<span>${state.query ? `「${esc(state.query)}」` : '输入关键词'}</span><span>${done}/${total} 个音源 · ${state.rows.length} 个歌单${state.errors ? ` · ${state.errors} 个失败` : ''}</span>`;
  }
  if (!state.rows.length) {
    body.innerHTML = `<div class="mf-status${state.errors && !state.loading ? ' error' : ''}">${state.loading ? `正在并行查询 ${total} 个音源的歌单…` : (state.errors ? '这些音源的歌单搜索暂时失败，可以换个词或稍后再试。' : '没有找到相关歌单，换个关键词试试。')}</div>`;
  } else {
    body.innerHTML = `${sheetFinderCards()}${state.loading ? `<div class="gsheet-loading">正在继续查询其他音源… ${done}/${total}</div>` : ''}`;
  }
  if (foot) {
    if (state.loading) foot.innerHTML = '';
    else if (state.rows.length && state.isEnd === false) foot.innerHTML = `<button class="btn" data-gsheet-more>加载更多歌单</button>`;
    else foot.innerHTML = state.rows.length ? `<span class="gsheet-foot-note">已显示 ${state.rows.length} 个歌单</span>` : '';
  }
}

async function collectPlaylistSource(src, q, page = 1) {
  const key = searchCacheKey(src, q, page);
  const cached = cacheGet(playlistSearchCache, key, PLAYLIST_SEARCH_CACHE_TTL);
  if (cached) return { src, rows: cached.rows || [], isEnd: cached.isEnd !== false, cached: true };
  try {
    const res = await withTimeout(Promise.resolve(src.searchType.call(src, q, page, 'playlist')), 9000, '歌单搜索超时');
    const rows = Array.isArray(res?.data) ? res.data : [];
    const isEnd = res?.isEnd !== false;
    if (rows.length || isEnd) cacheSet(playlistSearchCache, key, { rows, isEnd }, PLAYLIST_SEARCH_CACHE_MAX);
    pluginSuccess(pluginHealthKeyForSource(src));
    return { src, rows, isEnd };
  } catch (e) {
    pluginFailure(pluginHealthKeyForSource(src), e.message || String(e));
    return { src, rows: [], isEnd: true, error: e };
  }
}

async function runSheetSearch(page = 1, append = false) {
  const input = $('gsheetQuery');
  const query = normalizeOnlineQuery(input?.value || '');
  if (!query) { toast('先输入歌单关键词', true); return; }
  const allSources = playlistSearchSources();
  if (!allSources.length) { toast('当前没有支持歌单搜索的 MusicFree 音源', true, 4000); return; }
  if (!append || !sheetFinder || sheetFinder.query !== query) {
    sheetFinder = {
      query, rows: [], seen: new Set(), page: 1,
      token: uid(), loading: true, isEnd: true, errors: 0,
      sources: allSources.slice(), ended: new Set(),
      progress: { done: 0, total: allSources.length }
    };
  } else {
    sheetFinder.page = page;
    sheetFinder.loading = true;
    sheetFinder.isEnd = true;
    sheetFinder.errors = 0;
  }
  const state = sheetFinder;
  const searchSources = page > 1 ? state.sources.filter(src => !state.ended.has(src.sourceId)) : state.sources;
  if (!searchSources.length) {
    state.loading = false;
    state.isEnd = true;
    renderSheetFinder();
    return;
  }
  state.progress = { done: 0, total: searchSources.length };
  renderSheetFinder();
  await mapLimit(searchSources, 4, async src => {
    const result = await collectPlaylistSource(src, query, page);
    if (sheetFinder !== state) return;
    state.progress.done += 1;
    if (result.error) {
      state.errors += 1;
      // 这一页已经失败就不再对同一音源翻页重试，避免“加载更多”被一个坏源拖住。
      state.ended.add(src.sourceId);
    } else {
      if (result.isEnd === false) state.isEnd = false;
      else state.ended.add(src.sourceId);
      for (const row of result.rows) {
        const entity = { ...row, sourceName: src.name };
        const key = `${src.sourceId}|${entity.id}`;
        if (state.seen.has(key)) continue;
        state.seen.add(key);
        state.rows.push(entity);
        if (state.rows.length >= 120) break;
      }
    }
    scheduleSheetFinderRender();
  });
  if (sheetFinder !== state) return;
  state.loading = false;
  state.rows.sort((a, b) => sheetMatchScore(b, query) - sheetMatchScore(a, query));
  renderSheetFinder();
}

function openPlaylistSearch(initialQuery = '') {
  const sources = playlistSearchSources();
  if (!sources.length) {
    toast('当前没有支持歌单搜索的 MusicFree 音源；先安装网易云、QQ 音乐或酷狗等音源', true, 4400);
    return;
  }
  const card = $('modalCard');
  const q0 = normalizeOnlineQuery(initialQuery || state.search || '');
  sheetFinder = null;
  $('modal').hidden = false;
  card.className = 'modal-card mf-browser-card gsheet-card';
  card.innerHTML = `
    <div class="mf-head">
      <div><span class="hero-eyebrow">PLAYLIST FINDER</span><h3>跨音源搜歌单</h3><p>一次查询 ${sources.length} 个支持歌单的音源，点开即可看详情并播放。</p></div>
      <button class="icon-btn" data-gsheet-close title="关闭">${icon('close')}</button>
    </div>
    <div class="mf-searchbar">
      <input id="gsheetQuery" type="text" placeholder="搜歌单、合集、主题，比如「周杰伦」「夜跑」" value="${esc(q0)}">
      <button class="btn primary" data-gsheet-search>${icon('search')} 搜索</button>
    </div>
    <div class="gsheet-meta" id="gsheetMeta"></div>
    <div class="mf-body" id="gsheetBody"><div class="mf-status">输入关键词后，会同时搜索所有支持歌单的音源。</div></div>
    <div class="mf-foot" id="gsheetFoot"></div>`;
  const close = () => {
    sheetFinder = null;
    clearTimeout(sheetRenderTimer);
    sheetRenderTimer = null;
    $('modal').hidden = true;
    $('modal').onclick = null;
    card.className = 'modal-card';
  };
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  card.querySelector('[data-gsheet-close]').onclick = close;
  card.querySelector('#gsheetQuery').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); runSheetSearch(1, false); }
  });
  card.onclick = async e => {
    if (e.target.closest('[data-gsheet-close]')) { close(); return; }
    if (e.target.closest('[data-gsheet-search]')) { await runSheetSearch(1, false); return; }
    if (e.target.closest('[data-gsheet-more]')) {
      if (sheetFinder) await runSheetSearch(sheetFinder.page + 1, true);
      return;
    }
    const open = e.target.closest('[data-gsheet-open]');
    if (open && sheetFinder) {
      const row = sheetFinder.rows[Number(open.dataset.gsheetOpen)];
      if (!row) return;
      const sourceId = row.sourceId;
      close();
      await openMFBrowser(sourceId, row);
    }
  };
  if (q0) runSheetSearch(1, false);
}

async function openMFBrowser(sourceId, initialEntity = null) {
  const src = sourceById(sourceId);
  if (!src?._mfPlugin) { toast('这个音源不是 MusicFree 插件，无法浏览', true); return; }
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card mf-browser-card';
  const token = `${Date.now()}-${Math.random()}`;
  const types = src.mfTypes ? src.mfTypes() : ['music'];
  const hasTags = !!mfPluginMethod(src._mfPlugin, 'getRecommendPlaylistTags', 'getRecommendSheetTags');
  const hasTop = !!mfPluginMethod(src._mfPlugin, 'getTopLists');
  mfBrowse = {
    source: src,
    token,
    mode: hasTags ? 'recommend' : (hasTop ? 'top' : 'search'),
    type: types.includes('music') ? 'music' : (types[0] || 'music'),
    cards: [],
    results: [],
    sheets: [],
    topGroups: [],
    tags: null,
    activeTag: null,
    page: 0,
    isEnd: true,
    detail: null,
    viewStack: []
  };
  const typeChips = types.map(type => `<button class="mf-type ${type === mfBrowse.type ? 'active' : ''}" data-mf-type="${esc(type)}">${({ music: '单曲', album: '专辑', artist: '歌手', playlist: '歌单' })[type] || esc(type)}</button>`).join('');
  card.innerHTML = `
    <div class="mf-head">
      <div><span class="hero-eyebrow">MUSICFREE</span><h3>${esc(src.name)}</h3><p>${esc(src.desc || '插件浏览')}</p></div>
      <button class="icon-btn" data-mf-close title="关闭">${icon('close')}</button>
    </div>
    <div class="mf-tabs">
      ${hasTags ? '<button class="mf-tab" data-mf-mode="recommend">推荐歌单</button>' : ''}
      ${hasTop ? '<button class="mf-tab" data-mf-mode="top">排行榜</button>' : ''}
      <button class="mf-tab" data-mf-mode="search">搜索</button>
    </div>
    <div class="mf-searchbar">
      <input id="mfQuery" type="text" placeholder="搜索关键词">
      <button class="btn primary" data-mf-search>${icon('search')} 搜索</button>
    </div>
    <div class="mf-types">${typeChips}</div>
    <div class="mf-body" id="mfBody"></div>
    <div class="mf-foot" id="mfFoot"></div>`;
  const close = () => {
    mfBrowse = null;
    $('modal').hidden = true;
    $('modal').onclick = null;
    card.className = 'modal-card';
  };
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  card.querySelector('[data-mf-close]').onclick = close;
  card.querySelector('#mfQuery').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); mfBrowseLoadSearch(1, false); }
  });
  card.onclick = async e => {
    if (e.target.closest('[data-mf-close]')) { close(); return; }
    if (e.target.closest('[data-mf-search]')) { await mfBrowseLoadSearch(1, false); return; }
    const modeBtn = e.target.closest('[data-mf-mode]');
    if (modeBtn) {
      const mode = modeBtn.dataset.mfMode;
      if (mode === 'recommend' && hasTags) await mfBrowseLoadTags();
      else if (mode === 'top' && hasTop) await mfBrowseLoadTop();
      else if (mode === 'search') { mfBrowse.mode = 'search'; mfBrowseSetMode('search'); mfBrowseRenderHome(); }
      return;
    }
    const typeBtn = e.target.closest('[data-mf-type]');
    if (typeBtn) {
      mfBrowse.type = typeBtn.dataset.mfType;
      card.querySelectorAll('[data-mf-type]').forEach(btn => btn.classList.toggle('active', btn === typeBtn));
      if (String($('mfQuery')?.value || '').trim()) await mfBrowseLoadSearch(1, false);
      else mfBrowseRenderHome();
      return;
    }
    const tagBtn = e.target.closest('[data-mf-tag]');
    if (tagBtn) {
      const tag = [...(mfBrowse.tags?.pinned || []), ...(mfBrowse.tags?.groups || []).flatMap(g => g.data || [])].find(t => String(t.id) === tagBtn.dataset.mfTag) || { id: tagBtn.dataset.mfTag, title: tagBtn.textContent };
      await mfBrowseLoadSheets(tag, 1, false);
      return;
    }
    if (e.target.closest('[data-mf-more]')) {
      if (mfBrowse.detail) await mfBrowseLoadDetail((mfBrowse.detail.page || 1) + 1, true);
      else if (mfBrowse.mode === 'recommend') await mfBrowseLoadSheets(mfBrowse.activeTag, (mfBrowse.page || 1) + 1, true);
      else if (mfBrowse.mode === 'search') await mfBrowseLoadSearch((mfBrowse.page || 1) + 1, true);
      return;
    }
    if (e.target.closest('[data-mf-back]')) {
      const prev = (mfBrowse.viewStack || []).pop();
      if (prev?.detail) {
        mfBrowse.detail = prev.detail;
        mfBrowseRenderDetail();
      } else {
        mfBrowse.detail = null;
        if (prev) {
          mfBrowse.mode = prev.mode || 'recommend';
          mfBrowse.type = prev.type || 'music';
          mfBrowse.cards = prev.cards || [];
          mfBrowse.page = prev.page || 1;
          mfBrowse.isEnd = prev.isEnd !== false;
          mfBrowse.activeTag = prev.activeTag ?? null;
          if (prev.query !== undefined && $('mfQuery')) $('mfQuery').value = prev.query;
          card.querySelectorAll('[data-mf-type]').forEach(btn => btn.classList.toggle('active', btn.dataset.mfType === mfBrowse.type));
          mfBrowseSetMode(mfBrowse.mode);
        }
        mfBrowseRenderHome();
      }
      return;
    }
    if (e.target.closest('[data-mf-playall]')) {
      if (mfBrowse.detail?.rows?.length) mfBrowsePlayTracks(mfBrowse.detail.rows, 0);
      return;
    }
    const artistTypeBtn = e.target.closest('[data-mf-artist-type]');
    if (artistTypeBtn) {
      const type = artistTypeBtn.dataset.mfArtistType;
      if (mfBrowse.detail && mfBrowse.detail.artistType !== type) {
        mfBrowse.detail.artistType = type;
        mfBrowse.detail.rows = [];
        mfBrowse.detail.albums = [];
        mfBrowse.detail.page = 0;
        mfBrowse.detail.isEnd = true;
        mfBrowseRenderDetail();
        await mfBrowseLoadDetail(1, false);
      }
      return;
    }
    const albumCard = e.target.closest('[data-mf-album]');
    if (albumCard) {
      const item = mfBrowse.detail?.albums?.[Number(albumCard.dataset.mfAlbum)];
      if (item) await mfBrowseOpenDetail(item, 'album');
      return;
    }
    const homeCard = e.target.closest('[data-mf-card]');
    if (homeCard) {
      const item = mfBrowse.cards[Number(homeCard.dataset.mfCard)];
      if (!item) return;
      if (e.target.closest('[data-mf-download]')) { mfBrowseDownloadTrack(item); return; }
      if (item.kind === 'music') mfBrowsePlayTracks([item], 0);
      else await mfBrowseOpenDetail(item, item.kind);
      return;
    }
    const detailRow = e.target.closest('[data-mf-dtrack]');
    if (detailRow) {
      const d = mfBrowse.detail;
      if (!d) return;
      const i = Number(detailRow.dataset.mfDtrack);
      if (e.target.closest('[data-mf-download]')) { mfBrowseDownloadTrack(d.rows[i]); return; }
      mfBrowsePlayTracks(d.rows, i);
      return;
    }
  };
  mfBrowseSetMode(mfBrowse.mode);
  if (initialEntity) {
    // 从跨音源歌单结果直接进入详情，不在中间再闪一次推荐页。
    mfBrowse.mode = 'search';
    mfBrowseSetMode('search');
    await mfBrowseOpenDetail(initialEntity, initialEntity.kind || 'playlist');
    return;
  }
  if (hasTags) await mfBrowseLoadTags();
  else if (hasTop) await mfBrowseLoadTop();
  else {
    mfBrowse.mode = 'search';
    mfBrowseSetMode('search');
    mfBrowseRenderHome();
  }
}


function openPluginVars(def) {
  if (!def) return;
  const vars = def.userVariablesDef || [];
  const card = $('modalCard');
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; };
  $('modal').hidden = false;
  card.className = 'modal-card plugin-vars-card';
  card.innerHTML = `
    <h3>${esc(def.name)} · 配置</h3>
    <p>这些变量由插件自己声明，会随插件保存在本机。填写后重新加载插件，搜索和取源才会生效。</p>
    <div class="plugin-vars-form">
      ${vars.map(v => `<label class="plugin-var"><span>${esc(v.name || v.key)}<em>${esc(v.key)}</em></span>
        <input type="${v.type === 'password' ? 'password' : 'text'}" data-var-key="${esc(v.key)}" value="${esc(def.userVariables?.[v.key] || '')}" autocomplete="off" spellcheck="false">
      </label>`).join('')}
    </div>
    <div class="modal-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" data-save>保存并重载</button>
    </div>`;
  card.querySelector('[data-close]').onclick = close;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  card.querySelector('[data-save]').onclick = async () => {
    const values = { ...(def.userVariables || {}) };
    card.querySelectorAll('[data-var-key]').forEach(input => { values[input.dataset.varKey] = input.value.trim(); });
    def.userVariables = values;
    try {
      await dbPut('plugins', def);
      deactivatePlugin(def.id);
      await ensurePluginDeps(def.code);
      activatePlugin(def);
      def.error = null;
      close();
      toast('插件配置已保存，音源已重载');
    } catch (e) {
      def.error = e.message || '插件重载失败';
      toast('保存成功，但插件重载失败：' + def.error, true, 4200);
      close();
    }
  };
}

function openPluginManager() {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card';
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; };
  const list = state.plugins.map(p => `
    <div class="plugin-row" data-plugin="${p.id}">
      <div class="plug-ic">${icon('plug')}</div>
      <div class="plug-main">
        <strong>${esc(p.name)}${p.version ? `<em>v${esc(p.version)}</em>` : ''}${p.kind === 'musicfree' ? '<span class="market-badge">MF</span>' : ''}${p.risk?.high ? '<span class="risk-badge">高风险</span>' : ''}</strong>
        <span>${esc(p.error ? '加载失败：' + p.error : ([p.author, p.desc].filter(Boolean).join(' · ') || `${Math.round((p.code || '').length / 1024)} KB 代码`))}</span>
      </div>
      <button class="plug-toggle ${p.enabled === false ? '' : 'on'}" data-toggle>${p.enabled === false ? '已关闭' : '已开启'}</button>
      ${p.kind === 'musicfree' && p.userVariablesDef?.length ? `<button class="mini-link" data-vars="${p.id}" title="配置插件用户变量">设置</button>` : ''}
      ${p.kind === 'musicfree' ? `<button class="mini-link" data-mf-open="${p.id}" title="浏览插件的专辑 / 歌手 / 歌单 / 榜单">浏览</button>` : ''}
      <button class="icon-btn" data-remove title="删除插件">${icon('trash')}</button>
    </div>`).join('');

  const renderMarketRows = entries => entries.map(entry => {
    const installed = state.plugins.find(p => p.catalogId === entry.id || p.marketId === entry.id);
    const stale = !!installed && catalogVersionNewer(entry.version, installed.version);
    const upToDate = !!installed && !stale;
    const health = pluginHealth.get(entry.id);
    const cooling = pluginCooling(entry.id);
    const checked = health?.checkedAt ? `${Math.max(0, Math.round((Date.now() - Number(health.checkedAt)) / 60000))} 分钟前体检` : '';
    const healthTitle = [health?.error, health?.count ? `搜索 ${health.count} 条` : '', health?.ms ? `${health.ms}ms` : '', checked, cooling ? '连续失败，已冷却' : ''].filter(Boolean).join(' · ');
    const healthText = health ? `<span class="market-health ${cooling ? 'bad' : (health.ok ? (health.playable ? 'ok' : 'warn') : 'bad')}" title="${esc(healthTitle)}">${cooling ? '冷却中' : (health.ok ? (health.playable ? '可用' : '仅搜索') : '待修复')}</span>` : '';
    const searchKey = [entry.name, entry.badge, entry.author, entry.id, entry.desc].join(' ').toLowerCase();
    const verTag = stale && installed?.version
      ? `<em class="stale" title="本地 v${esc(installed.version)} → 目录 v${esc(entry.version)}">v${esc(installed.version)} → v${esc(entry.version)}</em>`
      : `<em>v${esc(entry.version)}</em>`;
    const action = upToDate ? '已安装' : (installed ? '更新' : '安装');
    return `
      <div class="market-row${stale ? ' has-update' : ''}" data-search="${esc(searchKey)}" data-market-row="${esc(entry.id)}">
        <div class="plug-ic">${icon('plug')}</div>
        <div class="plug-main">
          <strong>${esc(entry.name)}${verTag}<span class="market-badge">${esc(entry.badge)}</span>${healthText}</strong>
          <span>${esc(entry.author)} · ${esc(entry.desc)}</span>
        </div>
        <button class="mini-link${stale ? ' accent' : ''}" data-market-install="${entry.id}" ${upToDate ? 'disabled' : ''}>${action}</button>
      </div>`;
  }).join('');
  const market = renderMarketRows(DEFAULT_PLUGIN_MARKET);
  const globalMarket = renderMarketRows(GLOBAL_PLUGIN_MARKET);
  const extraMarket = renderMarketRows(EXTENDED_PLUGIN_MARKET);
  const installedDefault = state.plugins.filter(p => DEFAULT_PLUGIN_MARKET.some(entry => entry.id === p.catalogId || entry.id === p.marketId)).length;
  const installedGlobal = state.plugins.filter(p => GLOBAL_PLUGIN_MARKET.some(entry => entry.id === p.catalogId || entry.id === p.marketId)).length;
  const installedExtra = state.plugins.filter(p => EXTENDED_PLUGIN_MARKET.some(entry => entry.id === p.catalogId || entry.id === p.marketId)).length;
  const installedAll = state.plugins.filter(p => PLUGIN_MARKET.some(entry => entry.id === p.catalogId || entry.id === p.marketId)).length;
  // 目录里有新版但本地还是旧的音源：给出「更新 N 个」入口，不用逐条点。
  const staleEntries = PLUGIN_MARKET.filter(entry => {
    const installed = state.plugins.find(p => p.catalogId === entry.id || p.marketId === entry.id);
    return !!installed && catalogVersionNewer(entry.version, installed.version);
  });
  const healthyCount = PLUGIN_MARKET.filter(entry => {
    const health = pluginHealth.get(entry.id);
    return !!health?.ok && !pluginCooling(entry.id);
  }).length;
  const busy = !!(pluginGlobalTask || pluginCatalogTask || pluginExtraTask);

  card.innerHTML = `
    <h3>音源插件</h3>
    <p>已内置 <strong>MusicFree 单文件插件兼容层</strong>，当前目录 <strong>${PLUGIN_MARKET.length} 个音源</strong>：国内 ${DEFAULT_PLUGIN_MARKET.length + EXTENDED_PLUGIN_MARKET.length} 个、海外 ${GLOBAL_PLUGIN_MARKET.length} 个。插件从网络下载后保存在本机，只在你安装并开启后执行，请只安装你信任的作者。</p>
    <div class="market-head">一行导入 <em>插件 / 订阅 / MusicFree 链接</em></div>
    <div class="market-url">
      <input type="text" id="pluginLine" placeholder="粘贴 MusicFree 插件 .js 地址、订阅 JSON 或琉璃插件地址">
      <button class="mini-link" data-line-install>导入</button>
    </div>
    <p class="market-tip">依赖 axios / cheerio / crypto-js / dayjs / he 已内置；插件优先从 jsDelivr 下载，失败自动切 GitHub Pages。VIP、付费、DRM 曲目仍可能无法播放；Audius / Apple 目录 / 全球电台是随包内置的公开接口。</p>
    <div class="market-stats">
      <span class="ms-chip"><em>${PLUGIN_MARKET.length}</em><span>音源总数</span></span>
      <span class="ms-chip"><em>${installedAll}</em><span>已安装</span></span>
      <span class="ms-chip${staleEntries.length ? ' warn' : ''}"><em>${staleEntries.length}</em><span>可更新</span></span>
      <span class="ms-chip${healthyCount ? ' ok' : ''}"><em>${healthyCount}</em><span>体检可用</span></span>
    </div>
    <div class="market-filter">
      <svg class="ic"><use href="#i-search"/></svg>
      <input type="search" id="pluginFilter" placeholder="筛选音源关键词…" autocomplete="off" spellcheck="false">
      <button class="clear-btn" data-filter-clear aria-label="清空筛选"><svg class="ic"><use href="#i-close"/></svg></button>
    </div>
    <p class="market-empty" id="pluginFilterEmpty" hidden>没有匹配的音源，换个关键词试试。</p>
    <div class="market-head"><span class="market-title">全部音源</span><em>${installedAll}/${PLUGIN_MARKET.length} 已安装 · 国内 + 海外</em><span class="market-actions">${staleEntries.length ? `<button class="mini-link accent" data-market-update-stale title="只更新本地版本比目录旧的音源">更新 ${staleEntries.length} 个</button>` : ''}<button class="mini-link" data-market-health title="对已安装音源逐个搜索、取链">体检已装</button><button class="mini-link" data-market-health-all title="逐条安装未装音源再搜索、取链，耗时较长">全量体检</button><button class="mini-link" data-market-every title="安装并更新全部目录音源">${busy ? '安装中…' : '一键更新'}</button></span></div>
    <div class="market-head">国内平台音源 <em>${installedDefault}/${DEFAULT_PLUGIN_MARKET.length} 已安装</em><button class="mini-link" data-market-all>${pluginCatalogTask ? '安装中…' : '补装国内全部'}</button></div>
    <div class="plugin-list market-list">${market}</div>
    <div class="market-head">海外 / 全球音源 <em>${installedGlobal}/${GLOBAL_PLUGIN_MARKET.length} 已安装</em><button class="mini-link" data-market-global>${pluginGlobalTask ? '安装中…' : '一键安装海外'}</button></div>
    <div class="plugin-list market-list">${globalMarket}</div>
    <div class="market-head">可选扩展音源 <em>${installedExtra}/${EXTENDED_PLUGIN_MARKET.length} 已安装</em><button class="mini-link" data-market-extra>${pluginExtraTask ? '安装中…' : '一键安装扩展'}</button></div>
    <div class="plugin-list market-list">${extraMarket}</div>
    <div class="market-head">已安装 <em>${state.plugins.length} 个</em></div>
    <div class="plugin-list">${list || '<div class="pl-empty">还没有插件。<br>点上面的「一键补装全部」，或安装本地 .js。</div>'}</div>
    <div class="modal-actions">
      <button class="btn" data-close>关闭</button>
      <button class="btn" data-market-all-bottom>${pluginCatalogTask ? '正在安装…' : '补装国内平台音源'}</button>
      <button class="btn primary" data-install>安装 .js</button>
    </div>`;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  // 筛选：只切行显示，不重渲染，输入框不会失焦
  const applyMarketFilter = q => {
    const key = String(q || '').trim().toLowerCase();
    let shown = 0;
    card.querySelectorAll('.market-row[data-search]').forEach(row => {
      const hit = !key || String(row.dataset.search || '').includes(key);
      row.hidden = !hit;
      if (hit) shown += 1;
    });
    const empty = card.querySelector('#pluginFilterEmpty');
    if (empty) empty.hidden = !(key && !shown);
    const clear = card.querySelector('[data-filter-clear]');
    if (clear) clear.hidden = !key;
    return shown;
  };
  card.oninput = e => {
    if (e.target?.id === 'pluginFilter') applyMarketFilter(e.target.value);
  };
  applyMarketFilter('');
  card.onclick = async e => {
    if (e.target.closest('[data-filter-clear]')) {
      const input = card.querySelector('#pluginFilter');
      if (input) { input.value = ''; applyMarketFilter(''); input.focus(); }
      return;
    }
    if (e.target.closest('[data-market-update-stale]')) {
      close();
      await updateStalePlugins();
      openPluginManager();
      return;
    }
    if (e.target.closest('[data-close]')) { close(); return; }
    if (e.target.closest('[data-install]')) { close(); $('pluginInput').click(); return; }
    if (e.target.closest('[data-market-all]') || e.target.closest('[data-market-all-bottom]')) {
      close();
      await installAllDomesticPlugins({ quiet: false });
      openPluginManager();
      return;
    }
    if (e.target.closest('[data-market-global]')) {
      close();
      await installGlobalPlugins({ quiet: false });
      openPluginManager();
      return;
    }
    if (e.target.closest('[data-market-every]')) {
      close();
      await installEveryPlugin({ quiet: false });
      openPluginManager();
      return;
    }
    if (e.target.closest('[data-market-health]')) {
      close();
      await probeCatalogSources(null, { quiet: false });
      openPluginManager();
      return;
    }
    if (e.target.closest('[data-market-health-all]')) {
      close();
      await probeCatalogSources(PLUGIN_MARKET, { quiet: false });
      openPluginManager();
      return;
    }
    if (e.target.closest('[data-market-extra]')) {
      close();
      await installExtendedPlugins({ quiet: false });
      openPluginManager();
      return;
    }
    const marketBtn = e.target.closest('[data-market-install]');
    if (marketBtn) {
      close();
      await installMarketPlugin(marketBtn.dataset.marketInstall);
      openPluginManager();
      return;
    }
    if (e.target.closest('[data-line-install]')) {
      const line = card.querySelector('#pluginLine')?.value.trim();
      close();
      await importPluginLine(line);
      openPluginManager();
      return;
    }
    const varsBtn = e.target.closest('[data-vars]');
    if (varsBtn) {
      const def = state.plugins.find(p => p.id === varsBtn.dataset.vars);
      if (def) { close(); openPluginVars(def); }
      return;
    }
    const mfOpen = e.target.closest('[data-mf-open]');
    if (mfOpen) {
      const def = state.plugins.find(p => p.id === mfOpen.dataset.mfOpen);
      if (!def || def.enabled === false || def.error) { toast(def?.error ? `插件加载失败：${def.error}` : '先开启这个插件', true); return; }
      close();
      openMFBrowser(`${def.id}:mf`);
      return;
    }
    const row = e.target.closest('.plugin-row');
    if (!row) return;
    const def = state.plugins.find(p => p.id === row.dataset.plugin);
    if (!def) return;
    if (e.target.closest('[data-toggle]')) {
      def.enabled = def.enabled === false;
      await dbPut('plugins', def);
      if (def.enabled) {
        try { activatePlugin(def); def.error = null; } catch (err) { def.error = err.message; }
      } else {
        deactivatePlugin(def.id);
      }
      renderAll();
      close();
      openPluginManager();
      toast(def.enabled ? `已开启「${def.name}」` : `已关闭「${def.name}」`);
    }
    if (e.target.closest('[data-remove]')) {
      const ok = await confirmModal('删除插件？', `「${def.name}」会从本地删除，相关音源立即消失。`);
      if (!ok) { openPluginManager(); return; }
      deactivatePlugin(def.id);
      await dbDelete('plugins', def.id);
      state.plugins = state.plugins.filter(p => p.id !== def.id);
      renderAll();
      close();
      openPluginManager();
      toast('插件已删除');
    }
  };
}

/* ---------------- 均衡器 ---------------- */
let eqNodes = [];
let paraNodes = [];
let preAnalyser = null;
let compNode = null;

function eqGainValue(i) {
  return state.eqEnabled ? (state.eqGains[i] || 0) : 0;
}

function applyEq() {
  eqNodes.forEach((n, i) => { n.gain.value = eqGainValue(i); });
  paraNodes.forEach((n, i) => {
    const f = (state.paraEq || [])[i];
    if (!f) return;
    n.gain.value = clamp(Number(f.gain) || 0, -18, 18);
    n.frequency.value = clamp(Number(f.fc) || 1000, 20, 20000);
    n.Q.value = clamp(Number(f.q) || 0.7, 0.1, 12);
  });
  applyLoudNorm();
  paintEqUi();
  if (typeof paintParaEq === 'function') paintParaEq();
}

function paraTypeOf(type) {
  const t = String(type || 'PK').toUpperCase();
  if (t === 'LS') return 'lowshelf';
  if (t === 'HS') return 'highshelf';
  return 'peaking';
}

/** 按 state.paraEq 重建参数滤波器，串在 10 段图形 EQ 之后 */
function rebuildParaEq() {
  if (!graphReady || !actx || !preAnalyser) return;
  const lastEq = eqNodes[eqNodes.length - 1] || null;
  try { if (lastEq) lastEq.disconnect(); } catch (e) { /* ignore */ }
  paraNodes.forEach(n => { try { n.disconnect(); } catch (e) { /* ignore */ } });
  paraNodes = (state.paraEq || []).slice(0, 12).map(f => {
    const n = actx.createBiquadFilter();
    n.type = paraTypeOf(f.type);
    n.frequency.value = clamp(Number(f.fc) || 1000, 20, 20000);
    n.Q.value = clamp(Number(f.q) || 0.7, 0.1, 12);
    n.gain.value = clamp(Number(f.gain) || 0, -18, 18);
    return n;
  });
  let prev = lastEq;
  paraNodes.forEach(n => { if (prev) prev.connect(n); prev = n; });
  if (prev) prev.connect(preAnalyser);
  applyEq();
}

/** 音量一致性：压限；关掉时把 ratio 归 1 等于旁路 */
function applyLoudNorm() {
  if (!compNode) return;
  const on = !!state.loudNorm;
  compNode.threshold.value = on ? -18 : 0;
  compNode.knee.value = on ? 8 : 0;
  compNode.ratio.value = on ? 3.5 : 1;
  compNode.attack.value = 0.004;
  compNode.release.value = 0.24;
}

function paintEqUi() {
  const power = $('eqPower');
  if (power) {
    power.textContent = state.eqEnabled ? '已开启' : '已关闭';
    power.classList.toggle('on', state.eqEnabled);
  }
  const eqBtn = $('nbEq');
  if (eqBtn) eqBtn.classList.toggle('on', state.eqEnabled && !$('eqPop').hidden);
  const bands = $('eqBands');
  if (!bands) return;
  [...bands.querySelectorAll('.eq-b')].forEach((box, i) => {
    const input = box.querySelector('input');
    if (input && Number(input.value) !== state.eqGains[i]) input.value = state.eqGains[i];
    const v = box.querySelector('.eq-val');
    if (v) v.textContent = (state.eqGains[i] > 0 ? '+' : '') + state.eqGains[i];
    box.classList.toggle('cut', state.eqGains[i] < 0);
  });
  [...$('eqPresets').querySelectorAll('[data-preset]')].forEach(b => {
    b.classList.toggle('active', b.dataset.preset === state.eqPreset);
  });
  const rg = $('rgToggle');
  if (rg) rg.checked = state.rgEnabled;
  const gp = $('gaplessToggle');
  if (gp) gp.checked = state.gapless;
  const gpInfo = $('gaplessInfo');
  if (gpInfo) {
    gpInfo.textContent = state.gapless
      ? (remoteMode ? (remoteReady ? '在线下一首已缓冲，播完直接接上' : '在线下一首缓冲中；本地专辑尾部 45ms 微交叉') : '下一首预加载，尾部 45ms 微交叉')
      : '已关闭，切歌按普通加载';
  }
  const info = $('rgInfo');
  if (info) {
    const t = currentTrack();
    const db = t ? Number(t.rgTrack ?? t.rgAlbum) : null;
    info.textContent = !t ? '未在播放'
      : !Number.isFinite(db) ? '当前曲目没有增益标签'
      : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB · ${t.rgTrack != null ? '单曲' : '专辑'}`;
  }
}

/* ---------------- AutoEQ 曲线导入 ----------------
 * 支持两类文件：GraphicEQ.txt（按频点给 dB，插值到 10 段）与 ParametricEQ.txt
 * （PK / LS / HS 滤波器，按 RBJ 双二阶算各频段中心频点的响应）。
 * 文件里的 Preamp 会整体减下去，留出余量，避免削波。 */
const AUTO_EQ_FS = 48000;

function autoEqPeakDb(f, fc, gain, q) {
  if (!(f > 0) || !(fc > 0) || !(q > 0) || !gain) return 0;
  const A = Math.pow(10, gain / 40);
  const w0 = 2 * Math.PI * fc / AUTO_EQ_FS;
  const alpha = Math.sin(w0) / (2 * q);
  const cw = Math.cos(w0);
  const c2 = Math.cos(2 * w0);
  const b0 = 1 + alpha * A, b1 = -2 * cw, b2 = 1 - alpha * A;
  const a0 = 1 + alpha / A, a1 = -2 * cw, a2 = 1 - alpha / A;
  const w = 2 * Math.PI * f / AUTO_EQ_FS;
  const cw1 = Math.cos(w), sw1 = Math.sin(w), cw2 = Math.cos(2 * w), sw2 = Math.sin(2 * w);
  const nr = b0 + b1 * cw1 + b2 * cw2;
  const ni = -(b1 * sw1 + b2 * sw2);
  const dr = a0 + a1 * cw1 + a2 * cw2;
  const di = -(a1 * sw1 + a2 * sw2);
  const num = Math.hypot(nr, ni);
  const den = Math.hypot(dr, di) || 1e-9;
  return 20 * Math.log10(num / den);
}

function autoEqShelfDb(f, fc, gain, q, high) {
  if (!(f > 0) || !(fc > 0) || !gain) return 0;
  const A = Math.pow(10, gain / 40);
  const w0 = 2 * Math.PI * fc / AUTO_EQ_FS;
  const cw = Math.cos(w0);
  const sw = Math.sin(w0);
  const alpha = sw / (2 * Math.max(q || 0.7, 0.1));
  const sq = 2 * Math.sqrt(A) * alpha;
  let b0, b1, b2, a0, a1, a2;
  if (high) {
    b0 = A * ((A + 1) + (A - 1) * cw + sq);
    b1 = -2 * A * ((A - 1) + (A + 1) * cw);
    b2 = A * ((A + 1) + (A - 1) * cw - sq);
    a0 = (A + 1) - (A - 1) * cw + sq;
    a1 = 2 * ((A - 1) - (A + 1) * cw);
    a2 = (A + 1) - (A - 1) * cw - sq;
  } else {
    b0 = A * ((A + 1) - (A - 1) * cw + sq);
    b1 = 2 * A * ((A - 1) - (A + 1) * cw);
    b2 = A * ((A + 1) - (A - 1) * cw - sq);
    a0 = (A + 1) + (A - 1) * cw + sq;
    a1 = -2 * ((A - 1) + (A + 1) * cw);
    a2 = (A + 1) + (A - 1) * cw - sq;
  }
  const w = 2 * Math.PI * f / AUTO_EQ_FS;
  const cw1 = Math.cos(w), sw1 = Math.sin(w), cw2 = Math.cos(2 * w), sw2 = Math.sin(2 * w);
  const num = Math.hypot(b0 + b1 * cw1 + b2 * cw2, -(b1 * sw1 + b2 * sw2));
  const den = Math.hypot(a0 + a1 * cw1 + a2 * cw2, -(a1 * sw1 + a2 * sw2)) || 1e-9;
  return 20 * Math.log10(num / den);
}

/** 在 log 频率轴上线性插值 */
function autoEqInterp(points, f) {
  if (!points.length) return 0;
  const sorted = points.slice().sort((a, b) => a.f - b.f);
  if (f <= sorted[0].f) return sorted[0].db;
  if (f >= sorted[sorted.length - 1].f) return sorted[sorted.length - 1].db;
  for (let i = 1; i < sorted.length; i += 1) {
    const a = sorted[i - 1], b = sorted[i];
    if (f <= b.f) {
      const lf = Math.log(f), la = Math.log(a.f), lb = Math.log(b.f);
      const k = (lf - la) / Math.max(lb - la, 1e-9);
      return a.db + (b.db - a.db) * k;
    }
  }
  return 0;
}

function parseAutoEqText(text) {
  const raw = String(text || '');
  const preamp = (() => {
    const m = /Preamp\s*:\s*(-?\d+(?:\.\d+)?)\s*dB/i.exec(raw);
    return m ? Number(m[1]) : 0;
  })();
  const graphic = /GraphicEQ\s*:\s*([^\n\r]+)/i.exec(raw);
  if (graphic) {
    const points = graphic[1].split(';').map(seg => {
      const m = /(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/.exec(seg);
      return m ? { f: Number(m[1]), db: Number(m[2]) } : null;
    }).filter(Boolean);
    if (!points.length) throw new Error('GraphicEQ 里没读到频点');
    return { kind: 'graphic', preamp, points };
  }
  const filters = [];
  const re = /Filter\s*\d*\s*:\s*ON\s+([A-Za-z]+)\s+Fc\s+(-?\d+(?:\.\d+)?)\s*Hz(?:\s+Gain\s+(-?\d+(?:\.\d+)?)\s*dB)?(?:\s+Q\s+(\d+(?:\.\d+)?))?/gi;
  let m;
  while ((m = re.exec(raw))) {
    filters.push({
      type: m[1].toUpperCase(),
      fc: Number(m[2]),
      gain: m[3] == null ? 0 : Number(m[3]),
      q: m[4] == null ? 0.7 : Number(m[4])
    });
  }
  if (!filters.length) throw new Error('不是 AutoEQ 的 GraphicEQ / ParametricEQ 文本');
  return { kind: 'parametric', preamp, filters };
}

function autoEqGains(text) {
  const parsed = parseAutoEqText(text);
  const gains = EQ_BANDS.map(f => {
    let db = 0;
    if (parsed.kind === 'graphic') {
      db = autoEqInterp(parsed.points, f);
    } else {
      for (const flt of parsed.filters) {
        if (flt.type === 'PK' || flt.type === 'PEQ') db += autoEqPeakDb(f, flt.fc, flt.gain, flt.q);
        else if (flt.type === 'LS' || flt.type === 'LSC' || flt.type === 'LSQ') db += autoEqShelfDb(f, flt.fc, flt.gain, flt.q, false);
        else if (flt.type === 'HS' || flt.type === 'HSC' || flt.type === 'HSQ') db += autoEqShelfDb(f, flt.fc, flt.gain, flt.q, true);
      }
    }
    return db + parsed.preamp;
  });
  const maxAbs = Math.max(...gains.map(v => Math.abs(v)), 0);
  const scale = maxAbs > 12 ? 12 / maxAbs : 1;
  return {
    gains: gains.map(v => Math.round(clamp(v * scale, -12, 12))),
    lifted: maxAbs > 12,
    kind: parsed.kind,
    filters: parsed.kind === 'parametric' ? parsed.filters.length : parsed.points.length
  };
}

async function importAutoEqFile(file) {
  if (!file) return;
  let text = '';
  try {
    text = await file.text();
  } catch (e) {
    toast(`读不到文件：${e.message || e}`, true);
    return;
  }
  let res;
  try {
    res = autoEqGains(text);
  } catch (e) {
    toast(`导入失败：${e.message || e}`, true);
    return;
  }
  if (!res.gains.some(v => v !== 0)) { toast('这条曲线在 10 个频段上都是平的，没东西可导入', true); return; }
  state.eqGains = res.gains;
  state.eqPreset = 'custom';
  state.eqEnabled = true;
  applyEq();
  paintEqUi();
  saveSetting('eqGains', state.eqGains);
  saveSetting('eqPreset', state.eqPreset);
  saveSetting('eqEnabled', state.eqEnabled);
  toast(`已导入 ${file.name || 'AutoEQ 曲线'}（${res.kind === 'graphic' ? `${res.filters} 个频点插值` : `${res.filters} 个滤波器`}）${res.lifted ? '，超出 ±12dB 已按比例压回' : ''}`);
}

function buildEqUi() {
  const presets = $('eqPresets');
  presets.innerHTML = Object.entries(EQ_PRESETS).map(([k, p]) =>
    `<button data-preset="${k}" class="${state.eqPreset === k ? 'active' : ''}">${p.label}</button>`).join('');

  const bands = $('eqBands');
  bands.innerHTML = EQ_BANDS.map((f, i) => `
    <div class="eq-b">
      <span class="eq-val">${state.eqGains[i] > 0 ? '+' : ''}${state.eqGains[i]}</span>
      <div class="eq-slider">
        <input type="range" min="-12" max="12" step="1" value="${state.eqGains[i]}" data-band="${i}" aria-label="${f}Hz">
      </div>
      <span class="eq-freq">${f >= 1000 ? (f / 1000) + 'k' : f}</span>
    </div>`).join('');

  // AutoEQ 曲线导入（耳机补偿曲线一把导入，免手搓 10 段）
  const pop = $('eqPop');
  if (pop && !pop.querySelector('[data-autoeq]')) {
    const bar = document.createElement('div');
    bar.className = 'eq-autoeq';
    bar.style.cssText = 'display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap';
    bar.innerHTML = '<button class="mini-link" data-autoeq>导入 AutoEQ 曲线</button><span style="opacity:.6;font-size:12px">支持 GraphicEQ.txt / ParametricEQ.txt</span><input type="file" accept=".txt,text/plain" hidden>';
    pop.appendChild(bar);
    const picker = bar.querySelector('input');
    bar.querySelector('[data-autoeq]').onclick = () => picker.click();
    picker.onchange = e => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      importAutoEqFile(f);
    };
  }

  presets.onclick = e => {
    const b = e.target.closest('[data-preset]');
    if (!b) return;
    const p = EQ_PRESETS[b.dataset.preset];
    if (!p) return;
    state.eqPreset = b.dataset.preset;
    state.eqGains = p.gains.slice();
    state.eqEnabled = true;
    applyEq();
    saveSetting('eqPreset', state.eqPreset);
    saveSetting('eqGains', state.eqGains);
    saveSetting('eqEnabled', state.eqEnabled);
  };

  bands.oninput = e => {
    const input = e.target.closest('input[data-band]');
    if (!input) return;
    const i = Number(input.dataset.band);
    state.eqGains[i] = Number(input.value);
    state.eqPreset = 'custom';
    state.eqEnabled = true;
    applyEq();
    saveSetting('eqGains', state.eqGains);
    saveSetting('eqEnabled', state.eqEnabled);
    saveSetting('eqPreset', state.eqPreset);
  };
}

function openEq() {
  $('eqPop').hidden = false;
  paintEqUi();
  if (!graphReady) {
    $('eqHint').textContent = '播放一首本地歌曲后生效（在线流暂不经过均衡器）';
  } else if (remoteMode) {
    $('eqHint').textContent = '当前是在线流，均衡器只作用于本地文件';
  } else {
    $('eqHint').textContent = '拖动推子调整各频段增益，实时生效';
  }
}

function closeEq() { $('eqPop').hidden = true; }

/* ---------------- 桌面歌词 ---------------- */
function lyricsPayload() {
  const t = currentTrack();
  return {
    type: 'state',
    title: t ? t.title : '未在播放',
    artist: t ? (t.artist || '未知歌手') : '拖入音乐开始',
    playing: state.playing,
    time: player().currentTime || 0,
    duration: trackDuration(),
    lyrics: state.lyrics,
    accent: palette,
    cover: undefined,
    theme: document.documentElement.dataset.theme,
    offset: lrcOffsetSec(),
    style: lyricsStyle,
    trans: lyricTransOn,
    roma: lyricRomaOn,
    hasTrack: !!t
  };
}

let lyricsCoverId = '';
function pushLyricsState(force = false) {
  if (!lyricsChan || !lyricsActive) return;
  const p = lyricsPayload();
  const t = currentTrack();
  const post = cover => {
    // undefined 表示沿用歌词窗里已有的封面；空串表示清空
    if (cover !== undefined) p.cover = cover;
    try { lyricsChan.postMessage(p); } catch (e) { /* ignore */ }
  };
  if (!t) {
    lyricsCoverId = '';
    post('');
    return;
  }
  // 封面只在首次 / 切歌 / 强制同步时发一次，避免每 240ms 传 70KB base64
  if (force || lyricsCoverId !== t.id) {
    lyricsCoverId = t.id;
    coverDataURL(t).then(post);
  } else {
    post();
  }
}

/* 桌面歌词是独立窗口，拿不到本页的 blob: URL，这里换成 data URL 并缓存（最多 16 首） */
const coverDataCache = new Map();
function coverDataURL(t) {
  if (!t) return Promise.resolve('');
  if (typeof t.cover === 'string') return Promise.resolve(t.cover);
  if (!t.cover) return Promise.resolve('');
  if (coverDataCache.has(t.id)) {
    const cached = coverDataCache.get(t.id);
    coverDataCache.delete(t.id);
    coverDataCache.set(t.id, cached);
    return Promise.resolve(cached);
  }
  return new Promise(resolve => {
    const fr = new FileReader();
    fr.onload = () => {
      coverDataCache.set(t.id, fr.result);
      if (coverDataCache.size > coverDataLimit) coverDataCache.delete(coverDataCache.keys().next().value);
      resolve(fr.result);
    };
    fr.onerror = () => resolve('');
    fr.readAsDataURL(t.cover);
  });
}

function openDesktopLyrics() {
  if (window.liuliDesktop && window.liuliDesktop.openLyrics) {
    window.liuliDesktop.openLyrics();
    toast(lyricsStyle.mode === 'text' ? '纯文字桌面歌词已开启：只显示歌词，可在外观里调透明度与对齐' : '桌面歌词已开启（可拖动、置顶）');
    return;
  }
  if (lyricsWin && !lyricsWin.closed) { lyricsWin.focus(); return; }
  const w = 820, h = lyricsStyle.mode === 'text' ? 160 : 230;
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2));
  const top = Math.max(0, Math.round(window.screenY + window.outerHeight - h - 60));
  lyricsWin = window.open('lyrics-win.html', 'liuli-lyrics', `width=${w},height=${h},left=${left},top=${top},menubar=no,toolbar=no,location=no,status=no,resizable=yes`);
  if (!lyricsWin) { toast('浏览器拦截了弹窗，请允许这个站点弹出窗口', true, 3500); return; }
  toast(lyricsStyle.mode === 'text' ? '纯文字桌面歌词已开启：只显示歌词，可在外观里调透明度与对齐' : '桌面歌词已开启，拖动窗口边缘可调整');
}

function openTextDesktopLyrics() {
  updateLyricsStyle({ mode: 'text' });
  openDesktopLyrics();
}

async function openQuickPanel() {
  if (!window.liuliDesktop?.quickToggle) {
    toast('快速切歌小窗只在桌面版可用', true);
    return;
  }
  try { await window.liuliDesktop.quickToggle(); }
  catch (e) { toast('快速切歌小窗打开失败', true); }
}

async function quickCoverData(t) {
  let src = '';
  try { src = await coverDataURL(t); } catch (e) { return ''; }
  if (!src) return '';
  return new Promise(resolve => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const side = 64;
        const canvas = document.createElement('canvas');
        canvas.width = side;
        canvas.height = side;
        const ctx = canvas.getContext('2d');
        const sw = img.naturalWidth || side;
        const sh = img.naturalHeight || side;
        const cut = Math.min(sw, sh);
        ctx.drawImage(img, (sw - cut) / 2, (sh - cut) / 2, cut, cut, 0, 0, side, side);
        resolve(canvas.toDataURL('image/jpeg', .58));
      } catch (e) {
        resolve(src);
      }
    };
    img.onerror = () => resolve(src);
    img.src = src;
  });
}

async function quickTrackData(t, index) {
  let cover = '';
  try { cover = await quickCoverData(t); } catch (e) { cover = ''; }
  return {
    id: String(t.id || ''),
    index: Number(index) || 0,
    title: String(t.title || ''),
    artist: String(t.artist || ''),
    album: String(t.album || ''),
    duration: Number(t.duration) || 0,
    cover: cover || '',
    remote: !!t.remote
  };
}

async function handleQuickRequest(msg) {
  const type = String(msg?.type || '');
  if (type === 'snapshot') {
    const t = currentTrack();
    return {
      total: state.queue.length,
      index: state.qIndex,
      mode: state.mode,
      playing: !!state.playing,
      current: t ? await quickTrackData(t, state.qIndex) : null
    };
  }
  if (type === 'batch') {
    const total = state.queue.length;
    const start = clamp(Number(msg?.payload?.start) || 0, 0, total);
    const limit = clamp(Number(msg?.payload?.limit) || 10, 1, 20);
    const ids = state.queue.slice(start, start + limit);
    const items = await Promise.all(ids.map((id, i) => {
      const t = trackById(id);
      return t ? quickTrackData(t, start + i) : null;
    }));
    return { start, total, items: items.filter(Boolean) };
  }
  return null;
}

function initQuickBridge() {
  if (!window.liuliDesktop?.onQuickRequest) return;
  window.liuliDesktop.onQuickRequest(msg => {
    const id = msg?.id;
    handleQuickRequest(msg)
      .then(result => window.liuliDesktop.quickReply(id, result))
      .catch(err => {
        console.warn('[琉音] 快速切歌读取失败', err);
        window.liuliDesktop.quickReply(id, null);
      });
  });
  if (window.liuliDesktop.onQuickPlay) {
    window.liuliDesktop.onQuickPlay(({ id, index }) => {
      let i = id ? state.queue.indexOf(id) : -1;
      if (i < 0 && Number(index) >= 0 && Number(index) < state.queue.length) i = Number(index);
      const t = (i >= 0 && trackById(state.queue[i])) || trackById(id);
      if (!t) { toast('这首歌已经不在当前队列里', true); return; }
      if (i < 0) i = state.queue.indexOf(t.id);
      if (i < 0) { toast('这首歌已经不在当前队列里', true); return; }
      playQueue(state.queue.slice(), i);
      toast(`已切到「${t.title}」`);
    });
  }
}

/* ---------------- 游戏 / 听歌悬浮场景 ---------------- */
function paintSceneUi() {
  const btn = $('btnSceneMode');
  if (btn) {
    btn.classList.toggle('active', !!sceneMode);
    btn.setAttribute('aria-pressed', sceneMode ? 'true' : 'false');
  }
  for (const mode of ['game', 'listen']) {
    const card = $(`sceneCard_${mode}`);
    if (!card) continue;
    const active = sceneMode === mode;
    card.classList.toggle('active', active);
    const go = card.querySelector('[data-go]');
    if (go) go.textContent = !window.liuliDesktop?.sceneToggle ? '桌面版可用' : active ? '关闭' : (sceneMode ? '切换' : '开启');
  }
  const hint = $('sceneActiveHint');
  if (hint) {
    hint.textContent = sceneMode === 'game'
      ? '游戏模式正在运行：歌词置顶在游戏画面上方，鼠标会穿透。'
      : sceneMode === 'listen'
        ? '听歌模式正在运行：歌词沉在屏幕底部，浏览其他应用时也能看到。'
        : '当前没有运行悬浮场景。';
    hint.classList.toggle('on', !!sceneMode);
  }
  const stop = $('sceneStop');
  if (stop) stop.hidden = !sceneMode;
}

function applySceneState(st = {}) {
  sceneMode = st && st.active ? String(st.mode || '') : '';
  paintSceneUi();
}

function closeSceneModal() {
  $('modal').hidden = true;
  $('modal').onclick = null;
  $('modalCard').classList.remove('scene-card');
}

async function toggleSceneMode(mode) {
  if (!window.liuliDesktop?.sceneToggle) {
    toast('游戏 / 听歌模式需要桌面客户端：网页版无法跨应用置顶', true, 4200);
    return;
  }
  try {
    const st = await window.liuliDesktop.sceneToggle(mode, sceneSettings[mode]);
    applySceneState(st || {});
    if (st?.active && st.mode === mode) {
      toast(mode === 'game'
        ? '游戏模式已开启：全屏置顶、鼠标穿透，Ctrl+Alt+G 退出'
        : '听歌模式已开启：底部沉浸歌词，Ctrl+Alt+M 退出', false, 3600);
    } else {
      toast(mode === 'game' ? '已退出游戏模式' : '已退出听歌模式');
    }
  } catch (e) {
    toast(`${mode === 'game' ? '游戏' : '听歌'}模式开启失败：${e.message || '桌面接口不可用'}`, true);
  }
}

function saveSceneSetting(mode, key, value) {
  sceneSettings = normalizeSceneSettings({
    ...sceneSettings,
    [mode]: { ...sceneSettings[mode], [key]: value }
  });
  saveSetting('sceneSettings', sceneSettings);
  if (sceneMode === mode && window.liuliDesktop?.sceneConfig) {
    window.liuliDesktop.sceneConfig(mode, sceneSettings[mode]).catch(() => {});
  }
}

function sceneSettingLabel(mode, key, value) {
  const suffix = { offset: '%', width: '%', scale: '×', glass: '%', stroke: 'px' }[key] || '';
  if (key === 'scale') return `${Math.round(Number(value) * 100)}${suffix}`;
  if (key === 'glass') return `${Math.round(Number(value) * 100)}${suffix}`;
  if (key === 'stroke') return Number(value) ? `${Number(value)}${suffix}` : '关闭';
  return `${value}${suffix}`;
}

function sceneTuneForm(mode) {
  const c = sceneSettings[mode];
  const label = mode === 'game' ? '游戏模式' : '听歌模式';
  const alignLabel = { top: '顶部', center: '居中', bottom: '底部' }[c.align] || '顶部';
  return `
    <div class="scene-head scene-tune-head">
      <div>
        <span class="scene-kicker">SCENE TUNING · ${label}</span>
        <h3>${label}外观</h3>
      </div>
      <span class="scene-state ${sceneMode === mode ? 'on' : ''}">${sceneMode === mode ? '正在运行 · 改动实时生效' : '未开启 · 改动会保存'}</span>
    </div>
    <p class="scene-lead">这里只调悬浮歌词的排版和可读性，不改动播放器本身。拖动滑杆就会立刻保存；${mode === 'game' ? '游戏里优先保证不挡视野。' : '桌面背景较亮时，建议提高背景浓度或保留描边。'}</p>
    <div class="scene-tune-grid">
      <section class="scene-tune-block">
        <div class="scene-tune-title"><strong>位置与尺寸</strong><em>${alignLabel} · 宽度 ${c.width}%</em></div>
        <div class="scene-tune-row"><span>停在屏幕</span><div class="scene-tune-seg" data-scene-seg="align">
          <button data-val="top" class="${c.align === 'top' ? 'active' : ''}">顶部</button>
          <button data-val="center" class="${c.align === 'center' ? 'active' : ''}">居中</button>
          <button data-val="bottom" class="${c.align === 'bottom' ? 'active' : ''}">底部</button>
        </div></div>
        <label class="scene-tune-range"><span>距边缘 <b>${c.offset}%</b></span><input type="range" min="2" max="24" step="1" value="${c.offset}" data-scene-range="offset" aria-label="距屏幕边缘"></label>
        <label class="scene-tune-range"><span>最大宽度 <b>${c.width}%</b></span><input type="range" min="56" max="100" step="2" value="${c.width}" data-scene-range="width" aria-label="最大宽度"></label>
        <label class="scene-tune-range"><span>字号 <b>${Math.round(c.scale * 100)}%</b></span><input type="range" min="0.8" max="1.5" step="0.05" value="${c.scale}" data-scene-range="scale" aria-label="字号"></label>
      </section>
      <section class="scene-tune-block">
        <div class="scene-tune-title"><strong>显示内容</strong><em>${c.lines} 行歌词</em></div>
        <div class="scene-tune-row"><span>歌词行数</span><div class="scene-tune-seg" data-scene-seg="lines">
          <button data-val="1" class="${c.lines === 1 ? 'active' : ''}">单行</button>
          <button data-val="2" class="${c.lines === 2 ? 'active' : ''}">双行</button>
          <button data-val="3" class="${c.lines === 3 ? 'active' : ''}">三行</button>
        </div></div>
        <div class="scene-tune-switches">
          <label class="switch-line"><input type="checkbox" data-scene-check="meta" ${c.meta ? 'checked' : ''}><span>歌曲信息</span><em>歌名、歌手和模式标签</em></label>
          <label class="switch-line"><input type="checkbox" data-scene-check="cover" ${c.cover ? 'checked' : ''}><span>封面</span><em>游戏模式默认隐藏</em></label>
          <label class="switch-line"><input type="checkbox" data-scene-check="progress" ${c.progress ? 'checked' : ''}><span>进度与时间</span><em>底部细进度条</em></label>
        </div>
      </section>
      <section class="scene-tune-block">
        <div class="scene-tune-title"><strong>可读性</strong><em>背景越花，参数越高</em></div>
        <label class="scene-tune-range"><span>背景浓度 <b>${Math.round(c.glass * 100)}%</b></span><input type="range" min="0" max="1" step="0.05" value="${c.glass}" data-scene-range="glass" aria-label="背景浓度"></label>
        <label class="scene-tune-range"><span>文字描边 <b>${c.stroke ? c.stroke + 'px' : '关闭'}</b></span><input type="range" min="0" max="3" step="0.25" value="${c.stroke}" data-scene-range="stroke" aria-label="文字描边"></label>
        <div class="scene-note scene-tune-note"><span>鼠标始终穿透，不会挡住游戏操作；快捷键 Ctrl+Alt+${mode === 'game' ? 'G' : 'M'} 可随时关闭。</span></div>
      </section>
    </div>
    <div class="modal-actions">
      <button class="btn" data-scene-back>返回模式选择</button>
      <button class="btn" data-scene-reset>恢复此模式默认</button>
      <button class="btn primary" data-close>完成</button>
    </div>`;
}

function bindSceneTune(card, mode) {
  const titles = card.querySelectorAll('.scene-tune-title em');
  const posTitle = titles[0];
  const lineTitle = titles[1];
  const alignText = c => ({ top: '顶部', center: '居中', bottom: '底部' }[c.align] || '顶部');
  const refresh = () => {
    const c = sceneSettings[mode];
    card.querySelectorAll('[data-scene-range]').forEach(input => {
      const key = input.dataset.sceneRange;
      const b = input.parentElement.querySelector('b');
      input.value = c[key];
      if (b) b.textContent = sceneSettingLabel(mode, key, c[key]);
    });
    if (posTitle) posTitle.textContent = `${alignText(c)} · 宽度 ${c.width}%`;
    if (lineTitle) lineTitle.textContent = `${c.lines} 行歌词`;
  };
  card.querySelectorAll('[data-scene-seg]').forEach(seg => {
    seg.onclick = e => {
      const b = e.target.closest('[data-val]');
      if (!b) return;
      const key = seg.dataset.sceneSeg;
      saveSceneSetting(mode, key, key === 'lines' ? Number(b.dataset.val) : b.dataset.val);
      seg.querySelectorAll('[data-val]').forEach(x => x.classList.toggle('active', x === b));
      refresh();
    };
  });
  card.querySelectorAll('[data-scene-range]').forEach(input => {
    input.oninput = () => {
      const key = input.dataset.sceneRange;
      saveSceneSetting(mode, key, Number(input.value));
      const b = input.parentElement.querySelector('b');
      if (b) b.textContent = sceneSettingLabel(mode, key, sceneSettings[mode][key]);
      if (key === 'width' && posTitle) posTitle.textContent = `${alignText(sceneSettings[mode])} · 宽度 ${sceneSettings[mode].width}%`;
    };
  });
  card.querySelectorAll('[data-scene-check]').forEach(input => {
    input.onchange = () => saveSceneSetting(mode, input.dataset.sceneCheck, input.checked ? 1 : 0);
  });
  card.querySelector('[data-scene-reset]').onclick = () => {
    sceneSettings = normalizeSceneSettings({ ...sceneSettings, [mode]: SCENE_DEFAULT[mode] });
    saveSetting('sceneSettings', sceneSettings);
    if (sceneMode === mode && window.liuliDesktop?.sceneConfig) window.liuliDesktop.sceneConfig(mode, sceneSettings[mode]).catch(() => {});
    openSceneTune(mode);
    toast(`${mode === 'game' ? '游戏' : '听歌'}模式外观已恢复默认`);
  };
  card.querySelector('[data-scene-back]').onclick = () => openSceneModal();
  card.querySelector('[data-close]').onclick = closeSceneModal;
}

function openSceneTune(mode) {
  if (!['game', 'listen'].includes(mode)) return;
  sceneTuneMode = mode;
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card scene-card';
  $('modal').onclick = e => { if (e.target === $('modal')) closeSceneModal(); };
  card.innerHTML = sceneTuneForm(mode);
  bindSceneTune(card, mode);
}

function openSceneModal() {
  sceneTuneMode = '';
  const canUse = !!window.liuliDesktop?.sceneToggle;
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card scene-card';
  $('modal').onclick = e => { if (e.target === $('modal')) closeSceneModal(); };
  card.innerHTML = `
    <div class="scene-head">
      <div>
        <span class="scene-kicker">全屏悬浮 · 鼠标穿透</span>
        <h3>游戏 / 听歌模式</h3>
      </div>
      <span class="scene-state ${sceneMode ? 'on' : ''}" id="sceneActiveHint">${sceneMode === 'game'
        ? '游戏模式正在运行：歌词置顶在游戏画面上方，鼠标会穿透。'
        : sceneMode === 'listen'
          ? '听歌模式正在运行：歌词沉在屏幕底部，浏览其他应用时也能看到。'
          : '当前没有运行悬浮场景。'}</span>
    </div>
    <p class="scene-lead">把歌词铺在正在运行的游戏或其他应用上层。窗口全屏透明、不抢焦点、鼠标直接穿透，操作游戏不会被挡住；每个模式都可以单独调位置、字号、行数和背景浓度。</p>
    <div class="scene-grid">
      <div class="scene-mode-card ${canUse ? '' : 'is-disabled'}" id="sceneCard_game" data-mode="game" role="button" tabindex="0" aria-disabled="${canUse ? 'false' : 'true'}">
        <span class="scene-ico game">${icon('game')}</span>
        <span class="scene-copy">
          <strong>游戏模式</strong>
          <em>双行歌词，强描边，尽量不挡视野</em>
          <small>建议游戏用「无边框全屏」或「窗口化」 · Ctrl+Alt+G</small>
          <button class="scene-edit" data-edit="game">调校外观</button>
        </span>
        <span class="scene-go" data-go>${canUse ? (sceneMode === 'game' ? '关闭' : sceneMode ? '切换' : '开启') : '桌面版可用'}</span>
      </div>
      <div class="scene-mode-card ${canUse ? '' : 'is-disabled'}" id="sceneCard_listen" data-mode="listen" role="button" tabindex="0" aria-disabled="${canUse ? 'false' : 'true'}">
        <span class="scene-ico listen">${icon('headphones')}</span>
        <span class="scene-copy">
          <strong>听歌模式</strong>
          <em>液态玻璃歌词卡，可带歌曲信息和进度</em>
          <small>看网页、视频或桌面时也能沉浸跟唱 · Ctrl+Alt+M</small>
          <button class="scene-edit" data-edit="listen">调校外观</button>
        </span>
        <span class="scene-go" data-go>${canUse ? (sceneMode === 'listen' ? '关闭' : sceneMode ? '切换' : '开启') : '桌面版可用'}</span>
      </div>
    </div>
    <div class="scene-note">
      <span>${canUse ? '悬浮层默认覆盖鼠标所在的那块屏幕。' : '当前是网页版，安装桌面客户端后才能跨应用置顶。'}</span>
      <span>独占全屏游戏可能绕过桌面合成器；部分反作弊游戏会拦截任何覆盖层。</span>
    </div>
    <div class="modal-actions">
      <button class="btn" data-close>关闭</button>
      ${canUse ? `<button class="btn danger" id="sceneStop" data-stop ${sceneMode ? '' : 'hidden'}>关闭悬浮歌词</button>` : ''}
    </div>`;
  paintSceneUi();
  card.querySelectorAll('[data-mode]').forEach(el => {
    el.onclick = e => {
      if (e.target.closest('[data-edit]') || el.getAttribute('aria-disabled') === 'true') return;
      toggleSceneMode(el.dataset.mode);
    };
    el.onkeydown = e => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('[data-edit]')) {
        e.preventDefault();
        toggleSceneMode(el.dataset.mode);
      }
    };
  });
  card.querySelectorAll('[data-edit]').forEach(el => {
    el.onclick = e => { e.stopPropagation(); openSceneTune(el.dataset.edit); };
  });
  const stop = card.querySelector('[data-stop]');
  if (stop) stop.onclick = async () => {
    try { applySceneState(await window.liuliDesktop.sceneClose() || {}); toast('已关闭悬浮歌词'); }
    catch (e) { toast('关闭失败：' + (e.message || '桌面接口不可用'), true); }
  };
  card.querySelector('[data-close]').onclick = closeSceneModal;
}

function initSceneBridge() {
  if (!window.liuliDesktop?.onSceneState) return;
  window.liuliDesktop.sceneState()
    .then(st => applySceneState(st || {}))
    .catch(() => {});
  window.liuliDesktop.onSceneState(st => applySceneState(st || {}));
}

if (lyricsChan) {
  lyricsChan.onmessage = e => {
    const m = e.data || {};
    if (m.type === 'hello') {
      lyricsActive = true;
      pushLyricsState(true);
      return;
    }
    if (m.type === 'closed') { lyricsActive = false; return; }
    if (m.type === 'cmd') {
      if (m.cmd === 'toggle') togglePlay();
      if (m.cmd === 'prev') step(-1);
      if (m.cmd === 'next') step(1);
      if (m.cmd === 'seek' && isFinite(m.time)) { player().currentTime = m.time; updateProgress(); }
    }
  };
}

/* ---------------- 歌词 ---------------- */
function lyricSourceLabel(t) {
  if (!t) return '';
  if (!state.lyrics.length) return t.remote ? '在线曲目 · 暂无歌词' : '暂无歌词';
  let src = String(t.lrcSource || (t.lrc ? '本地歌词' : '在线歌词')).trim();
  if (/^LRCLIB/i.test(src)) src = 'LRCLIB';
  else if (/^MusicFree|音源/i.test(src)) src = '音源歌词';
  else if (!src) src = t.remote ? '在线歌词' : '本地歌词';
  if (src.length > 12) src = src.slice(0, 12) + '…';
  return `${src} · ${state.lyrics.length} 行`;
}

function renderLyricMeta() {
  const el = $('lyrMeta');
  if (!el) return;
  const t = currentTrack();
  el.textContent = t ? lyricSourceLabel(t) : '未播放';
  el.title = t?.lrcSource ? `歌词来源：${t.lrcSource}` : '';
}

function applyLyricFont() {
  const box = $('lyrics');
  if (box) box.style.setProperty('--lyr-scale', lyricFontScale.toFixed(2));
  const out = $('lyrFontVal');
  if (out) {
    out.textContent = `${Math.round(lyricFontScale * 100)}%`;
    out.title = lyricFontScale === 1 ? '当前为默认字号' : '点击恢复默认字号';
  }
}

function stepLyricFont(delta) {
  lyricFontScale = clamp(Math.round((lyricFontScale + delta) * 100) / 100, 0.8, 1.3);
  try { localStorage.setItem(LYRIC_FONT_KEY, String(lyricFontScale)); } catch (e) { /* ignore */ }
  applyLyricFont();
  const line = state.lyricEls[state.lyricIndex];
  if (line) {
    state.userScrollAt = 0;
    autoScroll(line);
  }
}

function syncLyricFollowButton() {
  const btn = $('btnLyricFollow');
  if (!btn) return;
  btn.classList.toggle('on', lyricFollow);
  btn.setAttribute('aria-pressed', lyricFollow ? 'true' : 'false');
  btn.title = lyricFollow ? '跟随当前歌词行；点击可自由浏览' : '跟随已关闭；点击回到当前歌词行';
}

function setLyricFollow(on) {
  lyricFollow = !!on;
  try { localStorage.setItem(LYRIC_FOLLOW_KEY, lyricFollow ? '1' : '0'); } catch (e) { /* ignore */ }
  syncLyricFollowButton();
  if (lyricFollow) {
    state.userScrollAt = 0;
    const line = state.lyricEls[state.lyricIndex];
    if (line) autoScroll(line);
  }
}

function renderLyrics() {
  applyLyricFont();
  renderLyricMeta();
  const box = $('lyrics');
  if (!state.lyrics.length) {
    box.innerHTML = `<div class="lyr-empty">${icon('lyrics')}
      <span>${currentTrack() ? '这首歌还没有歌词' : '选一首歌开始播放'}</span>
      <span>支持同名 .lrc / .krc / .qrc 自动匹配，也可以手动导入</span></div>`;
    state.lyricEls = [];
    state.lyricIndex = -1;
    return;
  }
  box.innerHTML = state.lyrics.map((l, i) => {
    const harmony = l.harmony ? `<span class="lyr-harmony">${esc(l.harmony)}</span>` : '';
    const tr = lyricTransOn && l.tr ? `<span class="lyr-tr">${esc(l.tr)}</span>` : '';
    const roma = lyricRomaOn && l.roma ? `<span class="lyr-roma">${esc(l.roma)}</span>` : '';
    if (l.words?.length) {
      const inner = l.words.map(w => `<span class="word" data-wt="${Number(w.t).toFixed(3)}">${esc(w.text)}</span>`).join('');
      return `<div class="lyr-line" data-t="${l.t}" data-i="${i}"><span class="karaoke words">${inner}</span>${harmony}${roma}${tr}</div>`;
    }
    return `<div class="lyr-line" data-t="${l.t}" data-i="${i}"><span class="karaoke">${esc(l.text)}</span>${harmony}${roma}${tr}</div>`;
  }).join('');
  state.lyricEls = [...box.querySelectorAll('.lyr-line')];
  state.lyricIndex = -1;
  box.scrollTop = 0;
  syncLyricTransButton();
  syncLyricRomaButton();
  updateLyric(0);
}

function autoScroll(line) {
  if (!lyricFollow) return;
  if (Date.now() - state.userScrollAt < 3500) return;
  const box = $('lyrics');
  const r = line.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  const target = box.scrollTop + (r.top - b.top) - box.clientHeight / 2 + r.height / 2;
  box.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
}

function updateLyric(t) {
  // 歌词 DOM 只存在于全屏歌词层；没打开时不必每帧计算和刷新。
  if (!state.overlay) return;
  if (!state.lyrics.length || !state.lyricEls.length) return;
  const off = lrcOffsetSec();
  const ct = t - off;
  let idx = -1;
  for (let i = 0; i < state.lyrics.length; i++) {
    if (state.lyrics[i].t <= ct + 0.05) idx = i; else break;
  }
  if (idx !== state.lyricIndex) {
    // 只碰上一行/当前行/下一行：以前是整首 forEach，一首 100 行加逐字词块换行时
    // 会连着 querySelector 上千次，长歌词在老手机上直接掉帧。
    const prev = state.lyricIndex;
    const touched = new Set([idx - 1, idx, idx + 1, prev - 1, prev, prev + 1]);
    // 往回拖进度条时，把跨过去的那些行的逐字进度清掉，否则会显示成已经唱完。
    if (idx < prev) for (let i = idx + 2; i <= prev + 1; i++) touched.add(i);
    for (const i of touched) {
      const el = state.lyricEls[i];
      if (!el) continue;
      el.classList.toggle('active', i === idx);
      el.classList.toggle('near', i === idx + 1 || i === idx - 1);
      if (i !== idx) {
        const k = el.querySelector('.karaoke');
        if (k) k.style.setProperty('--p', '0%');
        const words = el.querySelectorAll('.word.done, .word.cur');
        for (const w of words) w.classList.remove('done', 'cur');
      }
    }
    state.lyricIndex = idx;
    const stageLine = $('stageLyric');
    if (stageLine) stageLine.textContent = idx >= 0 ? (state.lyrics[idx].text || '') : '';
    if (idx >= 0 && state.lyricEls[idx]) autoScroll(state.lyricEls[idx]);
  }
  if (idx >= 0) {
    const line = state.lyricEls[idx];
    if (!line) return;
    const cur = state.lyrics[idx];
    const next = state.lyrics[idx + 1];
    const end = next ? next.t : cur.t + Math.max(2.5, (state.lyrics.length > 1 ? 3 : 4));
    const span = Math.max(0.6, end - cur.t);
    if (cur.words?.length) {
      const els = [...line.querySelectorAll('.word')];
      let last = -1;
      els.forEach((el, i) => { if (Number(el.dataset.wt) <= ct + 0.03) last = i; });
      els.forEach((el, i) => {
        el.classList.toggle('done', i <= last);
        el.classList.toggle('cur', i === last);
      });
    } else {
      const p = clamp((ct - cur.t) / span, 0, 1);
      const k = line.querySelector('.karaoke');
      if (k) k.style.setProperty('--p', (p * 100).toFixed(1) + '%');
    }
  }
}

function lrcOffsetSec() {
  const t = currentTrack();
  return t && !t.remote ? (Number(t.lrcOffset) || 0) : 0;
}

function renderLrcOffset() {
  const el = $('lrcReset');
  if (!el) return;
  const off = lrcOffsetSec();
  el.textContent = `${off > 0 ? '+' : ''}${off.toFixed(1)}s`;
}

function stepLrcOffset(delta) {
  const t = currentTrack();
  if (!t || t.remote) { toast('先播放一首本地歌曲', true); return; }
  const next = clamp((Number(t.lrcOffset) || 0) + delta, -10, 10);
  t.lrcOffset = Math.round(next * 10) / 10;
  dbPut('tracks', t).catch(() => {});
  renderLrcOffset();
  state.lyricIndex = -1;
  updateLyric(player().currentTime || 0);
  pushLyricsState(true);
  toast(`歌词偏移 ${t.lrcOffset > 0 ? '+' : ''}${t.lrcOffset.toFixed(1)}s`);
}

function resetLrcOffset() {
  stepLrcOffset(-(Number(currentTrack()?.lrcOffset) || 0));
}

/* ---------------- 桌面歌词外观 ---------------- */
function lyricsColorValue(color) {
  if (color === 'accent') return `hsl(${palette[0]} ${palette[1]}% ${palette[2]}%)`;
  return LYRICS_COLORS[color] || LYRICS_COLORS.white;
}

function updateLyricsStyle(patch) {
  lyricsStyle = normalizeLyricsStyle({ ...lyricsStyle, ...patch });
  try { localStorage.setItem(LYRICS_STYLE_KEY, JSON.stringify(lyricsStyle)); } catch (e) { /* ignore */ }
  renderLyricsStyleForm();
  pushLyricsState(false);
}

function renderLyricsStyleForm() {
  const font = $('lsFont');
  if (!font) return;
  font.value = lyricsStyle.fontSize;
  $('lsFontVal').textContent = `${lyricsStyle.fontSize}px`;
  $('lsOpacity').value = lyricsStyle.opacity;
  $('lsOpacityVal').textContent = `${Math.round(lyricsStyle.opacity * 100)}%`;
  document.querySelectorAll('#lsColors button').forEach(b => {
    b.classList.toggle('active', b.dataset.color === lyricsStyle.color);
  });
  document.querySelectorAll('#lsLines button').forEach(b => {
    b.classList.toggle('active', b.dataset.lines === lyricsStyle.lines);
  });
  document.querySelectorAll('#lsModes button').forEach(b => {
    b.classList.toggle('active', b.dataset.mode === lyricsStyle.mode);
  });
  const stroke = $('lsStroke');
  if (stroke) {
    stroke.checked = lyricsStyle.stroke;
    $('lsStrokeColor').disabled = !lyricsStyle.stroke;
    $('lsStrokeColor').value = lyricsStyle.strokeColor;
    const width = $('lsStrokeWidth');
    if (width) {
      width.value = lyricsStyle.strokeWidth;
      width.disabled = !lyricsStyle.stroke;
      $('lsStrokeWidthVal').textContent = lyricsStyle.stroke ? `${lyricsStyle.strokeWidth.toFixed(2).replace(/0$/, '')}px` : '关闭';
    }
  }
  document.querySelectorAll('#lsAlign button').forEach(b => {
    b.classList.toggle('active', b.dataset.align === lyricsStyle.align);
  });
  const pv = $('lsPreview');
  if (pv) {
    pv.style.fontSize = `${Math.max(14, Math.round(lyricsStyle.fontSize * 0.58))}px`;
    pv.style.opacity = lyricsStyle.opacity;
    pv.style.color = lyricsColorValue(lyricsStyle.color);
    pv.style.textAlign = lyricsStyle.align;
    pv.style.webkitTextStroke = lyricsStyle.stroke ? `${lyricsStyle.strokeWidth}px ${lyricsStyle.strokeColor}` : '';
  }
}

function closeLyricsStyleModal() {
  $('modal').hidden = true;
  $('modal').onclick = null;
  $('modalCard').classList.remove('lyr-style-card');
}

function openLyricsStyleModal() {
  const card = $('modalCard');
  const colorButtons = Object.keys(LYRICS_COLORS).map(color => {
    const label = { accent: '跟随封面', white: '月白', warm: '暖金', mint: '薄荷', rose: '雾玫' }[color];
    return `<button data-color="${color}" style="--c:${lyricsColorValue(color)}" title="${label}" aria-label="${label}"></button>`;
  }).join('');
  $('modal').hidden = false;
  card.classList.add('lyr-style-card');
  card.innerHTML = `
    <h3>桌面歌词外观</h3>
    <p>设置会实时同步到桌面歌词窗，只影响歌词显示，不改动音频和 LRC 文件。「纯文字」会隐藏封面、歌名和面板背景，但仍保留你设置的透明度、颜色、行数与对齐；背景越花，建议保留一点描边。</p>
    <div class="lyr-style-form">
      <div class="lyr-style-row"><span>显示方式</span><div class="lyr-style-seg" id="lsModes">
        <button data-mode="panel">完整面板</button>
        <button data-mode="text">纯文字</button>
      </div></div>
      <label class="lyr-style-row"><span class="row-top"><span>字号</span><output id="lsFontVal"></output></span>
        <input id="lsFont" type="range" min="20" max="64" step="1" aria-label="桌面歌词字号">
      </label>
      <label class="lyr-style-row"><span class="row-top"><span>透明度</span><output id="lsOpacityVal"></output></span>
        <input id="lsOpacity" type="range" min="0.35" max="1" step="0.01" aria-label="桌面歌词透明度">
      </label>
      <div class="lyr-style-row"><span>颜色</span><div class="lyr-style-colors" id="lsColors">${colorButtons}</div></div>
      <div class="lyr-style-row"><span>对齐</span><div class="lyr-style-seg" id="lsAlign">
        <button data-align="center">居中</button>
        <button data-align="left">左对齐</button>
      </div></div>
      <div class="lyr-style-row lyr-stroke-row"><span>文字描边</span><span class="lyr-stroke-tools"><input id="lsStroke" type="checkbox" aria-label="桌面歌词文字描边"><input id="lsStrokeColor" type="color" aria-label="描边颜色"></span></label>
      <label class="lyr-style-row"><span class="row-top"><span>描边粗细</span><output id="lsStrokeWidthVal"></output></span>
        <input id="lsStrokeWidth" type="range" min="0.5" max="3" step="0.25" aria-label="描边粗细">
      </label>
      <div class="lyr-style-row"><span>行数</span><div class="lyr-style-seg" id="lsLines">
        <button data-lines="triple">三行</button>
        <button data-lines="double">双行</button>
        <button data-lines="single">单行</button>
      </div></div>
      <div class="lyr-style-preview" id="lsPreview">夜色落进玻璃的褶皱里</div>
    </div>
    <div class="modal-actions">
      <button class="btn" data-reset>恢复默认</button>
      <button class="btn primary" data-close>完成</button>
    </div>`;
  renderLyricsStyleForm();
  $('lsFont').oninput = e => updateLyricsStyle({ fontSize: Number(e.target.value) });
  $('lsOpacity').oninput = e => updateLyricsStyle({ opacity: Number(e.target.value) });
  $('lsColors').onclick = e => {
    const b = e.target.closest('[data-color]');
    if (b) updateLyricsStyle({ color: b.dataset.color });
  };
  $('lsLines').onclick = e => {
    const b = e.target.closest('[data-lines]');
    if (b) updateLyricsStyle({ lines: b.dataset.lines });
  };
  $('lsStroke').onchange = e => updateLyricsStyle({ stroke: e.target.checked });
  $('lsStrokeColor').oninput = e => updateLyricsStyle({ strokeColor: e.target.value });
  $('lsStrokeWidth').oninput = e => updateLyricsStyle({ strokeWidth: Number(e.target.value) });
  $('lsAlign').onclick = e => {
    const b = e.target.closest('[data-align]');
    if (b) updateLyricsStyle({ align: b.dataset.align });
  };
  $('lsModes').onclick = e => {
    const b = e.target.closest('[data-mode]');
    if (b) updateLyricsStyle({ mode: b.dataset.mode });
  };
  card.querySelector('[data-reset]').onclick = () => updateLyricsStyle({ ...DEFAULT_LYRICS_STYLE });
  card.querySelector('[data-close]').onclick = closeLyricsStyleModal;
  $('modal').onclick = e => { if (e.target === $('modal')) closeLyricsStyleModal(); };
}


/* ---------------- 进度 ---------------- */
function trackDuration(t = null) {
  if (t && Number.isFinite(Number(t.duration)) && Number(t.duration) > 0) return Number(t.duration);
  const el = player();
  if (isFinite(el.duration) && el.duration > 0) return el.duration;
  const cur = currentTrack();
  return cur ? cur.duration || 0 : 0;
}

/* 记住每首歌播到哪儿了，下次点开接着放 */
function rememberPosition() {
  if (remoteMode) return;
  const t = currentTrack();
  if (!t || !t.file || audio.readyState === 0) return;
  const cur = audio.currentTime;
  if (!isFinite(cur)) return;
  const total = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (t.duration || 0);
  const keep = cur > 3 && (!total || cur < total - 3);
  const next = keep ? Math.round(cur * 10) / 10 : 0;
  if (Math.abs((t.pos || 0) - next) < 3) return;
  t.pos = next;
  dbPut('tracks', t).catch(() => {});
}

function updateProgress() {
  const el = player();
  const d = trackDuration();
  let t = el.currentTime || 0;
  if (state.abActive && state.abB > state.abA && t >= state.abB - 0.02) {
    try { el.currentTime = state.abA; } catch (e) { /* ignore */ }
    t = state.abA;
  }
  const p = d > 0 ? clamp(t / d, 0, 1) : 0;
  const pct = (p * 100) + '%';
  $('nbFill').style.width = pct;
  $('nbKnob').style.left = pct;
  $('mpFill').style.width = pct;
  if (state.overlay) {
    $('ovFill').style.width = pct;
    $('ovKnob').style.left = pct;
  }
  const c = fmtTime(t), e = fmtTime(d);
  if (c !== lastProgCur) { $('nbCur').textContent = c; $('mpTime').textContent = `${c} / ${e}`; lastProgCur = c; }
  if (e !== lastProgDur) { $('nbDur').textContent = e; $('mpTime').textContent = `${c} / ${e}`; lastProgDur = e; }
  if (state.overlay) { $('ovCur').textContent = c; $('ovDur').textContent = e; }
  if (state.currentId !== progRowId || !progRowEl || !progRowEl.isConnected) {
    progRowId = state.currentId;
    progRowEl = state.currentId ? document.querySelector(`.row[data-id="${cssId(state.currentId)}"] .row-prog i`) : null;
  }
  if (progRowEl) progRowEl.style.width = (p * 100).toFixed(1) + '%';
  updateLyric(t);
  publishDesktopMedia();
}

/* ---------------- 播放引擎 ---------------- */
function ensureGraph() {
  if (graphReady) return;
  try {
    actx = new (window.AudioContext || window.webkitAudioContext)();
    const decks = [audio, spareAudio];
    const srcNodes = decks.map(el => {
      const cached = mediaSources.get(el);
      if (cached && cached.ctx === actx) return cached.node;
      const node = actx.createMediaElementSource(el);
      mediaSources.set(el, { ctx: actx, node });
      return node;
    });
    analyser = actx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.82;
    gainNode = actx.createGain();
    gainNode.gain.value = state.muted ? 0 : state.volume;

    eqNodes = EQ_BANDS.map((f, i) => {
      const n = actx.createBiquadFilter();
      n.type = 'peaking';
      n.frequency.value = f;
      n.Q.value = 1.1;
      n.gain.value = eqGainValue(i);
      return n;
    });

    const head = eqNodes[0] || analyser;
    srcNodes.forEach(n => n.connect(head));
    let node = head;
    preAnalyser = actx.createGain();
    preAnalyser.gain.value = 1;
    if (head !== analyser) {
      for (let i = 1; i < eqNodes.length; i++) {
        node.connect(eqNodes[i]);
        node = eqNodes[i];
      }
      node.connect(preAnalyser);
    }
    preAnalyser.connect(analyser);
    compNode = actx.createDynamicsCompressor();
    analyser.connect(gainNode);
    gainNode.connect(compNode);
    compNode.connect(actx.destination);
    freqData = new Uint8Array(analyser.frequencyBinCount);
    graphReady = true;
    applyEq();
    rebuildParaEq();
  } catch (e) {
    console.warn('音频图初始化失败', e);
  }
}

function replayGainDb(t) {
  if (!state.rgEnabled || !t || !t.file) return 0;
  const db = Number(t.rgTrack ?? t.rgAlbum);
  return Number.isFinite(db) ? clamp(db, -30, 30) : 0;
}

function effectiveVolume(t = currentTrack()) {
  if (state.muted) return 0;
  const rg = Math.pow(10, replayGainDb(t) / 20);
  return clamp(state.volume * (state.sleepFade || 1) * rg, 0, 1);
}

function applyVolume() {
  const eff = effectiveVolume();
  if (gainNode) gainNode.gain.value = eff;
  streamAudio.volume = eff;
  if (remoteSpare) remoteSpare.volume = eff;
  $('volume').value = state.muted ? 0 : state.volume;
  const v = $('nbVolume');
  v.classList.toggle('on', !state.muted && state.volume > 0);
  v.innerHTML = icon(state.muted || state.volume === 0 ? 'mute' : 'volume');
}

/* ---------------- 本地无缝播放 ---------------- */
function gaplessNextTrack() {
  if (!state.gapless || remoteMode || state.sleepTrackEnd) return null;
  if (state.mode === 'one' || state.mode === 'shuffle') return null;
  const q = state.queue;
  if (!q.length || q.length < 2) return null;
  let i = state.qIndex;
  if (i < 0) i = q.indexOf(state.currentId);
  if (i < 0) return null;
  const nextId = q[i + 1] || q[0];
  if (!nextId || nextId === state.currentId) return null;
  const next = trackById(nextId);
  return next && next.file ? next : null;
}

function clearGaplessPreload(pauseSpare = true) {
  clearTimeout(gaplessTimer);
  gaplessTimer = null;
  if (gaplessRaf) { cancelAnimationFrame(gaplessRaf); gaplessRaf = 0; }
  gaplessNextId = '';
  gaplessReady = false;
  if (pauseSpare) {
    try {
      spareAudio.pause();
      spareAudio.removeAttribute('src');
      spareAudio.load();
    } catch (e) { /* ignore */ }
    spareAudio.volume = 0;
  }
  if (gaplessUrl) {
    try { URL.revokeObjectURL(gaplessUrl); } catch (e) { /* ignore */ }
    gaplessUrl = '';
  }
}

function scheduleGaplessPreload(delay = 2200) {
  clearTimeout(gaplessTimer);
  gaplessTimer = null;
  if (!state.gapless || remoteMode) return;
  gaplessTimer = setTimeout(() => {
    gaplessTimer = null;
    preloadGapless();
  }, Math.max(0, delay));
}

function preloadGapless() {
  if (!state.gapless || remoteMode) return;
  const next = gaplessNextTrack();
  if (!next) { clearGaplessPreload(); return; }
  if (gaplessNextId === next.id && gaplessUrl) return;
  ensureGraph();
  try { spareAudio.pause(); } catch (e) { /* ignore */ }
  spareAudio.volume = 0;
  if (gaplessUrl) {
    try { URL.revokeObjectURL(gaplessUrl); } catch (e) { /* ignore */ }
  }
  gaplessNextId = next.id;
  gaplessReady = false;
  gaplessUrl = URL.createObjectURL(next.file);
  spareAudio.src = gaplessUrl;
  spareAudio.playbackRate = state.rate;
  spareAudio.load();
  const markReady = () => {
    if (gaplessNextId !== next.id) return;
    if (spareAudio.readyState >= 2) {
      gaplessReady = true;
      startGaplessWatch();
    }
  };
  spareAudio.addEventListener('loadeddata', markReady, { once: true });
  spareAudio.addEventListener('canplay', markReady, { once: true });
  if (spareAudio.readyState >= 2) markReady();
}

function startGaplessWatch() {
  if (gaplessRaf || !gaplessReady || !gaplessNextId) return;
  const tick = () => {
    gaplessRaf = 0;
    if (!gaplessReady || !gaplessNextId || remoteMode || audio.paused) return;
    const remain = (isFinite(audio.duration) ? audio.duration : 0) - (audio.currentTime || 0);
    if (remain <= 0.045 && remain > -0.25) {
      swapGapless();
      return;
    }
    if (remain > 0.045) gaplessRaf = requestAnimationFrame(tick);
  };
  gaplessRaf = requestAnimationFrame(tick);
}

function swapGapless() {
  if (gaplessSwap_busy) return;
  const next = trackById(gaplessNextId);
  if (!next || !gaplessReady || spareAudio.readyState < 2) return;
  gaplessSwap_busy = true;
  try {
    const oldDeck = audio;
    const incoming = spareAudio;
    const target = effectiveVolume(next);
    incoming.currentTime = 0;
    incoming.playbackRate = state.rate;
    incoming.volume = 0;
    const started = incoming.play();
    if (started && started.catch) started.catch(() => {
      gaplessSwap_busy = false;
      if (audio !== incoming || !state.playing) return;
      state.playing = false;
      setPlayIcons();
      markPlaying();
      toast('下一首被系统暂停，请手动继续', true);
    });
    fadeElement(oldDeck, 0, 45, () => {
      try {
        oldDeck.pause();
        oldDeck.removeAttribute('src');
        oldDeck.load();
      } catch (e) { /* ignore */ }
      oldDeck.volume = 0;
    });
    fadeElement(incoming, target, 45);
    audio = incoming;
    spareAudio = oldDeck;
    const oldUrl = audioSrcUrl;
    audioSrcUrl = gaplessUrl;
    gaplessUrl = '';
    gaplessNextId = '';
    gaplessReady = false;
    if (oldUrl && oldUrl !== audioSrcUrl) setTimeout(() => { try { URL.revokeObjectURL(oldUrl); } catch (e) { /* ignore */ } }, 220);

    scrobbleFinalize();
    next.pos = 0;
    if ((!next.duration || next.duration <= 0) && isFinite(incoming.duration) && incoming.duration > 0) {
      next.duration = incoming.duration;
      dbPut('tracks', next).catch(() => {});
    }
    state.currentId = next.id;
    state.qIndex = state.queue.indexOf(next.id);
    state.lyrics = buildLyricRows(next);
    applyPalette(next);
    renderNow();
    renderLyrics();
    state.playing = true;
    updateProgress();
    updateMediaSession(next);
    publishDesktopMedia(true);
    setPlayIcons();
    markPlaying();
    pushLyricsState(true);
    pushTrayState();
    statOnPlay();
    scrobbleStart(next);
    schedulePresence(0);
    scheduleGaplessPreload(2200);
  } catch (e) {
    console.warn('无缝切换失败', e);
  } finally {
    setTimeout(() => { gaplessSwap_busy = false; }, 80);
  }
}

async function loadTrack(t, autoplay = true, skipFade = false) {
  if (!t) return;
  if (pendingLastTrack && t.id === pendingLastTrack.id) pendingLastTrack = null;
  const loadSeq = ++loadTrackSeq;
  clearTimeout(remotePrefetchTimer);
  // 预取 URL 有有效期，超过 8 分钟就重新解析，避免一按播放就报资源失效。
  if (!t.file && t.url && t._prefetchedAt && Date.now() - t._prefetchedAt > 8 * 60 * 1000) {
    t.needsResolve = true;
    t.url = '';
    remoteResolveCache.delete(remoteResolveKey(t));
  }
  if (t.needsResolve) {
    const nt = $('nbTitle'), na = $('nbArtist');
    if (nt) nt.textContent = t.title || '正在打开';
    if (na) na.textContent = applyCachedResolve(t) ? '正在接上音源…' : '正在连接音源…';
    try { await ensureMusicFreeResolved(t, { searchDelay: 240 }); }
    catch (e) {
      if (loadSeq === loadTrackSeq) {
        renderNow();
        toast(e.message || '这个音源暂时无法播放', true, 5200, e.detail || '');
      }
      return;
    }
    if (loadSeq !== loadTrackSeq) return;
  }
  if (!t.file && !t.url) { toast('这个条目的文件引用已失效，请重新导入', true); return; }
  if (state.currentId && state.currentId !== t.id) scrobbleFinalize();
  clearGaplessPreload();
  rememberPosition();

  const isRemote = !t.file || !!t._useRemoteFallback;
  if (isRemote && !remoteMode) audio.pause();  if (!isRemote && remoteMode) streamAudio.pause();
  const oldRemote = remoteMode;
  if (isRemote && !oldRemote) {
    // 在线流不需要本地 deck 的缓冲，先卸载再加载，避免两套音频同时占内存。
    try { audio.removeAttribute('src'); audio.load(); } catch (e) { /* ignore */ }
    if (audioSrcUrl) { try { URL.revokeObjectURL(audioSrcUrl); } catch (e) { /* ignore */ } audioSrcUrl = null; }
  } else if (!isRemote && oldRemote) {
    try { streamAudio.removeAttribute('src'); streamAudio.load(); } catch (e) { /* ignore */ }
    clearRemotePreload();
  }
  remoteMode = isRemote;
  if (isRemote) {
    if (remoteReady && remoteNextId === t.id) {
      remoteKeepPosition = true;
      const old = streamAudio;
      streamAudio = remoteSpare;
      remoteSpare = old;
      remoteReady = false;
      remoteNextId = '';
      remoteNextUrl = '';
      try {
        old.pause();
        old.removeAttribute('src');
        old.load();
        old.volume = 0;
      } catch (e) { /* ignore */ }
    } else {
      clearRemotePreload();
    }
  }
  const el = player();
  el._liuliLoadSeq = loadSeq;
  const targetVolume = effectiveVolume(t);
  if (!skipFade && state.crossfade && autoplay && state.playing && state.currentId && state.currentId !== t.id && !isRemote && !oldRemote) {
    if (loadTrack._fading) return;
    loadTrack._fading = true;
    const outEl = audio;
    fadeElement(outEl, 0, 180, () => {
      loadTrack._fading = false;
      outEl.volume = targetVolume;
      loadTrack(t, autoplay, true);
    });
    return;
  }

  if (isRemote) {
    preconnectStream(t.url);
    /* 地址没变但元素已经处于 error 状态时，直接赋同一个 src 不会重新请求；
     * 先卸载再设，用户手点重播和自动重试都能真正重连。 */
    if (streamAudio.src === t.url && streamAudio.error) {
      try { streamAudio.removeAttribute('src'); streamAudio.load(); } catch (e) { /* ignore */ }
    }
    if (streamAudio.src !== t.url) streamAudio.src = t.url;
  } else {
    ensureGraph();
    if (graphReady && actx.state === 'suspended') actx.resume().catch(() => {});
    if (audioSrcUrl) URL.revokeObjectURL(audioSrcUrl);
    audioSrcUrl = URL.createObjectURL(t.file);
    audio.src = audioSrcUrl;
  }
  el.playbackRate = trackRate(t);
  el.volume = !isRemote && state.crossfade && autoplay ? 0 : targetVolume;

  state.currentId = t.id;
  lastLoadedTrack = t;
  t._prefetchRepairCount = 0;
  persistLastTrack(t);
  resetAB();
  pendingSeek = 0;
  if (!isRemote && t.file) {
    const total = t.duration || 0;
    if (t.pos > 3 && (!total || t.pos < total - 4)) pendingSeek = t.pos;
  }
  state.lyrics = buildLyricRows(t);
  state.qIndex = state.queue.indexOf(t.id);
  applyPalette(t);
  renderNow();
  renderLyrics();
  queueRemoteLyricsFallback(t);
  updateProgress();
  if (isRemote) el.volume = targetVolume;
  if (!isRemote || !remoteKeepPosition) {
    try { el.currentTime = pendingSeek || 0; } catch (e) { /* metadata 还没到 */ }
  }
  remoteKeepPosition = false;

  if (autoplay) {
    const p = el.play();
    if (p && p.then) p.then(() => {
      if (state.crossfade && !isRemote) fadeElement(el, effectiveVolume(t), 320);
    }).catch(err => {
      /* 切歌/唤醒时旧 play() 会被新 load() 打断，这是正常竞态，不是播放失败。 */
      if (err && err.name === 'AbortError') return;
      if (loadSeq !== loadTrackSeq || state.currentId !== t.id) return;
      /* 在线流遇到 NotSupported / 空源时不能只弹红字：交给统一换源逻辑。
       * 本地文件则优先去找同名在线版本，避免整首歌直接播不了。 */
      if (isRemote) { retryRemoteTrack(t); return; }
      if (t.file) { recoverLocalTrack(t); return; }
      state.playing = false;
      setPlayIcons();
      toast(`无法播放：${err.message || '格式不受支持'}`, true);
    });
    scrobbleStart(t);
  }
  /* 预取过的下一首在换入当前播放器时不会再触发 loadedmetadata，
   * 这里补一次实际时长检查，避免 30 秒试听被无缝预取“带过去”。 */
  if (autoplay && Number(el.duration) > 0 && looksLikePreview(t, el.duration)) {
    setTimeout(() => {
      if (state.currentId !== t.id || player() !== el) return;
      if (isRemote) repairRemotePreview(t, el.duration);
      else recoverLocalTrack(t, { preview: true, actual: el.duration });
    }, 180);
  }
  updateMediaSession(t);
  publishDesktopMedia(true);
  schedulePresence(0);
  if (autoplay && !isRemote) scheduleGaplessPreload(2200);
  if (autoplay && isRemote) scheduleRemotePrefetch(state.gapless ? 300 : 650);
}

function nextTrackForPrefetch() {
  if (!state.queue.length || state.mode === 'one') return null;
  let id = '';
  if (state.mode === 'shuffle') {
    const pool = (state.shufflePool || []).filter(x => x !== state.currentId);
    if (!pool.length) return null;
    id = pool[Math.floor(Math.random() * pool.length)];
  } else {
    if (state.qIndex < 0) return null;
    id = state.queue[(state.qIndex + 1) % state.queue.length];
  }
  const t = trackById(id);
  if (!t || t.file) return null;
  if (t._prefetching) return null;
  if (!t.url && !t.needsResolve) return null;
  return t;
}

function remoteNextTrack() {
  if (!state.queue.length || state.mode === 'one') return null;
  let id = '';
  if (state.mode === 'shuffle') {
    const pool = (state.shufflePool || []).filter(x => x !== state.currentId);
    if (!pool.length) return null;
    id = pool[Math.floor(Math.random() * pool.length)];
  } else {
    if (state.qIndex < 0) return null;
    id = state.queue[(state.qIndex + 1) % state.queue.length];
  }
  return trackById(id) || null;
}

function clearRemotePreload() {
  remoteNextId = '';
  remoteNextUrl = '';
  remoteReady = false;
  try {
    if (remoteSpare) {
      remoteSpare.pause();
      remoteSpare.removeAttribute('src');
      remoteSpare.load();
      remoteSpare.volume = 0;
    }
  } catch (e) { /* ignore */ }
}

function preloadRemoteDeck(t) {
  if (!state.gapless || !t || !t.url) return;
  if (remoteNextId === t.id && remoteSpare.src === t.url) {
    if (remoteSpare.readyState >= 2) remoteReady = true;
    return;
  }
  clearRemotePreload();
  remoteNextId = t.id;
  remoteNextUrl = t.url;
  remoteReady = false;
  remoteSpare.src = t.url;
  remoteSpare.volume = 0;
  remoteSpare.load();
  const mark = () => {
    if (remoteNextId !== t.id) return;
    remoteReady = remoteSpare.readyState >= 2;
  };
  remoteSpare.addEventListener('loadeddata', mark, { once: true });
  remoteSpare.addEventListener('canplay', mark, { once: true });
  /* 预取到的直链也可能过期/403。备用 deck 先替用户试一次：
   * 失败就立刻去换一个音源，等真的切过去时就不会再卡一次。 */
  remoteSpare.addEventListener('error', () => {
    if (remoteNextId !== t.id) return;
    remoteReady = false;
    remoteNextId = '';
    remoteNextUrl = '';
    remoteResolveCache.delete(remoteResolveKey(t));
    t.needsResolve = true;
    t.url = '';
    t._prefetchedAt = 0;
    repairRemotePrefetch(t);
  }, { once: true });
  if (remoteSpare.readyState >= 2) mark();
}

async function repairRemotePrefetch(t) {
  if (!t || t._prefetchRepairing || !state.gapless) return;
  if (nextTrackForPrefetch()?.id !== t.id) return;
  if ((t._prefetchRepairCount || 0) >= 2) return;
  t._prefetchRepairCount = (t._prefetchRepairCount || 0) + 1;
  t._prefetchRepairing = true;
  try {
    const originalId = t.sourceId;
    await ensureMusicFreeResolved(t, { excludeSourceId: originalId, searchDelay: 160 });
    if (t.url && nextTrackForPrefetch()?.id === t.id) {
      t._prefetchedAt = Date.now();
      preloadRemoteDeck(t);
    }
  } catch (e) {
    /* 真正切过去时还会再走一次重试，这里失败不打扰用户 */
  } finally {
    t._prefetchRepairing = false;
  }
}

function prefetchTargets(count = 3) {
  if (!state.queue.length || state.mode === 'one') return [];
  const ids = [];
  if (state.mode === 'shuffle') {
    const pool = (state.shufflePool || []).filter(x => x !== state.currentId);
    for (let i = 0; i < pool.length && ids.length < count; i++) {
      const id = pool[Math.floor(Math.random() * pool.length)];
      if (id && !ids.includes(id)) ids.push(id);
    }
  } else {
    if (state.qIndex < 0) return [];
    for (let step = 1; step <= state.queue.length && ids.length < count; step++) {
      const id = state.queue[(state.qIndex + step) % state.queue.length];
      if (id && id !== state.currentId && !ids.includes(id)) ids.push(id);
    }
  }
  return ids.map(trackById).filter(t => t && !t.file && !t._prefetching && (t.url || t.needsResolve));
}

async function prefetchRemoteTrack(target) {
  const t = target || nextTrackForPrefetch();
  if (!t) return;
  if (t._prefetching) return t._resolvePromise || null;
  if (t.url && t._prefetchedAt && Date.now() - t._prefetchedAt > REMOTE_RESOLVE_TTL) {
    t.url = '';
    t.needsResolve = true;
  }
  /* 已经解析过的曲目不再发请求，但要补上时间戳，让下一首能进备用 deck。 */
  if (!t.needsResolve && t.url) {
    if (!t._prefetchedAt) t._prefetchedAt = Date.now();
    return t;
  }
  t._prefetching = true;
  try {
    await ensureMusicFreeResolved(t, { searchDelay: 260 });
    t._prefetchedAt = Date.now();
  } catch (e) {
    /* 预取失败不影响当前播放，真正切过去时再重试 */
  } finally {
    t._prefetching = false;
  }
}

async function prefetchRemoteTracks(count = 3) {
  const targets = prefetchTargets(count);
  if (!targets.length) return;
  const first = targets[0];
  /* 先只解析下一首，解析完立刻灌进备用 deck。
   * 不要三首并发：同一个平台的插件很容易被并发请求限流，结果三首全慢甚至全失败。 */
  await prefetchRemoteTrack(first);
  if (first?.url && state.mode !== 'shuffle' && nextTrackForPrefetch()?.id === first.id) preloadRemoteDeck(first);
  for (const t of targets.slice(1)) {
    await prefetchRemoteTrack(t);
  }
}

function scheduleRemotePrefetch(delay = 1400) {
  clearTimeout(remotePrefetchTimer);
  const cur = currentTrack();
  if (!cur || !state.playing || cur.file) return;
  remotePrefetchTimer = setTimeout(() => {
    if (state.currentId !== cur.id || !state.playing) return;
    prefetchRemoteTracks(3);
  }, delay);
}

function playQueue(queue, index) {
  if (!queue.length) return;
  state.queue = queue.slice();
  state.qIndex = index;
  renderNav();
  loadTrack(trackById(queue[index]), true);
  resetShufflePool();
}

function resetShufflePool() {
  const cur = state.currentId;
  state.shufflePool = state.queue.filter(id => id !== cur);
}

function playNext(t) {
  if (!state.queue.length) {
    state.queue = state.currentId ? [state.currentId] : visibleTracks().map(x => x.id);
  }
  if (t.id === state.currentId) { toast('这首正在播放'); return; }
  let cur = state.currentId ? state.queue.indexOf(state.currentId) : -1;
  const old = state.queue.indexOf(t.id);
  if (old >= 0) {
    state.queue.splice(old, 1);
    if (old < cur) cur--;
  }
  const at = cur >= 0 ? cur + 1 : 0;
  state.queue.splice(at, 0, t.id);
  state.qIndex = state.currentId ? state.queue.indexOf(state.currentId) : -1;
  if (state.mode === 'shuffle') resetShufflePool();
  renderNav();
  if (state.view.type === 'queue') renderMain();
  toast(`「${t.title}」已设为下一首`);
}

async function removeFromQueue(t) {
  if (!state.queue.includes(t.id)) return;
  if (t.id === state.currentId) { toast('当前播放的曲目不能从队列移除', true); return; }
  // 队列里可能有重复 id，一次全部移除，避免提示已移除但列表仍留着。
  state.queue = state.queue.filter(id => id !== t.id);
  state.shufflePool = state.shufflePool.filter(id => id !== t.id);
  const currentIndex = state.queue.indexOf(state.currentId);
  if (currentIndex >= 0) state.qIndex = currentIndex;
  else state.qIndex = Math.min(state.qIndex, Math.max(0, state.queue.length - 1));
  renderNav();
  if (state.view.type === 'queue') renderMain();
  toast('已从队列移除');
}

function clearQueue() {
  if (!state.queue.length) return;
  state.queue = [];
  state.qIndex = -1;
  state.shufflePool = [];
  renderNav();
  if (state.view.type === 'queue') renderMain();
  toast('队列已清空，当前曲目会继续播放');
}

function moveQueueTo(from, targetIndex, after) {
  if (from < 0 || from >= state.queue.length) return;
  let to = targetIndex + (after ? 1 : 0);
  if (to === from || to === from + 1) return;
  const id = state.queue[from];
  state.queue.splice(from, 1);
  if (to > from) to--;
  to = clamp(to, 0, state.queue.length);
  state.queue.splice(to, 0, id);
  state.qIndex = state.currentId ? state.queue.indexOf(state.currentId) : -1;
  renderNav();
  if (state.view.type === 'queue') renderMain();
}

function moveQueueBy(t, delta) {
  const i = state.queue.indexOf(t.id);
  const j = i + delta;
  if (i < 0) return;
  if (j < 0 || j >= state.queue.length) { toast('已经到队列边界了', true); return; }
  state.queue[i] = state.queue[j];
  state.queue[j] = t.id;
  state.qIndex = state.currentId ? state.queue.indexOf(state.currentId) : -1;
  renderNav();
  if (state.view.type === 'queue') renderMain();
}

function togglePlay() {
  const t = currentTrack();
  if (!t) {
    const list = visibleTracks();
    if (list.length) playQueue(list.map(x => x.id), 0);
    return;
  }
  if (!remoteMode) ensureGraph();
  if (actx && actx.state === 'suspended') actx.resume().catch(() => {});
  const el = player();
  if (el.paused) el.play().catch(e => toast('播放失败：' + e.message, true));
  else el.pause();
}

function step(dir, fromEnded = false) {
  if (!state.queue.length) {
    const list = visibleTracks();
    if (list.length) playQueue(list.map(x => x.id), 0);
    return;
  }

  if (state.mode === 'one' && fromEnded) {
    const el = player();
    el.currentTime = 0;
    el.play().catch(() => {});
    return;
  }
  if (state.mode === 'shuffle' && state.queue.length > 1) {
    if (!state.shufflePool.length) resetShufflePool();
    let pool = state.shufflePool.filter(id => id !== state.currentId);
    if (!pool.length) {
      resetShufflePool();
      pool = state.shufflePool.filter(id => id !== state.currentId);
    }
    if (!pool.length) return;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    state.shufflePool = state.shufflePool.filter(id => id !== pick);
    loadTrack(trackById(pick), true);
    return;
  }
  let i = state.qIndex + dir;
  if (i >= state.queue.length) i = 0;
  if (i < 0) i = state.queue.length - 1;
  state.qIndex = i;
  loadTrack(trackById(state.queue[i]), true);
}

function setPlayMode(mode, announce = true) {
  if (!['list', 'one', 'shuffle'].includes(mode)) return;
  state.mode = mode;
  saveSetting('mode', state.mode);
  if (state.mode === 'shuffle') resetShufflePool();
  renderNow();
  if (announce) toast(`播放模式：${state.mode === 'list' ? '列表循环' : state.mode === 'one' ? '单曲循环' : '随机播放'}`);
}

function cycleMode() {
  setPlayMode(state.mode === 'list' ? 'one' : state.mode === 'one' ? 'shuffle' : 'list');
}

/* 逐曲倍速：曲目自己有 rate 就用它，否则用全局默认 */
function trackRate(t) {
  const v = Number(t && t.rate);
  return Number.isFinite(v) && v > 0 ? clamp(v, 0.5, 2) : state.rate;
}

function applyTrackRate(t) {
  const el = player();
  const rate = trackRate(t);
  el.playbackRate = rate;
  if (graphReady) audio.playbackRate = rate;
  if (spareAudio) spareAudio.playbackRate = rate;
  $('nbRate').textContent = `${rate}×`;
  $('ovRate').textContent = `${rate}×`;
}

function setPlayRate(rate, announce = true, persist = true, perTrack = false) {
  const next = Math.round(clamp(Number(rate) || 1, 0.5, 2) * 100) / 100;
  const t = perTrack ? currentTrack() : null;
  // 只有改「全局默认」时才动 state.rate：给单曲记倍速不能顺手把整个曲库带跑
  if (!t) {
    state.rate = next;
    if (persist) saveSetting('rate', next);
  }
  player().playbackRate = next;
  if (graphReady) audio.playbackRate = next;
  if (spareAudio) spareAudio.playbackRate = next;
  // 播放中改倍速：这一首单独记住（播客 / 有声书常用 1.5–2×，音乐保持 1×）
  if (t) {
    t.rate = next;
    if (!t.remote) dbPut('tracks', t).catch(() => {});
    $('nbRate').textContent = `${next}×`;
    $('ovRate').textContent = `${next}×`;
    if (announce) toast(`这一首按 ${next}× 播放，已单独记住`);
    return;
  }
  $('nbRate').textContent = `${next}×`;
  $('ovRate').textContent = `${next}×`;
  if (announce) toast(`播放速度：${next}×`);
}

function cycleRate() {
  const seq = [1, 1.25, 1.5, 2, 0.75];
  const cur = trackRate(currentTrack());
  setPlayRate(seq[(seq.indexOf(cur) + 1) % seq.length] || 1, true, false, true);
}

/* ---------------- 跳过静音 + 音量一致性 ---------------- */
let skipSilenceBuf = null;
let silenceSince = 0;
let lastSkipAt = 0;
let skipBudget = 0;

function skipSilenceTick() {
  if (!state.skipSilence || !graphReady || remoteMode || !state.playing) { silenceSince = 0; return; }
  const el = player();
  if (!el || !el.src || el.paused) { silenceSince = 0; return; }
  try {
    if (!skipSilenceBuf || skipSilenceBuf.length !== analyser.fftSize) skipSilenceBuf = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(skipSilenceBuf);
    let sum = 0;
    for (let i = 0; i < skipSilenceBuf.length; i += 1) {
      const v = (skipSilenceBuf[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / skipSilenceBuf.length);
    if (rms > 0.006) { silenceSince = 0; skipBudget = 0; return; }
    const now = Date.now();
    if (!silenceSince) { silenceSince = now; return; }
    if (now - silenceSince < 1200 || now - lastSkipAt < 800) return;
    if (skipBudget >= 15) return; // 一次静音最多跳 30 秒
    const dur = Number(el.duration) || 0;
    if (dur && el.currentTime > dur - 5) return;
    lastSkipAt = now;
    skipBudget += 1;
    silenceSince = now;
    el.currentTime = Math.min((dur || el.currentTime + 2) - 1, el.currentTime + 2);
  } catch (e) { /* ignore */ }
}

function setCrossfade(on, announce = true) {
  state.crossfade = !!on;
  saveSetting('crossfade', state.crossfade);
  applyCrossfadeButton();
  if (announce) toast(state.crossfade ? '切歌淡入淡出已开启' : '切歌淡入淡出已关闭');
}

function setGapless(on, announce = true) {
  state.gapless = !!on;
  saveSetting('gapless', state.gapless);
  if (!state.gapless) { clearGaplessPreload(); clearRemotePreload(); }
  else scheduleGaplessPreload(500);
  paintEqUi();
  if (announce) toast(state.gapless ? '无缝播放已开启：本地与在线下一首都预加载' : '无缝播放已关闭');
}

/* ---------------- A-B 循环 ---------------- */
function renderAB() {
  const b = $('ovAB');
  if (!b) return;
  b.classList.toggle('active', state.abActive);
  b.textContent = state.abActive ? 'A-B ✓' : state.abA != null ? 'A-B ·' : 'A-B';
  b.title = state.abActive
    ? `A-B 循环：${fmtTime(state.abA)} – ${fmtTime(state.abB)}，再点关闭`
    : state.abA != null ? `A 点 ${fmtTime(state.abA)}，再点设置 B 点` : 'A-B 循环';
}

function resetAB() {
  state.abA = null;
  state.abB = null;
  state.abActive = false;
  renderAB();
}

function cycleAB() {
  const el = player();
  const t = el.currentTime || 0;
  if (state.abActive) {
    resetAB();
    toast('A-B 循环已关闭');
    return;
  }
  if (state.abA == null) {
    state.abA = t;
    toast(`A 点：${fmtTime(t)}，再点一次设置 B 点`);
  } else if (t > state.abA + 0.4) {
    state.abB = t;
    state.abActive = true;
    try { el.currentTime = state.abA; } catch (e) { /* ignore */ }
    toast(`A-B 循环：${fmtTime(state.abA)} – ${fmtTime(state.abB)}`);
  } else {
    state.abA = t;
    toast(`A 点已重设为 ${fmtTime(t)}，再点一次设置 B 点`);
  }
  renderAB();
}

/* ---------------- 睡眠定时 ---------------- */
function sleepActive() { return state.sleepMinutes > 0 || state.sleepTrackEnd; }

function renderSleep() {
  const b = $('nbSleep');
  if (!b) return;
  b.classList.toggle('active', sleepActive());
  let title = '睡眠定时';
  if (state.sleepTrackEnd) title = '睡眠定时：播完当前歌';
  else if (state.sleepEnd > 0) {
    const left = Math.max(0, Math.ceil((state.sleepEnd - Date.now()) / 60000));
    title = `睡眠定时：约 ${left} 分钟后暂停`;
  }
  b.title = title;
}

function setSleepMode(minutes) {
  state.sleepMinutes = minutes > 0 ? minutes : 0;
  state.sleepTrackEnd = minutes === -1;
  state.sleepEnd = minutes > 0 ? Date.now() + minutes * 60000 : 0;
  state.sleepFade = 1;
  applyVolume();
  renderSleep();
  if (!minutes) toast('睡眠定时已关闭');
  else if (minutes === -1) toast('睡眠定时：播完当前歌后暂停');
  else toast(`睡眠定时：${minutes} 分钟后暂停`);
}

function cycleSleep() {
  const order = [0, 15, 30, 60, -1];
  const cur = state.sleepTrackEnd ? -1 : state.sleepMinutes;
  const i = Math.max(0, order.indexOf(cur));
  setSleepMode(order[(i + 1) % order.length]);
}

function checkSleepTimer() {
  if (!state.sleepEnd) return;
  const remain = (state.sleepEnd - Date.now()) / 1000;
  if (remain <= 0) {
    state.sleepEnd = 0;
    state.sleepMinutes = 0;
    state.sleepTrackEnd = false;
    state.sleepFade = 1;
    const el = player();
    if (!el.paused) el.pause();
    applyVolume();
    renderSleep();
    toast('睡眠定时：已暂停播放');
    return;
  }
  if (remain <= 15) {
    state.sleepFade = Math.max(0.03, remain / 15);
    applyVolume();
  }
  renderSleep();
}

function setVolume(v) {
  state.volume = clamp(v, 0, 1);
  state.muted = state.volume === 0;
  if (!state.muted) state.lastVolume = state.volume;
  applyVolume();
  saveSetting('volume', state.volume);
}

function pushTrayState() {
  if (!window.liuliDesktop?.setTrayState) return;
  const t = currentTrack();
  window.liuliDesktop.setTrayState({
    title: t?.title || '',
    artist: t?.artist || '',
    playing: !!state.playing
  });
}

let desktopMediaAt = 0;
let androidMediaAt = 0;
let androidMediaArtKey = '';
let androidMediaArt = '';
const androidMediaArtCache = new Map();

function androidArtwork(t) {
  if (!t) return Promise.resolve('');
  const source = typeof t.cover === 'string' ? t.cover : coverURL(t);
  if (!source) return Promise.resolve('');
  if (/^(https?:|data:image)/i.test(source)) return Promise.resolve(source);
  if (!/^blob:/i.test(source)) return Promise.resolve('');
  const key = `${t.id}:${t.cover?.size || 0}`;
  if (androidMediaArtCache.has(key)) return androidMediaArtCache.get(key);
  const task = new Promise(resolve => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        const edge = Math.min(w, h);
        if (!edge) { resolve(''); return; }
        const size = Math.min(edge, 320);
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, (w - edge) / 2, (h - edge) / 2, edge, edge, 0, 0, size, size);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      } catch (e) {
        resolve('');
      }
    };
    img.onerror = () => resolve('');
    img.src = source;
  });
  androidMediaArtCache.set(key, task);
  if (androidMediaArtCache.size > 8) {
    const oldest = androidMediaArtCache.keys().next().value;
    if (oldest !== key) androidMediaArtCache.delete(oldest);
  }
  return task;
}

function sendAndroidMedia(t, artwork) {
  const plugin = capacitorPlugin('MediaSession');
  if (!plugin?.update) return;
  const el = player();
  const d = trackDuration();
  try {
    const p = plugin.update({
      trackId: t.id,
      title: t.title || '琉音',
      artist: t.artist || '',
      album: t.album || '',
      artwork: artwork || '',
      playing: !!state.playing && !el.paused,
      position: Math.round((Number(el.currentTime) || 0) * 1000),
      duration: Math.round((Number(d) || 0) * 1000)
    });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (e) { /* 原生插件不可用时不影响播放 */ }
}

function publishAndroidMedia(force = false) {
  if (mobilePlatform() !== 'android') return;
  const plugin = capacitorPlugin('MediaSession');
  if (!plugin?.update) return;
  const t = currentTrack();
  if (!t) { try { plugin.stop?.(); } catch (e) {} return; }
  const now = Date.now();
  if (!force && now - androidMediaAt < 2500) return;
  androidMediaAt = now;
  const key = `${t.id}:${t.cover?.size || (typeof t.cover === 'string' ? t.cover.length : 0)}`;
  if (key !== androidMediaArtKey) {
    androidMediaArtKey = key;
    androidMediaArt = '';
    sendAndroidMedia(t, '');
    androidArtwork(t).then(art => {
      if (key !== androidMediaArtKey || !art) return;
      androidMediaArt = art;
      sendAndroidMedia(t, art);
    }).catch(() => {});
  } else {
    sendAndroidMedia(t, androidMediaArt);
  }
}

function publishDesktopMedia(force = false) {
  const now = Date.now();
  if (!force && now - desktopMediaAt < 1000) return;
  desktopMediaAt = now;
  const t = currentTrack();
  const el = player();
  const d = trackDuration();
  const pos = Number(el.currentTime) || 0;
  const art = t ? (coverURL(t) || '') : '';
  if (window.liuliDesktop?.setMediaState) {
    try {
      window.liuliDesktop.setMediaState({
        trackId: t?.id || '',
        title: t?.title || '',
        artist: t?.artist || '',
        album: t?.album || '',
        artwork: /^(https?:|file:)/i.test(art) ? art : '',
        pageUrl: t ? (t.pageUrl || trackPageURL(t) || '') : '',
        duration: d,
        position: pos,
        playing: !!state.playing && !el.paused,
        volume: state.volume,
        muted: !!state.muted,
        rate: Number(state.rate) || 1,
        mode: state.mode
      });
    } catch (e) { /* 桌面桥不可用时静默 */ }
  }
  if ('mediaSession' in navigator && navigator.mediaSession.setPositionState && d > 0) {
    try {
      navigator.mediaSession.setPositionState({
        duration: d,
        playbackRate: Number(state.rate) || 1,
        position: clamp(pos, 0, d)
      });
    } catch (e) { /* 某些浏览器不支持完整位置状态 */ }
  }
  publishAndroidMedia(force);
}

function updateMediaSession(t) {
  if ('mediaSession' in navigator && t) {
    try {
      const url = coverURL(t);
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title,
        artist: t.artist || '',
        album: t.album || '',
        artwork: url ? [{ src: url, sizes: '512x512', type: 'image/png' }] : []
      });
    } catch (e) { /* ignore */ }
    try { navigator.mediaSession.playbackState = state.playing ? 'playing' : 'paused'; } catch (e) { /* ignore */ }
    try {
      navigator.mediaSession.setActionHandler('play', () => togglePlay());
      navigator.mediaSession.setActionHandler('pause', () => togglePlay());
      navigator.mediaSession.setActionHandler('previoustrack', () => step(-1));
      navigator.mediaSession.setActionHandler('nexttrack', () => step(1));
      navigator.mediaSession.setActionHandler('seekto', e => {
        if (e.seekTime != null) { player().currentTime = e.seekTime; updateProgress(); }
      });
    } catch (e) { /* ignore */ }
  }
  publishAndroidMedia(true);
}

/* ---------------- 频谱 ---------------- */
function drawSpectrum() {
  const canvas = $('ovSpectrum');
  if (!canvas || !state.overlay) return;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const bars = 56;
  const gap = 3;
  const bw = (w - gap * (bars - 1)) / bars;
  const a = palette;
  const gradKey = `${w}x${h}:${a[0]},${a[1]},${a[2]}`;
  if (!specGrad || specGradKey !== gradKey) {
    const grad = ctx.createLinearGradient(0, h, 0, 0);
    grad.addColorStop(0, `hsla(${a[0]}, ${a[1]}%, ${a[2]}%, .92)`);
    grad.addColorStop(1, `hsla(${(a[0] + 42) % 360}, ${a[1]}%, ${clamp(a[2] + 12, 45, 75)}%, .28)`);
    specGrad = grad;
    specGradKey = gradKey;
  }
  ctx.fillStyle = specGrad;
  ctx.shadowColor = `hsla(${a[0]}, ${a[1]}%, ${a[2]}%, .45)`;
  ctx.shadowBlur = 14;

  if (analyser && state.playing && !remoteMode) {
    analyser.getByteFrequencyData(freqData);
    const bins = freqData.length;
    for (let i = 0; i < bars; i++) {
      const pos = Math.pow(i / bars, 1.9);
      const bin = Math.min(bins - 1, Math.floor(pos * bins * 0.72));
      const v = freqData[bin] / 255;
      const bh = Math.max(2, v * h * 0.96);
      const x = i * (bw + gap);
      ctx.beginPath();
      roundRect(ctx, x, h - bh, bw, bh, Math.min(3, bw / 2));
      ctx.fill();
      if (i % 2 === 0) {
        ctx.globalAlpha = 0.35;
        ctx.fillRect(x, h - bh - 4, bw, 3);
        ctx.globalAlpha = 1;
      }
    }
  } else {
    const t = performance.now() / 1000;
    for (let i = 0; i < bars; i++) {
      const sway = Math.sin(t * 0.9 + i * 0.28) * 0.5 + 0.5;
      const bh = 3 + sway * 9;
      ctx.globalAlpha = 0.55;
      ctx.fillRect(i * (bw + gap), h - bh, bw, bh);
    }
    ctx.globalAlpha = 1;
  }
}

/* Mineradio 式环形舞台：围绕封面画的 3D 感频谱光环 */
function drawStage() {
  const canvas = $('stageCanvas');
  if (!canvas || !state.overlay || !state.stage) return;
  const w = window.innerWidth, h = window.innerHeight;
  if (!w || !h) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const cover = $('ovCover');
  if (!cover) return;
  const rect = cover.getBoundingClientRect();
  if (rect.width < 40) return;
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const a = palette;
  const hue = a[0];
  const hue2 = (a[0] + 46) % 360;
  const t = performance.now() / 1000;

  // 地面光晕
  const floorY = rect.bottom + rect.height * 0.16;
  ctx.save();
  ctx.translate(cx, floorY);
  ctx.scale(1, 0.34);
  const floor = ctx.createRadialGradient(0, 0, 0, 0, 0, rect.width * 1.35);
  floor.addColorStop(0, `hsla(${hue}, ${a[1]}%, ${Math.min(70, a[2] + 12)}%, .34)`);
  floor.addColorStop(0.45, `hsla(${hue2}, ${a[1]}%, ${a[2]}%, .13)`);
  floor.addColorStop(1, 'transparent');
  ctx.fillStyle = floor;
  ctx.beginPath();
  ctx.arc(0, 0, rect.width * 1.35, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 环上竖条
  const bars = 104;
  let freq = null;
  if (analyser && state.playing && !remoteMode) {
    analyser.getByteFrequencyData(freqData);
    freq = freqData;
  }
  const rx = rect.width * 0.78;
  const ry = rect.height * 0.66;
  const bins = freq ? freq.length : 0;
  ctx.lineCap = 'round';
  ctx.shadowColor = `hsla(${hue}, ${a[1]}%, ${a[2]}%, .55)`;
  ctx.shadowBlur = 10;
  for (let i = 0; i < bars; i++) {
    const ang = (i / bars) * Math.PI * 2 - Math.PI / 2;
    // 低频集中在上下两端、高频落在左右两侧，整圈左右对称
    const pos = Math.pow(1 - Math.abs((i / (bars - 1)) * 2 - 1), 1.7);
    const bin = bins ? Math.min(bins - 1, Math.floor(pos * bins * 0.7)) : 0;
    const v = freq
      ? freq[bin] / 255
      : 0.22 + 0.2 * (0.5 + 0.5 * Math.sin(t * 1.4 + i * 0.32)) + 0.07 * Math.sin(t * 2.3 + i * 0.9);
    const len = 7 + v * rect.width * 0.27;
    const x1 = cx + Math.cos(ang) * rx;
    const y1 = cy + Math.sin(ang) * ry;
    const x2 = cx + Math.cos(ang) * (rx + len);
    const y2 = cy + Math.sin(ang) * (ry + len);
    const alpha = 0.34 + v * 0.62;
    const grad = ctx.createLinearGradient(x1, y1, x2, y2);
    grad.addColorStop(0, `hsla(${hue}, ${a[1]}%, ${Math.min(74, a[2] + 10)}%, ${alpha})`);
    grad.addColorStop(1, `hsla(${hue2}, ${Math.min(90, a[1] + 8)}%, ${Math.min(72, a[2] + 6)}%, .08)`);
    ctx.strokeStyle = grad;
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    // 条的头部亮点
    ctx.fillStyle = `hsla(${hue2}, ${Math.min(92, a[1] + 12)}%, ${Math.min(82, a[2] + 22)}%, ${0.24 + v * 0.6})`;
    ctx.beginPath();
    ctx.arc(x2, y2, 1.4 + v * 1.8, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.shadowBlur = 0;

  // 环绕粒子
  ctx.save();
  for (let j = 0; j < 26; j++) {
    const ang = t * 0.18 + j * 0.72;
    const rr = 1.02 + ((j * 37) % 11) / 38;
    const px = cx + Math.cos(ang) * rx * rr;
    const py = cy + Math.sin(ang) * ry * rr;
    const alpha = 0.12 + 0.24 * (0.5 + 0.5 * Math.sin(t * 0.9 + j * 1.7));
    ctx.fillStyle = `hsla(${hue}, 80%, 82%, ${alpha})`;
    ctx.beginPath();
    ctx.arc(px, py, j % 5 === 0 ? 1.6 : 0.8, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // 内圈细线
  ctx.strokeStyle = `hsla(${hue}, ${a[1]}%, 78%, .16)`;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx * 0.92, ry * 0.92, 0, 0, Math.PI * 2);
  ctx.stroke();

  // 外圈虚线轨道
  ctx.setLineDash([2, 8]);
  ctx.strokeStyle = `hsla(${hue2}, 80%, 82%, .18)`;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx * 1.3, ry * 1.3, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x, y + h);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
}

/* ---------------- 导入 ---------------- */
function readFileDuration(file) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const a = new Audio();
    const done = v => { URL.revokeObjectURL(url); resolve(v); };
    const timer = setTimeout(() => done(0), 8000);
    a.preload = 'metadata';
    a.onloadedmetadata = () => { clearTimeout(timer); done(isFinite(a.duration) ? a.duration : 0); };
    a.onerror = () => { clearTimeout(timer); done(0); };
    a.src = url;
  });
}

async function walkEntry(entry, out) {
  if (!entry) return;
  if (entry.isFile) {
    const f = await new Promise((res, rej) => entry.file(res, rej));
    out.push(f);
    return;
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    while (true) {
      const batch = await new Promise(res => reader.readEntries(res, () => res([])));
      if (!batch.length) break;
      for (const e of batch) await walkEntry(e, out);
    }
  }
}

async function readLyricFile(file) {
  const ext = extOf(file.name);
  if (ext === 'krc') {
    const bytes = await file.arrayBuffer();
    return decodeKrc(bytes);
  }
  const bytes = await file.arrayBuffer();
  const text = decodeTextBytes(bytes).replace(/^\uFEFF/, '');
  if (ext === 'qrc') return decodeQrc(text.trim());
  return text;
}

async function importFiles(files) {
  const m3u = [...files].filter(f => ['m3u', 'm3u8'].includes(extOf(f.name)));
  if (m3u.length) {
    const rest = [...files].filter(f => !m3u.includes(f));
    if (rest.length) await importFiles(rest);
    await importM3U(m3u[0]);
    return;
  }
  const audioFiles = [], lrcFiles = [];
  for (const f of files) {
    const ext = extOf(f.name);
    if (AUDIO_EXT.includes(ext)) audioFiles.push(f);
    else if (LRC_EXT.includes(ext)) lrcFiles.push(f);
  }
  if (!audioFiles.length && !lrcFiles.length) {
    toast('没有找到支持的音频文件（mp3 / flac / m4a / ogg / wav）', true);
    return;
  }
  const existing = new Set(state.tracks.map(t => `${t.name}|${t.size}|${t.lastModified}`));
  const placeholders = new Map(state.tracks.filter(t => !t.file).map(t => [String(t.name || '').toLowerCase(), t]));
  const lrcMap = lrcFiles.map(f => ({ key: baseName(f.name).toLowerCase(), file: f, used: false }));
  const parts = [];
  const attached = [];
  const total = audioFiles.length;
  let skipped = 0;
  let doneCount = 0;
  let cursor = 0;

  async function parseOne(f, i) {
    let tags = {};
    try { tags = await readTags(f); } catch (e) { tags = {}; }
    const guess = guessFromName(f.name);
    const title = (tags.title || guess.title || baseName(f.name) || f.name).trim();
    const artist = (tags.artist || guess.artist || '未知歌手').trim();
    const duration = (tags.duration && tags.duration > 1) ? tags.duration : await readFileDuration(f);
    const coverBlob = tags.cover ? await optimizeCoverBlob(tags.cover) : null;
  const colors = coverBlob ? (await extractPalette(coverBlob)) : hashPalette(title);

    let lrc = null;
    const key = baseName(f.name).toLowerCase();
    const entry = lrcMap.find(l => !l.used && (l.key === key));
    if (entry) {
      entry.used = true;
      try { lrc = await readLyricFile(entry.file); } catch (e) { lrc = null; console.warn('歌词解析失败', entry.file.name, e); }
    }

    return {
      id: uid(),
      name: f.name,
      path: f.liuliRel || f.webkitRelativePath || f.name,
      absPath: f.liuliPath || desktopPathFor(f),
      size: f.size,
      lastModified: f.lastModified,
      title, artist,
      album: (tags.album || '').trim(),
      year: (tags.year || '').trim(),
      duration,
      format: extOf(f.name).toUpperCase(),
      addedAt: Date.now() - (total - i),
      fav: false, plays: 0, lastPlayed: 0,
      lrcOffset: 0,
      lrc,      colors,
      cover: tags.cover || null,
      rgTrack: tags.rgTrack ?? null,
      rgAlbum: tags.rgAlbum ?? null,
      rgPeak: tags.rgPeak ?? null,
      file: f
    };
  }

  /* 并发解析：读标签 / 解码时长 / 封面取色都吃 CPU，开 3 路刚好跑满又不会卡界面 */
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= total) return;
      const f = audioFiles[i];
      const key = `${f.name}|${f.size}|${f.lastModified}`;
      const ph = placeholders.get(f.name.toLowerCase());
      if (ph) {
        toast(`正在补全 ${Math.min(doneCount + 1, total)}/${total} · ${f.name}`, false, 0);
        let track = null;
        try { track = await parseOne(f, i); } catch (e) { console.warn('解析失败：' + f.name, e); }
        doneCount++;
        if (track) {
          Object.assign(ph, {
            name: track.name,
            path: track.path || ph.path,
            absPath: track.absPath || ph.absPath || '',
            size: track.size,
            lastModified: track.lastModified,
            duration: track.duration || ph.duration,
            format: track.format,
            lrc: ph.lrc || track.lrc,
            cover: track.cover || null,
            colors: track.colors,
            file: track.file,
            needsFile: false
          });
          attached.push(ph);
          placeholders.delete(f.name.toLowerCase());
        }
        continue;
      }
      if (existing.has(key)) { skipped++; doneCount++; continue; }

      toast(`正在解析 ${Math.min(doneCount + 1, total)}/${total} · ${f.name}`, false, 0);
      let track = null;
      try { track = await parseOne(f, i); } catch (e) { console.warn('解析失败：' + f.name, e); }
      doneCount++;
      if (track) {
        existing.add(key);
        parts.push({ i, track });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(3, total || 1) }, () => worker()));
  const added = parts.sort((a, b) => a.i - b.i).map(p => p.track);

  if (attached.length) await dbBulkPut('tracks', attached);
  if (added.length) {
    await dbBulkPut('tracks', added);
    state.tracks = state.tracks.concat(added);
    if (!state.currentId) applyPalette(added[0]);
    renderAll();
  } else if (attached.length) {
    renderAll();
  }
  const msg = `已导入 ${added.length} 首${attached.length ? `，补全 ${attached.length} 首` : ''}${skipped ? `，跳过重复 ${skipped} 首` : ''}`;
  toast(added.length || attached.length ? msg : '这些文件已经在库里了', !(added.length || attached.length));
}

function mimeOfName(name) {
  const ext = extOf(name);
  if (ext === 'mp3') return 'audio/mpeg';
  if (ext === 'flac') return 'audio/flac';
  if (ext === 'wav') return 'audio/wav';
  if (ext === 'm4a' || ext === 'm4b') return 'audio/mp4';
  if (ext === 'aac') return 'audio/aac';
  return ext === 'webm' ? 'audio/webm' : 'audio/ogg';
}

/* 把主进程读出来的字节变回 File，并带上绝对路径，后续能直接写回标签 */
function fileFromWatchEntry(entry, bytes) {
  const raw = bytes instanceof Uint8Array ? bytes
    : bytes && bytes.data ? new Uint8Array(bytes.data)
      : new Uint8Array(bytes || []);
  const file = new File([raw], entry.name, { type: mimeOfName(entry.name), lastModified: entry.mtime || Date.now() });
  file.liuliRel = entry.rel || entry.name;
  file.liuliPath = entry.path;
  return file;
}

async function syncWatchFolder(manual = false) {
  const bridge = window.liuliDesktop;
  if (!bridge?.scanFolder || !bridge?.readFolderFiles) {
    if (manual) toast('文件夹监听只在桌面版可用，网页版请手动导入', true);
    return;
  }
  if (!state.watchFolder || state.watchSyncing) return;
  state.watchSyncing = true;
  try {
    const scan = await bridge.scanFolder(state.watchFolder);
    if (!scan?.ok) throw new Error(scan?.error || '扫描失败');
    const known = new Set(state.tracks.map(t => t.absPath).filter(Boolean));
    const fresh = (scan.files || []).filter(f => !known.has(f.path));
    if (!fresh.length) {
      if (manual) toast(`监听中：${scan.count} 个文件，没有新增`);
      return;
    }
    const batch = fresh.slice(0, 40);
    const read = await bridge.readFolderFiles(state.watchFolder, batch.map(f => f.path));
    if (!read?.ok) throw new Error(read?.error || '读取失败');
    const files = [];
    for (const r of read.files || []) {
      if (r.error || !r.bytes) continue;
      const entry = batch.find(f => f.path === r.path);
      if (entry) files.push(fileFromWatchEntry(entry, r.bytes));
    }
    if (files.length) await importFiles(files);
    if (fresh.length > batch.length) toast(`还有 ${fresh.length - batch.length} 首，稍后再同步一次`, false, 3000);
  } catch (e) {
    toast('监听同步失败：' + (e.message || e), true, 3600);
  } finally {
    state.watchSyncing = false;
  }
}

async function chooseWatchFolder() {
  const bridge = window.liuliDesktop;
  if (!bridge?.chooseFolder) { toast('文件夹监听只在桌面版可用，网页版请手动导入', true); return; }
  if (state.watchFolder) {
    const stop = await confirmModal('停止监听文件夹？', `当前正在监听：${state.watchFolder}`);
    if (!stop) { syncWatchFolder(true); return; }
    await bridge.unwatchFolder?.();
    state.watchFolder = '';
    saveSetting('watchFolder', '');
    toast('已停止监听文件夹');
    return;
  }
  const r = await bridge.chooseFolder();
  if (!r?.ok) { if (!r?.canceled) toast(r?.error || '选择文件夹失败', true); return; }
  state.watchFolder = r.folder;
  saveSetting('watchFolder', r.folder);
  const w = await bridge.watchFolder?.(r.folder);
  if (!w?.ok) toast(w?.error || '监听失败，仍会手动同步', true);
  await syncWatchFolder(true);
  toast(`已开始监听：${r.folder}`);
}

async function resumeWatchFolder() {
  if (!state.watchFolder || !window.liuliDesktop?.watchFolder) return;
  const r = await window.liuliDesktop.watchFolder(state.watchFolder);
  if (r?.ok) syncWatchFolder();
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${Math.round(v)} B`;
  if (v < 1048576) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1048576).toFixed(2)} MB`;
}

const COVER_STORE_MAX = 720;
const COVER_STORE_TARGET = 160 * 1024;
/* 本地封面常见 1000–3000px、单张几百 KB 到几 MB。入库前缩到最长边 720px 的 WebP，
   既保留列表 / 详情 / 桌面歌词的清晰度，又明显减少 IndexedDB 体积与解码内存。 */
async function optimizeCoverBlob(blob) {
  if (!(blob instanceof Blob) || !blob.size) return blob;
  const type = String(blob.type || '').toLowerCase();
  if (!type.startsWith('image/') || /svg|gif|animated/.test(type)) return blob;
  if (typeof createImageBitmap !== 'function') return blob;
  if (blob.size < 2 * 1024) return blob;
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(blob);
    const maxSide = Math.max(bitmap.width || 0, bitmap.height || 0);
    if (!maxSide) return blob;
    const scale = maxSide > COVER_STORE_MAX ? COVER_STORE_MAX / maxSide : 1;
    if (scale === 1 && blob.size <= COVER_STORE_TARGET) return blob;
    const w = Math.max(1, Math.round((bitmap.width || 1) * scale));
    const h = Math.max(1, Math.round((bitmap.height || 1) * scale));
    if (w < 32 || h < 32) return blob;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return blob;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, w, h);
    const out = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', .82));
    canvas.width = 0;
    canvas.height = 0;
    if (out && out.size && out.size < blob.size * .88) return out;
    return blob;
  } catch (e) {
    return blob;
  } finally {
    try { bitmap?.close?.(); } catch (e) { /* ignore */ }
  }
}

async function buildTrackFromFile(f, overrides = {}) {
  let tags = {};
  try { tags = await readTags(f); } catch (e) { tags = {}; }
  const guess = guessFromName(f.name);
  const title = (overrides.title || tags.title || guess.title || baseName(f.name) || f.name).trim();
  const artist = (overrides.artist || tags.artist || guess.artist || '未知歌手').trim();
  const duration = Number(overrides.duration) > 1 ? Number(overrides.duration)
    : (tags.duration && tags.duration > 1) ? tags.duration : await readFileDuration(f);
  const colors = tags.cover ? (await extractPalette(tags.cover)) : hashPalette(title);
  return {
    id: uid(),
    name: f.name,
    path: f.liuliRel || f.webkitRelativePath || f.name,
    absPath: f.liuliPath || desktopPathFor(f),
    size: f.size,
    lastModified: f.lastModified,
    title,
    artist,
    album: (tags.album || '').trim(),
    year: (tags.year || '').trim(),
    duration,
    format: extOf(f.name).toUpperCase(),
    addedAt: Date.now(),
    fav: false, plays: 0, lastPlayed: 0,
    lrcOffset: 0,
    lrc: null,
    colors,
    cover: coverBlob,
    rgTrack: tags.rgTrack ?? null,
    rgAlbum: tags.rgAlbum ?? null,
    rgPeak: tags.rgPeak ?? null,
    file: f
  };
}

async function relinkPlaylistFiles(plId, files) {
  const pl = state.playlists.find(p => p.id === plId);
  if (!pl || !Array.isArray(pl.entries)) { toast('这个歌单没有可重定位的缺失记录', true); return; }
  const audioFiles = [...files].filter(f => AUDIO_EXT.includes(extOf(f.name).toLowerCase()));
  if (!audioFiles.length) { toast('选中的文件夹里没有音频文件', true); return; }
  const byBase = new Map();
  for (const f of audioFiles) {
    byBase.set(f.name.toLowerCase(), f);
    byBase.set(m3uStem(f.name.toLowerCase()), f);
  }
  const missing = pl.entries.filter(e => !e.id);
  if (!missing.length) { toast('这个歌单已经完整'); return; }
  toast(`正在匹配 ${missing.length} 首缺失曲目…`, false, 0);
  const created = [];
  let matched = 0;
  for (const e of missing) {
    const base = m3uPathBase(e.path);
    const f = byBase.get(base) || byBase.get(m3uStem(base));
    if (!f) continue;
    let t = state.tracks.find(x => x.file && x.name === f.name);
    if (!t) {
      const info = String(e.info || '');
      const dash = info.indexOf(' - ');
      const overrides = dash > 0 ? { artist: info.slice(0, dash).trim(), title: info.slice(dash + 3).trim() } : {};
      try { t = await buildTrackFromFile(f, overrides); } catch (err) { continue; }
      created.push(t);
      state.tracks.push(t);
    }
    e.id = t.id;
    matched++;
  }
  if (created.length) await dbBulkPut('tracks', created);
  pl.trackIds = [...new Set(pl.entries.map(x => x.id).filter(Boolean))];
  await persistPlaylist(pl);
  renderNav();
  renderAll();
  const left = pl.entries.filter(x => !x.id).length;
  toast(`已重定位 ${matched} 首${left ? `，还有 ${left} 首未找到` : '，歌单已完整'}`);
}


/* ---------------- M3U 歌单导入 / 导出 ---------------- */
function oneLineText(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

function m3uViewName() {
  if (state.view.type === 'playlist') {
    const pl = state.playlists.find(p => p.id === state.view.id);
    return pl ? pl.name : '歌单';
  }
  const detail = { album: '专辑', artist: '歌手', folder: '文件夹' }[state.view.type];
  if (detail) return `${detail} · ${state.view.id}`;
  return { favorites: '我喜欢', recent: '最近播放', queue: '播放队列', library: '音乐库', browse: '专辑浏览' }[state.view.type] || '音乐库';
}

function exportM3U() {
  const list = visibleTracks();
  if (!list.length) { toast('当前视图没有可导出的曲目', true); return; }
  const lines = ['#EXTM3U'];
  for (const t of list) {
    const info = oneLineText(`${t.artist || '未知歌手'} - ${t.title || t.name}`);
    lines.push(`#EXTINF:${Math.max(0, Math.round(t.duration || 0))},${info}`);
    lines.push(oneLineText(t.path || t.name).replace(/\\/g, '/'));
  }
  const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'audio/x-mpegurl;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const safe = m3uViewName().replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safe}-${new Date().toISOString().slice(0, 10)}.m3u8`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast(`已导出 ${list.length} 首，文件在浏览器/系统下载目录`);
}

function normM3UKey(s) {
  let raw = String(s || '').trim();
  if (/^(http|https|file):/i.test(raw)) raw = raw.replace(/[?#].*$/, '');
  try { raw = decodeURIComponent(raw); } catch (e) { /* 文件名里可能有裸 % */ }
  return raw.replace(/\\/g, '/').replace(/^\.\/+/, '').toLowerCase();
}

function m3uPathBase(p) {
  const parts = normM3UKey(p).split('/');
  return parts[parts.length - 1] || '';
}

function m3uStem(name) {
  return String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '');
}

function makeTrackMatcher() {
  const exact = new Map(), base = new Map(), stem = new Map(), info = new Map(), title = new Map();
  const put = (map, key, id) => { if (key && !map.has(key)) map.set(key, id); };
  for (const t of state.tracks) {
    const p = normM3UKey(t.path || t.name);
    const b = m3uPathBase(p);
    put(exact, p, t.id);
    put(base, b, t.id);
    put(stem, m3uStem(b), t.id);
    const artist = oneLineText(t.artist);
    const name = oneLineText(t.title);
    put(info, normM3UKey(`${artist} - ${name}`), t.id);
    put(title, normM3UKey(name), t.id);
  }
  return (path, infoText) => {
    const p = normM3UKey(path);
    const b = m3uPathBase(p);
    const s = m3uStem(b);
    const hit = exact.get(p) || base.get(b) || stem.get(s);
    if (hit) return hit;
    const inf = normM3UKey(infoText);
    if (!inf) return null;
    if (info.has(inf)) return info.get(inf);
    if (title.has(inf)) return title.get(inf);
    const dash = inf.split(' - ');
    if (dash.length > 1) {
      const guess = dash.slice(1).join(' - ');
      if (title.has(guess)) return title.get(guess);
    }
    return null;
  };
}

function parseM3UText(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
  const out = [];
  let pending = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      if (/^#EXTINF:/i.test(line)) {
        const body = line.slice(8);
        const comma = body.indexOf(',');
        pending = {
          duration: comma > 0 ? (parseFloat(body.slice(0, comma)) || 0) : 0,
          info: comma >= 0 ? body.slice(comma + 1).trim() : ''
        };
      }
      continue;
    }
    out.push({ path: line, info: pending ? pending.info : '', duration: pending ? pending.duration : 0 });
    pending = null;
  }
  return out;
}

async function readM3UFile(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (e) {
    try { return new TextDecoder('gb18030').decode(buf); } catch (e2) { return new TextDecoder().decode(buf); }
  }
}

function userPlaylists() {
  return state.playlists.filter(p => p && !p.smart && !p.hotChart);
}

function uniquePlaylistName(base, excludeId = '') {
  const stem = String(base || '导入歌单').slice(0, 40);
  let name = stem;
  let n = 2;
  while (state.playlists.some(p => p.id !== excludeId && p.name === name)) name = `${stem} ${n++}`;
  return name;
}

function pickPlaylistTarget({ defaultName = '导入歌单', count = 0, onlineCount = 0 } = {}) {
  return new Promise(resolve => {
    const card = $('modalCard');
    const playlists = userPlaylists();
    $('modal').hidden = false;
    card.className = 'modal-card';
    card.innerHTML = `
      <h3>导入到</h3>
      <p>已匹配 ${count} 首${onlineCount ? `，其中在线 ${onlineCount} 首` : ''}。选一个保存位置：我喜欢只接收本地曲目，在线曲目请放进歌单。</p>
      <div class="migrate-form">
        <div class="backup-select import-targets">
          <label><input type="radio" name="impTarget" value="new" checked><span>新建歌单<em>把这次导入保存成一个独立歌单</em></span></label>
          <label><input type="radio" name="impTarget" value="fav"><span>我喜欢<em>直接加入收藏，不新建歌单</em></span></label>
          <label><input type="radio" name="impTarget" value="existing" ${playlists.length ? '' : 'disabled'}><span>我的歌单<em>${playlists.length ? '追加到已有歌单，重复曲目会自动跳过' : '还没有可追加的歌单，先新建一个'}</em></span></label>
        </div>
        <label id="impNameRow">歌单名称<input type="text" id="impName" maxlength="40" value="${esc(defaultName)}"></label>
        <label id="impExistingRow" hidden>选择歌单<select id="impPlaylist">${playlists.map(p => `<option value="${esc(p.id)}">${esc(p.name)} · ${(p.trackIds || []).length + (p.remoteTracks || []).length} 首</option>`).join('')}</select></label>
      </div>
      <div class="modal-actions">
        <button class="btn" data-imp-cancel>取消</button>
        <button class="btn primary" data-imp-ok>导入</button>
      </div>`;

    let settled = false;
    const cleanup = () => {
      $('modal').hidden = true;
      $('modal').onclick = null;
      card.className = 'modal-card';
    };
    const finish = value => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const sync = () => {
      const target = card.querySelector('input[name="impTarget"]:checked')?.value || 'new';
      card.querySelector('#impNameRow').hidden = target !== 'new';
      card.querySelector('#impExistingRow').hidden = target !== 'existing';
    };
    card.querySelectorAll('input[name="impTarget"]').forEach(el => el.onchange = sync);
    card.querySelector('[data-imp-cancel]').onclick = () => finish(null);
    card.querySelector('[data-imp-ok]').onclick = () => {
      const target = card.querySelector('input[name="impTarget"]:checked')?.value || 'new';
      if (target === 'existing' && !playlists.length) { toast('还没有可追加的歌单', true); return; }
      const name = String(card.querySelector('#impName')?.value || '').trim().slice(0, 40) || defaultName;
      const playlistId = target === 'existing' ? String(card.querySelector('#impPlaylist')?.value || '') : '';
      if (target === 'existing' && !playlists.some(p => p.id === playlistId)) { toast('请选择一个歌单', true); return; }
      finish({ type: target, name, playlistId });
    };
    $('modal').onclick = e => { if (e.target === $('modal')) finish(null); };
    sync();
  });
}

async function importM3U(file) {
  let text = '';
  try { text = await readM3UFile(file); } catch (e) { toast('读取 M3U 失败：' + e.message, true); return; }
  const entries = parseM3UText(text);
  if (!entries.length) { toast('这个 M3U 里没有解析到曲目', true); return; }
  if (!state.tracks.length) { toast('曲库还是空的，先把对应的音频文件导入音乐库', true); return; }

  const match = makeTrackMatcher();
  const ids = [];
  const linked = [];
  let missing = 0;
  for (const e of entries) {
    const id = match(e.path, e.info) || null;
    if (id) ids.push(id);
    else missing++;
    linked.push({ id, path: e.path, info: e.info });
  }
  const unique = [...new Set(ids)];
  if (!unique.length) {
    toast(`解析到 ${entries.length} 首，但曲库里没有匹配的音频；请先导入同名文件`, true);
    return;
  }

  const base = baseName(file.name).slice(0, 40) || '导入歌单';
  const dest = await pickPlaylistTarget({ defaultName: uniquePlaylistName(base), count: unique.length });
  if (!dest) return;

  if (dest.type === 'fav') {
    let changed = 0;
    for (const id of unique) {
      const t = trackById(id);
      if (!t) continue;
      if (!t.fav) { t.fav = true; changed++; }
      await dbPut('tracks', t).catch(() => {});
    }
    renderAll();
    setView('favorites');
    toast(`已把 ${unique.length} 首导入「我喜欢」${missing ? `，${missing} 首未在曲库找到` : ''}${changed < unique.length ? `（${unique.length - changed} 首原本已喜欢）` : ''}`, missing > 0, 4200);
    return;
  }

  if (dest.type === 'existing') {
    const pl = userPlaylists().find(p => p.id === dest.playlistId);
    if (!pl) { toast('目标歌单不存在', true); return; }
    let added = 0;
    for (const id of unique) {
      if (!(pl.trackIds || []).includes(id)) { pl.trackIds = [...(pl.trackIds || []), id]; added++; }
    }
    for (const e of linked) {
      if (!e.id && !(pl.entries || []).some(x => x.path === e.path)) {
        pl.entries = [...(pl.entries || []), e];
      }
    }
    await dbPut('playlists', pl);
    renderAll();
    setView('playlist', pl.id);
    toast(`已把 ${added} 首加入「${pl.name}」${unique.length - added ? `，跳过 ${unique.length - added} 首重复` : ''}${missing ? `，${missing} 首未在曲库找到` : ''}`, missing > 0, 4200);
    return;
  }

  const name = uniquePlaylistName(dest.name);
  const pl = { id: uid(), name, trackIds: unique, entries: linked, createdAt: Date.now() };
  state.playlists.push(pl);
  await dbPut('playlists', pl);
  renderAll();
  setView('playlist', pl.id);
  toast(`已导入「${name}」：匹配 ${unique.length} 首${missing ? `，${missing} 首未在曲库找到` : ''}`, missing > 0);
}

function hotPlaylist() {
  return state.playlists.find(p => p && p.hotChart && p.chartKey === HOT_CHART.key)
    || state.playlists.find(p => p && p.hotChart)
    || null;
}

async function ensureHotPlaylist(savedSettings = {}) {
  const version = Number(savedSettings.hotChartVersion) || 0;
  const existing = hotPlaylist();
  if (version >= HOT_CHART.version) return existing;

  const doomed = state.tracks.filter(t => t.builtin || t.demo);
  const doomedIds = new Set(doomed.map(t => t.id));
  for (const t of doomed) await dbDelete('tracks', t.id).catch(() => {});
  if (doomed.length) {
    state.tracks = state.tracks.filter(t => !doomedIds.has(t.id));
    for (const pl of state.playlists) {
      if (!Array.isArray(pl.trackIds) || !pl.trackIds.some(id => doomedIds.has(id))) continue;
      pl.trackIds = pl.trackIds.filter(id => !doomedIds.has(id));
      await dbPut('playlists', pl).catch(() => {});
    }
    if (state.currentId && doomedIds.has(state.currentId)) {
      state.currentId = null;
      await dbSetSetting('lastId', '').catch(() => {});
    }
    await dbSetSetting('builtinLoaded', false).catch(() => {});
    await dbSetSetting('builtinVersion', 0).catch(() => {});
  }

  let pl = existing;
  if (!pl) {
    pl = {
      id: `hot-${HOT_CHART.key}`,
      name: HOT_CHART.name,
      hotChart: true,
      chartKey: HOT_CHART.key,
      trackIds: [],
      remoteTracks: [],
      createdAt: Date.now()
    };
    state.playlists.push(pl);
  }
  pl.name = HOT_CHART.name;
  pl.source = HOT_CHART.source;
  pl.sourceUrl = HOT_CHART.sourceUrl;
  pl.updatedAt = HOT_CHART.updatedAt;
  pl.remoteTracks = buildHotTracks();
  await dbPut('playlists', pl);
  await dbSetSetting('hotChartVersion', HOT_CHART.version);
  return pl;
}

async function openHotPlaylist() {
  const pl = await ensureHotPlaylist(await dbGetSettings().catch(() => ({})));
  if (!pl) { toast('热歌榜暂时不可用', true); return; }
  setView('playlist', pl.id);
}

function playHotChart(index = 0) {
  const pl = hotPlaylist();
  if (!pl) { openHotPlaylist(); return; }
  const list = playlistTracks(pl);
  if (!list.length) { toast('热歌榜还没有曲目', true); return; }
  const at = clamp(index, 0, list.length - 1);
  playQueue(list.map(t => t.id), at);
  toast(`${HOT_CHART.name}：${list[at].title}（需要可用音源插件）`);
}

/* ---------------- 歌单 ---------------- */
async function createPlaylist() {
  const name = await promptModal({
    title: '新建歌单',
    desc: '给这组音乐起个名字，之后可以随时改。',
    placeholder: '例如：深夜循环 / 通勤歌单',
    confirm: '创建'
  });
  if (!name) return;
  const pl = { id: uid(), name: name.trim().slice(0, 40), trackIds: [], createdAt: Date.now() };
  state.playlists.push(pl);
  await dbPut('playlists', pl);
  renderAll();
  toast(`已创建「${pl.name}」`);
}

async function persistPlaylist(pl) {
  await dbPut('playlists', pl);
}

async function removeRemoteFromPlaylist(t) {
  const pl = state.playlists.find(p => p.id === state.view.id);
  if (!pl || state.view.type !== 'playlist') { toast('这首在线歌曲不在当前歌单里', true); return; }
  // 在线快照与下载后的本地条目可能指向同一首歌，两处一起移除，避免列表里又出现同名条目。
  removePlaylistEntry(pl, t);
  state.selectedIds.delete(t.id);
  await persistPlaylist(pl);
  renderAll();
  if (state.selectMode) syncSelectionUI();
  toast('已从歌单移除');
}

/* ---------------- 歌单搬家 2.0 ---------------- */
const MIGRATE_LIMIT = 80;
let migration = null;

function migrateNorm(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_·.,，。:：()（）[\]【】《》'"“”‘’]/g, '');
}

function migrateScore(song, t) {
  if (!song || !t) return 0;
  const title = migrateNorm(song.title);
  const artist = migrateNorm(song.artist);
  const tt = migrateNorm(t.title);
  const ta = migrateNorm(t.artist);
  if (!title || !tt) return 0;
  let score = 0;
  if (tt === title) score += 100;
  else if (tt.startsWith(title) || title.startsWith(tt)) score += 74;
  else if (tt.includes(title) || title.includes(tt)) score += 52;
  else return 0;
  if (artist) {
    if (ta === artist) score += 24;
    else if (ta.includes(artist) || artist.includes(ta)) score += 12;
    else score -= 18;
  }
  return score;
}

function migrateSplit(raw, fromM3U = false) {
  let line = String(raw || '').replace(/^\uFEFF/, '').trim();
  if (!line || line.startsWith('#')) return null;
  line = line.replace(/^\d+[.、)）]\s*/, '').replace(/^[-*]\s*/, '').trim();
  if (/^https?:/i.test(line) || /\.(mp3|flac|m4a|wav|ogg|oga|opus|aac)(?:$|\?)/i.test(line)) {
    line = baseName(String(line).split('?')[0]).replace(/\.(mp3|flac|m4a|wav|ogg|oga|opus|aac)$/i, '');
  }
  let a = '', b = '';
  if (line.includes('\t')) {
    [a, b] = line.split('\t');
  } else if (line.includes('|')) {
    [a, b] = line.split('|');
  } else {
    const parts = line.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) { a = parts[0]; b = parts.slice(1).join(' - '); }
  }
  if (!a && !b) {
    const m = line.match(/^(.+?)\s*[-–—]\s*(.+)$/);
    if (m) { a = m[1]; b = m[2]; } else a = line;
  }
  a = String(a || '').trim();
  b = String(b || '').trim();
  if (!a && !b) return null;
  const title = fromM3U ? (b || a) : (a || b);
  const artist = fromM3U ? a : b;
  return { raw: line.slice(0, 160), title, artist };
}

function parseMigrationText(text) {
  const raw = String(text || '').replace(/\r/g, '').trim();
  if (!raw) return [];
  const isM3U = /^#EXTM3U/i.test(raw) || /#EXTINF:/i.test(raw);
  const rows = [];
  if (isM3U) {
    for (const e of parseM3UText(raw)) {
      const info = e.info || baseName(String(e.path || '').split('?')[0]).replace(/\.(mp3|flac|m4a|wav|ogg|oga|opus|aac)$/i, '');
      const s = migrateSplit(info, true);
      if (s) rows.push(s);
    }
  } else {
    let csvMap = null;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      if (line.trim().startsWith('#')) continue;
      if (line.includes(',') && !csvMap && /(歌名|歌曲|标题|title|name)/i.test(line) && /(歌手|artist)/i.test(line)) {
        const cols = line.split(',');
        const t = cols.findIndex(c => /(歌名|歌曲|标题|title|name)/i.test(c));
        const a = cols.findIndex(c => /(歌手|artist)/i.test(c));
        if (t >= 0 && a >= 0) csvMap = { t, a };
        continue;
      }
      if (line.includes(',')) {
        const cols = line.split(',');
        if (csvMap) {
          const s = migrateSplit(`${cols[csvMap.t] || ''} - ${cols[csvMap.a] || ''}`);
          if (s) rows.push(s);
          continue;
        }
        const s = migrateSplit(`${cols[0] || ''} - ${cols[1] || ''}`);
        if (s) rows.push(s);
        continue;
      }
      const s = migrateSplit(line);
      if (s) rows.push(s);
    }
  }
  const seen = new Set();
  return rows.filter(r => {
    const key = `${migrateNorm(r.title)}|${migrateNorm(r.artist)}`;
    if (!r.title || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MIGRATE_LIMIT);
}

function migrateLocalMatch(song) {
  let best = null;
  let bestScore = 0;
  for (const t of state.tracks) {
    const score = migrateScore(song, t);
    if (score > bestScore) { bestScore = score; best = t; }
  }
  return bestScore >= 52 ? { match: best, kind: 'local', score: bestScore } : null;
}

function migrateRemoteMatch(song, rows) {
  let best = null;
  let bestScore = 0;
  for (const t of rows) {
    const score = migrateScore(song, t);
    if (score > bestScore) { bestScore = score; best = t; }
  }
  return bestScore >= 52 ? { match: best, kind: 'online', score: bestScore } : null;
}

function remoteTrackSnapshot(t) {
  return {
    id: t.id, title: t.title || '', artist: t.artist || '', album: t.album || '',
    year: t.year || '', duration: Number(t.duration) || 0, url: t.url || '',
    format: t.format || '', cover: t.cover || '', colors: t.colors || null,
    sourceId: t.sourceId || '', sourceName: t.sourceName || '', license: t.license || '',
    licenseUrl: t.licenseUrl || '', pageUrl: t.pageUrl || '', variants: t.variants || null,
    quality: t.quality || '', platform: t.platform || '', needsResolve: !!t.needsResolve, mfItem: t.mfItem || null,
    remote: true, addedAt: Date.now()
  };
}

function renderMigrationPreview() {
  const box = $('migPreview');
  if (!box || !migration) return;
  const rows = migration.rows;
  if (!rows.length) { box.innerHTML = '<div class="mig-empty">还没有可识别的内容。粘贴每行「歌名 - 歌手」，或选择 M3U / TXT / CSV 文件。</div>'; return; }
  const local = rows.filter(r => r.kind === 'local').length;
  const online = rows.filter(r => r.kind === 'online').length;
  const miss = rows.filter(r => r.kind === 'none').length;
  const summary = $('migSummary');
  if (summary) summary.textContent = `本地 ${local} · 在线 ${online} · 未找到 ${miss}${migration.searching ? ' · 匹配中…' : ''}`;
  box.innerHTML = rows.map((r, i) => {
    const label = r.kind === 'local' ? '本地' : r.kind === 'online' ? `在线 · ${esc(r.source || '音源')}` : r.kind === 'searching' ? '匹配中' : '未找到';
    const hit = r.match ? `${esc(r.match.title)} <em>${esc(r.match.artist || '')}</em>` : '—';
    return `<label class="mig-row ${r.kind}">
      <input type="checkbox" data-mig-toggle="${i}" ${r.match && r.include !== false ? 'checked' : ''} ${r.match ? '' : 'disabled'}>
      <span class="mig-raw">${esc(r.song.raw)}</span>
      <span class="mig-hit">${hit}</span>
      <span class="mig-state">${label}</span>
    </label>`;
  }).join('');
  box.onchange = e => {
    const cb = e.target.closest('[data-mig-toggle]');
    if (!cb || !migration) return;
    const row = migration.rows[Number(cb.dataset.migToggle)];
    if (row && row.match) row.include = cb.checked;
  };
  const importBtn = $('migImport');
  if (importBtn) importBtn.disabled = !(local + online) || migration.searching;
}

async function runMigrationSearch() {
  if (!migration || migration.searching) return;
  const sources = activeSources().filter(s => typeof s.search === 'function');
  const pending = migration.rows.filter(r => !r.match);
  migration.searching = true;
  renderMigrationPreview();
  if (sources.length) {
    let cursor = 0;
    const worker = async () => {
      while (cursor < pending.length) {
        if (!migration) return;
        const row = pending[cursor++];
        row.kind = 'searching';
        for (const src of sources) {
          try {
            const res = await src.search.call(src, row.song.title || row.song.raw);
            const rows = (Array.isArray(res) ? res : []).map(x => normOnline(x, src)).filter(x => x.url && /^https?:/i.test(x.url));
            const hit = migrateRemoteMatch(row.song, rows);
            if (hit) {
              row.match = hit.match;
              row.kind = hit.kind;
              row.source = hit.match.sourceName || src.name || '在线音源';
              row.include = true;
              break;
            }
          } catch (e) { /* 单个音源失败不影响其他源 */ }
        }
        if (!row.match) row.kind = 'none';
        renderMigrationPreview();
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, pending.length) }, worker));
  } else {
    for (const row of pending) row.kind = 'none';
  }
  migration.searching = false;
  migration.searched = true;
  renderMigrationPreview();
  const local = migration.rows.filter(r => r.kind === 'local').length;
  const online = migration.rows.filter(r => r.kind === 'online').length;
  const miss = migration.rows.length - local - online;
  toast(`匹配完成：本地 ${local} · 在线 ${online}${miss ? ` · 未找到 ${miss}` : ''}${!sources.length ? '（没有可用音源，只做了本地匹配）' : ''}`, false, 3500);
}

async function finishMigration() {
  if (!migration) return;
  const target = String($('migTarget')?.value || 'new');
  const chosen = migration.rows.filter(r => r.match && r.include !== false);
  if (!chosen.length) { toast('没有可导入的曲目', true); return; }
  const closeModal = () => {
    migration = null;
    $('modal').hidden = true;
    $('modal').onclick = null;
    $('modalCard').className = 'modal-card';
  };

  if (target === 'fav') {
    const locals = chosen.filter(r => r.kind === 'local' && r.match?.id);
    const online = chosen.filter(r => r.kind === 'online').length;
    if (!locals.length) {
      toast(online ? '这次匹配到的都是在线曲目，不能加入「我喜欢」；请选择新建歌单或我的歌单' : '没有可加入「我喜欢」的本地曲目', true, 4800);
      return;
    }
    let changed = 0;
    for (const r of locals) {
      const t = trackById(r.match.id);
      if (!t) continue;
      if (!t.fav) { t.fav = true; changed++; }
      await dbPut('tracks', t).catch(() => {});
    }
    closeModal();
    renderAll();
    setView('favorites');
    toast(`已导入「我喜欢」· ${locals.length} 首本地${changed < locals.length ? `（${locals.length - changed} 首原本已喜欢）` : ''}${online ? `；${online} 首在线曲目已跳过，在线歌曲请放进歌单` : ''}`, online > 0, 4800);
    return;
  }

  if (target === 'existing') {
    const pl = userPlaylists().find(p => p.id === String($('migPlaylist')?.value || ''));
    if (!pl) { toast('请选择一个目标歌单', true); return; }
    let addedLocal = 0;
    let addedRemote = 0;
    for (const r of chosen) {
      if (r.kind === 'local' && r.match.id) {
        if (!(pl.trackIds || []).includes(r.match.id)) {
          pl.trackIds = [...(pl.trackIds || []), r.match.id];
          addedLocal++;
        }
      } else if (r.kind === 'online' && r.match.id) {
        const snap = remoteTrackSnapshot(r.match);
        if (!(pl.remoteTracks || []).some(x => x.id === snap.id)) {
          pl.remoteTracks = [...(pl.remoteTracks || []), snap];
          onlineMap.set(snap.id, { ...snap, remote: true });
          addedRemote++;
        }
      }
    }
    await persistPlaylist(pl);
    closeModal();
    renderAll();
    setView('playlist', pl.id);
    toast(`已加入「${pl.name}」· ${addedLocal} 首本地${addedRemote ? ` · ${addedRemote} 首在线` : ''}${addedLocal + addedRemote < chosen.length ? `，跳过 ${chosen.length - addedLocal - addedRemote} 首重复` : ''}`, false, 3800);
    return;
  }

  const name = uniquePlaylistName(String($('migName')?.value || '').trim().slice(0, 40) || '搬家歌单');
  const pl = {
    id: uid(), name, trackIds: [], remoteTracks: [], createdAt: Date.now()
  };
  for (const r of chosen) {
    if (r.kind === 'local' && r.match.id) {
      if (!pl.trackIds.includes(r.match.id)) pl.trackIds.push(r.match.id);
    } else if (r.kind === 'online' && r.match.id) {
      const snap = remoteTrackSnapshot(r.match);
      if (!pl.remoteTracks.some(x => x.id === snap.id)) pl.remoteTracks.push(snap);
      onlineMap.set(snap.id, { ...snap, remote: true });
    }
  }
  state.playlists.push(pl);
  await persistPlaylist(pl);
  closeModal();
  setView('playlist', pl.id);
  toast(`已导入「${pl.name}」· ${pl.trackIds.length} 首本地${pl.remoteTracks.length ? ` · ${pl.remoteTracks.length} 首在线` : ''}`, false, 3200);
}

/* ---------------- 链接解析 ---------------- */
let linkImport = null;

async function parseMusicLink(url) {
  const clean = String(url || '').trim();
  if (!/^https?:\/\//i.test(clean)) throw new Error('请粘贴一个 http(s) 链接');
  const sources = activeSources().filter(s => typeof s.importSheet === 'function' || typeof s.importItem === 'function');
  if (!sources.length) throw new Error('没有支持链接解析的音源。先到「音源插件」安装对应平台的 MusicFree 插件（如 Bilibili），再回来解析');
  const out = [];
  const errors = [];
  for (const src of sources.slice(0, 4)) {
    if (typeof src.importItem === 'function') {
      try {
        const one = await src.importItem(clean);
        if (one) out.push(normOnline(one, src));
      } catch (e) { /* 不是单曲链接就继续尝试歌单解析 */ }
    }
    if (typeof src.importSheet === 'function') {
      try {
        const rows = await src.importSheet(clean);
        if (Array.isArray(rows) && rows.length) {
          rows.forEach(x => out.push(normOnline(x, src)));
        }
      } catch (e) {
        errors.push(`${src.name}：${e.message || e}`);
      }
    }
  }
  if (!out.length) throw new Error(`${errors.join('；') || '链接里没有解析到歌曲'}。请确认已安装该平台的 MusicFree 插件，或换一个单曲 / 歌单链接`);
  const seen = new Set();
  return out.filter(t => {
    const key = `${t.sourceId}|${t.title}|${t.artist}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 200);
}

function openLinkModal(prefill = '') {
  stopQrPoll();
  const card = $('modalCard');
  $('modal').hidden = false;
  linkImport = null;
  card.className = 'modal-card link-card';
  card.innerHTML = `
    <h3>链接解析</h3>
    <p>粘贴网易云、QQ 音乐、酷狗或 B 站的单曲 / 歌单 / 专辑链接。解析能力来自你安装的 MusicFree 插件，琉璃本身不内置版权音源。</p>
    <div class="link-input">
      <input type="url" id="linkURL" placeholder="https://music.163.com/playlist?id=... 或 https://www.bilibili.com/video/BV..." value="${esc(prefill)}">
      <button class="btn primary" data-link-parse>解析</button>
    </div>
    <div class="link-status" id="linkStatus">支持链接的音源：${activeSources().filter(s => typeof s.importSheet === 'function' || typeof s.importItem === 'function').map(s => esc(s.name)).join('、') || '暂无'}</div>
    <div class="link-result" id="linkResult"></div>
    <div class="link-foot" id="linkFoot" hidden>
      <input type="text" id="linkName" maxlength="40" placeholder="歌单名称（可选）">
      <button class="btn primary" data-link-import>导入为歌单</button>
    </div>
    <div class="modal-actions">
      <button class="btn" data-close>关闭</button>
      <button class="btn" data-link-market>去音源插件</button>
    </div>`;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  card.querySelector('[data-link-market]').onclick = () => { close(); openPluginManager(); };
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };

  const renderRows = () => {
    const box = $('linkResult');
    if (!linkImport?.length) { box.innerHTML = ''; $('linkFoot').hidden = true; return; }
    $('linkFoot').hidden = false;
    box.innerHTML = `<div class="link-summary">解析到 <strong>${linkImport.length}</strong> 首，取消勾选可跳过</div>` + linkImport.map((r, i) => `
      <label class="link-row ${r.include === false ? 'off' : ''}">
        <input type="checkbox" data-link-row="${i}" ${r.include === false ? '' : 'checked'}>
        <span class="link-cover">${r.track.cover ? `<img decoding="async" src="${esc(r.track.cover)}" alt="" loading="lazy">` : icon('music')}</span>
        <span class="link-main"><strong>${esc(r.track.title)}</strong><small>${esc([r.track.artist, r.track.album, r.track.sourceName].filter(Boolean).join(' · '))}</small></span>
        <span class="chip">${esc(r.track.platform || '在线')}</span>
      </label>`).join('');
    box.querySelectorAll('[data-link-row]').forEach(input => {
      input.onchange = () => { linkImport[Number(input.dataset.linkRow)].include = input.checked; input.closest('.link-row').classList.toggle('off', !input.checked); };
    });
  };

  card.querySelector('[data-link-parse]').onclick = async e => {
    const btn = e.currentTarget;
    const url = $('linkURL')?.value || '';
    btn.disabled = true;
    $('linkStatus').textContent = '解析中…';
    try {
      const tracks = await parseMusicLink(url);
      linkImport = tracks.map(track => ({ track, include: true }));
      $('linkStatus').textContent = `解析完成：${tracks.length} 首`;
      const host = new URL(url).hostname.replace(/^www\./, '');
      if ($('linkName')) $('linkName').value = `${host} 导入歌单`;
      renderRows();
    } catch (err) {
      linkImport = null;
      $('linkStatus').textContent = err.message || '解析失败';
      $('linkResult').innerHTML = '';
      $('linkFoot').hidden = true;
    } finally { btn.disabled = false; }
  };

  card.querySelector('[data-link-import]').onclick = async () => {
    if (!linkImport?.length) return;
    const chosen = linkImport.filter(x => x.include !== false);
    if (!chosen.length) { toast('至少选一首', true); return; }
    const name = String($('linkName')?.value || '').trim().slice(0, 40) || '链接导入歌单';
    const pl = { id: uid(), name, trackIds: [], remoteTracks: [], createdAt: Date.now() };
    for (const r of chosen) {
      const snap = remoteTrackSnapshot(r.track);
      if (!pl.remoteTracks.some(x => x.id === snap.id)) pl.remoteTracks.push(snap);
      onlineMap.set(snap.id, { ...snap, remote: true });
    }
    state.playlists.push(pl);
    await persistPlaylist(pl);
    close();
    setView('playlist', pl.id);
    toast(`已导入「${pl.name}」· ${pl.remoteTracks.length} 首在线曲目`, false, 3200);
  };
}

/* ---------------- 账号：网易云扫码 / Cookie ---------------- */
let qrTimer = null;
let qrKey = '';
let qrBusy = false;

function accountFor(platform) {
  return state.accounts.find(a => a.platform === platform) || null;
}

async function saveAccount(account) {
  state.accounts = state.accounts.filter(a => a.platform !== account.platform);
  state.accounts.push({ ...account, updatedAt: Date.now() });
  await dbSetSetting(ACCOUNT_SETTING, state.accounts);
}

async function clearAccount(platform) {
  state.accounts = state.accounts.filter(a => a.platform !== platform);
  await dbSetSetting(ACCOUNT_SETTING, state.accounts);
}

function cookieFromResponse(res) {
  const raw = (res.cookies && res.cookies.length) ? res.cookies : [res.headers?.['set-cookie'] || ''];
  const parts = raw.map(x => String(x).split(';')[0].trim()).filter(Boolean);
  const keep = parts.filter(x => /^(MUSIC_U|__csrf)=/.test(x));
  return keep.join('; ');
}

async function neteaseProfile(cookie) {
  const res = await mfHttp('https://music.163.com/api/nuser/account/get', {
    headers: { Cookie: cookie, Referer: 'https://music.163.com/', 'User-Agent': 'Mozilla/5.0' }
  });
  let data;
  try { data = JSON.parse(res.text); } catch (e) { throw new Error('网易云返回的不是 JSON'); }
  const p = data.profile || data.account;
  if (!p || !(p.userId || p.id)) throw new Error('Cookie 已失效，或没有登录成功');
  return {
    userId: String(p.userId || p.id),
    nickname: String(p.nickname || p.userName || '网易云用户'),
    avatar: String(p.avatarUrl || p.avatar || '')
  };
}

async function neteasePlaylists(account) {
  if (!account?.cookie || !account?.userId) return [];
  const res = await mfHttp(`https://music.163.com/api/user/playlist?uid=${encodeURIComponent(account.userId)}&limit=100&offset=0`, {
    headers: { Cookie: account.cookie, Referer: 'https://music.163.com/', 'User-Agent': 'Mozilla/5.0' }
  });
  let data;
  try { data = JSON.parse(res.text); } catch (e) { return []; }
  return (data.playlist || []).map(p => ({
    id: String(p.id),
    name: String(p.name || '未命名歌单'),
    count: Number(p.trackCount || 0),
    cover: String(p.coverImgUrl || ''),
    creator: String(p.creator?.nickname || ''),
    subscribed: !!p.subscribed
  }));
}

const ACCOUNT_PLATFORMS = {
  netease: {
    name: '网易云音乐', short: '网易云', key: 'netease',
    loginUrl: 'https://music.163.com',
    cookieHint: '至少包含 MUSIC_U，可选 __csrf。',
    cookieExample: 'MUSIC_U=...; __csrf=...',
    note: '支持扫码登录；歌单可以直接交给网易云插件播放。'
  },
  qq: {
    name: 'QQ 音乐', short: 'QQ 音乐', key: 'qq',
    loginUrl: 'https://y.qq.com',
    cookieHint: '至少包含 uin 与 qqmusic_key（或 qm_keyst）。',
    cookieExample: 'uin=o0123456789; qqmusic_key=...',
    note: '桌面版可打开官方登录窗口扫码；网页版仍使用 Cookie，只保存在本机。'
  },
  kugou: {
    name: '酷狗音乐', short: '酷狗', key: 'kugou',
    loginUrl: 'https://www.kugou.com',
    cookieHint: '至少包含 userid 与 token（网页或 App 抓包均可）。',
    cookieExample: 'userid=123456; token=...',
    note: '桌面版可打开官方登录窗口扫码；网页版仍使用 Cookie，只保存在本机。'
  }
};

function cookieValue(cookie, ...names) {
  for (const name of names) {
    const m = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`, 'i').exec(String(cookie || ''));
    if (m) {
      try { return decodeURIComponent(m[1].trim()); }
      catch (e) { return m[1].trim(); }
    }
  }
  return '';
}

function qqUinFromCookie(cookie) {
  const raw = cookieValue(cookie, 'uin', 'qqmusic_uin', 'wxuin');
  return raw.replace(/^o/i, '').replace(/^0+/, '') || '';
}

async function qqProfile(cookie) {
  const uin = qqUinFromCookie(cookie);
  let nickname = uin ? `QQ 音乐 ${uin}` : 'QQ 音乐用户';
  let avatar = '';
  try {
    const res = await mfHttp('https://c.y.qq.com/rsc/fcgi-bin/fcg_user_info_all?format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0', {
      headers: { Cookie: cookie, Referer: 'https://y.qq.com/', 'User-Agent': 'Mozilla/5.0' }
    });
    const data = JSON.parse(res.text || '{}');
    const p = data.data?.creator || data.data?.profile || data.creator || data.profile || {};
    nickname = String(p.nick || p.nickname || p.name || nickname);
    avatar = String(p.headpic || p.avatar || p.headimg || '');
  } catch (e) { /* 接口不可用时保留 Cookie 里的 UIN */ }
  return { userId: uin, nickname, avatar };
}

async function kugouProfile(cookie) {
  const userid = cookieValue(cookie, 'userid', 'KugouID', 'kugouid');
  const token = cookieValue(cookie, 'token', 'KgAuthToken', 'kugou_token');
  const userName = cookieValue(cookie, 'UserName', 'nickname');
  let nickname = userName || (userid ? `酷狗 ${userid}` : '酷狗用户');
  let avatar = '';
  try {
    if (userid && token) {
      const res = await mfHttp(`https://gateway.kugou.com/mstc/musicsymbol/v1/user/info?userid=${encodeURIComponent(userid)}&token=${encodeURIComponent(token)}`, {
        headers: { 'User-Agent': 'KuGou/2024.0.0', mid: 'liuli-music' }
      });
      const data = JSON.parse(res.text || '{}');
      const d = data.data || data;
      nickname = String(d.nickname || d.nick_name || d.user_name || nickname);
      avatar = String(d.pic || d.avatar || d.headimg || '');
    }
  } catch (e) { /* 接口不可用时保留 Cookie 里的昵称 */ }
  return { userId: userid, nickname, avatar };
}

async function qqPlaylists(account) {
  const uin = account?.userId || qqUinFromCookie(account?.cookie || '');
  if (!uin) return [];
  const res = await mfHttp(`https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?format=json&hostuin=${encodeURIComponent(uin)}&uin=${encodeURIComponent(uin)}&g_tk=5381&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0`, {
    headers: { Cookie: account.cookie, Referer: 'https://y.qq.com/', 'User-Agent': 'Mozilla/5.0' }
  });
  const data = JSON.parse(res.text || '{}');
  const rows = data.data?.disslist || data.disslist || data.data?.list || [];
  return rows.map(p => ({
    id: String(p.dissid || p.tid || p.id || ''),
    name: String(p.dissname || p.name || '未命名歌单'),
    count: Number(p.songnum ?? p.song_count ?? 0),
    cover: String(p.logo || p.cover || ''),
    creator: String(p.nick || ''),
    subscribed: false,
    url: p.dissid || p.tid ? `https://y.qq.com/n/ryqq/playlist/${p.dissid || p.tid}` : ''
  })).filter(p => p.id);
}

async function kugouPlaylists(account) {
  if (!account?.userId || !account?.cookie) return [];
  const token = cookieValue(account.cookie, 'token', 'KgAuthToken', 'kugou_token');
  if (!token) return [];
  const res = await mfHttp(`https://gateway.kugou.com/mstc/musicsymbol/v1/user/playlist?userid=${encodeURIComponent(account.userId)}&token=${encodeURIComponent(token)}&page=1&pagesize=100`, {
    headers: { 'User-Agent': 'KuGou/2024.0.0', mid: 'liuli-music' }
  });
  const data = JSON.parse(res.text || '{}');
  const rows = data.data?.info || data.data?.list || data.info || data.list || [];
  return rows.map(p => ({
    id: String(p.listid || p.list_id || p.id || ''),
    name: String(p.name || p.listname || '未命名歌单'),
    count: Number(p.count ?? p.songcount ?? 0),
    cover: String(p.pic || p.cover || ''),
    creator: '',
    subscribed: false,
    url: ''
  })).filter(p => p.id);
}


function stopQrPoll() {
  if (qrTimer) clearInterval(qrTimer);
  qrTimer = null;
  qrKey = '';
}

async function startNeteaseQr(box, status) {
  stopQrPoll();
  if (!window.qrcode) {
    status.textContent = '正在加载二维码组件…';
    try { await loadScriptOnce('assets/vendor/qrcode-generator.js'); } catch (e) { /* 下面统一提示 */ }
  }
  if (!window.qrcode) { status.textContent = '二维码组件加载失败，请检查网络后重试，或改用 Cookie 登录'; return; }
  status.textContent = '正在向网易云申请二维码…';
  try {
    const res = await mfHttp('https://music.163.com/api/login/qrcode/unikey?type=1', {
      headers: { Referer: 'https://music.163.com/', 'User-Agent': 'Mozilla/5.0' }
    });
    const data = JSON.parse(res.text);
    if (!data.unikey) throw new Error(data.message || '没有拿到二维码 key');
    qrKey = data.unikey;
    const qr = window.qrcode(0, 'M');
    qr.addData(`https://music.163.com/login?codekey=${qrKey}`);
    qr.make();
    box.innerHTML = `<div class="qr-frame">${qr.createSvgTag({ cellSize: 3, margin: 2 })}</div>`;
    status.textContent = '用网易云音乐 App 扫码，并在手机上确认登录';
    qrTimer = setInterval(async () => {
      if (qrBusy || !qrKey) return;
      qrBusy = true;
      try {
        const r = await mfHttp(`https://music.163.com/api/login/qrcode/client/login?key=${encodeURIComponent(qrKey)}&type=1`, {
          headers: { Referer: 'https://music.163.com/', 'User-Agent': 'Mozilla/5.0' }
        });
        const d = JSON.parse(r.text);
        if (d.code === 802) status.textContent = '已扫码，请在手机上点确认';
        if (d.code === 800) { stopQrPoll(); status.textContent = '二维码已过期，点「重新生成」再试'; }
        if (d.code === 803) {
          stopQrPoll();
          const cookie = cookieFromResponse(r);
          if (!cookie) throw new Error('登录成功但没拿到 Cookie，请改用 Cookie 登录');
          const profile = await neteaseProfile(cookie);
          await saveAccount({ platform: 'netease', cookie, ...profile });
          status.textContent = '登录成功，正在刷新账号…';
          toast(`已登录网易云：${profile.nickname}`);
          setTimeout(() => openAccountModal(), 500);
        }
      } catch (e) {
        status.textContent = e.message || '扫码状态查询失败，稍后自动重试';
      } finally { qrBusy = false; }
    }, 2200);
  } catch (e) {
    status.textContent = e.message || '二维码生成失败';
  }
}

async function startPlatformQr(platform, box, status) {
  if (!window.liuliDesktop?.loginPlatform) {
    status.textContent = '网页版不支持读取登录窗口 Cookie，请手动粘贴 Cookie';
    return;
  }
  stopQrPoll();
  box.hidden = false;
  const polar = box.querySelector('.qr-polar');
  if (polar) polar.innerHTML = '<span>正在打开官方登录窗口…</span>';
  status.textContent = '请在弹出的登录窗口里用手机扫码，登录成功后会自动读取 Cookie';
  try {
    const r = await window.liuliDesktop.loginPlatform(platform);
    if (!r?.ok || !r.cookie) throw new Error(r?.error || '没有拿到登录 Cookie');
    status.textContent = '扫码成功，正在读取账号与歌单…';
    const p = await importAccountCookie(platform, r.cookie);
    toast(`已登录${ACCOUNT_PLATFORMS[platform].name}${p.nickname ? '：' + p.nickname : ''}`);
    setTimeout(() => openAccountModal(), 500);
  } catch (e) {
    status.textContent = e.message || '扫码登录失败';
  }
}

let accountTab = 'netease';

function openAccountModal(platform) {
  if (platform && ACCOUNT_PLATFORMS[platform]) accountTab = platform;
  stopQrPoll();
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card account-card';
  const meta = ACCOUNT_PLATFORMS[accountTab];
  const acc = accountFor(accountTab);
  const canPlatformQr = !!window.liuliDesktop?.loginPlatform;
  const platformTabs = Object.entries(ACCOUNT_PLATFORMS).map(([key, m]) => `
    <button class="account-tab${key === accountTab ? ' active' : ''}" data-account-tab="${key}" role="tab" aria-selected="${key === accountTab}">${m.short}</button>`).join('');
  const profile = acc ? `
    <div class="account-profile">
      <span class="account-avatar">${acc.avatar ? `<img decoding="async" src="${esc(acc.avatar)}" alt="">` : icon('user')}</span>
      <div><strong>${esc(acc.nickname || meta.name + '用户')}</strong><small>${acc.userId ? `ID ${esc(acc.userId)} · ` : ''}登录状态保存在本机</small></div>
      <button class="mini-link" data-account-logout>退出</button>
    </div>` : `
    <div class="account-empty">${icon('user')}<span>还没有登录${meta.name}。${accountTab === 'netease' ? '扫码或粘贴 Cookie 后，可以读取你的歌单。' : (canPlatformQr ? '点「扫码登录」打开官方登录窗口；也可以手动粘贴 Cookie。' : '粘贴 Cookie 后，可以保存登录状态，对应平台插件会自动读取。')}</span></div>`;
  card.innerHTML = `
    <h3>账号中心</h3>
    <p>账号 Cookie 只写入本机 IndexedDB，不上传服务器。琉璃不内置版权音源，个人歌单通过已安装的平台插件解析与播放；登录后对应平台插件会自动带上本机 Cookie。</p>
    <div class="account-tabs" role="tablist">${platformTabs}</div>
    <div class="account-box">${profile}
      <div class="account-actions">
        ${acc ? '<button class="btn primary" data-account-refresh>刷新资料与歌单</button>' : (accountTab === 'netease' ? '<button class="btn primary" data-account-qr>扫码登录网易云</button>' : (canPlatformQr ? `<button class="btn primary" data-account-platform-qr>扫码登录 ${meta.short}</button><button class="btn" data-open-login>打开登录页</button>` : `<button class="btn primary" data-open-login>打开 ${meta.short} 登录页</button>`))}
        ${acc && accountTab !== 'netease' ? `<button class="btn" data-open-login>打开平台网页</button>` : ''}
      </div>
    </div>
    ${accountTab === 'netease' ? '<div class="qr-box" id="qrBox" hidden><div class="qr-polar"></div><div class="qr-status" id="qrStatus"></div><button class="mini-link" data-account-qr>重新生成</button></div>' : (canPlatformQr ? '<div class="qr-box" id="qrBox" hidden><div class="qr-polar"><span>点上方「扫码登录」打开官方登录窗口</span></div><div class="qr-status" id="qrStatus"></div><button class="mini-link" data-account-platform-qr>重新打开登录窗口</button></div>' : '')}
    <details class="account-cookie" ${acc ? '' : 'open'}>
      <summary>${accountTab === 'netease' ? '改用 Cookie 登录 / 手动粘贴' : '使用 Cookie 登录 / 手动粘贴'}</summary>
      <p>${meta.cookieHint} 在浏览器登录 ${meta.loginUrl.replace(/^https?:\/\//, '')}，打开开发者工具复制请求头里的 Cookie。只保存在本机。</p>
      <textarea id="accountCookie" rows="3" placeholder="${meta.cookieExample}"></textarea>
      <div class="account-cookie-actions">
        <button class="mini-link" data-account-cookie>保存 Cookie</button>
        <button class="mini-link" data-open-login>打开 ${meta.short}</button>
      </div>
    </details>
    <div class="account-playlists" id="accountPlaylists"></div>
    <p class="account-note">${meta.note}${accountTab === 'netease' ? ' QQ 音乐 / 酷狗可在上方切换平台。' : (canPlatformQr ? ' 扫码成功后 Cookie 只写入本机。' : ' 网易云支持扫码登录。')}</p>
    <div class="modal-actions"><button class="btn" data-close>关闭</button><button class="btn" data-account-plugins>音源插件</button></div>`;
  const close = () => { stopQrPoll(); $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  card.querySelector('[data-account-plugins]').onclick = () => { close(); openPluginManager(); };
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  card.querySelectorAll('[data-account-tab]').forEach(btn => {
    btn.onclick = () => openAccountModal(btn.dataset.accountTab);
  });
  card.querySelectorAll('[data-open-login]').forEach(btn => {
    btn.onclick = () => window.open(meta.loginUrl, '_blank', 'noopener,noreferrer');
  });
  const qrBtn = card.querySelector('[data-account-qr]');
  if (qrBtn) qrBtn.onclick = () => {
    $('qrBox').hidden = false;
    $('qrBox').querySelector('.qr-polar').innerHTML = '<span>正在生成二维码…</span>';
    startNeteaseQr($('qrBox').querySelector('.qr-polar'), $('qrStatus'));
  };
  const platformQrBtn = card.querySelector('[data-account-platform-qr]');
  if (platformQrBtn) platformQrBtn.onclick = () => {
    const box = $('qrBox'), status = $('qrStatus');
    if (box && status) startPlatformQr(accountTab, box, status);
  };
  const logout = card.querySelector('[data-account-logout]');
  if (logout) logout.onclick = async () => {
    await clearAccount(accountTab);
    toast(`已退出${meta.name}`);
    openAccountModal();
  };
  const cookieBtn = card.querySelector('[data-account-cookie]');
  if (cookieBtn) cookieBtn.onclick = async () => {
    const cookie = String($('accountCookie')?.value || '').trim();
    cookieBtn.disabled = true;
    try {
      const p = await importAccountCookie(accountTab, cookie);
      toast(`已登录${meta.name}${p.nickname ? '：' + p.nickname : ''}`);
      openAccountModal();
    } catch (e) {
      toast(e.message || 'Cookie 登录失败', true, 4000);
    } finally { cookieBtn.disabled = false; }
  };
  const refresh = card.querySelector('[data-account-refresh]');
  if (refresh) refresh.onclick = async () => {
    refresh.disabled = true;
    try {
      const p = await refreshAccountProfile(acc);
      await saveAccount({ ...acc, ...p });
      toast('账号资料已刷新');
      openAccountModal();
    } catch (e) {
      toast(e.message || '账号刷新失败', true, 3600);
    } finally { refresh.disabled = false; }
  };
  if (acc) renderAccountPlaylists(acc, $('accountPlaylists'), accountTab);
}

async function refreshAccountProfile(acc) {
  if (acc.platform === 'netease') return neteaseProfile(acc.cookie);
  if (acc.platform === 'qq') return qqProfile(acc.cookie);
  if (acc.platform === 'kugou') return kugouProfile(acc.cookie);
  throw new Error('未知平台');
}

async function importAccountCookie(platform, cookie) {
  if (!cookie) throw new Error('请先粘贴 Cookie');
  if (platform === 'netease') {
    if (!/MUSIC_U=/.test(cookie)) throw new Error('Cookie 里需要有 MUSIC_U');
    const p = await neteaseProfile(cookie);
    await saveAccount({ platform, cookie, ...p });
    return p;
  }
  if (platform === 'qq') {
    const uin = qqUinFromCookie(cookie);
    if (!uin && !/qqmusic_key=|qm_keyst=/i.test(cookie)) throw new Error('Cookie 里需要有 uin 或 qqmusic_key');
    // 先落 Cookie，再补资料：接口风控或超时也不会把已完成的扫码丢掉。
    await saveAccount({ platform, cookie, userId: uin, nickname: uin ? `QQ 音乐 ${uin}` : 'QQ 音乐用户' });
    const p = await qqProfile(cookie);
    await saveAccount({ platform, cookie, ...p, userId: p.userId || uin });
    return p;
  }
  if (platform === 'kugou') {
    const userid = cookieValue(cookie, 'userid', 'KugouID', 'kugouid');
    const token = cookieValue(cookie, 'token', 'KgAuthToken', 'kugou_token');
    if (!userid || !token) throw new Error('Cookie 里需要有 userid 和 token');
    await saveAccount({ platform, cookie, userId: userid, nickname: cookieValue(cookie, 'UserName', 'nickname') || `酷狗 ${userid}` });
    const p = await kugouProfile(cookie);
    await saveAccount({ platform, cookie, ...p, userId: userid });
    return p;
  }
  throw new Error('未知平台');
}

async function renderAccountPlaylists(acc, box, platform) {
  if (!box) return;
  box.innerHTML = '<div class="account-pl-loading">正在读取你的歌单…</div>';
  try {
    const rows = platform === 'netease'
      ? await neteasePlaylists(acc)
      : (platform === 'qq' ? await qqPlaylists(acc) : await kugouPlaylists(acc));
    if (!rows.length) {
      box.innerHTML = '<div class="account-pl-loading">平台没有返回歌单，可能是 Cookie 过期或接口风控。可以点上方「打开平台网页」查看，或用链接解析导入。</div>';
      return;
    }
    box.innerHTML = `<div class="market-head">我的歌单 <em>${rows.length} 个</em></div>` + rows.map(p => {
      const fallback = platform === 'netease'
        ? `https://music.163.com/playlist?id=${p.id}`
        : (platform === 'qq'
          ? `https://y.qq.com/n/ryqq/playlist/${p.id}`
          : `https://www.kugou.com/yy/special/single/${p.id}.html`);
      return `
      <button class="account-pl" data-pl-url="${esc(p.url || fallback)}">
        <span class="account-pl-cover">${p.cover ? `<img decoding="async" src="${esc(p.cover)}" alt="" loading="lazy">` : icon('music')}</span>
        <span class="account-pl-main"><strong>${esc(p.name)}</strong><small>${p.count || ''}${p.count ? ' 首' : ''}${p.creator ? ` · ${esc(p.creator)}` : ''}${p.subscribed ? ' · 收藏' : ''}</small></span>
        <span class="account-pl-go">${icon('link')}</span>
      </button>`;
    }).join('');
    box.querySelectorAll('[data-pl-url]').forEach(btn => {
      btn.onclick = () => openLinkModal(btn.dataset.plUrl);
    });
  } catch (e) {
    const msg = platform === 'netease'
      ? (e.message || '歌单读取失败')
      : '平台接口没有返回歌单，可能 Cookie 过期或接口风控。可以点上方「打开平台网页」查看。';
    box.innerHTML = `<div class="account-pl-loading">${esc(msg)}</div>`;
  }
}


function trackPageURL(t) {
  if (!t) return '';
  if (t.pageUrl) return t.pageUrl;
  const item = t.mfItem || {};
  if (/bilibili/i.test(t.platform || '')) {
    if (item.bvid) return `https://www.bilibili.com/video/${item.bvid}`;
    if (item.aid) return `https://www.bilibili.com/video/av${item.aid}`;
  }
  return '';
}

async function openTrackComments() {
  const t = currentTrack();
  if (!t) { toast('先播放一首在线曲目', true); return; }
  const src = sourceForTrack(t);
  if (!src || (typeof src.comments !== 'function' && typeof src.commentsPage !== 'function')) { toast('这个音源没有提供评论接口', true); return; }
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card comment-card';
  card.innerHTML = `<h3>评论 · ${esc(t.title)}</h3><div class="comment-meta" data-comment-meta></div><div class="comment-list" id="commentList"><div class="comment-empty">加载评论…</div></div>
    <div class="comment-foot" id="commentFoot"></div>
    <div class="modal-actions"><button class="btn" data-close>关闭</button>${trackPageURL(t) ? '<button class="btn primary" data-open-page>打开 MV / 作品页</button>' : ''}</div>`;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  if (typeof src.info === 'function') {
    src.info(t).then(info => {
      if (!info || !card.isConnected) return;
      const bits = [info.artist, info.album, info.year].filter(Boolean);
      if (bits.length) card.querySelector('[data-comment-meta]').textContent = bits.join(' · ');
    }).catch(() => {});
  }
  const pageBtn = card.querySelector('[data-open-page]');
  if (pageBtn) pageBtn.onclick = () => window.open(trackPageURL(t), '_blank', 'noopener,noreferrer');
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  const rowHTML = c => `
      <div class="comment-row">
        <span class="comment-avatar">${c.avatar ? `<img decoding="async" src="${esc(c.avatar)}" alt="" loading="lazy">` : icon('user')}</span>
        <div class="comment-body"><strong>${esc(c.user)}${c.location ? `<em>${esc(c.location)}</em>` : ''}</strong><p>${esc(c.text)}</p><small>${c.like ? `赞 ${c.like} · ` : ''}${c.time ? new Date(c.time).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''}</small></div>
      </div>`;
  let page = 0;
  let loading = false;
  let ended = false;
  const load = async (next = 1, append = false) => {
    if (loading || ended) return;
    loading = true;
    if (!append) $('commentList').innerHTML = '<div class="comment-empty">加载评论…</div>';
    try {
      const payload = typeof src.commentsPage === 'function'
        ? await src.commentsPage(t, next)
        : { data: await src.comments(t), isEnd: true };
      const rows = Array.isArray(payload?.data) ? payload.data : [];
      if (!append) $('commentList').innerHTML = '';
      if (!rows.length && !append) $('commentList').innerHTML = '<div class="comment-empty">这个作品还没有评论，或接口暂时没有返回。</div>';
      else $('commentList').insertAdjacentHTML('beforeend', rows.map(rowHTML).join(''));
      page = next;
      ended = payload?.isEnd !== false;
      $('commentFoot').innerHTML = ended ? (page > 1 ? '<span class="comment-more-note">已经到底了</span>' : '') : `<button class="mini-link" data-comment-more>加载更多评论</button>`;
    } catch (e) {
      $('commentList').innerHTML = `<div class="comment-empty">${esc(e.message || '评论加载失败')}</div>`;
      ended = true;
    } finally {
      loading = false;
    }
  };
  $('commentFoot').onclick = e => {
    if (e.target.closest('[data-comment-more]')) load(page + 1, true);
  };
  await load(1, false);
}

function openMigrateModal() {
  const card = $('modalCard');
  $('modal').hidden = false;
  migration = null;
  card.className = 'modal-card migrate-card';
  const playlists = userPlaylists();
  card.innerHTML = `
    <h3>歌单搬家 2.0</h3>
    <p>把其他软件里的歌单贴进来：每行「歌名 - 歌手」，也支持 M3U / TXT / CSV。先做本地匹配，再用已安装的在线音源补缺，最后选择导入到新歌单、我喜欢或已有歌单。</p>
    <div class="migrate-form">
      <label>导入到
        <select id="migTarget">
          <option value="new">新建歌单</option>
          <option value="fav">我喜欢</option>
          <option value="existing" ${playlists.length ? '' : 'disabled'}>我的歌单（追加）</option>
        </select>
      </label>
      <label id="migNameRow">新歌单名称<input type="text" id="migName" maxlength="40" placeholder="例如：从网易云搬来的歌单"></label>
      <label id="migPlaylistRow" hidden>选择歌单<select id="migPlaylist">${playlists.map(p => `<option value="${esc(p.id)}">${esc(p.name)} · ${(p.trackIds || []).length + (p.remoteTracks || []).length} 首</option>`).join('')}</select></label>
      <label>列表内容<textarea id="migText" rows="7" placeholder="晴天 - 周杰伦&#10;夜曲 - 周杰伦&#10;起风了 - 买辣椒也用券"></textarea></label>
      <div class="mig-file-row">
        <button class="mini-link" data-mig-file>${icon('import')}选择文件</button>
        <input type="file" id="migFile" accept=".m3u,.m3u8,.txt,.csv" hidden>
        <span>支持 M3U / M3U8 / TXT / CSV，最多 ${MIGRATE_LIMIT} 条</span>
      </div>
      <div class="mig-toolbar">
        <button class="btn primary" id="migStart">开始匹配</button>
        <span id="migSummary">还没有开始</span>
      </div>
      <div class="mig-preview" id="migPreview"><div class="mig-empty">粘贴歌单，或选择一个文件。</div></div>
    </div>
    <div class="modal-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" id="migImport" disabled>导入</button>
    </div>`;
  const close = () => {
    migration = null;
    $('modal').hidden = true;
    $('modal').onclick = null;
    card.className = 'modal-card';
  };
  const syncTarget = () => {
    const target = String(card.querySelector('#migTarget').value || 'new');
    card.querySelector('#migNameRow').hidden = target !== 'new';
    card.querySelector('#migPlaylistRow').hidden = target !== 'existing';
  };
  card.querySelector('#migTarget').onchange = syncTarget;
  syncTarget();
  card.querySelector('[data-close]').onclick = close;
  card.querySelector('[data-mig-file]').onclick = () => card.querySelector('#migFile').click();
  card.querySelector('#migFile').onchange = async e => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const text = await readM3UFile(f);
      card.querySelector('#migText').value = text.slice(0, 512 * 1024);
      if (!card.querySelector('#migName').value) {
        card.querySelector('#migName').value = baseName(f.name).replace(/\.(m3u8?|txt|csv)$/i, '').slice(0, 40);
      }
      toast(`已读取 ${f.name}`);
    } catch (err) { toast('读取文件失败', true); }
  };
  card.querySelector('#migStart').onclick = async e => {
    const startBtn = e.currentTarget;
    const text = String(card.querySelector('#migText').value || '').trim();
    const rows = parseMigrationText(text);
    if (!rows.length) { toast('没有解析到「歌名 - 歌手」，检查一下格式', true); return; }
    migration = { rows: rows.map(song => ({ song, kind: 'pending', include: true })), searching: false, searched: false };
    for (const row of migration.rows) {
      const hit = migrateLocalMatch(row.song);
      if (hit) { row.match = hit.match; row.kind = 'local'; row.source = '本地'; row.include = true; }
      else row.kind = 'pending';
    }
    renderMigrationPreview();
    startBtn.disabled = true;
    startBtn.textContent = '匹配中…';
    await runMigrationSearch();
    startBtn.disabled = false;
    startBtn.textContent = '重新匹配';
    renderMigrationPreview();
  };
  card.querySelector('#migImport').onclick = finishMigration;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
}

function createSmartPlaylist() {
  const card = $('modalCard');
  const qDefault = state.search.trim();
  $('modal').hidden = false;
  card.innerHTML = `
    <h3>新建智能歌单</h3>
    <p>保存一组规则，曲库新增或删除歌曲后会自动重新计算，不需要手动维护。</p>
    <div class="tags-form">
      <label>名称<input type="text" id="smartName" maxlength="40" value="${esc(qDefault ? qDefault + ' 相关' : '智能歌单')}" placeholder="例如：周杰伦 / 今年新增"></label>
      <label>关键词<input type="text" id="smartQ" maxlength="80" value="${esc(qDefault)}" placeholder="匹配标题、歌手、专辑或路径，留空表示不限"></label>
    </div>
    <label class="tag-write"><input type="checkbox" id="smartFav"> <span>只包含我喜欢的曲目</span></label>
    <div class="modal-actions">
      <button class="btn" data-cancel>取消</button>
      <button class="btn primary" data-ok>创建</button>
    </div>`;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; };
  const save = async () => {
    const name = card.querySelector('#smartName').value.trim() || '智能歌单';
    const q = card.querySelector('#smartQ').value.trim();
    const favOnly = !!card.querySelector('#smartFav').checked;
    const pl = {
      id: uid(),
      name: name.slice(0, 40),
      smart: true,
      rules: { q, favOnly, sort: state.sort || 'added', excludeIds: [] },
      trackIds: [],
      entries: null,
      createdAt: Date.now()
    };
    state.playlists.push(pl);
    await dbPut('playlists', pl);
    close();
    renderAll();
    setView('smart', pl.id);
    toast(`已创建智能歌单「${pl.name}」，当前匹配 ${smartMatches(pl).length} 首`);
  };
  card.querySelector('[data-cancel]').onclick = close;
  card.querySelector('[data-ok]').onclick = save;
  card.querySelectorAll('input').forEach(input => {
    input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); save(); } if (e.key === 'Escape') close(); };
  });
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  setTimeout(() => card.querySelector('#smartName')?.select(), 50);
}

function openPlaylistPicker(t) {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.innerHTML = `
    <h3>加入歌单</h3>
    <p>把「${esc(t.title)}」放到：</p>
    <div class="modal-list" id="plPick">
      ${state.playlists.map(p => `<button data-pick="${p.id}">${icon('music')}<span>${esc(p.name)}</span><span class="n">${p.trackIds.length}</span></button>`).join('') || '<div class="pl-empty">还没有歌单</div>'}
    </div>
    <div class="modal-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" data-newpl>新建歌单</button>
    </div>`;
  const close = () => { $('modal').hidden = true; };
  card.querySelector('[data-close]').onclick = close;
  card.onclick = async e => {
    const pick = e.target.closest('[data-pick]');
    if (pick) {
      const pl = state.playlists.find(p => p.id === pick.dataset.pick);
      if (pl) {
        if (!pl.trackIds.includes(t.id)) pl.trackIds.push(t.id);
        await persistPlaylist(pl);
        renderPlaylists();
        toast(`已加入「${pl.name}」`);
      }
      close();
    }
    if (e.target.closest('[data-newpl]')) {
      close();
      const created = await createPlaylist();
      if (created) { /* 新建后不再追问 */ }
    }
  };
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
}

function promptModal({ title, desc = '', value = '', placeholder = '', confirm = '确定' }) {
  return new Promise(resolve => {
    const card = $('modalCard');
    $('modal').hidden = false;
    card.innerHTML = `
      <h3>${esc(title)}</h3>
      ${desc ? `<p>${esc(desc)}</p>` : ''}
      <input type="text" id="promptInput" value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="60">
      <div class="modal-actions">
        <button class="btn" data-cancel>取消</button>
        <button class="btn primary" data-ok>${esc(confirm)}</button>
      </div>`;
    const input = card.querySelector('#promptInput');
    const close = v => { $('modal').hidden = true; $('modal').onclick = null; resolve(v); };
    setTimeout(() => { input.focus(); input.select(); }, 50);
    card.querySelector('[data-cancel]').onclick = () => close(null);
    card.querySelector('[data-ok]').onclick = () => close(input.value.trim() || null);
    input.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); close(input.value.trim() || null); }
      if (e.key === 'Escape') close(null);
    };
    $('modal').onclick = e => { if (e.target === $('modal')) close(null); };
  });
}

function editTagsModal(t) {
  if (!t) { toast('先播放或选择一首歌', true); return; }
  if (t.remote) { toast('在线曲目暂不支持编辑标签', true); return; }
  const canWrite = !!t.absPath && !!window.liuliDesktop?.writeTags;
  const card = $('modalCard');
  $('modal').hidden = false;
  card.innerHTML = `
    <h3>编辑标签</h3>
    <p>${canWrite ? '默认只改曲库里的显示信息；勾选写回后会同时修改磁盘上的音频文件，并在旁边留一份 .liuli-bak 备份。' : '只修改曲库里的显示信息。浏览器环境拿不到原始文件路径，写回音频请在桌面版里操作。'}</p>
    <div class="tags-form">
      <label>标题<input type="text" id="tagTitle" value="${esc(t.title || '')}" maxlength="80"></label>
      <label>歌手<input type="text" id="tagArtist" value="${esc(t.artist || '')}" maxlength="60"></label>
      <div class="tag-pair">
        <label>专辑<input type="text" id="tagAlbum" value="${esc(t.album || '')}" maxlength="60"></label>
        <label>年份<input type="text" id="tagYear" value="${esc(t.year || '')}" maxlength="8"></label>
      </div>
    </div>
    ${canWrite ? `<label class="tag-write"><input type="checkbox" id="tagWriteBack"> <span>同时写回 MP3 / FLAC 文件（自动备份为 .liuli-bak）</span></label>` : ''}
    <div class="modal-actions">
      <button class="btn" data-cancel>取消</button>
      <button class="btn primary" data-ok>保存</button>
    </div>`;
  const titleInput = card.querySelector('#tagTitle');
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; };
  const save = async () => {
    const title = titleInput.value.trim();
    if (!title) { toast('标题不能为空', true); titleInput.focus(); return; }
    const artist = card.querySelector('#tagArtist').value.trim() || '未知歌手';
    const album = card.querySelector('#tagAlbum').value.trim();
    const year = card.querySelector('#tagYear').value.trim();
    const writeBack = !!(canWrite && card.querySelector('#tagWriteBack')?.checked);
    t.title = title;
    t.artist = artist;
    t.album = album;
    t.year = year;
    let writeError = '';
    let backup = '';
    if (writeBack) {
      toast('正在写回标签…', false, 0);
      const res = await window.liuliDesktop.writeTags(t.absPath, { title, artist, album, year });
      if (!res || !res.ok) writeError = (res && res.error) || '桌面桥接没有返回结果';
      else {
        if (res.size) t.size = res.size;
        if (res.mtime) t.lastModified = res.mtime;
        backup = res.backup || '';
      }
    }
    await dbPut('tracks', t);
    close();
    renderAll();
    if (writeError) toast(`曲库已更新，但写回文件失败：${writeError}`, true, 3600);
    else if (writeBack) toast(`标签已更新并写回文件${backup ? '，备份在 .liuli-bak' : ''}`);
    else toast('标签已更新');
  };
  card.querySelector('[data-cancel]').onclick = close;
  card.querySelector('[data-ok]').onclick = save;
  card.querySelectorAll('input').forEach(input => {
    input.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); save(); }
      if (e.key === 'Escape') close();
    };
  });
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  setTimeout(() => { titleInput.focus(); titleInput.select(); }, 50);
}

/* ---------------- 批量标签 / 重复清理 ---------------- */
function dupKeyOf(t) {
  return `${(t.artist || '未知歌手').trim().toLowerCase()}|${(t.title || t.name || '').trim().toLowerCase()}|${(t.album || '').trim().toLowerCase()}`;
}

function duplicateGroups() {
  const map = new Map();
  for (const t of state.tracks) {
    const key = dupKeyOf(t);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(t);
  }
  return [...map.values()].filter(g => g.length > 1);
}

function duplicateExtraCount() {
  return duplicateGroups().reduce((n, g) => n + g.length - 1, 0);
}

async function audioFingerprint(t) {
  if (t.fingerprint) return t.fingerprint;
  if (!t.file || !t.file.size) return null;
  const chunk = 64 * 1024;
  const size = t.file.size;
  const headLen = Math.min(size, chunk);
  const head = new Uint8Array(await t.file.slice(0, headLen).arrayBuffer());
  const tail = size > chunk
    ? new Uint8Array(await t.file.slice(Math.max(0, size - chunk), size).arrayBuffer())
    : new Uint8Array(0);
  const meta = new TextEncoder().encode(`|${size}|${Math.round(t.duration || 0)}|`);
  const buf = new Uint8Array(head.length + tail.length + meta.length);
  buf.set(head, 0);
  buf.set(tail, head.length);
  buf.set(meta, head.length + tail.length);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  t.fingerprint = hex;
  await dbPut('tracks', t).catch(() => {});
  return hex;
}

async function fingerprintGroups(onProgress) {
  const byHash = new Map();
  let done = 0;
  for (const t of state.tracks) {
    let hash = t.fingerprint || null;
    if (!hash) {
      try { hash = await audioFingerprint(t); } catch (e) { hash = null; }
    }
    done++;
    if (onProgress && (done % 5 === 0 || done === state.tracks.length)) onProgress(done, state.tracks.length);
    if (!hash) continue;
    if (!byHash.has(hash)) byHash.set(hash, []);
    byHash.get(hash).push(t);
  }
  return [...byHash.values()].filter(g => g.length > 1);
}

async function removeDuplicateGroups(groups) {
  const removeIds = new Map();
  for (const g of groups) {
    const keep = g.slice().sort((a, b) => (b.duration || 0) - (a.duration || 0) || (b.size || 0) - (a.size || 0))[0];
    for (const t of g) if (t.id !== keep.id) removeIds.set(t.id, keep.id);
  }
  for (const oldId of removeIds.keys()) await dbDelete('tracks', oldId).catch(() => {});
  state.tracks = state.tracks.filter(t => !removeIds.has(t.id));
  state.queue = [...new Set(state.queue.map(id => removeIds.get(id) || id))];
  state.shufflePool = [...new Set(state.shufflePool.map(id => removeIds.get(id) || id))];
  for (const pl of state.playlists) {
    const next = [];
    for (const id of pl.trackIds) {
      const mapped = removeIds.get(id) || id;
      if (!next.includes(mapped)) next.push(mapped);
    }
    let changed = false;
    if (next.length !== pl.trackIds.length || next.some((id, i) => id !== pl.trackIds[i])) {
      pl.trackIds = next;
      changed = true;
    }
    if (Array.isArray(pl.entries)) {
      for (const e of pl.entries) if (e.id && removeIds.has(e.id)) e.id = removeIds.get(e.id);
    }
    if (changed) await persistPlaylist(pl);
  }
  if (state.currentId && removeIds.has(state.currentId)) {
    state.currentId = removeIds.get(state.currentId);
    state.qIndex = state.queue.indexOf(state.currentId);
  }
  return removeIds.size;
}

function openBatchTools() {
  const card = $('modalCard');
  $('modal').hidden = false;
  const selected = new Set();
  const groups = duplicateGroups();
  const dupTracks = groups.reduce((n, g) => n + g.length - 1, 0);
  card.className = 'modal-card batch-card';
  card.innerHTML = `
    <h3>批量与清理</h3>
    <p>勾选曲目统一修改标签；空着的字段不会覆盖原值。重复组按同歌手、同标题、同专辑判断，默认保留时长最长的一首。</p>
    <div class="batch-dup">
      <span>${groups.length ? `检测到 <b>${groups.length}</b> 组重复，可清理 <b>${dupTracks}</b> 首` : '暂未发现重复曲目'}</span>
      <button class="mini-link" data-dup-clean ${groups.length ? '' : 'disabled'}>${icon('trash')}清理重复</button>
    </div>
    <div class="batch-dup batch-fp">
      <span id="fpStatus">按音频内容指纹查重，能找出改过标签的同一份副本</span>
      <button class="mini-link" data-fp-scan>${icon('search')}计算指纹</button>
    </div>
    <div class="batch-bar">
      <input id="batchSearch" type="search" placeholder="筛选要编辑的曲目" autocomplete="off">
      <button data-batch-all>全选</button>
      <button data-batch-none>清空</button>
      <span id="batchCount">已选 0 首</span>
    </div>
    <div class="batch-list" id="batchList"></div>
    <div class="batch-fields">
      <label>标题<input id="batchTitle" maxlength="80" placeholder="留空不修改"></label>
      <label>歌手<input id="batchArtist" maxlength="60" placeholder="留空不修改"></label>
      <label>专辑<input id="batchAlbum" maxlength="60" placeholder="留空不修改"></label>
    </div>
    <div class="modal-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" data-batch-apply>应用到已选</button>
    </div>`;

  const listEl = card.querySelector('#batchList');
  const countEl = card.querySelector('#batchCount');
  const refreshCount = () => { countEl.textContent = `已选 ${selected.size} 首`; };

  const renderList = () => {
    const q = card.querySelector('#batchSearch').value.trim().toLowerCase();
    const list = state.tracks.filter(t => !q || `${t.title} ${t.artist} ${t.album} ${t.name}`.toLowerCase().includes(q));
    listEl.innerHTML = list.length ? list.map(t => `
      <label class="batch-row">
        <input type="checkbox" data-batch-id="${t.id}" ${selected.has(t.id) ? 'checked' : ''}>
        <span class="batch-row-main"><strong>${esc(t.title || t.name)}</strong><em>${esc(t.artist || '未知歌手')} · ${esc(t.album || '无专辑')}</em></span>
        <span class="batch-row-dur">${fmtTime(t.duration || 0)}</span>
      </label>`).join('') : `<div class="batch-empty">没有匹配的曲目</div>`;
    listEl.querySelectorAll('[data-batch-id]').forEach(cb => {
      cb.onchange = () => {
        if (cb.checked) selected.add(cb.dataset.batchId);
        else selected.delete(cb.dataset.batchId);
        refreshCount();
      };
    });
    refreshCount();
  };

  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('#batchSearch').oninput = renderList;
  card.querySelector('[data-batch-all]').onclick = () => {
    listEl.querySelectorAll('[data-batch-id]').forEach(cb => { cb.checked = true; selected.add(cb.dataset.batchId); });
    refreshCount();
  };
  card.querySelector('[data-batch-none]').onclick = () => {
    selected.clear();
    listEl.querySelectorAll('[data-batch-id]').forEach(cb => { cb.checked = false; });
    refreshCount();
  };
  card.querySelector('[data-batch-apply]').onclick = async () => {
    if (!selected.size) { toast('先勾选要编辑的曲目', true); return; }
    const title = card.querySelector('#batchTitle').value.trim();
    const artist = card.querySelector('#batchArtist').value.trim();
    const album = card.querySelector('#batchAlbum').value.trim();
    if (!title && !artist && !album) { toast('至少填写一个要修改的字段', true); return; }
    const changed = [];
    for (const id of selected) {
      const t = trackById(id);
      if (!t) continue;
      if (title) t.title = title;
      if (artist) t.artist = artist;
      if (album) t.album = album;
      changed.push(t);
    }
    await dbBulkPut('tracks', changed).catch(async () => {
      for (const t of changed) await dbPut('tracks', t);
    });
    close();
    renderAll();
    toast(`已更新 ${changed.length} 首的标签`);
  };
  card.querySelector('[data-dup-clean]').onclick = async () => {
    if (!groups.length) return;
    const ok = await confirmModal('清理重复曲目？', `将移除 ${dupTracks} 首重复条目，保留每组时长最长的一首；音频文件本身不会被删除。`);
    if (!ok) return;
    const removed = await removeDuplicateGroups(groups);
    close();
    renderAll();
    toast(`已清理 ${removed} 首重复条目`);
  };
  card.querySelector('[data-fp-scan]').onclick = async e => {
    const status = card.querySelector('#fpStatus');
    const btn = e.currentTarget;
    btn.disabled = true;
    status.textContent = '正在计算指纹…';
    const fg = await fingerprintGroups((done, total) => {
      status.textContent = `正在计算指纹 ${done}/${total}`;
    });
    btn.disabled = false;
    const extra = fg.reduce((n, g) => n + g.length - 1, 0);
    if (!fg.length) { status.textContent = `已扫描 ${state.tracks.length} 首，没有内容重复的副本`; return; }
    status.textContent = `发现 ${fg.length} 组内容重复，可清理 ${extra} 首`;
    const ok = await confirmModal('按内容清理重复？', `将移除 ${extra} 首内容相同的副本，保留每组时长最长的一首；音频文件本身不会被删除。`);
    if (!ok) return;
    const removed = await removeDuplicateGroups(fg);
    close();
    renderAll();
    toast(`已按指纹清理 ${removed} 首副本`);
  };
  card.querySelector('[data-close]').onclick = close;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  renderList();
}

/* ---------------- 听歌报告 ---------------- */
function reportLastDays(n) {
  const out = [];
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  for (let i = n - 1; i >= 0; i--) {
    const x = new Date(d);
    x.setDate(d.getDate() - i);
    const key = statDayKey(x.getTime());
    out.push({
      key,
      value: state.stats.days[key] || 0,
      label: `${x.getMonth() + 1}/${x.getDate()}`,
      week: '日一二三四五六'[x.getDay()],
      today: i === 0
    });
  }
  return out;
}

function reportTopTracks(limit = 5) {
  return Object.entries(state.stats.tracks)
    .filter(([, r]) => (r.plays || 0) > 0 || (r.seconds || 0) > 5)
    .sort((a, b) => (b[1].plays || 0) - (a[1].plays || 0) || (b[1].seconds || 0) - (a[1].seconds || 0))
    .slice(0, limit)
    .map(([key, r]) => {
      const id = key.startsWith('local:') ? key.slice(6) : '';
      return { key, ...r, track: id ? trackById(id) : null };
    });
}

function reportTopArtists(limit = 5) {
  const map = new Map();
  for (const r of Object.values(state.stats.tracks)) {
    const name = (r.artist || '未知歌手').trim();
    if (!name) continue;
    const cur = map.get(name) || { name, plays: 0, seconds: 0 };
    cur.plays += r.plays || 0;
    cur.seconds += r.seconds || 0;
    map.set(name, cur);
  }
  return [...map.values()].filter(a => a.plays > 0).sort((a, b) => b.plays - a.plays || b.seconds - a.seconds).slice(0, limit);
}

function reportHourBuckets() {
  const defs = [
    { label: '清晨', hint: '5–9 点', hours: [5, 6, 7, 8] },
    { label: '白天', hint: '9–17 点', hours: [9, 10, 11, 12, 13, 14, 15, 16] },
    { label: '傍晚', hint: '17–22 点', hours: [17, 18, 19, 20, 21] },
    { label: '深夜', hint: '22–5 点', hours: [22, 23, 0, 1, 2, 3, 4] }
  ];
  return defs.map(d => {
    const sec = d.hours.reduce((n, h) => n + (state.stats.hours[h] || 0), 0);
    return { ...d, sec };
  });
}

function reportHeatLevel(sec) {
  if (sec <= 0) return 0;
  if (sec < 600) return 1;
  if (sec < 1800) return 2;
  if (sec < 3600) return 3;
  return 4;
}

function reportHeatHTML() {
  const days = reportLastDays(35);
  return days.map(d => {
    const min = Math.round(d.value / 60);
    return `<span class="heat l${reportHeatLevel(d.value)}" title="${d.key} · ${min ? `${min} 分钟` : '没有播放'}"></span>`;
  }).join('');
}

function reportBarsHTML() {
  const days = reportLastDays(7);
  const max = Math.max(60, ...days.map(d => d.value));
  return days.map(d => {
    const pct = Math.max(d.value > 0 ? 4 : 0, (d.value / max) * 100);
    const mins = Math.round(d.value / 60);
    return `<div class="report-bar${d.today ? ' today' : ''}" title="${d.key} · ${mins} 分钟">
      <span class="bar-v">${mins >= 60 ? `${Math.floor(mins / 60)}h` : (mins || '')}</span>
      <i style="height:${pct.toFixed(1)}%"></i>
      <em>${d.today ? '今天' : `周${d.week}`}</em>
      <small>${d.label}</small>
    </div>`;
  }).join('');
}

function reportTrackRow(r, i) {
  const t = r.track;
  const url = t ? coverURL(t) : (typeof r.cover === 'string' ? r.cover : '');
  const cover = url ? `<img decoding="async" src="${url}" alt="" loading="lazy">` : `<span>${esc((r.title || '?').slice(0, 1))}</span>`;
  return `<div class="report-rank">
    <div class="report-rank-num">${i + 1}</div>
    <div class="report-rank-cover">${cover}</div>
    <div class="report-rank-main"><strong>${esc(r.title || '未命名')}</strong><em>${esc(r.artist || '未知歌手')}${r.remote ? ' · 在线' : ''}</em></div>
    <div class="report-rank-meta"><b>${r.plays || 0}</b> 次<small>${fmtStatSpan(r.seconds || 0)}</small></div>
  </div>`;
}

function reportArtistRow(a, i) {
  return `<div class="report-rank artist">
    <div class="report-rank-num">${i + 1}</div>
    <div class="report-rank-main"><strong>${esc(a.name)}</strong><em>累计 ${fmtStatSpan(a.seconds || 0)}</em></div>
    <div class="report-rank-meta"><b>${a.plays || 0}</b> 次</div>
  </div>`;
}

function openListeningReport() {
  const card = $('modalCard');
  $('modal').hidden = false;
  state.reportOpen = true;
  const stats = state.stats;
  const totalPlays = Object.values(stats.tracks).reduce((n, r) => n + (r.plays || 0), 0);
  const topTracks = reportTopTracks(5);
  const topArtists = reportTopArtists(5);
  const buckets = reportHourBuckets();
  const bucketMax = Math.max(1, ...buckets.map(b => b.sec));
  const dayList = reportLastDays(35);
  const activeDays = dayList.filter(d => d.value > 0).length;
  const todaySec = dayList[dayList.length - 1].value;
  card.className = 'modal-card report-card';
  card.innerHTML = `
    <div class="report-head">
      <div>
        <h3>听歌报告</h3>
        <p class="report-sub">${statPeriodText()} · 只保存在本机</p>
      </div>
      <button class="icon-btn" data-report-close aria-label="关闭">${icon('close')}</button>
    </div>
    <div class="report-hero">
      <span>累计聆听</span>
      <strong>${fmtStatSpan(stats.totalSeconds)}</strong>
      <div class="report-hero-foot">
        <span>${todaySec > 0 ? `今天已听 ${fmtStatSpan(todaySec)}` : '今天还没有开始听'}</span>
        <span>${activeDays ? `近 5 周有 ${activeDays} 天在听` : '播放后自动记录'}</span>
      </div>
    </div>
    <div class="report-metrics">
      <div><b>${totalPlays}</b><span>播放次数</span></div>
      <div><b>${state.tracks.length}</b><span>曲库曲目</span></div>
      <div><b>${state.tracks.filter(t => t.fav).length}</b><span>我的喜欢</span></div>
      <div><b>${statStreak()}</b><span>连续天数</span></div>
    </div>
    <section class="report-section">
      <div class="report-section-head"><strong>近 7 天</strong><span>每天的真实播放时长</span></div>
      <div class="report-bars">${reportBarsHTML()}</div>
    </section>
    <section class="report-section">
      <div class="report-section-head"><strong>最近 5 周</strong><span>颜色越亮，听得越久</span></div>
      <div class="report-heat">${reportHeatHTML()}</div>
      <div class="report-heat-legend"><span>少</span><i class="heat l1"></i><i class="heat l2"></i><i class="heat l3"></i><i class="heat l4"></i><span>多</span></div>
    </section>
    <div class="report-cols">
      <section class="report-section">
        <div class="report-section-head"><strong>最常播放</strong><span>TOP 5</span></div>
        <div class="report-ranks">${topTracks.length ? topTracks.map(reportTrackRow).join('') : '<div class="report-empty">还没有播放记录<br>点一首歌，统计就开始</div>'}</div>
      </section>
      <section class="report-section">
        <div class="report-section-head"><strong>最常听的歌手</strong><span>TOP 5</span></div>
        <div class="report-ranks">${topArtists.length ? topArtists.map(reportArtistRow).join('') : '<div class="report-empty">还没有足够的歌手数据</div>'}</div>
      </section>
    </div>
    <section class="report-section">
      <div class="report-section-head"><strong>你都什么时候听</strong><span>按一天 24 小时汇总</span></div>
      <div class="report-hours">${buckets.map(b => `
        <div class="report-hour">
          <span>${b.label}<small>${b.hint}</small></span>
          <i><b style="width:${Math.max(b.sec > 0 ? 3 : 0, (b.sec / bucketMax) * 100).toFixed(1)}%"></b></i>
          <em>${b.sec >= 60 ? fmtStatSpan(b.sec) : (b.sec > 0 ? '<1 分钟' : '—')}</em>
        </div>`).join('')}</div>
    </section>
    <div class="report-actions">
      <button class="btn" data-report-reset>清空统计</button>
      <button class="btn" data-report-close>关闭</button>
      <button class="btn primary" data-report-share>${icon('export')}生成分享卡片</button>
    </div>
    <p class="report-note">统计只覆盖本机与已安装音源的播放；清空统计不会删除曲库、歌单或音频文件。</p>`;
  card.scrollTop = 0;

  const close = () => {
    state.reportOpen = false;
    $('modal').hidden = true;
    $('modal').onclick = null;
    card.className = 'modal-card';
  };
  card.querySelectorAll('[data-report-close]').forEach(b => { b.onclick = close; });
  card.querySelector('[data-report-reset]').onclick = async () => {
    const ok = await confirmModal('清空听歌统计？', '累计时长、每日记录、歌曲与歌手排名都会归零；曲库、收藏和歌单不受影响。');
    if (!ok) return;
    state.stats = emptyStats();
    state.stats.updatedAt = Date.now();
    await dbSetSetting(STATS_KEY, state.stats).catch(() => {});
    close();
    renderNav();
    toast('听歌统计已清空');
  };
  card.querySelector('[data-report-share]').onclick = async e => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await downloadReportCard();
    } catch (err) {
      toast(`分享卡片生成失败：${err.message || '未知错误'}`, true);
    } finally {
      btn.disabled = false;
    }
  };
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
}

async function downloadReportCard() {
  const stats = state.stats;
  if (!stats.totalSeconds && !Object.values(stats.tracks).some(r => r.plays)) {
    toast('先播放几首歌，再来生成分享卡片', true);
    return;
  }
  const top = reportTopTracks(3);
  const days = reportLastDays(7);
  const maxDay = Math.max(60, ...days.map(d => d.value));
  const totalPlays = Object.values(stats.tracks).reduce((n, r) => n + (r.plays || 0), 0);
  const coverImgs = await Promise.all(top.map(r => {
    const u = r.track ? coverURL(r.track) : (typeof r.cover === 'string' ? r.cover : '');
    return u ? loadCanvasImage(u) : Promise.resolve(null);
  }));
  const W = 1080, H = 1440;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  const [h1, s1, l1] = palette;
  const h2 = (h1 + 42) % 360;

  ctx.fillStyle = '#0a0c12';
  ctx.fillRect(0, 0, W, H);
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, `hsla(${h1}, ${s1}%, ${Math.max(26, l1 - 12)}%, .82)`);
  bg.addColorStop(0.55, '#0b0d14');
  bg.addColorStop(1, `hsla(${h2}, ${s2safe(s1)}%, ${Math.max(22, l1 - 20)}%, .75)`);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const glow = (x, y, r, color, alpha) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `hsla(${color}, 100%, 70%, ${alpha})`);
    g.addColorStop(1, 'transparent');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  };
  glow(180, 140, 460, h1, 0.5);
  glow(930, 520, 520, h2, 0.34);
  glow(240, 1260, 380, h2, 0.25);

  // 玻璃卡片
  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,.16)';
  ctx.lineWidth = 2;
  ctx.fillStyle = 'rgba(255,255,255,.055)';
  ctx.beginPath();
  roundRect(ctx, 74, 86, 932, 1320, 44);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = 'rgba(255,255,255,.55)';
  ctx.font = '500 30px "Segoe UI","Microsoft YaHei",sans-serif';
  ctx.fillText('LIULI MUSIC · 听歌报告', 128, 178);
  ctx.fillStyle = '#fff';
  ctx.font = '700 76px "Segoe UI","Microsoft YaHei",sans-serif';
  ctx.fillText('我的聆听切片', 128, 290);

  ctx.fillStyle = 'rgba(255,255,255,.6)';
  ctx.font = '400 28px "Segoe UI","Microsoft YaHei",sans-serif';
  ctx.fillText(statPeriodText(), 128, 342);

  const totalText = fmtStatSpan(stats.totalSeconds);
  ctx.fillStyle = `hsl(${h1} 90% 82%)`;
  ctx.font = '700 108px "Segoe UI","Microsoft YaHei",sans-serif';
  ctx.fillText(totalText, 128, 500);
  ctx.fillStyle = 'rgba(255,255,255,.62)';
  ctx.font = '400 30px "Segoe UI","Microsoft YaHei",sans-serif';
  ctx.fillText(`累计播放 ${totalPlays} 次 · 连续 ${statStreak()} 天`, 132, 552);

  // 近 7 天柱状图
  ctx.fillStyle = 'rgba(255,255,255,.5)';
  ctx.font = '500 24px "Segoe UI","Microsoft YaHei",sans-serif';
  ctx.fillText('近 7 天', 128, 650);
  const baseY = 930, chartH = 210, barW = 62, gap = (932 - 96 - barW * 7) / 6;
  days.forEach((d, i) => {
    const x = 128 + i * (barW + gap);
    const h = Math.max(d.value > 0 ? 8 : 2, (d.value / maxDay) * chartH);
    const grad = ctx.createLinearGradient(0, baseY - h, 0, baseY);
    grad.addColorStop(0, `hsl(${h1} 90% 76%)`);
    grad.addColorStop(1, `hsla(${h2}, 85%, 60%, .5)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    roundRect(ctx, x, baseY - h, barW, h, 18);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,.55)';
    ctx.font = '400 22px "Segoe UI","Microsoft YaHei",sans-serif';
    const m = Math.round(d.value / 60);
    ctx.fillText(m ? `${m}m` : '', x + 2, baseY - h - 16);
    ctx.fillStyle = 'rgba(255,255,255,.45)';
    ctx.fillText(d.today ? '今天' : `周${d.week}`, x + 2, baseY + 34);
  });

  // Top 3
  ctx.fillStyle = 'rgba(255,255,255,.5)';
  ctx.font = '500 24px "Segoe UI","Microsoft YaHei",sans-serif';
  ctx.fillText('最常播放', 128, 1030);
  top.forEach((r, i) => {
    const y = 1080 + i * 76;
    ctx.fillStyle = `hsla(${h1}, 80%, 74%, ${1 - i * 0.22})`;
    ctx.font = '700 32px "Segoe UI","Microsoft YaHei",sans-serif';
    ctx.fillText(String(i + 1), 128, y + 42);
    ctx.save();
    ctx.beginPath();
    roundRect(ctx, 168, y + 4, 64, 64, 14);
    if (coverImgs[i]) ctx.drawImage(coverImgs[i], 168, y + 4, 64, 64);
    else {
      const cg = ctx.createLinearGradient(168, y, 232, y + 64);
      cg.addColorStop(0, `hsla(${h1}, 70%, 58%, .8)`);
      cg.addColorStop(1, `hsla(${h2}, 70%, 52%, .45)`);
      ctx.fillStyle = cg;
      ctx.fill();
    }
    ctx.clip();
    ctx.restore();
    ctx.fillStyle = '#fff';
    ctx.font = '600 30px "Segoe UI","Microsoft YaHei",sans-serif';
    ctx.fillText(fitCanvasText(ctx, r.title || '未命名', 468), 252, y + 38);
    ctx.fillStyle = 'rgba(255,255,255,.5)';
    ctx.font = '400 22px "Segoe UI","Microsoft YaHei",sans-serif';
    ctx.fillText(fitCanvasText(ctx, `${r.artist || '未知歌手'} · ${r.plays || 0} 次`, 360), 252, y + 68);
  });

  ctx.fillStyle = 'rgba(255,255,255,.38)';
  ctx.font = '400 21px "Segoe UI","Microsoft YaHei",sans-serif';
  ctx.fillText('琉音 · LUCENT', 128, 1376);
  ctx.textAlign = 'right';
  ctx.fillText(new Date().toLocaleDateString('zh-CN'), 932, 1376);
  ctx.textAlign = 'left';

  const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
  if (!blob) throw new Error('无法导出图片');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `liuli-听歌报告-${new Date().toISOString().slice(0, 10)}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast('分享卡片已生成，在下载目录里');
}

function s2safe(s) { return clamp(s, 40, 92); }

function fitCanvasText(ctx, text, maxWidth) {
  let s = String(text || '');
  if (ctx.measureText(s).width <= maxWidth) return s;
  while (s.length > 1 && ctx.measureText(s + '…').width > maxWidth) s = s.slice(0, -1);
  return s + '…';
}

function loadCanvasImage(src) {
  return new Promise(resolve => {
    if (!src) return resolve(null);
    const img = new Image();
    if (/^https?:/i.test(src)) img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/* ---------------- 曲库备份 / 恢复 ---------------- */
function downloadTextFile(filename, text, mime = 'application/json') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

const BACKUP_DEFAULTS = { tracks: true, playlists: true, lyrics: true, stats: true, settings: false };

function backupSettingsSnapshot() {
  // 不导出密码、Cookie、账号令牌；这些仍只留在本机。
  return {
    theme: state.theme,
    appearance: { ...(state.appearance || {}) , bgImage: '' },
    customThemes: (state.customThemes || []).map(t => {
      // 动态主题的视频/脚本单独存在 IndexedDB，备份只带静态预览和元数据，
      // 否则一个备份 JSON 会被几 MB 的 base64 撑到几十 MB。
      const inline = String(t.iframe || '');
      return { id: t.id, name: t.name, desc: t.desc, version: t.version || '', packageName: t.packageName || '', author: t.author || '', vars: t.vars, image: t.image || '', thumb: t.thumb || '', iframe: inline.length <= 600 * 1024 ? inline : '', iframeBytes: Number(t.iframeBytes) || inline.length, scheme: t.scheme || '', createdAt: t.createdAt };
    }),
    themeAssetsOmitted: true,
    lowMemory: !!state.lowMemory,
    themeMotion: state.themeMotion !== false,
    sort: state.sort,
    mode: state.mode,
    browseMode: state.browseMode,
    volume: state.volume,
    rate: state.rate,
    eqGains: state.eqGains,
    eqPreset: state.eqPreset,
    eqEnabled: state.eqEnabled,
    rgEnabled: state.rgEnabled,
    skipSilence: !!state.skipSilence,
    loudNorm: !!state.loudNorm,
    paraEq: (state.paraEq || []).map(f => ({ type: f.type, fc: f.fc, gain: f.gain, q: f.q })),
    crossfade: state.crossfade,
    gapless: state.gapless,
    aggregateOnline: state.aggregateOnline,
    downloads: {
      dir: state.downloads.dir, template: state.downloads.template, concurrency: state.downloads.concurrency,
      quality: state.downloads.quality, mfQuality: state.mfQuality, embedCover: state.downloads.embedCover, embedLyrics: state.downloads.embedLyrics,
      autoWebdav: state.downloads.autoWebdav, webdavDir: state.downloads.webdavDir
    }
  };
}

function backupPayload(opts = {}) {
  const o = { ...BACKUP_DEFAULTS, ...(opts || {}) };
  const payload = {
    app: 'liuli-music',
    version: 2,
    exportedAt: new Date().toISOString(),
    includes: { tracks: !!o.tracks, playlists: !!o.playlists, lyrics: !!o.lyrics, stats: !!o.stats, settings: !!o.settings },
    tracks: o.tracks ? state.tracks.map(t => ({
      id: t.id, name: t.name, path: t.path, size: t.size, lastModified: t.lastModified,
      title: t.title, artist: t.artist, album: t.album, year: t.year,
      duration: t.duration, format: t.format, addedAt: t.addedAt,
      fav: t.fav,
      plays: o.stats ? t.plays : 0,
      lastPlayed: o.stats ? t.lastPlayed : 0,
      lrcOffset: o.lyrics ? t.lrcOffset : 0,
      lrc: o.lyrics ? t.lrc : null,
      transLrc: o.lyrics ? (t.transLrc || null) : null,
      transSource: o.lyrics ? (t.transSource || '') : '',
      romaLrc: o.lyrics ? (t.romaLrc || null) : null,
      romaSource: o.lyrics ? (t.romaSource || '') : '',
      builtin: !!t.builtin,
      rgTrack: t.rgTrack ?? null, rgAlbum: t.rgAlbum ?? null, rgPeak: t.rgPeak ?? null
    })) : [],
    playlists: o.playlists ? state.playlists.map(p => ({
      id: p.id, name: p.name, trackIds: p.trackIds || [], entries: p.entries || null, createdAt: p.createdAt,
      smart: !!p.smart, rules: p.rules || null
    })) : []
  };
  if (o.settings) payload.settings = backupSettingsSnapshot();
  return payload;
}

function exportLibraryBackup(opts = {}) {
  const payload = backupPayload(opts);
  downloadTextFile(`liuli-library-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(payload, null, 2));
  toast(`已导出 ${payload.tracks.length} 首索引与 ${payload.playlists.length} 个歌单；音频文件不包含在内`);
}

async function readBackupData(fileOrData) {
  if (fileOrData && typeof fileOrData === 'object' && fileOrData.app === 'liuli-music') return fileOrData;
  if (typeof fileOrData === 'string') {
    try { return JSON.parse(fileOrData); } catch (e) { return null; }
  }
  try { return JSON.parse(await fileOrData.text()); } catch (e) { return null; }
}

async function applyBackupSettings(settings) {
  if (!settings || typeof settings !== 'object') return;
  if (['dark', 'light', 'auto'].includes(settings.theme)) state.theme = settings.theme;
  if (Array.isArray(settings.customThemes)) {
    state.customThemes = settings.customThemes.filter(t => t && t.id && (t.vars || t.image || t.iframe || t.iframeKey || Number(t.iframeBytes))).slice(-12).map(t => ({
      id: String(t.id), name: String(t.name || '导入主题').slice(0, 32), desc: String(t.desc || '导入主题').slice(0, 60),
      version: String(t.version || '').slice(0, 24), packageName: String(t.packageName || '').slice(0, 80), author: String(t.author || '').slice(0, 40),
      vars: t.vars && typeof t.vars === 'object' ? t.vars : {},
      image: /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(String(t.image || '')) ? String(t.image) : '',
      thumb: /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(String(t.thumb || '')) ? String(t.thumb) : '',
      iframe: String(t.iframe || '').slice(0, THEME_IFRAME_STORE_LIMIT), iframeBytes: Number(t.iframeBytes) || 0, iframeKey: String(t.iframeKey || '').slice(0, 80), scheme: t.scheme === 'light' || t.scheme === 'dark' ? t.scheme : '', createdAt: Number(t.createdAt) || 0
    }));
    await migrateThemeAssets();
    await dbSetSetting('customThemes', state.customThemes).catch(() => {});
    // 备份不带动态视频，恢复后按包名在后台补全；找不到就继续显示的静态预览。
    setTimeout(() => (state.customThemes || []).forEach(t => { if (!t.iframe && Number(t.iframeBytes)) queueLegacyThemeRepair(t).catch(() => {}); }), 900);
  }
  if (settings.appearance && typeof settings.appearance === 'object') {
    const pack = (THEME_PACKS[settings.appearance.pack] || state.customThemes.some(t => t.id === settings.appearance.pack)) ? settings.appearance.pack : state.appearance.pack;
    const rawBg = String(settings.appearance.bgImage || '').trim();
    const bgImage = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(rawBg) ? rawBg : (rawBg ? state.appearance.bgImage : '');
    state.appearance = {
      pack,
      followCover: settings.appearance.followCover !== false,
      bgImage,
      bgOpacity: clamp(Number(settings.appearance.bgOpacity) || .6, .15, .9),
      bgBlur: clamp(Number(settings.appearance.bgBlur) || 46, 6, 120)
    };
    saveSetting('appearance', state.appearance);
  }
  if (typeof settings.lowMemory === 'boolean') { state.lowMemory = settings.lowMemory; applyPerformanceMode(); saveSetting('lowMemory', state.lowMemory); }
  if ([80, 120, 200, 500].includes(Number(settings.cacheLimitMB))) {
    state.cacheLimitMB = Number(settings.cacheLimitMB);
    saveSetting('cacheLimitMB', state.cacheLimitMB);
    if (window.liuliDesktop?.setCacheLimit) window.liuliDesktop.setCacheLimit(state.cacheLimitMB).catch(() => {});
  }
  if (typeof settings.themeMotion === 'boolean') { state.themeMotion = settings.themeMotion; saveSetting('themeMotion', state.themeMotion); }
  if (['recent', 'title', 'artist', 'album', 'duration', 'added'].includes(settings.sort)) {
    state.sort = settings.sort;
    const sortEl = $('sort');
    if (sortEl) sortEl.value = settings.sort;
    saveSetting('sort', state.sort);
  }
  if (['list', 'one', 'shuffle'].includes(settings.mode)) { state.mode = settings.mode; saveSetting('mode', state.mode); }
  if (['album', 'artist', 'folder'].includes(settings.browseMode)) { state.browseMode = settings.browseMode; saveSetting('browseMode', state.browseMode); }
  if (typeof settings.rate === 'number') { state.rate = settings.rate; saveSetting('rate', state.rate); }
  if (Array.isArray(settings.eqGains) && settings.eqGains.length === EQ_BANDS.length) state.eqGains = settings.eqGains.slice();
  if (typeof settings.eqPreset === 'string') state.eqPreset = settings.eqPreset;
  if (typeof settings.eqEnabled === 'boolean') state.eqEnabled = settings.eqEnabled;
  if (typeof settings.rgEnabled === 'boolean') state.rgEnabled = settings.rgEnabled;
  if (typeof settings.crossfade === 'boolean') state.crossfade = settings.crossfade;
  if (typeof settings.gapless === 'boolean') state.gapless = settings.gapless;
  if (typeof settings.aggregateOnline === 'boolean') state.aggregateOnline = settings.aggregateOnline;
  if (typeof settings.volume === 'number') state.volume = clamp(settings.volume, 0, 1);
  if (['auto', 'lossless', 'high', 'medium', 'low'].includes(settings.mfQuality)) { state.mfQuality = settings.mfQuality; saveSetting('mfQuality', state.mfQuality); }
  if (settings.downloads && typeof settings.downloads === 'object') {
    state.downloads = { ...state.downloads, ...settings.downloads, dir: String(settings.downloads.dir || state.downloads.dir || '') };
    saveSetting('downloads', state.downloads);
  }
  applyTheme();
}

function openBackupExportModal() {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card backup-card';
  card.innerHTML = `
    <h3>选择性导出</h3>
    <p>勾选需要带走的内容。密码、Cookie、账号令牌不会写入备份文件。</p>
    <div class="backup-select">
      <label><input type="checkbox" data-exp="tracks" checked><span>曲目索引</span><em>${state.tracks.length} 首 · 名称、标签、路径</em></label>
      <label><input type="checkbox" data-exp="playlists" checked><span>歌单</span><em>${state.playlists.length} 个 · 普通歌单与智能歌单</em></label>
      <label><input type="checkbox" data-exp="lyrics" checked><span>歌词</span><em>${state.tracks.filter(t => t.lrc).length} 首带歌词与偏移</em></label>
      <label><input type="checkbox" data-exp="stats" checked><span>播放统计</span><em>收藏、播放次数与最近播放</em></label>
      <label><input type="checkbox" data-exp="settings"><span>设置与外观</span><em>主题、音质、均衡器、下载偏好（不含密码；动态视频不入备份）</em></label>
    </div>
    <div class="modal-actions"><button class="btn" data-close>取消</button><button class="btn primary" data-do-export>导出</button></div>`;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  card.querySelector('[data-do-export]').onclick = () => {
    const opts = {};
    card.querySelectorAll('[data-exp]').forEach(el => { opts[el.dataset.exp] = el.checked; });
    close();
    exportLibraryBackup(opts);
  };
}

async function importLibraryBackup(fileOrData, opts = {}) {
  const data = await readBackupData(fileOrData);
  if (!data || data.app !== 'liuli-music' || !Array.isArray(data.tracks)) {
    toast('这不是琉音的曲库备份', true);
    return;
  }
  if (opts.preview !== false) return openBackupImportPreview(data, opts);
  return applyLibraryBackup(data, opts);
}

function openBackupImportPreview(data, baseOpts = {}) {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card backup-card';
  const lyricCount = data.tracks.filter(t => t.lrc).length;
  const playlistCount = (data.playlists || []).length;
  const hasSettings = !!data.settings;
  card.innerHTML = `
    <h3>恢复前确认</h3>
    <p>备份包含 ${data.tracks.length} 首曲目、${playlistCount} 个歌单${lyricCount ? `、${lyricCount} 首歌词` : ''}${hasSettings ? '，以及设置与外观' : ''}。选择要恢复的部分，已经在库里的曲目不会重复添加。</p>
    <div class="backup-select">
      <label><input type="checkbox" data-imp="tracks" checked><span>曲目索引</span><em>${data.tracks.length} 首</em></label>
      <label><input type="checkbox" data-imp="playlists" checked><span>歌单</span><em>${playlistCount} 个</em></label>
      <label><input type="checkbox" data-imp="lyrics" ${data.includes?.lyrics === false ? '' : 'checked'}><span>歌词与偏移</span><em>${lyricCount} 首</em></label>
      <label><input type="checkbox" data-imp="stats" ${data.includes?.stats === false ? '' : 'checked'}><span>收藏与播放统计</span><em>已有的曲目会更新</em></label>
      ${hasSettings ? `<label><input type="checkbox" data-imp="settings" ${data.includes?.settings ? 'checked' : ''}><span>设置与外观</span><em>不含密码 / 账号</em></label>` : ''}
    </div>
    <div class="backup-playlist-mode">
      <span>同名歌单</span>
      <label><input type="radio" name="plMode" value="append" checked><em>追加曲目</em></label>
      <label><input type="radio" name="plMode" value="replace"><em>整体替换</em></label>
    </div>
    <div class="modal-actions"><button class="btn" data-close>取消</button><button class="btn primary" data-do-import>开始恢复</button></div>`;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  card.querySelector('[data-do-import]').onclick = async () => {
    const opts = { ...baseOpts };
    card.querySelectorAll('[data-imp]').forEach(el => { opts[el.dataset.imp] = el.checked; });
    opts.playlistMode = card.querySelector('input[name="plMode"]:checked')?.value || 'append';
    close();
    await applyLibraryBackup(data, opts);
  };
}

async function applyLibraryBackup(data, opts = {}) {
  const o = { ...BACKUP_DEFAULTS, ...(opts || {}) };
  const existing = new Map();
  for (const t of state.tracks) {
    if (t.name && (t.size || t.path || t.file)) existing.set(`${t.name}|${Number(t.size) || 0}`, t);
    if (t.path) existing.set(`path:${normM3UKey(t.path)}`, t);
  }
  const idMap = new Map();
  const added = [];
  for (const old of data.tracks) {
    let hit = existing.get(`${old.name}|${old.size}`) || (old.path ? existing.get(`path:${normM3UKey(old.path)}`) : null);
    if (!hit && old.builtin) hit = state.tracks.find(t => t.builtin && t.name === old.name);
    if (hit) {
      idMap.set(old.id, hit.id);
      let changed = false;
      if (o.tracks) {
        hit.title = old.title || hit.title;
        hit.artist = old.artist || hit.artist;
        hit.album = old.album || '';
        hit.year = old.year || '';
        hit.duration = Number(old.duration) || hit.duration || 0;
        hit.format = old.format || hit.format;
        hit.rgTrack = old.rgTrack ?? hit.rgTrack;
        hit.rgAlbum = old.rgAlbum ?? hit.rgAlbum;
        hit.rgPeak = old.rgPeak ?? hit.rgPeak;
        changed = true;
      }
      if (o.lyrics) {
        hit.lrc = old.lrc || null;
        hit.lrcOffset = Number(old.lrcOffset) || 0;
        hit.transLrc = old.transLrc || null;
        hit.transSource = old.transSource || '';
        hit.romaLrc = old.romaLrc || null;
        hit.romaSource = old.romaSource || '';
        changed = true;
      }
      if (o.stats) {
        hit.fav = !!old.fav;
        hit.plays = Number(old.plays) || 0;
        hit.lastPlayed = Number(old.lastPlayed) || 0;
        changed = true;
      }
      if (changed) await dbPut('tracks', hit);
      continue;
    }
    if (!o.tracks) continue;
    const t = {
      id: uid(), name: old.name || old.title || '未命名音频', path: old.path || '',
      size: Number(old.size) || 0, lastModified: Number(old.lastModified) || 0,
      title: old.title || old.name || '未命名音频', artist: old.artist || '未知歌手',
      album: old.album || '', year: old.year || '', duration: Number(old.duration) || 0,
      format: old.format || (extOf(old.name || '').toUpperCase()), addedAt: Number(old.addedAt) || Date.now(),
      fav: o.stats ? !!old.fav : false, plays: o.stats ? Number(old.plays) || 0 : 0, lastPlayed: o.stats ? Number(old.lastPlayed) || 0 : 0,
      lrcOffset: o.lyrics ? Number(old.lrcOffset) || 0 : 0, lrc: o.lyrics ? old.lrc || null : null,
      transLrc: o.lyrics ? (old.transLrc || null) : null, transSource: o.lyrics ? (old.transSource || '') : '',
      romaLrc: o.lyrics ? (old.romaLrc || null) : null, romaSource: o.lyrics ? (old.romaSource || '') : '',
      rgTrack: old.rgTrack ?? null, rgAlbum: old.rgAlbum ?? null, rgPeak: old.rgPeak ?? null,
      colors: hashPalette(old.title || old.name || ''),
      cover: null, file: null, builtin: false, needsFile: true
    };
    idMap.set(old.id, t.id);
    added.push(t);
  }
  if (added.length) await dbBulkPut('tracks', added);
  state.tracks = state.tracks.concat(added);

  if (o.playlists) for (const oldPl of data.playlists || []) {
    if (oldPl.smart) {
      const rules = oldPl.rules || {};
      const name = (oldPl.name || '恢复的智能歌单').slice(0, 40);
      const existingSmart = state.playlists.find(p => p.smart && p.name === name);
      const pl = {
        id: existingSmart?.id || uid(),
        name,
        smart: true,
        rules: { ...rules, excludeIds: (rules.excludeIds || []).map(id => idMap.get(id)).filter(Boolean) },
        trackIds: [], entries: null, createdAt: oldPl.createdAt || Date.now()
      };
      if (existingSmart) Object.assign(existingSmart, pl);
      else state.playlists.push(pl);
      await dbPut('playlists', pl);
      continue;
    }
    const ids = (oldPl.trackIds || []).map(id => idMap.get(id)).filter(Boolean);
    const entries = Array.isArray(oldPl.entries)
      ? oldPl.entries.map(e => ({ ...e, id: e.id ? (idMap.get(e.id) || null) : null }))
      : null;
    let pl = state.playlists.find(p => p.name === oldPl.name);
    if (pl) {
      if (o.playlistMode === 'replace') {
        pl.trackIds = ids;
        pl.entries = entries;
        pl.createdAt = oldPl.createdAt || pl.createdAt;
      } else {
        for (const id of ids) if (!pl.trackIds.includes(id)) pl.trackIds.push(id);
        if (!pl.entries && entries) pl.entries = entries;
      }
    } else {
      pl = { id: uid(), name: (oldPl.name || '恢复的歌单').slice(0, 40), trackIds: ids, entries, createdAt: oldPl.createdAt || Date.now() };
      state.playlists.push(pl);
    }
    await persistPlaylist(pl);
  }
  if (o.settings && data.settings) await applyBackupSettings(data.settings);
  if (!state.currentId && state.tracks[0]) applyPalette(BRAND_PALETTE);
  renderAll();
  toast(`已恢复 ${o.tracks ? added.length + ' 首索引' : '设置'}${o.playlists ? `与 ${(data.playlists || []).length} 个歌单` : ''}${added.length ? '；导入同名音频后会自动补全文件' : ''}`);
}

function basicAuthHeader(user, pass) {
  if (!user && !pass) return {};
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let bin = '';
  bytes.forEach(b => { bin += String.fromCharCode(b); });
  return { Authorization: `Basic ${btoa(bin)}` };
}

function webdavFileURL(cfg) {
  const base = String(cfg.url || '').trim().replace(/\/+$/, '');
  const name = String(cfg.file || 'liuli-backup.json').trim().replace(/^\/+/, '');
  return `${base}/${name.split('/').map(encodeURIComponent).join('/')}`;
}

async function webdavRequest(method, url, headers = {}, body = undefined) {
  if (window.liuliDesktop?.webdavRequest) {
    return window.liuliDesktop.webdavRequest({ method, url, headers, body });
  }
  try {
    const res = await fetch(url, { method, headers, body, redirect: 'follow', signal: AbortSignal.timeout(45000) });
    return { ok: true, status: res.status, statusText: res.statusText, text: await res.text(), headers: {} };
  } catch (e) {
    return { ok: false, error: '浏览器直连 WebDAV 可能被跨域拦截，桌面版更稳：' + (e.message || '请求失败') };
  }
}

function readWebdavFields() {
  const card = $('modalCard');
  const pick = id => card.querySelector(id)?.value.trim() ?? '';
  state.webdav = {
    url: pick('#wdUrl'),
    user: pick('#wdUser'),
    pass: card.querySelector('#wdPass')?.value ?? '',
    file: pick('#wdFile') || 'liuli-backup.json'
  };
  saveSetting('webdav', state.webdav);
  return state.webdav;
}

function setWebdavStatus(text, bad = false) {
  const el = $('wdStatus');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('bad', !!bad);
}

async function webdavUpload() {
  const cfg = readWebdavFields();
  if (!/^https?:\/\//i.test(cfg.url)) { setWebdavStatus('先填 http(s) 服务器地址', true); return; }
  const url = webdavFileURL(cfg);
  const body = JSON.stringify(backupPayload());
  setWebdavStatus('正在上传…');
  const r = await webdavRequest('PUT', url, { 'Content-Type': 'application/json; charset=utf-8', ...basicAuthHeader(cfg.user, cfg.pass) }, body);
  if (r.ok && r.status < 400) {
    setWebdavStatus(`已上传 · ${(body.length / 1024).toFixed(1)} KB · HTTP ${r.status}`);
    toast('曲库索引已上传到 WebDAV');
  } else {
    setWebdavStatus(r.ok ? `上传失败 · HTTP ${r.status}` : `上传失败 · ${r.error || '未知错误'}`, true);
    toast('WebDAV 上传失败', true);
  }
}

async function webdavDownload() {
  const cfg = readWebdavFields();
  if (!/^https?:\/\//i.test(cfg.url)) { setWebdavStatus('先填 http(s) 服务器地址', true); return; }
  const url = webdavFileURL(cfg);
  setWebdavStatus('正在读取远端备份…');
  const r = await webdavRequest('GET', url, basicAuthHeader(cfg.user, cfg.pass));
  if (!r.ok) { setWebdavStatus(`读取失败 · ${r.error || '未知错误'}`, true); toast('WebDAV 读取失败', true); return; }
  if (r.status === 404) { setWebdavStatus('远端还没有备份文件', true); toast('远端还没有备份文件', true); return; }
  if (r.status >= 400) { setWebdavStatus(`读取失败 · HTTP ${r.status}`, true); toast('WebDAV 读取失败', true); return; }
  let data;
  try { data = JSON.parse(r.text || '{}'); } catch (e) { setWebdavStatus('远端文件不是有效 JSON', true); toast('远端文件不是有效 JSON', true); return; }
  $('modal').hidden = true;
  $('modal').onclick = null;
  $('modalCard').className = 'modal-card';
  const file = new File([JSON.stringify(data)], 'webdav-backup.json', { type: 'application/json' });
  await importLibraryBackup(file);
}

/* ---------------- 手机 / 局域网入口 ---------------- */
/* ---------------- 下载队列 ---------------- */
function readDownloadFields() {
  const card = $('modalCard');
  const pick = id => card.querySelector(id)?.value ?? '';
  state.downloads = {
    ...state.downloads,
    dir: pick('#dlDir').trim(),
    template: pick('#dlTemplate').trim() || '{artist} - {title}',
    concurrency: clamp(Number(pick('#dlConcurrency')) || 2, 1, 3),
    quality: ['lossless', 'high', 'medium', 'low'].includes(pick('#dlQuality')) ? pick('#dlQuality') : (state.downloads.quality || 'lossless'),
    embedCover: !!card.querySelector('#dlEmbedCover')?.checked,
    embedLyrics: !!card.querySelector('#dlEmbedLyrics')?.checked,
    autoWebdav: !!downloadWebdavBase() && !!card.querySelector('#dlAutoWebdav')?.checked,
    webdavDir: pick('#dlWebdavDir').trim() || 'liuli-music'
  };
  saveSetting('downloads', state.downloads);
  return state.downloads;
}

function saveDownloadFields() {
  const cfg = readDownloadFields();
  toast(`下载设置已保存 · ${cfg.concurrency} 路并发`);
}

async function chooseDownloadFolder() {
  if (!window.liuliDesktop?.chooseDownloadDir) {
    toast('网页版由浏览器决定保存位置；桌面版可以选择目录', true);
    return;
  }
  const r = await window.liuliDesktop.chooseDownloadDir();
  if (!r?.ok) return;
  state.downloads.dir = r.dir;
  saveSetting('downloads', state.downloads);
  const input = $('dlDir');
  if (input) input.value = r.dir;
  toast('下载目录已更新');
}

async function openDownloadFolder() {
  const dir = state.downloads.dir || (await window.liuliDesktop?.defaultDownloadDir?.())?.dir;
  if (!dir) { toast('还没有下载目录', true); return; }
  if (!window.liuliDesktop?.openDownloadDir) { toast('网页版请在浏览器下载列表里打开', true); return; }
  const r = await window.liuliDesktop.openDownloadDir(dir);
  if (!r?.ok) toast(r?.error || '打开目录失败', true);
}

async function testDownloadWebdav() {
  readDownloadFields();
  const base = downloadWebdavBase();
  if (!base) { toast('先填 WebDAV 地址', true); return; }
  const r = await webdavRequest('PROPFIND', base, {
    Depth: '0',
    ...basicAuthHeader(state.webdav.user, state.webdav.pass)
  });
  if (r.ok && [200, 207, 301, 302, 404].includes(Number(r.status))) {
    toast(`WebDAV 可访问 · HTTP ${r.status}`);
  } else {
    toast(`WebDAV 连接失败 · ${r.ok ? 'HTTP ' + r.status : (r.error || '未知错误')}`, true);
  }
}

function renderDownloadQueuePanel() {
  const list = $('dlList');
  if (!list) return;
  const tasks = state.downloadQueue;
  if (!tasks.length) {
    list.innerHTML = '<div class="dl-empty">队列是空的。去「在线音源」点下载，或把搜索结果一次批量加入。</div>';
    return;
  }
  const order = { downloading: 0, queued: 1, paused: 2, error: 3, done: 4, canceled: 5 };
  list.innerHTML = [...tasks].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9)).map(task => {
    const badge = task.status === 'done' ? '✓ 完成' : task.status === 'error' ? '失败' : task.status === 'paused' ? '已暂停' : task.status === 'queued' ? '排队中' : `${task.progress || 0}%`;
    const p = task.status === 'done' ? 100 : task.progress || 0;
    return `<div class="dl-row" data-dl-id="${esc(task.id)}">
      <div class="dl-row-main">
        <strong>${esc(task.title)}</strong>
        <em>${esc(task.artist || task.sourceName || '未知歌手')} · ${esc(task.fileName || downloadNameFor(task))}${task.qualityLabel ? ` · ${esc(task.qualityLabel)}` : ''}</em>
        <div class="dl-bar"><i style="width:${p}%"></i></div>
        ${task.qualityNote ? `<span class="dl-note">${esc(task.qualityNote)}</span>` : ''}
        ${task.error ? `<span class="dl-err">${esc(task.error)}</span>` : ''}
        ${task.warning ? `<span class="dl-warn">${esc(task.warning)}</span>` : ''}
        ${task.webdavStatus ? `<span class="dl-note">${esc(task.webdavStatus)}</span>` : ''}
      </div>
      <div class="dl-row-side">
        <b class="${task.status}">${badge}</b>
        ${task.status === 'error' ? `<button class="mini-link" data-dl-act="retry">重试</button>` : ''}
        ${task.status === 'downloading' || task.status === 'queued' ? `<button class="mini-link" data-dl-act="pause">暂停</button>` : ''}
        ${task.status === 'done' && task.filePath ? `<button class="mini-link" data-dl-act="open">打开目录</button>` : ''}
        <button class="mini-link danger" data-dl-act="remove">移除</button>
      </div>
    </div>`;
  }).join('');
}

function openDownloadsModal() {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card dl-card';
  const cfg = state.downloads;
  const webdavReady = !!downloadWebdavBase();
  card.innerHTML = `
    <h3>下载队列 <span class="ai-pill" id="dlActive">${state.downloadRunning || 0} 路运行</span></h3>
    <p>批量下载在线音源，文件按模板命名；桌面版可把封面与歌词写进 MP3 / FLAC，并可自动同步到 WebDAV。</p>
    <div class="dl-fields">
      <label class="wide">下载目录 <input type="text" id="dlDir" placeholder="留空使用系统音乐目录 / 琉音" value="${esc(cfg.dir)}"></label>
      <button class="mini-link dl-choose" data-dl-choose>选择目录</button>
      <label class="wide">文件命名模板 <input type="text" id="dlTemplate" placeholder="{artist} - {title}" value="${esc(cfg.template)}"></label>
      <label>并发下载
        <select id="dlConcurrency">
          ${[1, 2, 3].map(n => `<option value="${n}" ${Number(cfg.concurrency) === n ? 'selected' : ''}>${n} 路</option>`).join('')}
        </select>
      </label>
      <label>下载音质
        <select id="dlQuality">
          ${[['lossless', '无损优先'], ['high', '高音质 320K'], ['medium', '标准 128K'], ['low', '省空间']].map(([v, label]) => `<option value="${v}" ${cfg.quality === v ? 'selected' : ''}>${label}</option>`).join('')}
        </select>
      </label>
      <label class="wide">WebDAV 音乐目录 <input type="text" id="dlWebdavDir" placeholder="liuli-music" value="${esc(cfg.webdavDir)}"></label>
    </div>
    <div class="dl-checks">
      <label><input type="checkbox" id="dlEmbedCover" ${cfg.embedCover ? 'checked' : ''}> 内嵌封面</label>
      <label><input type="checkbox" id="dlEmbedLyrics" ${cfg.embedLyrics ? 'checked' : ''}> 内嵌歌词</label>
      <label><input type="checkbox" id="dlAutoWebdav" ${cfg.autoWebdav && webdavReady ? 'checked' : ''} ${webdavReady ? '' : 'disabled'}> 完成后同步 WebDAV</label>
    </div>
    <div class="dl-toolbar">
      <button class="mini-link" data-dl-save>保存设置</button>
      <button class="mini-link" data-dl-resume>继续</button>
      <button class="mini-link" data-dl-pause>暂停</button>
      <button class="mini-link" data-dl-open>打开目录</button>
      <button class="mini-link" data-dl-webdav>测试 WebDAV</button>
      <button class="mini-link danger" data-dl-clear>清除已完成</button>
    </div>
    <div class="dl-list" id="dlList"></div>
    <div class="dl-hint">命名变量：{title} {artist} {album} {year} {source} {index} {ext}。WebDAV 使用「备份 / 恢复」里的服务器与账号。${webdavReady ? '' : ' 当前未配置 WebDAV，自动同步已禁用。'}</div>
    <div class="modal-actions">
      <button class="btn" data-close>关闭</button>
      <button class="btn primary" data-dl-batch>把当前搜索结果加入队列</button>
    </div>`;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  card.querySelector('[data-dl-choose]').onclick = chooseDownloadFolder;
  card.querySelector('[data-dl-save]').onclick = saveDownloadFields;
  card.querySelector('[data-dl-resume]').onclick = resumeDownloads;
  card.querySelector('[data-dl-pause]').onclick = pauseDownloads;
  card.querySelector('[data-dl-open]').onclick = openDownloadFolder;
  card.querySelector('[data-dl-webdav]').onclick = testDownloadWebdav;
  card.querySelector('[data-dl-clear]').onclick = clearFinishedDownloads;
  card.querySelector('[data-dl-batch]').onclick = () => queueDownloads(state.onlineList, { open: false });
  card.querySelectorAll('input,select').forEach(el => el.addEventListener('change', () => readDownloadFields()));
  card.querySelector('#dlList').addEventListener('click', e => {
    const btn = e.target.closest('[data-dl-act]');
    if (!btn) return;
    const row = btn.closest('.dl-row');
    const task = state.downloadQueue.find(x => x.id === row?.dataset.dlId);
    if (!task) return;
    if (btn.dataset.dlAct === 'retry') retryDownload(task);
    if (btn.dataset.dlAct === 'pause') { task.status = 'paused'; task._ac?.abort(); downloadQueueSave(); renderDownloadBadge(); renderDownloadQueuePanel(); }
    if (btn.dataset.dlAct === 'remove') removeDownloadTask(task);
    if (btn.dataset.dlAct === 'open') openDownloadFolder();
  });
  card.querySelector('#dlActive').textContent = `${state.downloadRunning || 0} 路运行`;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  renderDownloadQueuePanel();
}


async function openConnectionsModal() {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card conn-card';
  const lf = state.connections.lastfm;
  const lb = state.connections.listenbrainz;
  const dc = state.connections.discord;
  const lfState = () => {
    if (lastfmReady()) return `已连接 · ${lf.username || 'Last.fm'}`;
    if (lf.apiKey && lf.sharedSecret) return lf.token ? '已生成授权 token，等待你在 Last.fm 确认' : '密钥已填写，尚未授权';
    return '未配置';
  };
  const lbState = () => listenbrainzReady() ? `已连接 · ${lb.username || 'ListenBrainz'}` : '未配置';
  const dcState = () => !window.liuliDesktop ? '仅桌面版支持' : (presenceConnected ? `已连接 · ${dc.clientId ? 'Discord' : ''}` : (!dc.clientId ? '未配置 Client ID' : '等待 Discord 客户端'));
  const queued = readScrobbleQueue();
  const queuedLf = queued.filter(x => x.service === 'lastfm').length;
  const queuedLb = queued.filter(x => x.service === 'listenbrainz').length;
  const queueText = queued.length
    ? `离线队列：Last.fm ${queuedLf} 条 · ListenBrainz ${queuedLb} 条，联网后会自动补传。`
    : '离线队列为空：网络恢复后，未送达的听歌记录会自动补传。';
  card.innerHTML = `
    <h3>连接与记录 <span class="ai-pill">Last.fm · ListenBrainz · Discord</span></h3>
    <p>把正在播放和听歌记录同步到外部服务。密钥只保存在本机设置里，不会上传到琉音的服务器；所有请求由桌面主进程发出，避开浏览器跨域限制。</p>
    <div class="conn-head"><span class="conn-hint" id="scrobbleQueueText">${esc(queueText)}</span><button class="mini-link" data-flush-scrobbles ${queued.length ? '' : 'disabled'}>立即补传</button></div>

    <section class="conn-sec">
      <div class="conn-head"><strong>Last.fm</strong><span class="conn-state" id="lfStatus">${esc(lfState())}</span></div>
      <label class="conn-switch"><input type="checkbox" id="lfEnabled" ${lf.enabled ? 'checked' : ''}> 记录正在播放，并按 Last.fm 规则 Scrobble</label>
      <div class="conn-fields">
        <label class="conn-field"><span>API Key</span><input id="lfKey" value="${esc(lf.apiKey)}" placeholder="Last.fm API account 的 API Key" autocomplete="off" spellcheck="false"></label>
        <label class="conn-field"><span>Shared Secret</span><input id="lfSecret" value="${esc(lf.sharedSecret)}" placeholder="同一 API account 的 Shared Secret" autocomplete="off" spellcheck="false"></label>
      </div>
      <div class="conn-actions">
        <button class="mini-link" data-lf-save>保存密钥</button>
        <button class="mini-link" data-lf-auth>生成授权链接</button>
        <button class="mini-link" data-lf-finish>完成连接</button>
        <button class="mini-link danger" data-lf-forget>断开</button>
        <a class="mini-link" href="https://www.last.fm/api/account/create" target="_blank" rel="noopener noreferrer">申请 API 账号</a>
      </div>
      <p class="conn-hint">授权流程：保存 API Key / Secret → 生成授权链接 → 在 Last.fm 网页点 Allow → 回来点“完成连接”。不需要把 Last.fm 密码交给应用。</p>
    </section>

    <section class="conn-sec">
      <div class="conn-head"><strong>ListenBrainz</strong><span class="conn-state" id="lbStatus">${esc(lbState())}</span></div>
      <label class="conn-switch"><input type="checkbox" id="lbEnabled" ${lb.enabled ? 'checked' : ''}> 同步正在播放与单曲记录</label>
      <div class="conn-fields">
        <label class="conn-field"><span>User Token</span><input id="lbToken" type="password" value="${esc(lb.token)}" placeholder="ListenBrainz 设置页的用户 token" autocomplete="off" spellcheck="false"></label>
      </div>
      <div class="conn-actions">
        <button class="mini-link" data-lb-save>保存 token</button>
        <button class="mini-link" data-lb-validate>验证并连接</button>
        <button class="mini-link danger" data-lb-forget>断开</button>
        <a class="mini-link" href="https://listenbrainz.org/settings/" target="_blank" rel="noopener noreferrer">打开设置页</a>
      </div>
      <p class="conn-hint">ListenBrainz 不需要注册应用，token 即可写入；适合不想申请 API Key 的情况。</p>
    </section>

    <section class="conn-sec">
      <div class="conn-head"><strong>Discord Presence</strong><span class="conn-state" id="presenceStatus">${esc(dcState())}</span></div>
      <label class="conn-switch"><input type="checkbox" id="dcEnabled" ${dc.enabled ? 'checked' : ''}> 在 Discord 个人资料显示当前歌曲</label>
      <div class="conn-fields">
        <label class="conn-field"><span>Application Client ID</span><input id="dcClientId" value="${esc(dc.clientId)}" placeholder="Discord Developer Portal 的 Application ID" autocomplete="off" spellcheck="false"></label>
      </div>
      <div class="conn-actions">
        <button class="mini-link" data-dc-save>保存并连接</button>
        <button class="mini-link" data-dc-clear>清除状态</button>
        <a class="mini-link" href="https://discord.com/developers/applications" target="_blank" rel="noopener noreferrer">创建 Discord 应用</a>
      </div>
      <p class="conn-hint">需要 Discord 桌面客户端正在运行。没有 Client ID 时不会启动任何 Discord IPC 连接。只显示歌名、歌手和播放进度，不公开你的曲库。</p>
    </section>

    <div class="modal-actions">
      <button class="btn" data-close>关闭</button>
      <button class="btn primary" data-conn-save>保存全部</button>
    </div>`;
  const refresh = () => {
    const a = card.querySelector('#lfStatus');
    const b = card.querySelector('#lbStatus');
    const c = card.querySelector('#presenceStatus');
    if (a) a.textContent = lfState();
    if (b) b.textContent = lbState();
    if (c) c.textContent = dcState();
    updateConnectionBadge();
  };
  const readLf = () => {
    lf.apiKey = card.querySelector('#lfKey').value.trim();
    lf.sharedSecret = card.querySelector('#lfSecret').value.trim();
    lf.enabled = card.querySelector('#lfEnabled').checked;
    saveConnections();
  };
  const readLb = () => {
    lb.token = card.querySelector('#lbToken').value.trim();
    lb.enabled = card.querySelector('#lbEnabled').checked;
    saveConnections();
  };
  const readDc = () => {
    dc.clientId = card.querySelector('#dcClientId').value.trim();
    dc.enabled = card.querySelector('#dcEnabled').checked;
    saveConnections();
  };
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  card.querySelector('[data-conn-save]').onclick = () => {
    readLf(); readLb(); readDc();
    applyPresenceConfig();
    refresh();
    toast('连接设置已保存');
  };
  card.querySelector('[data-lf-save]').onclick = () => { readLf(); refresh(); toast('Last.fm 密钥已保存'); };
  card.querySelector('[data-lf-auth]').onclick = async () => {
    try {
      readLf();
      await lastfmBeginAuth();
      await applyPresenceConfig();
      refresh();
      toast('已打开 Last.fm 授权页；确认后回来点“完成连接”', false, 4200);
    } catch (e) { toast(`Last.fm：${e.message}`, true, 5000); }
  };
  card.querySelector('[data-lf-finish]').onclick = async () => {
    try {
      readLf();
      const name = await lastfmFinishAuth();
      refresh();
      toast(`Last.fm 已连接：${name}`);
    } catch (e) { toast(`Last.fm：${e.message}`, true, 5000); }
  };
  card.querySelector('[data-lf-forget]').onclick = () => {
    lf.sessionKey = ''; lf.username = ''; lf.token = '';
    saveConnections(); refresh(); toast('已断开 Last.fm');
  };
  card.querySelector('[data-lb-save]').onclick = () => { readLb(); refresh(); toast('ListenBrainz token 已保存'); };
  card.querySelector('[data-lb-validate]').onclick = async () => {
    try {
      readLb();
      const name = await listenbrainzValidate();
      refresh();
      toast(`ListenBrainz 已连接：${name || 'token 有效'}`);
    } catch (e) { toast(`ListenBrainz：${e.message}`, true, 5000); }
  };
  card.querySelector('[data-lb-forget]').onclick = () => {
    lb.token = ''; lb.username = ''; saveConnections(); refresh(); toast('已断开 ListenBrainz');
  };
  const flushBtn = card.querySelector('[data-flush-scrobbles]');
  if (flushBtn) flushBtn.onclick = async () => {
    readLf(); readLb();
    const before = readScrobbleQueue().length;
    if (!before) { toast('没有待补传的记录'); return; }
    toast('正在补传离线记录…');
    await flushScrobbleQueue().catch(() => {});
    const after = readScrobbleQueue().length;
    const t = $('scrobbleQueueText');
    if (t) t.textContent = after ? `离线队列：还剩 ${after} 条（上次 ${before} 条）` : '离线队列已清空，全部补传成功。';
    toast(after ? `已补传 ${before - after} 条，还剩 ${after} 条` : `已补传 ${before} 条，队列已清空`, !!after, 3800);
  };
  card.querySelector('[data-dc-save]').onclick = async () => {
    readDc();
    await applyPresenceConfig();
    const st = await window.liuliDesktop?.presenceStatus?.();
    if (st?.connected) toast('Discord Presence 已连接');
    else if (st?.error) toast(`Discord：${st.error}`, true, 5000);
    else toast(dc.clientId ? '已开始连接 Discord；请确认桌面客户端在线' : '已保存；填写 Client ID 后才会显示');
    refresh();
  };
  card.querySelector('[data-dc-clear]').onclick = async () => {
    await window.liuliDesktop?.presenceActivity?.(null);
    toast('已清除 Discord 状态');
  };
  card.querySelector('#lfEnabled').onchange = () => { readLf(); refresh(); };
  card.querySelector('#lbEnabled').onchange = () => { readLb(); refresh(); };
  card.querySelector('#dcEnabled').onchange = () => { readDc(); refresh(); applyPresenceConfig(); };
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
}


async function openLanModal() {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card lan-card';
  let urls = [];
  let port = 0;
  if (window.liuliDesktop?.lanInfo) {
    const r = await window.liuliDesktop.lanInfo();
    urls = (r?.urls || []);
    port = r?.port || 0;
  }
  if (!urls.length && location.protocol.startsWith('http')) {
    urls = [{ name: '当前页面', url: location.origin + '/' }];
  }
  const rows = urls.length ? urls.map(u => `
    <div class="lan-row">
      <div class="lan-main"><strong>${esc(u.url)}</strong><em>${esc(u.name || '本机')}${u.address ? ` · ${esc(u.address)}` : ''}</em></div>
      <button class="mini-link" data-lan-copy="${esc(u.url)}">复制</button>
    </div>`).join('') : '<div class="pl-empty">没有检测到可用的局域网地址。<br>请确认电脑已连 Wi-Fi 或网线。</div>';
  card.innerHTML = `
    <h3>手机 / 局域网</h3>
    <p>电脑和手机连同一个 Wi-Fi，用手机浏览器打开下面的地址，就能用同一套界面。桌面端保持运行，端口 ${port || '当前'} 要在防火墙放行。</p>
    <div class="plugin-list lan-list">${rows}</div>
    <p class="lan-note">手机打开的是同一份 Web 代码，但曲库按浏览器分开保存：手机端需要自己导入音频、装音源插件，或用「备份 / 恢复」迁移索引。音频文件不会自动从电脑传到手机。</p>
    <div class="modal-actions">
      <button class="btn" data-close>关闭</button>
    </div>`;
  card.querySelectorAll('[data-lan-copy]').forEach(btn => {
    btn.onclick = async () => {
      try { await navigator.clipboard.writeText(btn.dataset.lanCopy); toast('地址已复制'); }
      catch (e) { toast('复制失败，请手动选择地址', true); }
    };
  });
  card.querySelector('[data-close]').onclick = () => { $('modal').hidden = true; card.className = 'modal-card'; };
  $('modal').onclick = e => { if (e.target === $('modal')) { $('modal').hidden = true; card.className = 'modal-card'; } };
}

function openBackupModal() {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card backup-card';
  card.innerHTML = `
    <h3>曲库备份 / 恢复</h3>
    <p>导出曲库索引、标签、歌单与播放统计为 JSON。音频文件体积大，不包含在内；恢复后重新导入同名音频，会自动把文件补到原有条目上。</p>
    <div class="backup-box">
      <strong>${state.tracks.length} 首曲目 · ${state.playlists.length} 个歌单</strong>
      <span>${state.tracks.filter(t => t.needsFile || !t.file).length} 首暂时没有文件引用</span>
    </div>
    <div class="webdav-box">
      <div class="webdav-title"><strong>WebDAV 云备份</strong><em>把同一份索引传到自己的网盘</em></div>
      <div class="webdav-fields">
        <label class="wide">服务器地址<input type="url" id="wdUrl" placeholder="https://dav.example.com/remote.php/dav/files/me" value="${esc(state.webdav.url)}"></label>
        <label>远端文件名<input type="text" id="wdFile" placeholder="liuli-backup.json" value="${esc(state.webdav.file)}"></label>
        <label>用户名<input type="text" id="wdUser" placeholder="可选" value="${esc(state.webdav.user)}"></label>
        <label>密码<input type="password" id="wdPass" placeholder="可选" value="${esc(state.webdav.pass)}"></label>
      </div>
      <div class="webdav-actions">
        <span id="wdStatus">桌面版可直接连 WebDAV；网页版可能受跨域限制</span>
        <button class="mini-link" data-wd-upload>上传</button>
        <button class="mini-link" data-wd-download>恢复</button>
      </div>
    </div>
    <div class="modal-actions backup-actions">
      <button class="btn" data-close>关闭</button>
      <button class="btn" data-backup-import>恢复索引</button>
      <button class="btn primary" data-backup-export>导出备份</button>
    </div>
    <input type="file" id="backupFileInput" accept=".json,application/json" hidden>`;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-backup-export]').onclick = openBackupExportModal;
  card.querySelector('[data-backup-import]').onclick = () => card.querySelector('#backupFileInput').click();
  card.querySelector('[data-wd-upload]').onclick = webdavUpload;
  card.querySelector('[data-wd-download]').onclick = webdavDownload;
  card.querySelector('#backupFileInput').onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    close();
    await importLibraryBackup(f);
  };
  card.querySelector('[data-close]').onclick = close;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
}

let ctxTarget = null;
let relinkPlaylistTarget = null;
let dragQueueFrom = -1;

function hideCtxMenu() {
  const m = $('ctxMenu');
  if (m) m.hidden = true;
}

function showCtxMenu(t, x, y) {
  const m = $('ctxMenu');
  const delLabel = state.view.type === 'queue' ? '从队列移除'
    : state.view.type === 'smart' ? '从智能歌单排除'
    : state.view.type === 'playlist' ? '从歌单移除' : '从音乐库移除';
  m.innerHTML = `
    <button data-ctx="edit">${icon('edit')}编辑标签</button>
    <button data-ctx="lyrics">${icon('lyrics')}在线匹配歌词</button>
    <button data-ctx="cover">${icon('disc')}补封面 / 专辑</button>
    <button data-ctx="fav">${icon('heart')}${t.fav ? '取消喜欢' : '喜欢'}</button>
    <button data-ctx="next">${icon('queue')}下一首播放</button>
    <button data-ctx="add">${icon('plus')}加入歌单</button>
    ${window.liuliDesktop?.isDesktop && t.absPath ? `<button data-ctx="reveal">${icon('disc')}在文件夹中显示</button>
    <button data-ctx="copy">${icon('import')}另存一份到…</button>` : ''}
    ${state.view.type === 'queue' ? `
    <button data-ctx="up">↑ 上移一位</button>
    <button data-ctx="down">↓ 下移一位</button>` : ''}
    <button data-ctx="del" class="danger">${icon('trash')}${delLabel}</button>`;
  m.hidden = false;
  m.style.left = '0px';
  m.style.top = '0px';
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`;
  m.style.top = `${Math.max(8, Math.min(y, innerHeight - h - 8))}px`;
}

async function runCtxAction(action) {
  const t = ctxTarget;
  hideCtxMenu();
  if (!t) return;
  if (action === 'edit') { editTagsModal(t); return; }
  if (action === 'lyrics') { fetchOnlineLyrics(t); return; }
  if (action === 'cover') { fetchOnlineCover(t); return; }
  if (action === 'fav') { await toggleFav(t); renderAll(); return; }
  if (action === 'next') { playNext(t); return; }
  if (action === 'add') { openPlaylistPicker(t); return; }
  if (action === 'reveal') { window.liuliDesktop?.revealFile?.(t.absPath).then(r => { if (!r?.ok) toast(r?.error || '找不到文件', true); }); return; }
  if (action === 'copy') { copyLocalTrack(t); return; }
  if (action === 'up') { moveQueueBy(t, -1); return; }
  if (action === 'down') { moveQueueBy(t, 1); return; }
  if (action === 'del') {
    if (state.view.type === 'queue') removeFromQueue(t);
    else await removeTrack(t);
  }
}

function confirmModal(title, desc) {
  return new Promise(resolve => {
    const card = $('modalCard');
    $('modal').hidden = false;
    card.innerHTML = `
      <h3>${esc(title)}</h3>
      <p>${esc(desc)}</p>
      <div class="modal-actions">
        <button class="btn" data-cancel>取消</button>
        <button class="btn primary" data-ok>确定</button>
      </div>`;
    const close = v => { $('modal').hidden = true; $('modal').onclick = null; resolve(v); };
    card.querySelector('[data-cancel]').onclick = () => close(false);
    card.querySelector('[data-ok]').onclick = () => close(true);
    $('modal').onclick = e => { if (e.target === $('modal')) close(false); };
  });
}

/* ---------------- 条目操作 ---------------- */
async function toggleFav(t, ev) {
  t.fav = !t.fav;
  await dbPut('tracks', t);
  if (ev) {
    const btn = ev.target.closest('[data-act]');
    if (btn) btn.classList.toggle('faved', t.fav);
  }
  $('nbFav').classList.toggle('faved', t.id === state.currentId && t.fav);
  if (state.view.type === 'favorites') renderMain();
  renderNav();
  updateLyric(player().currentTime || 0);
  // 服务器曲目把「喜欢」写回成 Subsonic 的 star，换客户端也能看到
  const srvId = srvSongId(t);
  if (srvId) srvStar(srvId, !!t.fav);
}

async function removeTrack(t) {
  if (state.view.type === 'smart') {
    const pl = state.playlists.find(p => p.id === state.view.id);
    if (!pl || !pl.smart) return;
    pl.rules = pl.rules || {};
    const ex = new Set(pl.rules.excludeIds || []);
    ex.add(t.id);
    pl.rules.excludeIds = [...ex];
    await persistPlaylist(pl);
    renderAll();
    toast('已从智能歌单排除，曲库里的音频不受影响');
    return;
  }
  if (state.view.type === 'playlist') {
    const pl = state.playlists.find(p => p.id === state.view.id);
    if (!pl) return;
    removePlaylistEntry(pl, t);
    state.selectedIds.delete(t.id);
    await persistPlaylist(pl);
    renderAll();
    if (state.selectMode) syncSelectionUI();
    toast('已从歌单移除');
    return;
  }
  const ok = await confirmModal('从音乐库移除？', `「${t.title}」会从列表里删除，音频文件本身不会被删除。`);
  if (!ok) return;
  await dbDelete('tracks', t.id);
  state.tracks = state.tracks.filter(x => x.id !== t.id);
  state.queue = state.queue.filter(id => id !== t.id);
  state.shufflePool = state.shufflePool.filter(id => id !== t.id);
  // 本地条目删掉后，各歌单里对应的条目（含同曲在线快照）也一起清理，避免残留幽灵行。
  for (const pl of state.playlists) {
    if (removePlaylistEntry(pl, t)) await persistPlaylist(pl);
  }
  onlineMap.delete(t.id);
  coverURLs.delete(t.id);
  if (state.currentId === t.id) {
    const el = player();
    el.pause();
    try { el.removeAttribute('src'); } catch (e) { /* ignore */ }
    if (!remoteMode && audioSrcUrl) { URL.revokeObjectURL(audioSrcUrl); audioSrcUrl = null; }
    state.currentId = null;
    state.lyrics = [];
    renderLyrics();
    applyPalette(BRAND_PALETTE);
  }
  state.selectedIds.delete(t.id);
  renderAll();
  if (state.selectMode) syncSelectionUI();
  toast('已移除');
}

/* ---------------- 视图切换 ---------------- */
const viewKey = v => `${v.type}:${v.id || ''}`;

function setView(type, id = null) {
  if (state.selectMode) resetSelection();
  const main = $('main');
  if (state.view && main) viewScroll.set(viewKey(state.view), main.scrollTop);
  const key = viewKey({ type, id });
  state.view = { type, id };
  state.search = '';
  state.lyricIndex = -1;
  $('search').value = '';
  $('search').classList.remove('has-value');
  document.body.classList.remove('drawer-open');
  const menuBtn = $('btnMenu');
  if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');
  renderAll();
  if (main) {
    main.classList.remove('view-shift');
    void main.offsetHeight;
    main.classList.add('view-shift');
    clearTimeout(viewShiftTimer);
    viewShiftTimer = setTimeout(() => main.classList.remove('view-shift'), 280);
  }
  setTimeout(() => trimMemory(true), 320);
  requestAnimationFrame(() => {
    if (!main) return;
    const smooth = main.style.scrollBehavior;
    main.style.scrollBehavior = 'auto';   // 覆盖 CSS 的平滑滚动，恢复位置要瞬时到位
    main.scrollTop = viewScroll.get(key) || 0;
    main.style.scrollBehavior = smooth;
    if (vlist) updateVlist(true);
  });
  if (type === 'online') {
    // 首屏没等插件；真进这个页面就立刻补齐，补齐后再挑默认音源。
    if (!pluginsBooted) {
      ensurePluginsBooted().then(() => {
        renderNav();
        if (state.view.type !== 'online') return;
        if (!state.onlineSource && activeSources().length) loadOnlineSource(activeSources()[0].sourceId, false);
        else renderMain();
      }).catch(() => {});
      return;
    }
    if (!state.onlineSource && activeSources().length) {
      loadOnlineSource(activeSources()[0].sourceId, false);
    } else if (state.onlineSource) {
      loadOnlineSource(state.onlineSource, false);
    }
  }
}

/* ---------------- 事件绑定 ---------------- */
async function handleHeroClick(e) {
  const btn = e.target.closest('[data-hero]');
  if (!btn) return;
  const kind = btn.dataset.hero;
  const list = visibleTracks();
  if (kind === 'select') { setSelectMode(!state.selectMode); return; }
  if (kind === 'playall' && list.length) playQueue(list.map(x => x.id), 0);
  if (kind === 'shuffle' && list.length) {
    state.mode = 'shuffle'; renderNow();
    playQueue(list.map(x => x.id), Math.floor(Math.random() * list.length));
  }
  if (kind === 'clearqueue') clearQueue();
  if (kind === 'browse') setView('browse');
  if (kind === 'relink') {
    const pl = state.playlists.find(p => p.id === state.view.id);
    if (!pl) return;
    relinkPlaylistTarget = pl.id;
    $('relinkInput').click();
  }
  if (kind === 'exportm3u') exportM3U();
  if (kind === 'rename') {
    const pl = state.playlists.find(p => p.id === state.view.id);
    if (!pl) return;
    const name = await promptModal({ title: '重命名歌单', value: pl.name, confirm: '保存' });
    if (name) { pl.name = name.slice(0, 40); await persistPlaylist(pl); renderAll(); }
  }
  if (kind === 'removepl') {
    const pl = state.playlists.find(p => p.id === state.view.id);
    if (!pl) return;
    const ok = await confirmModal('删除歌单？', `「${pl.name}」会被删除，里面的音频文件不受影响。`);
    if (ok) {
      await dbDelete('playlists', pl.id);
      state.playlists = state.playlists.filter(p => p.id !== pl.id);
      setView('library');
      toast('歌单已删除');
    }
  }
}

function bindEvents() {
  // 弹窗打开时把焦点收进弹窗，关闭时还给触发按钮，键盘操作不再“丢位置”。
  const modalEl = $('modal');
  const modalCard = $('modalCard');
  let modalWasOpen = false;
  let modalOpener = null;
  new MutationObserver(() => {
    const open = !modalEl.hidden;
    if (open && !modalWasOpen) {
      modalWasOpen = true;
      modalOpener = document.activeElement;
      requestAnimationFrame(() => {
        if (modalEl.hidden) return;
        if (!modalCard.contains(document.activeElement)) modalCard.focus({ preventScroll: true });
      });
    } else if (!open && modalWasOpen) {
      modalWasOpen = false;
      const back = modalOpener;
      modalOpener = null;
      if (back && back.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true });
    }
  }).observe(modalEl, { attributes: true, attributeFilter: ['hidden'] });

  // 导航
  document.querySelectorAll('[data-view]').forEach(b => {
    b.addEventListener('click', () => setView(b.dataset.view));
  });
  $('btnMenu').onclick = () => setDrawer(!document.body.classList.contains('drawer-open'));
  const tabMine = $('tabMine');
  if (tabMine) tabMine.onclick = () => setDrawer(true);
  const drawerClose = $('btnDrawerClose');
  if (drawerClose) drawerClose.onclick = () => setDrawer(false);
  const mPrev = $('mPrev');
  if (mPrev) mPrev.onclick = () => step(-1);
  const mPlay = $('mPlay');
  if (mPlay) mPlay.onclick = togglePlay;
  const mNext = $('mNext');
  if (mNext) mNext.onclick = () => step(1);
  const bulkEl = $('bulkBar');
  if (bulkEl) bulkEl.addEventListener('click', e => {
    const btn = e.target.closest('[data-bulk]');
    if (btn) handleBulkAction(btn.dataset.bulk);
  });
  document.addEventListener('pointerdown', e => {
    if (!document.body.classList.contains('drawer-open')) return;
    if (!e.target.closest('#sidebar') && !e.target.closest('#btnMenu')) setDrawer(false);
  });

  // 搜索 / 排序 / 主题
  // 长列表滚动时只换窗口内的行（虚拟列表）
  let vlistResize = null;
  $('hero').addEventListener('click', handleHeroClick);
  $('main').addEventListener('scroll', () => {    if (!vlist || vlistFrame) return;
    vlistFrame = requestAnimationFrame(() => { vlistFrame = 0; updateVlist(); });
  }, { passive: true });
  window.addEventListener('resize', () => {
    if (!vlist) return;
    clearTimeout(vlistResize);
    vlistResize = setTimeout(renderMain, 220);
  });

  const searchInput = $('search');
  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    const v = searchInput.value;
    searchInput.parentElement.classList.toggle('has-value', !!v);
    if (/^(词|詞|lyric|lyrics)\s*[:：]/.test(v) && !searchInput._lyricHinted) {
      searchInput._lyricHinted = true;
      toast('按歌词搜索：正在整个曲库里找这句歌词');
    }
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (state.view.type === 'home') { state.view = { type: 'library', id: null }; renderNav(); }
      state.search = v;
      if (state.view.type === 'online') searchOnline(v);
      else { renderMain(); $('main').scrollTop = 0; if (vlist) updateVlist(true); }
    }, 280);
  });
  $('clearSearch').onclick = () => {
    searchInput.value = '';
    state.search = '';
    searchInput.parentElement.classList.remove('has-value');
    if (state.view.type === 'online') loadOnlineSource(state.onlineSource, true);
    else { renderMain(); $('main').scrollTop = 0; if (vlist) updateVlist(true); }
  };
  $('sort').onchange = e => {
    if (state.view.type === 'home') { state.view = { type: 'library', id: null }; renderNav(); }
    state.sort = e.target.value;
    saveSetting('sort', state.sort);
    renderMain();
  };
  $('main').addEventListener('change', e => {
    const wallSort = e.target.closest('[data-wall-sort]');
    if (!wallSort) return;
    state.wallSort = wallSort.value;
    saveSetting('wallSort', state.wallSort);
    renderMain();
  });
  $('btnTheme').onclick = () => {
    const order = ['dark', 'light', 'auto'];
    state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
    applyTheme();
    saveSetting('theme', state.theme);
    toast(state.theme === 'auto' ? '主题：跟随系统' : state.theme === 'light' ? '主题：浅色' : '主题：深色');
  };

  // 导入
  $('btnImport').onclick = () => $('fileInput').click();
  $('btnPlugins').onclick = openPluginManager;
  $('pluginInput').onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const code = await f.text();
      const ok = await installPluginText(code, baseName(f.name));
      if (ok && state.view.type === 'online') renderMain();
    } catch (err) {
      toast('读取插件失败：' + err.message, true);
    }
  };

  // 均衡器
  $('nbEq').onclick = () => { if ($('eqPop').hidden) openEq(); else closeEq(); };
  $('eqClose').onclick = closeEq;
  $('eqPower').onclick = () => {
    state.eqEnabled = !state.eqEnabled;
    applyEq();
    saveSetting('eqEnabled', state.eqEnabled);
    toast(state.eqEnabled ? '均衡器已开启' : '均衡器已关闭');
  };
  $('eqReset').onclick = () => {
    state.eqPreset = 'flat';
    state.eqGains = EQ_BANDS.map(() => 0);
    state.eqEnabled = true;
    applyEq();
    saveSetting('eqPreset', state.eqPreset);
    saveSetting('eqGains', state.eqGains);
    saveSetting('eqEnabled', true);
    toast('已恢复平直');
  };
  if ($('rgToggle')) {
    $('rgToggle').onchange = e => {
      state.rgEnabled = e.target.checked;
      saveSetting('rgEnabled', state.rgEnabled);
      applyVolume();
      paintEqUi();
      toast(state.rgEnabled ? '音量标准化已开启' : '音量标准化已关闭');
    };
  }
  if ($('gaplessToggle')) {
    $('gaplessToggle').onchange = e => setGapless(e.target.checked);
  }
  bindEqOutside();

  // 桌面歌词
  $('btnDesktopLyrics').onclick = openDesktopLyrics;
  if ($('btnDesktopLyricsText')) $('btnDesktopLyricsText').onclick = openTextDesktopLyrics;
  if ($('btnSceneMode')) $('btnSceneMode').onclick = openSceneModal;
  $('btnLyricsStyle').onclick = openLyricsStyleModal;
  initSceneBridge();
  initQuickBridge();

  $('fileInput').onchange = async e => {
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) await importFiles(files);
  };
  $('btnImportFolder').onclick = () => $('folderInput').click();
  if ($('btnWatchFolder')) $('btnWatchFolder').onclick = chooseWatchFolder;
  $('btnBatchTools').onclick = openBatchTools;
  $('btnBackup').onclick = openBackupModal;
  if ($('btnDownloads')) $('btnDownloads').onclick = openDownloadsModal;
  if ($('btnAppearance')) $('btnAppearance').onclick = openAppearanceModal;
  $('btnReport').onclick = openListeningReport;
  $('btnLan').onclick = openLanModal;
  if ($('btnConnect')) $('btnConnect').onclick = openConnectionsModal;
  if ($('btnOptions')) $('btnOptions').onclick = openOptionsModal;
  $('relinkInput').onchange = async e => {
    const files = [...e.target.files];
    e.target.value = '';
    if (!relinkPlaylistTarget || !files.length) return;
    const id = relinkPlaylistTarget;
    relinkPlaylistTarget = null;
    await relinkPlaylistFiles(id, files);
  };
  $('btnExportM3U').onclick = exportM3U;
  $('btnImportM3U').onclick = () => $('m3uInput').click();
  $('m3uInput').onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) await importM3U(f);
  };
  $('folderInput').onchange = async e => {
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) await importFiles(files);
  };
  $('lrcInput').onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    const t = currentTrack();
    if (!f || !t) return;
    try { t.lrc = await readLyricFile(f); } catch (e) { toast(`歌词解析失败：${e.message || e}`, true, 4200); return; }
    t.transLrc = null;
    t.transSource = '';
    t.romaLrc = null;
    t.romaSource = '';
    await dbPut('tracks', t);
    state.lyrics = buildLyricRows(t);
    renderLyrics();
    updateProgress();
    toast('歌词已导入');
  };
  $('btnAddLyrics').onclick = () => {
    if (!currentTrack()) { toast('先播放一首歌', true); return; }
    $('lrcInput').click();
  };
  if ($('btnFetchLyrics')) $('btnFetchLyrics').onclick = () => fetchOnlineLyrics(currentTrack());
  if ($('btnLyricSearch')) $('btnLyricSearch').onclick = () => openLyricsEditor(currentTrack());
  if ($('btnLyricEdit')) $('btnLyricEdit').onclick = () => openLyricsEditor(currentTrack());
  if ($('btnLyricTrans')) $('btnLyricTrans').onclick = () => toggleLyricTranslation();
  if ($('btnLyricRoma')) $('btnLyricRoma').onclick = () => toggleLyricRoma();
  syncLyricTransButton();
  syncLyricRomaButton();
  applyLyricFont();
  syncLyricFollowButton();
  if ($('btnLyricFollow')) $('btnLyricFollow').onclick = () => setLyricFollow(!lyricFollow);
  if ($('lyrFontMinus')) $('lyrFontMinus').onclick = () => stepLyricFont(-0.05);
  if ($('lyrFontPlus')) $('lyrFontPlus').onclick = () => stepLyricFont(0.05);
  if ($('lyrFontVal')) $('lyrFontVal').onclick = () => {
    lyricFontScale = 1;
    try { localStorage.setItem(LYRIC_FONT_KEY, '1'); } catch (e) { /* ignore */ }
    applyLyricFont();
    const line = state.lyricEls[state.lyricIndex];
    if (line) { state.userScrollAt = 0; autoScroll(line); }
  };
  if ($('btnCheckUpdate')) $('btnCheckUpdate').onclick = () => checkForUpdates(true);
  // 手机端：抽屉里的「检查更新」独立入口，打开即用缓存清单，无缓存再联网
  if ($('btnUpdate')) $('btnUpdate').onclick = async () => {
    if (isUiMobile()) setDrawer(false);
    await openUpdateSheet();
  };
  if ($('updateBanner')) $('updateBanner').onclick = async () => {
    if (isUiMobile()) setDrawer(false);
    await openUpdateSheet();
  };
  clearUpdateBadge();
  $('lrcMinus').onclick = () => stepLrcOffset(-0.5);
  $('lrcPlus').onclick = () => stepLrcOffset(0.5);
  $('lrcReset').onclick = resetLrcOffset;
  if ($('ovQuality')) $('ovQuality').onclick = cycleTrackQuality;
  $('ovAB').onclick = cycleAB;

  // 拖放
  let dragDepth = 0;
  window.addEventListener('dragenter', e => {
    if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
    dragDepth++;
    $('dropHint').classList.add('show');
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('dropHint').classList.remove('show');
  });
  window.addEventListener('dragover', e => { e.preventDefault(); });
  window.addEventListener('drop', async e => {
    e.preventDefault();
    dragDepth = 0;
    $('dropHint').classList.remove('show');
    const items = e.dataTransfer.items;
    if (items && items.length && items[0].webkitGetAsEntry) {
      const entries = [];
      for (const it of items) {
        const entry = it.webkitGetAsEntry && it.webkitGetAsEntry();
        if (entry) entries.push(entry);
      }
      if (entries.length) {
        toast('正在读取文件夹…', false, 0);
        const files = [];
        for (const en of entries) await walkEntry(en, files);
        await importFiles(files);
        return;
      }
    }
    const dropped = [...e.dataTransfer.files];
    // 「拖入一个 .js」与 MusicFree 的“用客户端打开插件文件”等价，不当作音频导入。
    if (dropped.length && dropped.every(file => /\.js$/i.test(file.name))) {
      for (const file of dropped) {
        const code = await file.text();
        await installPluginText(code, file.name, { sourceUrl: `file://${file.name}` });
      }
      return;
    }
    await importFiles(dropped);
  });

  // 主列表右键菜单
  $('trackList').addEventListener('contextmenu', e => {
    const row = e.target.closest('.row[data-id]');
    if (!row) return;
    const t = trackById(row.dataset.id);
    if (!t) return;
    e.preventDefault();
    ctxTarget = t;
    showCtxMenu(t, e.clientX, e.clientY);
  });
  /* 鼠标在一首歌上停留时就开始取直链：真正点下去时往往已经解析完。
   * 只对还没解析的在线曲目生效，停下 300ms 才发请求，避免扫过列表时打一堆请求。 */
  let hoverWarmTimer = 0;
  let hoverWarmId = '';
  $('trackList').addEventListener('pointerover', e => {
    const row = e.target.closest('.row[data-id], .online-row[data-oid]');
    if (!row) return;
    const id = row.dataset.id || row.dataset.oid;
    if (id === hoverWarmId) return;
    hoverWarmId = id;
    clearTimeout(hoverWarmTimer);
    const t = trackById(id);
    if (!t || t.file || !t.needsResolve || (t.url && !/^mf:\/\//.test(String(t.url)))) return;
    hoverWarmTimer = setTimeout(() => { prefetchRemoteTrack(t); }, 300);
  });
  $('trackList').addEventListener('pointerout', e => {
    const row = e.target.closest('.row[data-id], .online-row[data-oid]');
    if (!row || (e.relatedTarget && row.contains(e.relatedTarget))) return;
    hoverWarmId = '';
    clearTimeout(hoverWarmTimer);
  });
  $('ctxMenu').addEventListener('click', e => {
    const b = e.target.closest('[data-ctx]');
    if (b) runCtxAction(b.dataset.ctx);
  });
  const clearDropMarks = () => {
    document.querySelectorAll('.row.dragging,.row.drop-before,.row.drop-after').forEach(r => {
      r.classList.remove('dragging', 'drop-before', 'drop-after');
    });
  };
  $('trackList').addEventListener('dragstart', e => {
    const row = e.target.closest('.row[data-id]');
    if (!row || !row.classList.contains('queue-drag')) { e.preventDefault(); return; }
    dragQueueFrom = Number(row.dataset.i);
    row.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', row.dataset.id);
  });
  $('trackList').addEventListener('dragover', e => {
    if (dragQueueFrom < 0) return;
    const row = e.target.closest('.row[data-id]');
    if (!row || !row.classList.contains('queue-drag')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const after = e.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2;
    document.querySelectorAll('.row.drop-before,.row.drop-after').forEach(r => r.classList.remove('drop-before', 'drop-after'));
    row.classList.add(after ? 'drop-after' : 'drop-before');
  });
  $('trackList').addEventListener('drop', e => {
    if (dragQueueFrom < 0) return;
    const row = e.target.closest('.row[data-id]');
    if (!row || !row.classList.contains('queue-drag')) return;
    e.preventDefault();
    e.stopPropagation();
    const after = row.classList.contains('drop-after');
    const from = dragQueueFrom;
    dragQueueFrom = -1;
    clearDropMarks();
    moveQueueTo(from, Number(row.dataset.i), after);
  });
  $('trackList').addEventListener('dragend', () => {
    dragQueueFrom = -1;
    clearDropMarks();
  });
  window.addEventListener('click', e => {
    if (!e.target.closest('#ctxMenu')) hideCtxMenu();
  });
  window.addEventListener('resize', hideCtxMenu);
  window.addEventListener('scroll', hideCtxMenu, true);
  window.addEventListener('keydown', e => { if (e.key === 'Escape') hideCtxMenu(); });

  // 主列表点击
  $('trackList').addEventListener('click', async e => {
    const homeBtn = e.target.closest('[data-home]');
    if (homeBtn) { handleHomeAction(homeBtn); return; }
    const genreBtn = e.target.closest('[data-genre]');
    if (genreBtn) {
      const q = genreBtn.dataset.genre || '';
      const input = $('search');
      if (input) { input.value = q; input.parentElement.classList.add('has-value'); }
      state.search = q;
      state.aggregateOnline = true;
      saveSetting('aggregateOnline', true);
      searchOnline(q);
      return;
    }
    const onlineBtn = e.target.closest('[data-online]');
    if (onlineBtn) {
      const kind = onlineBtn.dataset.online;
      if (kind === 'plugins') installAllDomesticPlugins({ quiet: false });
      if (kind === 'select') { setSelectMode(!state.selectMode); return; }
      if (kind === 'more') { openOnlineMore(); return; }
      if (kind === 'link') openLinkModal();
      if (kind === 'browse') openMFBrowser(state.onlineSource);
      if (kind === 'sheet') openPlaylistSearch(state.search || '');
      if (kind === 'account') openAccountModal();
      if (kind === 'manage') openPluginManager();
      if (kind === 'aggregate') {
        state.aggregateOnline = !state.aggregateOnline;
        saveSetting('aggregateOnline', state.aggregateOnline);
        renderMain();
        const q = $('search').value.trim();
        if (q) searchOnline(q);
        else toast(state.aggregateOnline ? '聚合搜索已开启：输入关键词会同时查询全部音源' : '已切回单音源搜索');
        return;
      }
      if (kind === 'reload') loadOnlineSource(state.onlineSource, true);
      if (kind === 'downloadall') queueDownloads(state.onlineList, { open: true });
      return;
    }
    const srcChip = e.target.closest('[data-src]');
    if (srcChip) { loadOnlineSource(srcChip.dataset.src, true); return; }

    const act = e.target.closest('[data-act]');
    const row = e.target.closest('.row');
    const empty = e.target.closest('[data-empty]');
    if (empty) {
      const kind = empty.dataset.empty;
      if (kind === 'import') $('fileInput').click();
      if (kind === 'folder') $('folderInput').click();
      if (kind === 'hot') openHotPlaylist();
      if (kind === 'newpl') createPlaylist();
      return;
    }
    const modeBtn = e.target.closest('[data-browse-mode]');
    if (modeBtn) {
      state.browseMode = modeBtn.dataset.browseMode;
      saveSetting('browseMode', state.browseMode);
      renderMain();
      return;
    }
    const wallOpen = e.target.closest('[data-wall-open]');
    if (wallOpen) { setView('wall'); return; }
    const cfOpen = e.target.closest('[data-coverflow]');
    if (cfOpen) { cfIndex = 0; setView('coverflow'); return; }
    const cfPrev = e.target.closest('[data-cf-prev]');
    if (cfPrev) { moveCoverflow(-1); return; }
    const cfNext = e.target.closest('[data-cf-next]');
    if (cfNext) { moveCoverflow(1); return; }
    const wallBack = e.target.closest('[data-wall-back]');
    if (wallBack) { setView('browse'); return; }
    const wallNow = e.target.closest('[data-wall-now]');
    if (wallNow) { $('nbLyrics').click(); return; }
    const browseCard = e.target.closest('[data-browse]');
    if (browseCard) { setView(browseCard.dataset.browse, browseCard.dataset.key); return; }
    const plOpen = e.target.closest('[data-pl-open]');
    if (plOpen) { setView('playlist', plOpen.dataset.plOpen); return; }
    const onlineRow = e.target.closest('[data-oid]');
    if (onlineRow) {
      if (state.selectMode) {
        e.preventDefault();
        toggleSelected(onlineRow.dataset.oid);
        return;
      }
      const pageBtn = e.target.closest('[data-act="opage"]');
      if (pageBtn) {
        const item = onlineMap.get(onlineRow.dataset.oid);
        if (item?.pageUrl) window.open(item.pageUrl, '_blank', 'noopener,noreferrer');
        return;
      }
      const dlBtn = e.target.closest('[data-act="odownload"]');
      if (dlBtn) {
        e.preventDefault();
        e.stopPropagation();
        downloadOnline(onlineMap.get(onlineRow.dataset.oid));
        return;
      }
      playOnlineIndex(Number(onlineRow.dataset.i));
      return;
    }
    if (!row) return;
    const t = trackById(row.dataset.id);
    if (!t) return;
    if (state.selectMode) {
      e.preventDefault();
      toggleSelected(t.id);
      return;
    }
    if (act) {
      e.stopPropagation();
      if (act.dataset.act === 'fav') { await toggleFav(t, e); return; }
      if (act.dataset.act === 'add') { openPlaylistPicker(t); return; }
      if (act.dataset.act === 'next') { playNext(t); return; }
      if (act.dataset.act === 'odownload') { downloadOnline(t); return; }
      if (act.dataset.act === 'del') {
        if (state.view.type === 'queue') removeFromQueue(t);
        else if (t.remote) await removeRemoteFromPlaylist(t);
        else await removeTrack(t);
        return;
      }
    }
    const list = visibleTracks();
    playQueue(list.map(x => x.id), Number(row.dataset.i));
  });

  // 侧边栏歌单
  $('plList').addEventListener('click', e => {
    const item = e.target.closest('[data-pl]');
    if (item) setView(item.dataset.smart === '1' ? 'smart' : 'playlist', item.dataset.pl);
  });
  $('btnNewPlaylist').onclick = createPlaylist;
  if ($('btnMigratePlaylist')) $('btnMigratePlaylist').onclick = openMigrateModal;
  if ($('btnNewSmart')) $('btnNewSmart').onclick = createSmartPlaylist;

  // 播放控制
  const bindPlayControls = () => {
    ['nbPlay', 'ovPlay', 'mpPlay', 'mPlay'].forEach(id => $(id).onclick = togglePlay);
    ['nbPrev', 'ovPrev', 'mpPrev'].forEach(id => $(id).onclick = () => step(-1));
    ['nbNext', 'ovNext', 'mpNext'].forEach(id => $(id).onclick = () => step(1));
    ['nbMode', 'ovMode'].forEach(id => $(id).onclick = cycleMode);
    ['nbRate', 'ovRate'].forEach(id => $(id).onclick = cycleRate);
    $('nbFav').onclick = () => { const t = currentTrack(); if (t) toggleFav(t); else toast('先播放一首歌', true); };
  };
  bindPlayControls();

  // 全屏歌词
  const openOverlay = () => {
    state.overlay = true;
    $('overlay').classList.add('open');
    $('overlay').setAttribute('aria-hidden', 'false');
    updateProgress();
    kickLoop();
    setTimeout(() => { if (state.lyricIndex >= 0 && state.lyricEls[state.lyricIndex]) autoScroll(state.lyricEls[state.lyricIndex]); }, 120);
  };
  const closeOverlay = () => {
    if (state.stage) setStage(false);
    state.overlay = false;
    $('overlay').classList.remove('open');
    $('overlay').setAttribute('aria-hidden', 'true');
  };
  $('nbLyrics').onclick = openOverlay;
  $('nbCover').onclick = openOverlay;
  const nbNowBox = document.querySelector('.nowbar .nb-now');
  if (nbNowBox) nbNowBox.addEventListener('click', e => {
    if (e.target.closest('button')) return;
    if (isUiMobile()) openOverlay();
  });
  const nbNow = document.querySelector('.nb-now');
  if (nbNow) nbNow.addEventListener('click', e => {
    if (e.target.closest('button')) return;
    openOverlay();
  });
  const setStage = on => {
    state.stage = !!on;
    $('overlay').classList.toggle('stage-mode', state.stage);
    $('btnStage').setAttribute('aria-pressed', state.stage ? 'true' : 'false');
    if (state.stage) drawStage(); else drawSpectrum();
    if (state.overlay) kickLoop();
  };
  $('btnStage').onclick = () => setStage(!state.stage);
  $('stageExit').onclick = () => setStage(false);
  $('ovCover').addEventListener('dblclick', () => {
    if (state.overlay) setStage(!state.stage);
  });
  $('btnEditTags').onclick = () => editTagsModal(currentTrack());
  $('btnTrackComments').onclick = () => openTrackComments();
  $('btnTrackPage').onclick = () => { const u = trackPageURL(currentTrack()); if (u) window.open(u, '_blank', 'noopener,noreferrer'); else toast('这首曲目没有作品页', true); };
  $('nbSleep').onclick = cycleSleep;
  $('nbFade').onclick = () => setCrossfade(!state.crossfade);
  $('ovClose').onclick = closeOverlay;
  $('overlay').addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (state.stage) setStage(false); else closeOverlay();
    }
  });

  // 歌词点击跳转
  $('lyrics').addEventListener('click', e => {
    const line = e.target.closest('.lyr-line');
    if (!line) return;
    const el = player();
    el.currentTime = Number(line.dataset.t) || 0;
    updateProgress();
    updateLyric(el.currentTime);
  });
  // 用户手动滚动，短暂抑制自动滚动
  const markScroll = () => { state.userScrollAt = Date.now(); };
  $('lyrics').addEventListener('wheel', markScroll, { passive: true });
  $('lyrics').addEventListener('touchmove', markScroll, { passive: true });
  $('lyrics').addEventListener('pointerdown', markScroll);

  // 迷你模式
  $('nbMini').onclick = enterMini;
  $('mpBack').onclick = exitMini;

  // 进度条
  bindSeek($('nbBar'));
  bindSeek($('ovBar'));
  $('mpBar').onclick = e => {
    const r = e.currentTarget.getBoundingClientRect();
    const d = trackDuration();
    if (d) { player().currentTime = clamp((e.clientX - r.left) / r.width, 0, 1) * d; updateProgress(); }
  };

  // 音量
  $('volume').oninput = e => setVolume(Number(e.target.value));
  $('nbVolume').onclick = () => {
    state.muted = !state.muted;
    if (!state.muted) state.volume = state.lastVolume || 0.8;
    applyVolume();
    saveSetting('volume', state.volume);
  };

  // 音频事件（本地元素与在线流元素共用同一套处理）
  const onPlay = el => {
    if (el !== player()) return;
    state.playing = true;
    setPlayIcons();
    markPlaying();
    pushLyricsState(true);
    pushTrayState();
    if (!scrobble.id || scrobble.id !== state.currentId) scrobbleStart(currentTrack());
    else scrobbleNowPlaying();
    schedulePresence(0);
    if (!remoteMode) startGaplessWatch();
    else if (state.gapless) scheduleRemotePrefetch(1200);
    statOnPlay();
    kickLoop();
    publishDesktopMedia(true);
  };
  const onPause = el => {
    if (el !== player()) return;
    statFlush();
    scrobbleFinalize();
    state.playing = false;
    setPlayIcons();
    markPlaying();
    pushLyricsState(true);
    pushTrayState();
    rememberPosition();
    schedulePresence(0);
    publishDesktopMedia(true);
  };
  const onEnded = el => {
    if (el !== player()) return;
    statFlush();
    scrobbleFinalize();
    const t = currentTrack();
    if (t && t.file) { t.pos = 0; dbPut('tracks', t).catch(() => {}); }
    if (state.sleepTrackEnd) {
      state.sleepTrackEnd = false;
      state.sleepMinutes = 0;
      state.sleepEnd = 0;
      state.sleepFade = 1;
      state.playing = false;
      applyVolume();
      renderSleep();
      setPlayIcons();
      markPlaying();
      updateProgress();
      pushLyricsState(true);
      pushTrayState();
      schedulePresence(0);
      toast('睡眠定时：播完当前歌，已暂停');
      return;
    }
    if (remoteMode && state.gapless && state.mode !== 'shuffle') {
      const nx = remoteNextTrack();
      if (nx && remoteReady && remoteNextId === nx.id) {
        const old = streamAudio;
        streamAudio = remoteSpare;
        remoteSpare = old;
        remoteReady = false;
        remoteNextId = '';
        remoteNextUrl = '';
        remoteKeepPosition = true;
        streamAudio.volume = effectiveVolume(nx);
        try {
          old.pause();
          old.removeAttribute('src');
          old.load();
          old.volume = 0;
        } catch (e) { /* ignore */ }
        step(1, true);
        return;
      }
    }
    state.playing = false;
    step(1, true);
  };
  [audio, spareAudio, streamAudio, remoteSpare].forEach(el => {
    el.addEventListener('play', () => onPlay(el));
    el.addEventListener('pause', () => onPause(el));
    el.addEventListener('ended', () => onEnded(el));
    el.addEventListener('error', () => {
      if (!el.src || el !== player()) return;
      if (remoteMode && el === streamAudio) {
        /* 在线流的错误由 retryRemoteTrack 统一处理：先刷原音源，再换平台。
         * 重试期间不要先弹「连不上」，否则用户会先看到红色报错、几秒后又播起来。 */
        return;
      }
      const local = currentTrack() || lastLoadedTrack;
      if (local && local.file && !local._useRemoteFallback) {
        recoverLocalTrack(local);
        return;
      }
      toast('这个文件读不出来，可能已被移动或格式不支持', true);
    });
  });
  heartbeat.add(STATS_TICK_MS, statTick);

  window.addEventListener('pagehide', () => { statFlush(); scrobbleFinalize(); rememberPosition(); schedulePresence(0); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { statFlush(); scrobbleFinalize(); rememberPosition(); }
  });
  [audio, spareAudio, streamAudio, remoteSpare].forEach(deck => {
    deck.addEventListener('loadedmetadata', () => {
      if (deck !== player()) return;
      const t = currentTrack();
      if (t && looksLikePreview(t, deck.duration)) {
        if (remoteMode) repairRemotePreview(t, deck.duration);
        else recoverLocalTrack(t, { preview: true, actual: deck.duration });
        return;
      }
      if (t && (!t.duration || Math.abs(t.duration - deck.duration) > 1) && isFinite(deck.duration)) {
        t.duration = deck.duration;
        dbPut('tracks', t).catch(() => {});
        const row = document.querySelector(`.row[data-id="${t.id}"] .row-dur`);
        if (row) row.textContent = fmtTime(t.duration);
      }
      if (pendingSeek > 0) {
        try { deck.currentTime = pendingSeek; } catch (e) { /* ignore */ }
        if (pendingSeek > 8) toast(`从 ${fmtTime(pendingSeek)} 继续播放`);
        pendingSeek = 0;
      }
      updateProgress();
    });
  });

  // 键盘快捷键（LX Music 式，可在选项中心里改键）；用捕获阶段，改键时优先于弹窗自身按键
  document.addEventListener('keydown', e => {
    // 正在录制新键：直接吃掉这一次按键
    if (state.keyCapture) {
      e.preventDefault();
      e.stopPropagation();
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
      const act = state.keyCapture;
      state.keyCapture = '';
      if (e.key === 'Escape') { renderKeymapButtons(); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        state.keymap[act] = DEFAULT_KEYMAP[act];
      } else {
        const token = keyToken(e);
        // 一个键只能绑一个动作，撞了就把原来的解绑回默认值
        for (const other of Object.keys(state.keymap)) {
          if (other !== act && state.keymap[other] === token) state.keymap[other] = DEFAULT_KEYMAP[other];
        }
        state.keymap[act] = token;
      }
      saveSetting('keymap', state.keymap);
      renderKeymapButtons();
      toast(`${keyActionLabel(act)} → ${keyLabel(state.keymap[act])}`);
      return;
    }
    const tag = (e.target.tagName || '').toUpperCase();
    if (/INPUT|SELECT|TEXTAREA/.test(tag) || e.target.isContentEditable) return;
    if (e.key === 'Escape') {
      const modal = $('modal');
      if (modal && !modal.hidden) {
        const card = $('modalCard');
        const closeBtn = card.querySelector('[data-close],[data-report-close]');
        if (closeBtn) closeBtn.click();
        else { modal.hidden = true; card.className = 'modal-card'; }
        return;
      }
      if (state.overlay) { closeOverlay(); return; }
      closeEq();
      setDrawer(false);
      return;
    }
    const action = keyActionFor(keyToken(e));
    if (!action) return;
    switch (action) {
      case 'play':
        e.preventDefault(); togglePlay(); break;
      case 'seekFwd': {
        e.preventDefault();
        if (state.view.type === 'coverflow') { moveCoverflow(1); break; }
        const el = player();
        if (el.src) { el.currentTime = Math.min(trackDuration(), el.currentTime + 5); updateProgress(); }
        break;
      }
      case 'seekBack': {
        e.preventDefault();
        if (state.view.type === 'coverflow') { moveCoverflow(-1); break; }
        const el = player();
        if (el.src) { el.currentTime = Math.max(0, el.currentTime - 5); updateProgress(); }
        break;
      }
      case 'next':
        e.preventDefault(); step(1); break;
      case 'prev':
        e.preventDefault(); step(-1); break;
      case 'volUp':
        e.preventDefault(); setVolume(state.volume + 0.05); break;
      case 'volDown':
        e.preventDefault(); setVolume(state.volume - 0.05); break;
      case 'mute':
        e.preventDefault(); $('nbVolume').click(); break;
      case 'fav': {
        e.preventDefault();
        const t = currentTrack();
        if (t) toggleFav(t);
        break;
      }
      case 'lyrics':
        e.preventDefault();
        state.overlay ? closeOverlay() : openOverlay();
        break;
      case 'lrcEarlier':
        e.preventDefault(); stepLrcOffset(-0.1); break;
      case 'lrcLater':
        e.preventDefault(); stepLrcOffset(0.1); break;
      default: break;
    }
  }, true);

  // 系统托盘 / 全局媒体键
  if (window.liuliDesktop?.onMediaCommand) {
    window.liuliDesktop.onMediaCommand(handleDesktopMediaCommand);
  }

  // Android 返回键：先关弹层，再双击退出
  installMobileBack();

  // 窗口尺寸
  window.addEventListener('resize', () => { if (state.overlay) { if (state.stage) drawStage(); else drawSpectrum(); } });
}

function installMobileBack() {
  const cap = window.Capacitor;
  if (!cap?.isNativePlatform?.()) return;
  const appPlugin = capacitorPlugin('App');
  if (!appPlugin?.addListener) return;
  let lastBack = 0;
  appPlugin.addListener('backButton', () => {
    const modal = $('modal');
    const overlay = $('overlay');
    const eq = $('eqPop');
    const ctx = $('ctxMenu');
    const open = (modal && !modal.hidden) || (overlay && overlay.classList.contains('open')) ||
      (eq && !eq.hidden) || (ctx && !ctx.hidden) || document.body.classList.contains('drawer-open');
    if (ctx && !ctx.hidden) { ctx.hidden = true; return; }
    if (open) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return;
    }
    if (Date.now() - lastBack < 1800) { appPlugin.exitApp?.(); return; }
    lastBack = Date.now();
    toast('再按一次返回键退出琉音');
  });
}

function handleDesktopMediaCommand(cmd) {
  const action = typeof cmd === 'string' ? cmd : String(cmd?.action || '');
  const p = (cmd && typeof cmd === 'object') ? cmd : {};
  if (action === 'toggle') { togglePlay(); return; }
  if (action === 'next') { step(1); return; }
  if (action === 'prev') { step(-1); return; }
  if (action === 'play') {
    if (state.playing) return;
    const el = player();
    if (el.src && el.paused) el.play().catch(e => toast('播放失败：' + e.message, true));
    else togglePlay();
    return;
  }
  if (action === 'pause') { if (!player().paused) player().pause(); return; }
  if (action === 'stop') {
    if (!player().paused) player().pause();
    try { player().currentTime = 0; } catch (e) { /* ignore */ }
    updateProgress();
    publishDesktopMedia(true);
    return;
  }
  if (action === 'seek') {
    const el = player();
    const d = trackDuration();
    const target = clamp(Number(p.position) || 0, 0, d || 0);
    try { el.currentTime = target; } catch (e) { /* ignore */ }
    updateProgress();
    publishDesktopMedia(true);
    return;
  }
  if (action === 'volume') {
    state.muted = false;
    state.volume = clamp(Number(p.volume) || 0, 0, 1);
    applyVolume();
    saveSetting('volume', state.volume);
    pushTrayState();
    publishDesktopMedia(true);
    return;
  }
  if (action === 'loop') {
    state.mode = p.mode === 'one' ? 'one' : 'list';
    saveSetting('mode', state.mode);
    renderNow();
    publishDesktopMedia(true);
    return;
  }
  if (action === 'shuffle') {
    state.mode = p.on ? 'shuffle' : 'list';
    if (state.mode === 'shuffle') resetShufflePool();
    saveSetting('mode', state.mode);
    renderNow();
    publishDesktopMedia(true);
    return;
  }
  if (action === 'open-uri' && p.uri) openLinkModal(String(p.uri));
}

/* Android 通知栏 / 锁屏 / 蓝牙按键回到这里的同一套播放命令。 */
window.__liuliMediaAction = (action, position) => {
  handleDesktopMediaCommand({ action, position });
};

function bindSeek(bar) {
  if (!bar) return;
  let dragging = false;
  const ratio = e => {
    const r = bar.getBoundingClientRect();
    return clamp((e.clientX - r.left) / r.width, 0, 1);
  };
  bar.addEventListener('pointerdown', e => {
    if (!player().src) return;
    dragging = true;
    bar.classList.add('drag');
    if (bar.setPointerCapture) { try { bar.setPointerCapture(e.pointerId); } catch (err) {} }
    const d = trackDuration();
    if (d) { player().currentTime = ratio(e) * d; updateProgress(); }
  });
  bar.addEventListener('pointermove', e => {
    if (!dragging) return;
    const d = trackDuration();
    if (d) { player().currentTime = ratio(e) * d; updateProgress(); }
  });
  const stop = () => { dragging = false; bar.classList.remove('drag'); };
  bar.addEventListener('pointerup', stop);
  bar.addEventListener('pointercancel', stop);
  bar.addEventListener('pointerleave', e => { if (dragging) return; });
}

function bindEqOutside() {
  document.addEventListener('pointerdown', e => {
    if ($('eqPop').hidden) return;
    if (e.target.closest('#eqPop') || e.target.closest('#nbEq')) return;
    closeEq();
  });
}

/* ---------------- 主题 ---------------- */
function enterMini() {
  state.mini = true;
  document.body.classList.add('mini-mode');
  $('miniPlayer').hidden = false;
  renderNow();
}

function exitMini() {
  state.mini = false;
  document.body.classList.remove('mini-mode');
  $('miniPlayer').hidden = true;
}

/* ---------------- 导入主题包 ----------------
 * 支持三种文件：MusicFree 的 .mftheme（ZIP：config.json + index.css + imgs/iframes）、
 * 纯 JSON 主题、以及只包含 CSS 变量的 .css。ZIP 只在本地解包，不把主题当网页执行；
 * iframe 背景放进 sandbox，只允许脚本在自身文档里运行。
 */
const CSS_VAR_LIMIT = 48;
const THEME_VALUE_LIMIT = 4000;
const THEME_IFRAME_LIMIT = 600 * 1024;
const THEME_IFRAME_STORE_LIMIT = 16 * 1024 * 1024;
const THEME_IMAGE_LIMIT = 2.5 * 1024 * 1024;
const THEME_ASSET_LIMIT = 8 * 1024 * 1024;
const THEME_ASSET_TOTAL_LIMIT = 14 * 1024 * 1024;
const THEME_INLINE_KEEP = 600 * 1024;

/* 动态主题的视频/脚本如果一直以 base64 存在 settings 里，12 个主题能占
   60–70MB JS 堆。这里把大 iframe 挪到独立对象仓库，只在激活时读出来。 */
const THEME_CSP = "default-src 'none'; img-src data: blob:; media-src data: blob:; font-src data:; style-src 'unsafe-inline' data:; script-src 'unsafe-inline' data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

function hardenThemeIframe(html) {
  const src = String(html || '');
  if (!src) return '';
  if (/http-equiv\s*=\s*['"]?Content-Security-Policy/i.test(src)) return src;
  const meta = `<meta http-equiv="Content-Security-Policy" content="${THEME_CSP}">`;
  if (/<head[^>]*>/i.test(src)) return src.replace(/<head[^>]*>/i, m => m + meta);
  if (/<html[^>]*>/i.test(src)) return src.replace(/<html[^>]*>/i, m => m + `<head>${meta}</head>`);
  return `<head>${meta}</head>${src}`;
}

function themeIframeBytes(t) {
  return Number(t?.iframeBytes) || String(t?.iframe || '').length;
}
function themeIsDynamic(t) {
  return !!(t && (t.iframe || t.iframeKey || Number(t.iframeBytes)));
}
/* 导入主题的原始背景常有 200–500 KB base64。主题卡片如果直接复用原图，
   一打开外观设置就会把同一张图在 DOM 里复制好几份（实测弹窗 HTML 1.1 MB）。
   这里为每张导入图生成一张小缩略图，卡片只引用缩略图，原图只留给整页背景。 */
const THEME_THUMB_RAW_MIN = 48 * 1024;
async function makeThemeThumb(raw, max = 440) {
  const data = String(raw || '');
  if (!data.startsWith('data:image/') || data.length <= THEME_THUMB_RAW_MIN) return '';
  let source = null;
  try {
    if (typeof createImageBitmap === 'function' && !data.startsWith('data:image/svg')) {
      const blob = await (await fetch(data)).blob();
      source = await createImageBitmap(blob);
    }
  } catch (e) { source = null; }
  if (!source) {
    source = await new Promise(resolve => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = data;
    });
  }
  if (!source) return '';
  try {
    const w = Number(source.width || source.naturalWidth) || 0;
    const h = Number(source.height || source.naturalHeight) || 0;
    if (!w || !h) return '';
    const scale = Math.min(1, max / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const out = canvas.toDataURL('image/jpeg', .68);
    return out.length < data.length * .55 ? out : '';
  } catch (e) {
    return '';
  } finally {
    try { source.close?.(); } catch (e) { /* ignore */ }
  }
}
function themeThumbSrc(pack) {
  if (!pack) return '';
  const thumb = String(pack.thumb || '');
  if (thumb) return thumb;
  const image = String(pack.image || '');
  return image && image.length <= THEME_THUMB_RAW_MIN ? image : '';
}
let themeThumbTask = null;
function ensureThemeThumbs() {
  if (themeThumbTask) return themeThumbTask;
  themeThumbTask = (async () => {
    let changed = false;
    for (const t of state.customThemes || []) {
      if (!t || t.thumb || !t.image || String(t.image).length <= THEME_THUMB_RAW_MIN) continue;
      const thumb = await makeThemeThumb(t.image);
      if (thumb) { t.thumb = thumb; changed = true; }
    }
    if (changed) await dbSetSetting('customThemes', state.customThemes).catch(() => {});
    return changed;
  })().finally(() => { themeThumbTask = null; });
  return themeThumbTask;
}
function formatThemeBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1048576) return (v / 1048576).toFixed(v >= 10 * 1048576 ? 0 : 1) + 'MB';
  if (v >= 1024) return Math.round(v / 1024) + 'KB';
  return v + 'B';
}
function themeSizeOf(t) {
  const own = { ...t, iframe: '', image: '' };
  return themeIframeBytes(t) + String(t?.image || '').length + JSON.stringify(own).length;
}

async function stashThemeIframe(theme) {
  if (!theme) return theme;
  const inline = String(theme.iframe || '');
  if (!inline) return theme;
  const html = hardenThemeIframe(inline);
  theme.iframeBytes = html.length;
  if (html.length <= THEME_INLINE_KEEP) { theme.iframe = html; return theme; }
  theme.iframeKey = theme.id;
  theme.iframe = '';
  await dbPut('themeAssets', { id: theme.id, html, bytes: html.length, updatedAt: Date.now() });
  return theme;
}

async function themeIframeHTML(pack) {
  if (!pack) return '';
  if (pack.iframe) return hardenThemeIframe(pack.iframe);
  if (pack.iframeKey) {
    const row = await dbGet('themeAssets', pack.iframeKey).catch(() => null);
    if (row?.html) return hardenThemeIframe(row.html);
  }
  return '';
}

async function migrateThemeAssets() {
  let changed = false;
  for (const t of state.customThemes || []) {
    if (t.iframe && String(t.iframe).length > THEME_INLINE_KEEP) {
      await stashThemeIframe(t);
      changed = true;
    } else if (t.iframe) {
      t.iframeBytes = String(t.iframe).length;
    }
  }
  if (changed) await dbSetSetting('customThemes', state.customThemes).catch(() => {});
}

async function removeThemeAsset(id) {
  if (!id) return;
  await dbDelete('themeAssets', id).catch(() => {});
}

function themeMotionPaused() {
  return state.lowMemory
    || state.themeMotion === false
    || (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    || document.hidden;
}

const MF_THEME_VAR_MAP = {
  '--color-bg-base': '--bg-base',
  '--color-bg-sidebar': '--glass',
  '--color-bg-surface': '--glass',
  '--color-bg-surface-raised': '--glass-2',
  '--color-bg-player': '--bg-base',
  '--color-bg-modal': '--bg-base',
  '--color-text-primary': '--text',
  '--color-text-secondary': '--muted',
  '--color-text-muted': '--faint',
  '--color-text-placeholder': '--faint',
  '--color-text-brand': '--accent',
  '--color-fill-brand': '--accent',
  '--color-fill-brand-hover': '--accent-2',
  '--color-fill-brand-muted': '--accent-soft',
  '--color-fill-neutral': '--track-bg',
  '--color-fill-neutral-hover': '--track-hover',
  '--color-border-default': '--stroke',
  '--color-border-subtle': '--stroke',
  '--shadow-lg': '--shadow',
  '--shadow-md': '--shadow'
};

function compareThemeVersion(a, b) {
  const norm = v => String(v || '').trim().replace(/^v/i, '').split(/[.\-+_]/).filter(Boolean);
  const x = norm(a), y = norm(b);
  if (!x.length || !y.length) return 0;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const xv = x[i], yv = y[i];
    if (xv === undefined) return -1;
    if (yv === undefined) return 1;
    const xn = Number(xv), yn = Number(yv);
    if (Number.isFinite(xn) && Number.isFinite(yn)) {
      if (xn !== yn) return xn < yn ? -1 : 1;
    } else if (String(xv) !== String(yv)) {
      return String(xv) < String(yv) ? -1 : 1;
    }
  }
  return 0;
}

function themePack(id) {
  return THEME_PACKS[id] || (state.customThemes || []).find(t => t.id === id) || null;
}

function findInstalledOnlineTheme(item) {
  return (state.customThemes || []).find(t => (item.packageName && t.packageName === item.packageName) || t.name === item.name) || null;
}

function allThemePacks() {
  return [...Object.keys(THEME_PACKS).map(id => ({ id, ...THEME_PACKS[id] })), ...(state.customThemes || [])];
}

function safeThemeValue(value) {
  const v = String(value || '').trim();
  if (!v || v.length > THEME_VALUE_LIMIT) return '';
  if (/expression\s*\(|javascript\s*:|@import|behavior\s*:|-moz-binding/i.test(v)) return '';
  const urls = [...v.matchAll(/url\(\s*['"]?([^'")]+)/gi)].map(m => m[1]);
  for (const u of urls) if (!/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(u)) return '';
  if (/[;{}]/.test(v) && !v.includes('data:image')) return '';
  return v;
}

function parseThemeCss(css) {
  const vars = {};
  const text = String(css || '');
  const re = /(--[a-z0-9-]{1,40})\s*:\s*([^;}]+)(?:;|})/gi;
  let m;
  while ((m = re.exec(text)) && Object.keys(vars).length < CSS_VAR_LIMIT) {
    const key = m[1].toLowerCase();
    const val = safeThemeValue(m[2]);
    if (val) vars[key] = val;
  }
  let image = '';
  const bg = /background(?:-image)?\s*:\s*([^;}]+)(?:;|})/i.exec(text);
  if (bg) {
    const u = /url\(\s*['"]?(data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[^'")]+)/i.exec(bg[1]);
    if (u) image = u[1];
  }
  return { vars, image };
}

function cssColorToHsl(value) {
  const v = String(value || '').trim().toLowerCase();
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(v);
  if (m) {
    let hex = m[1];
    if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
    const r = parseInt(hex.slice(0, 2), 16) / 255;
    const g = parseInt(hex.slice(2, 4), 16) / 255;
    const b = parseInt(hex.slice(4, 6), 16) / 255;
    return rgbToHsl(r, g, b);
  }
  m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(v);
  if (m) return rgbToHsl(Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255);
  m = /^hsl\(\s*([\d.]+)\s*[, ]\s*([\d.]+)%\s*[, ]\s*([\d.]+)%/i.exec(v);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return null;
}

function rgbToHsl(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, Math.round(l * 100)];
  const d = max - min;
  const s = l > .5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return [Math.round(h), Math.round(s * 100), Math.round(l * 100)];
}

function mapMfThemeVars(source) {
  const vars = {};
  for (const [key, value] of Object.entries(source || {})) {
    const target = MF_THEME_VAR_MAP[key] || (/^--(?:accent|accent-2|text|muted|faint|glass|glass-2|stroke|stroke-strong|shadow|bg-base|track-bg|track-hover|accent-soft)$/.test(key) ? key : '');
    if (!target) continue;
    const safe = safeThemeValue(value);
    if (safe) vars[target] = safe;
    if (Object.keys(vars).length >= CSS_VAR_LIMIT) break;
  }
  return vars;
}

function u16(buf, off) { return (buf[off] | (buf[off + 1] << 8)) >>> 0; }
function u32(buf, off) { return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0; }

function findZipEnd(buf) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) if (u32(buf, i) === 0x06054b50) return i;
  return -1;
}

async function readZipEntries(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const end = findZipEnd(buf);
  if (end < 0) throw new Error('不是有效的 ZIP / .mftheme');
  const count = u16(buf, end + 10);
  const dir = u32(buf, end + 16);
  if (count < 1 || count > 80 || dir >= buf.length) throw new Error('主题包文件数量异常');
  const files = new Map();
  let p = dir, total = 0;
  for (let i = 0; i < count; i++) {
    if (u32(buf, p) !== 0x02014b50) throw new Error('主题包目录损坏');
    const method = u16(buf, p + 10);
    const comp = u32(buf, p + 20);
    const uncomp = u32(buf, p + 24);
    const nameLen = u16(buf, p + 28);
    const extraLen = u16(buf, p + 30);
    const commentLen = u16(buf, p + 32);
    const local = u32(buf, p + 42);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, '/');
    if (!name || comp === 0xffffffff || uncomp === 0xffffffff || local >= buf.length) continue;
    total += uncomp;
    if (total > 9 * 1024 * 1024) throw new Error('主题包解压后超过 9MB');
    files.set(name.replace(/^\.\//, ''), { method, comp, uncomp, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { buf, files };
}

async function readZipFile(buf, entry) {
  const local = entry.local;
  if (u32(buf, local) !== 0x04034b50) throw new Error('主题文件头损坏');
  const dataStart = local + 30 + u16(buf, local + 26) + u16(buf, local + 28);
  const raw = buf.subarray(dataStart, dataStart + entry.comp);
  if (entry.method === 0) return raw;
  if (entry.method !== 8 || typeof DecompressionStream !== 'function') throw new Error('主题包压缩格式不支持');
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function zipEntryName(files, name) {
  const clean = String(name || '').replace(/^@\//, '').replace(/^\/+/, '');
  if (files.has(clean)) return clean;
  for (const key of files.keys()) if (key.endsWith('/' + clean) || key.split('/').pop() === clean) return key;
  return '';
}

function themeMime(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml' }[ext] || '';
}

function themeAssetMime(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac',
    css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf'
  }[ext] || '';
}

function themeRelativePath(ref, baseKey) {
  const clean = String(ref || '').replace(/^@\//, '').replace(/^['"]|['"]$/g, '').replace(/^\.\//, '');
  if (!clean || /^(?:data:|https?:|blob:|javascript:|#|mailto:)/i.test(clean)) return '';
  if (clean.startsWith('/')) return '';
  const dir = String(baseKey || '').split('/').slice(0, -1).join('/');
  if (!clean.includes('/')) return (dir ? dir + '/' : '') + clean;
  const parts = (dir ? dir + '/' : '').split('/').concat(clean.split('/'));
  const out = [];
  for (const part of parts) {
    if (!part) continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

/* 主题 iframe 里常见的 @/imgs/x.mp4 / ./imgs/x.png 在 srcdoc 中没有可访问的目录，
   必须把引用的图片、视频、音频、字体和 CSS 内联成 data: 地址，否则只会显示底色。 */
async function inlineThemeIframeAssets(files, buf, html, baseKey) {
  let out = String(html || '');
  const refs = new Set();
  for (const m of out.matchAll(/@\/[^"'`\s()<>]+/g)) refs.add(m[0]);
  for (const m of out.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) refs.add(m[1].trim());
  for (const m of out.matchAll(/(?:src|href|poster)\s*=\s*['"]([^'"]+)['"]/gi)) refs.add(m[1].trim());
  let count = 0, total = 0;
  for (const ref of [...refs].sort((a, b) => b.length - a.length)) {
    if (/^(?:data:|https?:|blob:|javascript:|#|mailto:)/i.test(ref)) continue;
    const path = ref.startsWith('@/') ? ref.slice(2) : themeRelativePath(ref, baseKey);
    const key = zipEntryName(files, path);
    if (!key) continue;
    const entry = files.get(key);
    const mime = themeAssetMime(key);
    if (!entry || !mime || entry.uncomp > THEME_ASSET_LIMIT || total + entry.uncomp > THEME_ASSET_TOTAL_LIMIT) continue;
    const data = await blobToDataUrl(new Blob([await readZipFile(buf, entry)], { type: mime }));
    if (!data) continue;
    out = out.split(ref).join(data);
    count++;
    total += entry.uncomp;
  }
  return { html: out, count, total };
}

function blobToDataUrl(blob) {
  return new Promise(resolve => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => resolve('');
    fr.readAsDataURL(blob);
  });
}

async function zipAsset(files, buf, path, base = '', limit = THEME_IMAGE_LIMIT) {
  path = String(path || '').trim().replace(/^@\//, '').replace(/^['"]|['"]$/g, '');
  if (!path || /^(?:data:|https?:|javascript:|blob:)/i.test(path)) return '';
  let key = zipEntryName(files, path);
  if (!key && base) {
    const dir = base.split('/').slice(0, -1).join('/');
    key = zipEntryName(files, (dir ? dir + '/' : '') + path);
  }
  if (!key) return '';
  const entry = files.get(key);
  if (!entry || entry.uncomp > limit) return '';
  const bytes = await readZipFile(buf, entry);
  const mime = themeMime(key);
  if (!mime) return '';
  return blobToDataUrl(new Blob([bytes], { type: mime }));
}

async function parseMfThemeZip(file) {
  const { buf, files } = await readZipEntries(file);
  const configKey = zipEntryName(files, 'config.json');
  if (!configKey) throw new Error('主题包缺少 config.json');
  const configRaw = await readZipFile(buf, files.get(configKey));
  let config;
  try { config = JSON.parse(new TextDecoder().decode(configRaw)); } catch (e) { throw new Error('config.json 不是有效 JSON'); }
  const cssKey = zipEntryName(files, 'index.css');
  const css = cssKey ? new TextDecoder().decode(await readZipFile(buf, files.get(cssKey))) : '';
  const parsed = parseThemeCss(css);
  let image = parsed.image;
  if (!image) {
    const m = /--(?:bg-image|background-image)\s*:\s*url\(\s*['"]?([^'")]+)['"]?\s*\)/i.exec(css);
    if (m) image = await zipAsset(files, buf, m[1], cssKey);
  }
  if (!image && config.preview) image = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(String(config.preview)) ? String(config.preview) : (/^#/.test(String(config.preview)) ? '' : await zipAsset(files, buf, config.preview, configKey));
  if (!image && config.thumb) image = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(String(config.thumb)) ? String(config.thumb) : await zipAsset(files, buf, config.thumb, configKey);
  const mapped = mapMfThemeVars({ ...(config.vars && typeof config.vars === 'object' ? config.vars : {}), ...parsed.vars });
  const iframeRef = config?.iframe?.app || config?.iframe?.background || '';
  let iframe = '';
  if (iframeRef) {
    const key = zipEntryName(files, String(iframeRef).replace(/^@\//, ''));
    if (key && files.get(key).uncomp <= THEME_IFRAME_LIMIT) {
      iframe = new TextDecoder().decode(await readZipFile(buf, files.get(key)));
      const packed = await inlineThemeIframeAssets(files, buf, iframe, key);
      iframe = packed.html;
    }
  }
  if (!Object.keys(mapped).length && !image && !iframe) throw new Error('主题包没有可用的颜色、背景或 iframe');
  const accent = cssColorToHsl(mapped['--accent']);
  const accent2 = cssColorToHsl(mapped['--accent-2']);
  const bgHsl = cssColorToHsl(mapped['--bg-base']);
  const thumb = await makeThemeThumb(image);
  return {
    scheme: bgHsl ? (bgHsl[2] >= 66 ? 'light' : 'dark') : '',
    id: 'ct-' + uid(),
    name: String(config.name || 'MusicFree 主题').slice(0, 32),
    desc: String(config.description || config.desc || 'MusicFree 主题包').slice(0, 60),
    version: String(config.version || '').slice(0, 24),
    packageName: String(config.packageName || '').slice(0, 80),
    author: String(config.author || '').slice(0, 40),
    vars: mapped,
    image,
    thumb,
    iframe,
    accent,
    accent2,
    createdAt: Date.now()
  };
}

function normalizeImportedTheme(raw, fallbackName = '导入主题') {
  let obj = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) throw new Error('主题文件是空的');
    if (text.startsWith('{')) {
      try { obj = JSON.parse(text); } catch (e) { obj = { css: text }; }
    } else {
      obj = { css: text };
    }
  }
  const vars = {};
  const sourceVars = obj?.vars && typeof obj.vars === 'object' ? obj.vars : {};
  for (const [k, v] of Object.entries(sourceVars)) {
    const key = String(k || '').trim();
    if (!key.startsWith('--') || key.length > 42) continue;
    const val = safeThemeValue(v);
    if (val) vars[key] = val;
    if (Object.keys(vars).length >= CSS_VAR_LIMIT) break;
  }
  const fromCss = parseThemeCss(obj?.css || '');
  Object.assign(vars, fromCss.vars);
  if (Array.isArray(obj?.accent) && obj.accent.length === 3 && !vars['--accent']) {
    const [h, s, l] = obj.accent.map(Number);
    if ([h, s, l].every(Number.isFinite)) vars['--accent'] = `hsl(${h} ${s}% ${l}%)`;
  }
  if (Array.isArray(obj?.accent2) && obj.accent2.length === 3 && !vars['--accent-2']) {
    const [h, s, l] = obj.accent2.map(Number);
    if ([h, s, l].every(Number.isFinite)) vars['--accent-2'] = `hsl(${h} ${s}% ${l}%)`;
  }
  const imageRaw = String(obj?.background || obj?.bgImage || fromCss.image || '').trim();
  const image = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(imageRaw) && imageRaw.length < THEME_IMAGE_LIMIT ? imageRaw : '';
  const iframe = String(obj?.iframe || '').slice(0, THEME_IFRAME_LIMIT);
  if (!Object.keys(vars).length && !image && !iframe) throw new Error('没有找到可用的主题变量、背景或 iframe');
  const bgHsl = vars['--bg-base'] ? cssColorToHsl(vars['--bg-base']) : null;
  return {
    scheme: bgHsl ? (bgHsl[2] >= 66 ? 'light' : 'dark') : '',
    id: 'ct-' + uid(),
    name: String(obj?.name || fallbackName).slice(0, 32) || fallbackName,
    desc: String(obj?.desc || obj?.description || '导入主题').slice(0, 60),
    version: String(obj?.version || '').slice(0, 24),
    packageName: String(obj?.packageName || '').slice(0, 80),
    author: String(obj?.author || '').slice(0, 40),
    vars,
    image,
    iframe,
    accent: Array.isArray(obj?.accent) ? obj.accent : null,
    accent2: Array.isArray(obj?.accent2) ? obj.accent2 : null,
    createdAt: Date.now()
  };
}

async function importThemeFile(file) {
  if (!file) return;
  if (file.size > 8 * 1024 * 1024) { toast('主题包太大，请控制在 8MB 内', true); return; }
  let theme;
  try {
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    const isZip = head[0] === 0x50 && head[1] === 0x4b;
    if (isZip) theme = await parseMfThemeZip(file);
    else theme = normalizeImportedTheme(await file.text(), baseName(file.name));
    theme.id = theme.id || 'ct-' + uid();
    if (!theme.thumb) theme.thumb = await makeThemeThumb(theme.image);
  } catch (e) { toast('主题导入失败：' + (e.message || '格式不对'), true); return; }
  await stashThemeIframe(theme);
  state.customThemes = [...(state.customThemes || []), theme].slice(-12);
  await dbSetSetting('customThemes', state.customThemes);
  state.appearance.pack = theme.id;
  state.appearance.followCover = false;
  applyAppearance();
  renderAppearanceModal();
  toast(`已导入主题「${theme.name}」${themeIsDynamic(theme) ? '（动态背景已存入本机资源库）' : ''}`);
}

function applyCustomVars(pack) {
  const root = document.documentElement.style;
  if (applyCustomVars._keys) {
    for (const key of applyCustomVars._keys) root.removeProperty(key);
  }
  const keys = [];
  if (pack?.vars) {
    for (const [k, v] of Object.entries(pack.vars)) {
      const val = safeThemeValue(v);
      if (!val) continue;
      root.setProperty(k, val);
      keys.push(k);
    }
  }
  if (pack?.image) { root.setProperty('--custom-theme-image', `url("${pack.image}")`); keys.push('--custom-theme-image'); }
  applyCustomVars._keys = keys;
  applyThemeFrame(pack);
}

/* iframe 背景只作为纯视觉层：sandbox 不给 same-origin / top-navigation / popup，
   不能读主窗口数据，也不能把用户带离应用。 */
const themeAssetRepairs = new Set();
function iframeHasUnresolvedAssets(html) {
  const s = String(html || '');
  if (!s) return false;
  return /@\/[^"'`\s()<>]+/.test(s)
    || /(?:src|href|poster)\s*=\s*['"](?:\.\/)?(?:imgs|assets|media|video|audio)\//i.test(s)
    || /url\(\s*['"]?(?:\.\/)?(?:imgs|assets|media)\//i.test(s);
}

async function queueLegacyThemeRepair(pack, html = '') {
  if (!pack || !themeIsDynamic(pack) || themeAssetRepairs.has(pack.id)) return;
  const src = html || await themeIframeHTML(pack).catch(() => '');
  const needs = src ? iframeHasUnresolvedAssets(src) : !!Number(pack.iframeBytes);
  if (!needs) return;
  themeAssetRepairs.add(pack.id);
  toast('正在补全动态主题资源…');
  repairLegacyThemeAssets(pack).catch(e => toast('动态主题资源补全失败：' + (e.message || '网络异常'), true)).finally(() => themeAssetRepairs.delete(pack.id));
}

async function repairLegacyThemeAssets(pack) {
  let item = onlineThemes.find(t => (pack.packageName && t.packageName === pack.packageName) || t.name === pack.name);
  if (!item) {
    const { base, themes } = await fetchOnlineThemeIndex();
    const raw = themes.find(t => (pack.packageName && t.packageName === pack.packageName) || t.name === pack.name);
    if (raw) item = { ...raw, srcUrl: /^https?:\/\//i.test(String(raw.themeUrl || '')) ? String(raw.themeUrl) : base + String(raw.themeUrl || '') };
  }
  if (!item?.srcUrl) throw new Error('未找到在线主题');
  const blob = await fetchThemeBlob(item.srcUrl);
  const fresh = await parseMfThemeZip(new File([blob], `${item.packageName || 'online'}.mftheme`));
  if (!fresh.iframe || iframeHasUnresolvedAssets(fresh.iframe)) throw new Error('主题资源未能内联');
  fresh.id = pack.id;
  fresh.packageName = item.packageName || pack.packageName || '';
  fresh.onlineId = item.id;
  fresh.author = item.author || fresh.author || '';
  fresh.version = item.version || fresh.version || '';
  await stashThemeIframe(fresh);
  const idx = (state.customThemes || []).findIndex(t => t.id === pack.id);
  if (idx >= 0) state.customThemes[idx] = fresh;
  else state.customThemes = [...(state.customThemes || []), fresh].slice(-12);
  await dbSetSetting('customThemes', state.customThemes);
  if (state.appearance.pack === fresh.id) applyAppearance();
  renderOnlineThemeSection();
  toast('动态主题资源已补全');
}

let themeFrameRun = 0;
async function applyThemeFrame(pack) {
  const bg = document.querySelector('.bg');
  if (!bg) return;
  const run = ++themeFrameRun;
  let frame = document.getElementById('themeFrame');
  if (!themeIsDynamic(pack) || themeMotionPaused()) {
    if (frame) frame.remove();
    document.documentElement.classList.remove('has-theme-frame');
    return;
  }

let lastThemeMotionPaused = null;
function syncThemeMotionPower() {
  const paused = themeMotionPaused();
  if (paused === lastThemeMotionPaused) return;
  lastThemeMotionPaused = paused;
  // 最小化 / 轻量模式 / 减少动态时直接移除 iframe，视频解码和 GPU 一起停。
  // 恢复时重新按当前主题建帧，不需要用户手动切主题。
  applyAppearance();
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', syncThemeMotionPower);
  if (typeof window.matchMedia === 'function') {
    const rm = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (rm.addEventListener) rm.addEventListener('change', syncThemeMotionPower);
    else if (rm.addListener) rm.addListener(syncThemeMotionPower);
  }
}
  if (!frame) {
    frame = document.createElement('iframe');
    frame.id = 'themeFrame';
    frame.title = '主题背景';
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('tabindex', '-1');
    bg.insertBefore(frame, bg.firstChild);
  }
  document.documentElement.classList.add('has-theme-frame');
  const html = await themeIframeHTML(pack);
  if (run !== themeFrameRun) return;
  if (!html) {
    // 资源仓库里找不到（例如从旧备份恢复），先退回静态预览，再按包名补全。
    frame.remove();
    document.documentElement.classList.remove('has-theme-frame');
    queueLegacyThemeRepair(pack).catch(() => {});
    return;
  }
  if (frame.getAttribute('srcdoc') !== html) frame.setAttribute('srcdoc', html);
  queueLegacyThemeRepair(pack, html).catch(() => {});
}

function applyTheme() {
  let theme = state.theme;
  if (theme === 'auto') {
    theme = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  const pack = themePack(state.appearance && state.appearance.pack);
  if (pack && (pack.scheme === 'light' || pack.scheme === 'dark')) theme = pack.scheme;
  else if (pack?.vars?.['--bg-base']) {
    const bgHsl = cssColorToHsl(pack.vars['--bg-base']);
    if (bgHsl && bgHsl[2] >= 66) theme = 'light';
  }
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.pack = (state.appearance && state.appearance.pack) || 'liuli';
  $('themeIcon').style.transform = theme === 'light' ? 'rotate(0deg)' : 'rotate(180deg)';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = theme === 'light' ? '#eef1f7' : '#0b0d12';
  applyPalette(currentTrack());
}

/* ---------------- 外观主题包 ---------------- */
function applyAppearance() {
  applyTheme();
  saveSetting('appearance', state.appearance);
}

const THEME_STORE_BASES = [
  'https://gh-proxy.org/https://raw.githubusercontent.com/maotoumao/MusicFreeThemePacks/v1/prod/',
  'https://hk.gh-proxy.org/https://raw.githubusercontent.com/maotoumao/MusicFreeThemePacks/v1/prod/',
  'https://ghproxy.net/https://raw.githubusercontent.com/maotoumao/MusicFreeThemePacks/v1/prod/',
  'https://gh-proxy.com/https://raw.githubusercontent.com/maotoumao/MusicFreeThemePacks/v1/prod/',
  'https://raw.githubusercontent.com/maotoumao/MusicFreeThemePacks/v1/prod/'
];
// 注：jsDelivr 取不到这个仓库（@v1/prod 路径固定 404），换成了两个能通的 GitHub 加速镜像。
let onlineThemes = [];
let onlineThemesLoaded = false;
let onlineThemesLoading = false;
let onlineThemesError = '';
let onlineThemeVisible = 12;
let onlineInstallBusy = '';

async function fetchOnlineThemeIndex() {
  const jobs = THEME_STORE_BASES.map(async base => {
    const res = await fetch(base + 'publish.json?t=' + Date.now(), { cache: 'no-store', signal: AbortSignal.timeout(12000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!Array.isArray(data.themes)) throw new Error('主题索引格式不对');
    return { base, themes: data.themes };
  });
  return Promise.any(jobs);
}

const THEME_RAW_BASE = 'https://raw.githubusercontent.com/maotoumao/MusicFreeThemePacks/v1/prod/';
function onlineThemeSources(srcUrl) {
  const src = String(srcUrl || '').trim();
  if (!src) return [];
  const raw = /(https:\/\/raw\.githubusercontent\.com\/.+)$/i.exec(src)?.[1]
    || (/^https:\/\/raw\.githubusercontent\.com\//i.test(src) ? src : '');
  if (!raw) return [src];
  return [`https://gh-proxy.org/${raw}`, `https://hk.gh-proxy.org/${raw}`, raw];
}

async function fetchThemeBlob(srcUrl) {
  const sources = onlineThemeSources(srcUrl);
  let lastErr = null;
  for (const url of sources) {
    try {
      const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      if (blob.size > 8 * 1024 * 1024) throw new Error('主题包超过 8MB');
      return blob;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('主题包下载失败');
}
function onlinePreviewSources(item) {
  const raw = String(item?.preview || '').trim();
  if (!raw) return [];
  if (raw.startsWith('#') || raw.startsWith('data:')) return [raw];
  if (/^https?:\/\//i.test(raw)) {
    if (/^https:\/\/raw\.githubusercontent\.com\/maotoumao\/MusicFreeThemePacks\/v1\/prod\//i.test(raw)) {
      return [`https://gh-proxy.org/${raw}`, `https://hk.gh-proxy.org/${raw}`, raw];
    }
    return [raw];
  }
  const rel = raw.replace(/^\.?\//, '');
  const direct = THEME_RAW_BASE + rel;
  return [`https://gh-proxy.org/${direct}`, `https://hk.gh-proxy.org/${direct}`, `https://ghproxy.net/${direct}`, direct];
}
function onlinePreviewUrl(item) {
  return onlinePreviewSources(item)[0] || '';
}
function bindThemeShots(root) {
  if (!root) return;
  root.querySelectorAll('.pack-shot').forEach(img => {
    if (img.dataset.bound) return;
    img.dataset.bound = '1';
    img.addEventListener('error', () => {
      const srcs = String(img.dataset.pvSrcs || '').split('|').filter(Boolean);
      const next = Number(img.dataset.pvI || 0) + 1;
      if (next < srcs.length) {
        img.dataset.pvI = String(next);
        img.src = srcs[next];
      } else {
        img.classList.add('is-broken');
        img.closest('.pack-thumb')?.classList.add('shot-failed');
      }
    });
  });
}

async function loadOnlineThemes(force = false) {
  if (onlineThemesLoading || (onlineThemesLoaded && !force)) return;
  onlineThemesLoading = true;
  onlineThemesError = '';
  onlineThemeVisible = 12;
  renderOnlineThemeSection();
  try {
    const { base, themes } = await fetchOnlineThemeIndex();
    onlineThemes = themes.map(item => {
      const previewSources = onlinePreviewSources(item);
      return {
        ...item,
        id: String(item.id || item.packageName || ''),
        name: String(item.name || item.packageName || '未命名主题'),
        author: String(item.author || 'MusicFree 主题作者'),
        desc: String(item.description || item.name || ''),
        srcUrl: /^https?:\/\//i.test(String(item.themeUrl || '')) ? String(item.themeUrl) : base + String(item.themeUrl || ''),
        previewUrl: previewSources[0] || '',
        previewSources
      };
    }).filter(item => item.id && item.srcUrl);
    onlineThemesLoaded = true;
  } catch (e) {
    onlineThemesError = e?.message || '网络请求失败';
  } finally {
    onlineThemesLoading = false;
    renderOnlineThemeSection();
  }
}

function onlineThemeSummaryText() {
  if (!onlineThemesLoaded) return 'MusicFreeThemePacks · GPL-3.0，安装时从原仓库下载';
  const updates = onlineThemes.filter(t => {
    const installed = findInstalledOnlineTheme(t);
    return installed && t.version && compareThemeVersion(installed.version, t.version) < 0;
  }).length;
  return `MusicFreeThemePacks · 已加载 ${onlineThemes.length} 个${updates ? ` · ${updates} 个可更新` : ''}`;
}

function onlineThemeCards() {
  if (onlineThemesLoading) return '<div class="online-theme-empty">正在读取在线主题列表…</div>';
  if (onlineThemesError && !onlineThemes.length) return `<div class="online-theme-empty">加载失败：${esc(onlineThemesError)}<button class="mini-link" data-online-load>重试</button></div>`;
  if (!onlineThemes.length) return '<div class="online-theme-empty">点右上角「加载在线主题」，从 MusicFreeThemePacks 读取列表；安装时才会下载主题包。</div>';
  const list = onlineThemes.slice(0, onlineThemeVisible);
  const cards = list.map(item => {
    const installedTheme = findInstalledOnlineTheme(item);
    const hasUpdate = !!installedTheme && !!item.version && compareThemeVersion(installedTheme.version, item.version) < 0;
    const installed = !!installedTheme;
    const dynamic = /动态|dynamic/i.test(`${item.name || ''} ${Array.isArray(item.tags) ? item.tags.join(' ') : ''}`);
    const hue = themeHue(item.name);
    const pvA = `hsl(${hue} 72% 62%)`;
    const pvB = `hsl(${(hue + 58) % 360} 74% 56%)`;
    const gradient = item.previewUrl?.startsWith('#')
      ? `background:${esc(item.previewUrl)}`
      : `background:linear-gradient(135deg,${pvA},${pvB})`;
    const sources = (item.previewSources && item.previewSources.length)
      ? item.previewSources
      : (item.previewUrl ? [item.previewUrl] : []);
    const canImage = sources.length && !sources[0].startsWith('#') && !sources[0].startsWith('data:');
    const shot = canImage
      ? `<img class="pack-shot" src="${esc(sources[0])}" data-pv-srcs="${esc(sources.join('|'))}" data-pv-i="0" alt="" loading="lazy" decoding="async">`
      : '';
    const label = hasUpdate ? `可更新 v${esc(item.version)} · 点击更新` : installed ? '已安装 · 点击切换' : '安装';
    return `<button class="pack-card online-card ${installed ? 'installed' : ''} ${hasUpdate ? 'has-update' : ''} ${dynamic ? 'is-dynamic' : ''}" style="--pv-a:${pvA};--pv-b:${pvB}" data-online-install="${esc(item.id)}" title="${hasUpdate ? '有新版本，点击更新' : installed ? '已安装，点击切换' : '下载并应用'}">
      <span class="pack-thumb">
        <span class="pack-art" style="${gradient}"></span>
        ${shot}
        <span class="pack-sheen"></span>
        ${dynamic ? '<span class="pack-live-tag">动态</span>' : ''}
        ${themeEqMarkup()}
      </span>
      <span class="pack-copy"><strong>${esc(item.name)}</strong><em>${esc(item.author)}${item.version ? ' · v' + esc(item.version) : ''}</em><span class="pack-imported">${label}</span></span>
    </button>`;
  }).join('');
  const more = onlineThemes.length > onlineThemeVisible
    ? `<button class="online-theme-more mini-link" data-online-more>显示更多（还剩 ${onlineThemes.length - onlineThemeVisible} 个）</button>`
    : '';
  return cards + more;
}

function renderOnlineThemeSection() {
  const grid = document.getElementById('onlineThemeGrid');
  if (!grid) return;
  grid.innerHTML = onlineThemeCards();
  const btn = document.querySelector('[data-online-load]');
  if (btn) btn.textContent = onlineThemesLoaded ? '刷新' : '加载在线主题';
  const summary = document.getElementById('onlineThemeSummary');
  if (summary) summary.textContent = onlineThemeSummaryText();
  bindThemeShots(grid);
}

async function installOnlineTheme(id) {
  if (onlineInstallBusy) return;
  const item = onlineThemes.find(t => t.id === id);
  if (!item) return;
  const existing = findInstalledOnlineTheme(item);
  const hasUpdate = !!existing && !!item.version && compareThemeVersion(existing.version, item.version) < 0;
  if (existing && !hasUpdate) {
    state.appearance.pack = existing.id;
    state.appearance.followCover = false;
    applyAppearance();
    renderAppearanceModal();
    renderOnlineThemeSection();
    toast(`已切换到「${existing.name}」`);
    return;
  }
  onlineInstallBusy = id;
  toast(hasUpdate ? `正在更新「${item.name}」v${item.version}…` : `正在下载「${item.name}」…`);
  try {
    const blob = await fetchThemeBlob(item.srcUrl);
    const theme = await parseMfThemeZip(new File([blob], `${item.packageName || 'online'}.mftheme`));
    theme.id = existing?.id || theme.id || 'ct-' + uid();
    theme.packageName = item.packageName || theme.packageName || '';
    theme.onlineId = item.id;
    theme.author = item.author || theme.author || '';
    theme.version = item.version || theme.version || '';
    await stashThemeIframe(theme);
    const oldIndex = (state.customThemes || []).findIndex(t => t.id === theme.id || (item.packageName && t.packageName === item.packageName) || t.name === theme.name);
    const wasActive = state.appearance.pack === theme.id || (oldIndex >= 0 && state.appearance.pack === state.customThemes[oldIndex].id);
    if (oldIndex >= 0) state.customThemes[oldIndex] = theme;
    else state.customThemes = [...(state.customThemes || []), theme].slice(-12);
    await dbSetSetting('customThemes', state.customThemes);
    if (wasActive || !existing) {
      state.appearance.pack = theme.id;
      state.appearance.followCover = false;
      applyAppearance();
    }
    renderAppearanceModal();
    renderOnlineThemeSection();
    toast(`${hasUpdate ? '已更新' : '已安装'}${wasActive || !existing ? '并应用' : ''}「${theme.name}」${hasUpdate ? ' v' + item.version : ''}`);
  } catch (e) {
    toast('在线主题安装失败：' + (e.message || '网络异常'), true);
  } finally {
    onlineInstallBusy = '';
  }
}

function themeAccentPair(pack) {
  const accent = pack?.vars?.['--accent'] || (Array.isArray(pack?.accent) ? `hsl(${pack.accent[0]} ${pack.accent[1]}% ${pack.accent[2]}%)` : 'var(--accent)');
  const accent2 = pack?.vars?.['--accent-2'] || (Array.isArray(pack?.accent2) ? `hsl(${pack.accent2[0]} ${pack.accent2[1]}% ${pack.accent2[2]}%)` : 'var(--accent-2)');
  return { accent, accent2 };
}
function themeEqMarkup(extra = '') {
  return `<span class="pack-eq ${extra}" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>`;
}
function themeHue(name) {
  let h = 0;
  for (const ch of String(name || 'liuli')) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}
function appearanceHeroMarkup() {
  const pack = themePack(state.appearance.pack) || THEME_PACKS.liuli;
  const pair = themeAccentPair(pack);
  const rootAccent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || pair.accent;
  const rootAccent2 = getComputedStyle(document.documentElement).getPropertyValue('--accent-2').trim() || pair.accent2;
  const art = pack.image
    ? `background-image:linear-gradient(180deg,rgba(0,0,0,.08),rgba(0,0,0,.58)),url('${esc(pack.image)}')`
    : `background:linear-gradient(135deg,${rootAccent} 0%,${rootAccent2} 100%)`;
  const track = currentTrack();
  const cover = coverURL(track);
  const coverStyle = cover ? `background-image:url('${esc(cover)}')` : '';
  const subline = track
    ? `${esc(track.title)}${track.artist ? ' · ' + esc(track.artist) : ''}`
    : '等待播放 · 主题实时预览';
  return `<div class="appearance-hero" style="--pv-a:${esc(rootAccent)};--pv-b:${esc(rootAccent2)}">
    <span class="appearance-hero-art" style="${art}"></span>
    <span class="appearance-hero-veil"></span>
    <div class="appearance-hero-top"><span class="appearance-live"><i></i>实时预览</span><span>${pack.vars ? '导入主题' : '内置主题'} · ${state.appearance.followCover ? '跟随封面取色' : '固定主题主色'}</span></div>
    <div class="appearance-hero-main">
      <span class="appearance-hero-cover" style="${coverStyle}">${cover ? '' : '♪'}</span>
      <span class="appearance-hero-copy"><strong>${esc(pack.name)}</strong><em>${subline}</em><span>${esc(pack.desc)}</span></span>
      ${themeEqMarkup('appearance-hero-eq')}
    </div>
  </div>`;
}
function appearancePackCard(id) {
  const pack = themePack(id);
  if (!pack) return '';
  const active = state.appearance.pack === id;
  const { accent, accent2 } = themeAccentPair(pack);
  const preview = themeThumbSrc(pack);
  const art = preview
    ? `background-image:linear-gradient(180deg,rgba(0,0,0,.04),rgba(0,0,0,.5)),url('${esc(preview)}')`
    : `background:linear-gradient(135deg,${accent} 0%,${accent2} 100%)`;
  return `<button class="pack-card themed ${active ? 'active' : ''}" style="--pv-a:${esc(accent)};--pv-b:${esc(accent2)}" data-pack="${id}" title="${esc(pack.name)} · ${esc(pack.desc)}">
    <span class="pack-thumb">
      <span class="pack-art" style="${art}"></span>
      <span class="pack-sheen"></span>
      ${themeEqMarkup()}
    </span>
    <span class="pack-copy"><strong>${esc(pack.name)}</strong><em>${esc(pack.desc)}${pack.scheme === 'light' || pack.scheme === 'dark' ? ` · 固定${pack.scheme === 'light' ? '浅色' : '深色'}` : ''}</em>${pack.vars ? '<span class="pack-imported">导入主题</span>' : ''}</span>
    <span class="pack-tick">${active ? icon('check') : ''}</span>
  </button>`;
}

let coverShrinkBusy = false;
async function shrinkLibraryCovers() {
  if (coverShrinkBusy) return { changed: 0, saved: 0, total: 0 };
  const targets = state.tracks.filter(t => t.cover instanceof Blob && t.cover.size >= 8 * 1024);
  if (!targets.length) return { changed: 0, saved: 0, total: 0 };
  coverShrinkBusy = true;
  let changed = 0;
  let saved = 0;
  const batch = [];
  try {
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const before = t.cover;
      const after = await optimizeCoverBlob(before);
      if (after && after !== before && after.size < before.size) {
        saved += before.size - after.size;
        t.cover = after;
        batch.push(t);
        changed++;
      }
      if (batch.length >= 25) await dbBulkPut('tracks', batch.splice(0));
      if (i % 8 === 0) toast(`正在压缩曲库封面 ${i + 1}/${targets.length}`, false, 0);
    }
    if (batch.length) await dbBulkPut('tracks', batch);
  } catch (e) {
    console.warn('压缩曲库封面失败', e);
    toast('压缩中断，已经写回的封面会保留', true);
  } finally {
    coverShrinkBusy = false;
  }
  clearCoverCache();
  renderAll();
  return { changed, saved, total: targets.length };
}

function cachePanelText(info = {}) {
  const size = Number(info.size) || 0;
  const limit = Number(info.limitMB) || Number(state.cacheLimitMB) || 120;
  return `网页缓存 ${fmtBytes(size)} / 上限 ${limit} MB${size > limit * 1024 * 1024 ? ' · 暂停后自动回收' : ''}`;
}

async function refreshCachePanel(card) {
  const el = card?.querySelector?.('#optCache');
  if (!el) return;
  if (!window.liuliDesktop?.cacheInfo) {
    el.textContent = '网页缓存仅桌面版可管理';
    return;
  }
  try {
    const info = await window.liuliDesktop.cacheInfo();
    if (!info?.ok) throw new Error(info?.error || '读取失败');
    state.cacheLimitMB = Number(info.limitMB) || state.cacheLimitMB;
    el.textContent = cachePanelText(info);
    const sel = card.querySelector('#optCacheLimit');
    if (sel) sel.value = String(state.cacheLimitMB);
  } catch (e) {
    el.textContent = `网页缓存读取失败：${e.message || '未知错误'}`;
  }
}

async function applyHttpCacheLimit(mb) {
  const limit = [80, 120, 200, 500].includes(Number(mb)) ? Number(mb) : 120;
  state.cacheLimitMB = limit;
  saveSetting('cacheLimitMB', limit);
  if (!window.liuliDesktop?.setCacheLimit) return;
  try {
    const info = await window.liuliDesktop.setCacheLimit(limit);
    if (info?.ok) toast(`网页缓存上限已设为 ${limit} MB`);
  } catch (e) {
    toast(`缓存上限保存失败：${e.message || '未知错误'}`, true);
  }
}

function openOptionsModal() {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card options-card';
  const pack = themePack(state.appearance.pack);
  const perf = perfSnapshot();
  const webdavReady = !!downloadWebdavBase();
  const qLabels = { auto: '自动 · 推荐', lossless: '无损优先', high: '高音质', medium: '标准', low: '省流' };
  const dlLabels = { lossless: '无损优先', high: '高音质 320K', medium: '标准 128K', low: '省空间' };
  card.innerHTML = `
    <div class="options-head">
      <div><span class="options-kicker">QUICK OPTIONS</span><h3>选项中心</h3><p>播放、音质、歌词和性能集中管理；改动立即生效。</p></div>
      <span class="ai-pill">${esc(pack?.name || '琉璃紫')}</span>
    </div>

    <section class="options-section">
      <div class="options-section-head"><strong>播放</strong><em>${modeLabel()} · ${state.rate}×</em></div>
      <div class="options-seg" role="group" aria-label="播放模式">
        <button class="${state.mode === 'list' ? 'active' : ''}" data-opt-mode="list">列表循环</button>
        <button class="${state.mode === 'one' ? 'active' : ''}" data-opt-mode="one">单曲循环</button>
        <button class="${state.mode === 'shuffle' ? 'active' : ''}" data-opt-mode="shuffle">随机播放</button>
      </div>
      <label class="options-range"><span>播放速度</span><input id="optRate" type="range" min="0.5" max="2" step="0.05" value="${state.rate}" aria-label="播放速度"><b id="optRateVal">${state.rate}×</b></label>
      <label class="options-range"><span>音量</span><input id="optVolume" type="range" min="0" max="1" step="0.01" value="${state.muted ? 0 : state.volume}" aria-label="音量"><b id="optVolumeVal">${Math.round((state.muted ? 0 : state.volume) * 100)}%</b></label>
      <div class="options-hint">列表循环按顺序播完再回到第一首；单曲循环只重复当前这首；随机播放会打乱队列，适合长时间背景听歌。</div>
      <div class="options-switches">
        <label class="switch-line"><input type="checkbox" id="optCrossfade" ${state.crossfade ? 'checked' : ''}><span>切歌淡入淡出</span><em>换歌时交叉过渡，减少突兀</em></label>
        <label class="switch-line"><input type="checkbox" id="optGapless" ${state.gapless ? 'checked' : ''}><span>本地无缝播放</span><em>提前解码下一首，接缝更小</em></label>
      </div>
      <div class="options-hint mobile-hide">按 Ctrl+Alt+Q 呼出快速切歌小窗：显示当前歌名与封面，往下滑每次多加载 10 首，点击就直接切歌。</div>
      <div class="options-actions mobile-hide"><button class="mini-link" data-opt-open="quick">${icon('queue')}快速切歌 · Ctrl+Alt+Q</button><button class="mini-link" data-opt-reset>恢复播放默认</button></div>
    </section>

    <section class="options-section">
      <div class="options-section-head"><strong>快捷键</strong><em>点一下就能改</em></div>
      <div class="options-grid2" id="optKeys">
        ${KEY_ACTIONS.map(([act, label]) => `<button type="button" class="mini-link" data-key-act="${act}" style="justify-content:space-between;width:100%"><span>${label}</span><b style="margin-left:10px;opacity:.75;white-space:nowrap">${keyLabel(state.keymap[act] || DEFAULT_KEYMAP[act])}</b></button>`).join('')}
      </div>
      <div class="options-hint">点按钮后按新的键位；Esc 取消，Backspace 恢复这一项的默认值。一个键只绑一个动作，撞车时旧的那项会退回默认。</div>
      <div class="options-actions"><button class="mini-link" data-key-reset>全部恢复默认</button></div>
    </section>

    <section class="options-section">
      <div class="options-section-head"><strong>音质</strong><em>下一首生效</em></div>
      <label class="options-field"><span>在线播放音质</span>
        <select id="optQuality">${Object.entries(qLabels).map(([v, label]) => `<option value="${v}" ${state.mfQuality === v ? 'selected' : ''}>${label}</option>`).join('')}</select>
      </label>
      <div class="options-hint">自动会优先请求高音质；选“无损优先”会增加带宽和缓冲时间。下载音质仍单独使用下面的默认值。</div>
    </section>

    <section class="options-section mobile-hide">
      <div class="options-section-head"><strong>歌词</strong><em>${lyricsStyle.mode === 'text' ? '纯文字' : '完整面板'} · ${lyricRomaOn ? '音译已开' : '音译关闭'}</em></div>
      <div class="options-seg" role="group" aria-label="桌面歌词显示方式">
        <button class="${lyricsStyle.mode === 'panel' ? 'active' : ''}" data-opt-lyr="panel">完整面板</button>
        <button class="${lyricsStyle.mode === 'text' ? 'active' : ''}" data-opt-lyr="text">纯文字</button>
      </div>
      <div class="options-hint">${lyricsStyle.mode === 'text' ? '纯文字只显示歌词，透明度、颜色、行数和左右对齐仍可单独调。' : '完整面板会显示封面、歌名和控制条，适合放在桌面角落。'}</div>
      <div class="options-switches">
        <label class="switch-line"><input type="checkbox" id="optRoma" ${lyricRomaOn ? 'checked' : ''}><span>音译 / 罗马音</span><em>有音译歌词时自动显示</em></label>
      </div>
      <div class="options-shortcuts">
        <button data-opt-open="desktop">${icon('desktop')}<span>桌面歌词</span></button>
        <button data-opt-open="lyrics">${icon('lyrics')}<span>歌词外观 / 纯文字</span></button>
      </div>
    </section>

    <section class="options-section">
      <div class="options-section-head"><strong>性能与搜索</strong><em>${perf.heap}</em></div>
      <div class="options-switches">
        <label class="switch-line"><input type="checkbox" id="optLowMemory" ${state.lowMemory ? 'checked' : ''}><span>轻量模式</span><em>${COMPAT_MODE ? '旧系统或低配设备已自动开启，可手动关闭' : '关闭毛玻璃、动态光晕，降低 GPU / 内存占用'}</em></label>
        <label class="switch-line"><input type="checkbox" id="optThemeMotion" ${state.themeMotion !== false ? 'checked' : ''}><span>动态主题动画</span><em>关闭后用静态预览；最小化自动暂停</em></label>
        <label class="switch-line"><input type="checkbox" id="optAggregate" ${state.aggregateOnline ? 'checked' : ''}><span>聚合在线搜索</span><em>一次查询全部已安装音源</em></label>
      </div>
      <div class="options-stat" id="optPerf">${perf.cover}/${perf.coverLimit} 封面缓存 · ${perf.online}/${perf.onlineLimit} 在线结果 · ${perf.heap}</div>
      <div class="options-grid2">
        <label class="options-field"><span>网页缓存上限</span><select id="optCacheLimit">${[80, 120, 200, 500].map(n => `<option value="${n}" ${Number(state.cacheLimitMB) === n ? 'selected' : ''}>${n} MB</option>`).join('')}</select></label>
        <div class="options-actions"><button class="mini-link" data-opt-cache-clear>清理网页缓存</button></div>
      </div>
      <div class="options-stat" id="optCache">网页缓存读取中…</div>
      <div class="options-hint">网页缓存只存封面、在线试听和页面资源；超过上限会在暂停播放后自动回收，不影响曲库、本地封面和下载文件。</div>
      <div class="options-actions"><button class="mini-link" data-opt-trim>立即回收内存</button><button class="mini-link" data-opt-open="scene">${icon('game')}游戏 / 听歌模式</button></div>
    </section>

    <section class="options-section">
      <div class="options-section-head"><strong>下载默认</strong><em>${state.downloads.concurrency} 路并发</em></div>
      <div class="options-grid2">
        <label class="options-field"><span>下载音质</span><select id="optDlQuality">${Object.entries(dlLabels).map(([v, label]) => `<option value="${v}" ${state.downloads.quality === v ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        <label class="options-field"><span>并发任务</span><select id="optDlConcurrency">${[1, 2, 3].map(n => `<option value="${n}" ${Number(state.downloads.concurrency) === n ? 'selected' : ''}>${n} 路</option>`).join('')}</select></label>
      </div>
      <label class="switch-line"><input type="checkbox" id="optAutoWebdav" ${state.downloads.autoWebdav && webdavReady ? 'checked' : ''} ${webdavReady ? '' : 'disabled'}><span>完成后同步 WebDAV</span><em>${webdavReady ? '使用备份里配置的服务器' : '未配置 WebDAV，先到“备份 / 恢复”填写地址'}</em></label>
    </section>

    <section class="options-section">
      <div class="options-section-head"><strong>版本与更新</strong><em>v${APP_VERSION}</em></div>
      <div class="options-hint">${mobilePlatform() ? '手机端会先读静态更新清单，再同时测国内与海外线路，自动选最快的一条打开系统浏览器。' : '桌面端会测速并分片下载，失败自动切换线路。'}</div>
      <div class="options-actions"><button class="mini-link" data-opt-update>${icon('refresh')}检查更新</button></div>
    </section>

    <section class="options-section">
      <div class="options-section-head"><strong>更多设置</strong><em>快捷入口</em></div>
      <div class="options-shortcuts">
        <button data-opt-open="appearance">${icon('palette')}<span>外观主题</span></button>
        <button data-opt-open="connections">${icon('link')}<span>连接与记录</span></button>
        <button data-opt-open="downloads">${icon('import')}<span>下载队列</span></button>
        <button data-podcast-open>${icon('globe')}<span>播客 / 有声书</span></button>
      </div>
    </section>

    <div class="modal-actions options-foot">
      <button class="btn" data-close>关闭</button>
      <span>设置保存在本机，不上传</span>
    </div>`;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };

  card.querySelectorAll('[data-opt-mode]').forEach(btn => {
    btn.onclick = () => { setPlayMode(btn.dataset.optMode); openOptionsModal(); };
  });
  card.querySelectorAll('[data-key-act]').forEach(btn => {
    btn.onclick = () => {
      state.keyCapture = btn.dataset.keyAct;
      renderKeymapButtons();
    };
  });
  const keyReset = card.querySelector('[data-key-reset]');
  if (keyReset) keyReset.onclick = () => {
    state.keyCapture = '';
    state.keymap = { ...DEFAULT_KEYMAP };
    saveSetting('keymap', state.keymap);
    renderKeymapButtons();
    toast('快捷键已恢复默认');
  };
  const podOpen = card.querySelector('[data-podcast-open]');
  if (podOpen) podOpen.onclick = () => openPodcastModal();
  const rate = card.querySelector('#optRate');
  if (rate) {
    rate.oninput = () => {
      const v = Number(rate.value) || 1;
      setPlayRate(v, false, false);
      card.querySelector('#optRateVal').textContent = `${v}×`;
    };
    rate.onchange = () => {
      saveSetting('rate', state.rate);
      // 拖全局倍速时顺手丢掉当前这首自己的倍速，否则它会继续按旧值播，看起来像没生效
      const cur = currentTrack();
      if (cur && cur.rate != null) {
        delete cur.rate;
        if (!cur.remote) dbPut('tracks', cur).catch(() => {});
        applyTrackRate(cur);
      }
    };
  }
  const vol = card.querySelector('#optVolume');
  if (vol) vol.oninput = () => {
    const v = Number(vol.value);
    setVolume(v);
    card.querySelector('#optVolumeVal').textContent = `${Math.round(v * 100)}%`;
  };
  card.querySelector('#optCrossfade').onchange = e => setCrossfade(e.target.checked);
  card.querySelector('#optGapless').onchange = e => setGapless(e.target.checked);
  card.querySelector('#optQuality').onchange = e => {
    state.mfQuality = ['auto', 'lossless', 'high', 'medium', 'low'].includes(e.target.value) ? e.target.value : 'auto';
    saveSetting('mfQuality', state.mfQuality);
    renderNow();
    toast(`在线播放音质：${qLabels[state.mfQuality]}，下一首生效`);
  };
  card.querySelector('#optRoma').onchange = e => setLyricRoma(e.target.checked);
  card.querySelectorAll('[data-opt-lyr]').forEach(btn => {
    btn.onclick = () => {
      updateLyricsStyle({ mode: btn.dataset.optLyr });
      openOptionsModal();
      toast(btn.dataset.optLyr === 'text' ? '桌面歌词已切到纯文字：设置项仍可单独调整' : '桌面歌词已切回完整面板');
    };
  });
  card.querySelector('#optLowMemory').onchange = e => {
    state.lowMemory = !!e.target.checked;
    applyPerformanceMode();
    saveSetting('lowMemory', state.lowMemory);
    applyAppearance();
    toast(state.lowMemory ? '轻量模式已开启，动态主题已暂停' : '已恢复完整视觉效果');
    updateOptionsPerf();
  };
  const optThemeMotion = card.querySelector('#optThemeMotion');
  if (optThemeMotion) optThemeMotion.onchange = e => {
    state.themeMotion = !!e.target.checked;
    saveSetting('themeMotion', state.themeMotion);
    applyAppearance();
    toast(state.themeMotion ? '动态主题动画已开启' : '已切到静态预览，视频解码已暂停');
  };
  card.querySelector('#optAggregate').onchange = e => {
    state.aggregateOnline = !!e.target.checked;
    saveSetting('aggregateOnline', state.aggregateOnline);
    toast(state.aggregateOnline ? '聚合搜索已开启' : '已切回单音源搜索');
  };
  const saveDownloads = () => {
    state.downloads = {
      ...state.downloads,
      quality: ['lossless', 'high', 'medium', 'low'].includes(card.querySelector('#optDlQuality').value) ? card.querySelector('#optDlQuality').value : 'lossless',
      concurrency: clamp(Number(card.querySelector('#optDlConcurrency').value) || 2, 1, 3),
      autoWebdav: webdavReady && !!card.querySelector('#optAutoWebdav').checked
    };
    saveSetting('downloads', state.downloads);
  };
  ['#optDlQuality', '#optDlConcurrency', '#optAutoWebdav'].forEach(id => { card.querySelector(id).onchange = saveDownloads; });
  card.querySelector('[data-opt-trim]').onclick = () => { trimMemory(true); updateOptionsPerf(); toast('已回收离屏封面、在线结果与旧歌词'); };
  const cacheLimit = card.querySelector('#optCacheLimit');
  if (cacheLimit) cacheLimit.onchange = async e => {
    await applyHttpCacheLimit(e.target.value);
    refreshCachePanel(card);
  };
  const cacheClear = card.querySelector('[data-opt-cache-clear]');
  if (cacheClear) cacheClear.onclick = async () => {
    if (!window.liuliDesktop?.clearCache) { toast('仅桌面版可清理网页缓存', true); return; }
    cacheClear.disabled = true;
    try {
      const info = await window.liuliDesktop.clearCache();
      if (!info?.ok) throw new Error(info?.error || '清理失败');
      toast(`网页缓存已清理，释放 ${fmtBytes(info.freed || 0)}`);
    } catch (e) {
      toast(`清理失败：${e.message || '未知错误'}`, true);
    } finally {
      cacheClear.disabled = false;
      refreshCachePanel(card);
    }
  };
  refreshCachePanel(card);
  card.querySelector('[data-opt-reset]').onclick = () => {
    setPlayMode('list', false);
    setPlayRate(1, false);
    setCrossfade(true, false);
    setGapless(true, false);
    openOptionsModal();
    toast('播放选项已恢复默认：列表循环 · 1× · 淡入淡出 · 无缝');
  };
  const go = { appearance: openAppearanceModal, lyrics: openLyricsStyleModal, desktop: openDesktopLyrics, quick: openQuickPanel, scene: openSceneModal, connections: openConnectionsModal, downloads: openDownloadsModal };
  card.querySelectorAll('[data-opt-update]').forEach(btn => {
    btn.onclick = () => { close(); checkForUpdates(true); };
  });
  card.querySelectorAll('[data-opt-open]').forEach(btn => {
    btn.onclick = () => {
      const fn = go[btn.dataset.optOpen];
      if (!fn) return;
      $('modal').hidden = true;
      card.className = 'modal-card';
      fn();
    };
  });

  function updateOptionsPerf() {
    const el = card.querySelector('#optPerf');
    if (!el) return;
    const snap = perfSnapshot();
    el.textContent = `${snap.cover}/${snap.coverLimit} 封面缓存 · ${snap.online}/${snap.onlineLimit} 在线结果 · ${snap.heap}`;
  }
}

async function openAppearanceModal() {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card appearance-card';
  card.innerHTML = '<div class="online-theme-empty">正在准备主题预览…</div>';
  await ensureThemeThumbs();
  renderAppearanceModal(card);
  if (!onlineThemesLoaded && !onlineThemesLoading) loadOnlineThemes(true).catch(() => {});
}

function tuneMemoryCaches() {
  coverLimit = COMPAT_MODE ? 16 : state.lowMemory ? 22 : 36;
  onlineLimit = COMPAT_MODE ? 120 : state.lowMemory ? 160 : 260;
  coverDataLimit = COMPAT_MODE ? 4 : state.lowMemory ? 6 : 10;
  if (coverURLs.size > coverLimit) scheduleCoverTrim();
  if (onlineMap.size > onlineLimit) pruneOnlineMap();
}

let lastMemoryTrim = 0;
/* 主动回收：视图切换、长时间播放后把离屏封面、在线结果和旧歌词从内存里放掉。
   只回收「当前页面没有引用」的对象，不会让正在显示的内容变空。 */
function trimMemory(force = false) {
  const now = Date.now();
  if (!force && now - lastMemoryTrim < 8000) return;
  lastMemoryTrim = now;
  trimCoverCache();
  if (onlineMap.size > onlineLimit) pruneOnlineMap();
  if (!state.playing && remoteLyricsCache.size > 10) {
    const keep = [...remoteLyricsCache.keys()].slice(-8);
    for (const key of [...remoteLyricsCache.keys()]) if (!keep.includes(key)) remoteLyricsCache.delete(key);
  }
}

function memoryPressureTick() {
  const mem = performance.memory;
  if (!mem || document.hidden) return;
  const budget = (state.lowMemory ? 96 : 160) * 1048576;
  if (mem.usedJSHeapSize > budget) trimMemory(true);
}

function applyPerformanceMode() {
  document.documentElement.dataset.perf = state.lowMemory ? 'low' : 'full';
  tuneMemoryCaches();
}

/* 窗口藏到后台 / 最小化时，连 CSS 动画一起停掉：
   低端机放在后台也不再持续吃 CPU 和电，回到前台立刻恢复。 */
function syncIdleClass() {
  const root = document.documentElement;
  if (!root) return;
  root.classList.toggle('idle', !!document.hidden);
}
try {
  document.addEventListener('visibilitychange', syncIdleClass);
  syncIdleClass();
} catch (e) { /* 老内核没有 visibilitychange 也不影响主流程 */ }

/* 老系统 / 低配机第一次自动降级时说明一次，之后不再打扰。 */
function noticeAutoLite() {
  try {
    if (!COMPAT_MODE) return;
    const key = 'liuli-auto-lite-notice';
    if (localStorage.getItem(key) === APP_VERSION) return;
    localStorage.setItem(key, APP_VERSION);
    setTimeout(() => {
      toast('这台机器配置偏老，已自动切到省资源模式；在「选项 · 性能与搜索」里可以改回完整效果', false, 7000);
    }, 2600);
  } catch (e) { /* 无痕模式下 localStorage 不可写，静默跳过 */ }
}

function perfSnapshot() {
  const mem = performance.memory || null;
  const heap = mem ? `JS 堆 ${(mem.usedJSHeapSize / 1048576).toFixed(1)} MB` : 'JS 堆 不可用';
  return { cover: coverURLs.size, online: onlineMap.size, heap, coverLimit, onlineLimit, deviceMemory: DEVICE_MEMORY_GB, cpu: CPU_CORES, compatMode: COMPAT_MODE, lowMemory: state.lowMemory };
}

function importedThemeManageMarkup() {
  const list = state.customThemes || [];
  if (!list.length) return '';
  const rows = list.map(t => {
    const dynamic = themeIsDynamic(t);
    const missing = dynamic && !t.iframe && !t.iframeKey;
    return `<div class="theme-manage-row">
      <span class="tm-copy"><strong>${esc(t.name)}</strong><em>${dynamic ? '动态' : '静态'} · ${formatThemeBytes(themeSizeOf(t))}${t.author ? ' · ' + esc(t.author) : ''}${missing ? ' · 需要补全' : ''}</em></span>
      <span class="tm-actions">${missing ? `<button class="mini-link" data-theme-repair="${esc(t.id)}">补全</button>` : ''}<button class="mini-link danger" data-theme-del="${esc(t.id)}">删除</button></span>
    </div>`;
  }).join('');
  return `<div class="theme-manage-box">
    <div class="theme-manage-head"><div><strong>已导入主题</strong><span>动态视频/脚本单独存在本机，不写进备份；换机器后点“补全”重新下载。</span></div><em>${list.length} 个</em></div>
    <div class="theme-manage-list">${rows}</div>
  </div>`;
}

function renderAppearanceModal(card = $('modalCard')) {
  if (!card) return;
  const ap = state.appearance;
  const activePack = themePack(ap.pack) || THEME_PACKS.liuli;
  const schemeHint = activePack.scheme === 'light' || activePack.scheme === 'dark'
    ? `当前主题固定${activePack.scheme === 'light' ? '浅色' : '深色'}，顶部明暗切换会以主题包为准。`
    : '';
  card.className = 'modal-card appearance-card';
  card.innerHTML = `
    <div class="appearance-head">
      <div><h3>外观主题</h3><p>先看实时预览，再选主题；主题包会固定主色与氛围背景，动态频谱会跟着主题呼吸。${schemeHint ? ` ${schemeHint}` : ''}</p></div>
      <span class="appearance-preview" style="--pv-a:${esc(getComputedStyle(document.documentElement).getPropertyValue('--accent').trim())};--pv-b:${esc(getComputedStyle(document.documentElement).getPropertyValue('--accent-2').trim())}"></span>
    </div>
    ${appearanceHeroMarkup()}
    <div class="pack-grid">${allThemePacks().map(p => appearancePackCard(p.id)).join('')}</div>
    <div class="online-theme-box">
      <div class="online-theme-head">
        <div><strong>在线主题广场</strong><span id="onlineThemeSummary">${onlineThemeSummaryText()}</span></div>
        <button class="mini-link" data-online-load>${onlineThemesLoaded ? '刷新' : '加载在线主题'}</button>
      </div>
      <div class="online-theme-grid" id="onlineThemeGrid">${onlineThemeCards()}</div>
    </div>
    <div class="theme-import-row">
      <button class="mini-link" data-theme-import>${icon('import')}导入 .mftheme / .css</button>
      ${(state.customThemes || []).length ? '<button class="mini-link danger" data-theme-clear>清除导入主题</button>' : ''}
      <input type="file" id="apThemeFile" accept=".mftheme,.json,.css,text/css,application/json" hidden>
    </div>
    ${importedThemeManageMarkup()}
    <div class="appearance-switches">
      <label class="switch-line"><input type="checkbox" id="apFollowCover" ${ap.followCover ? 'checked' : ''}><span>播放时跟随封面取色</span><em>关闭后保持主题包主色</em></label>
      <label class="switch-line"><input type="checkbox" id="apThemeMotion" ${state.themeMotion !== false ? 'checked' : ''}><span>动态主题动画</span><em>关闭后用静态预览；窗口最小化时自动暂停视频解码</em></label>
    </div>
    <div class="custom-bg-box">
      <div class="custom-bg-head"><strong>自定义背景</strong><span>${ap.bgImage ? '已设置图片' : '可选 · 本地保存，不上传'}</span></div>
      <div class="custom-bg-tools">
        <button class="mini-link" data-appearance-upload>${icon('import')}上传图片</button>
        ${ap.bgImage ? '<button class="mini-link danger" data-appearance-clear>清除图片</button>' : ''}
        <input type="file" id="apBgFile" accept="image/*" hidden>
      </div>
      <label class="range-line"><span>背景浓度</span><input type="range" id="apBgOpacity" min="0.15" max="0.9" step="0.05" value="${ap.bgOpacity}"><b>${Math.round(ap.bgOpacity * 100)}%</b></label>
      <label class="range-line"><span>虚化程度</span><input type="range" id="apBgBlur" min="8" max="110" step="2" value="${ap.bgBlur}"><b>${ap.bgBlur}px</b></label>
    </div>
    <div class="perf-box">
      <div class="perf-head">
        <div><strong>性能与缓存</strong><span>封面和在线结果只留在内存里，随时可清，不动音乐库与歌单。</span></div>
        <em>${perfSnapshot().heap}</em>
      </div>
      <label class="switch-line"><input type="checkbox" id="apLowMemory" ${state.lowMemory ? 'checked' : ''}><span>轻量模式</span><em>${COMPAT_MODE ? '旧系统或低配设备已自动开启，可手动关闭' : '关闭毛玻璃、封面模糊与动态光晕，降低 GPU / 内存占用'}</em></label>
      <div class="perf-grid">
        <div><span>封面缓存</span><b>${perfSnapshot().cover} 张</b></div>
        <div><span>在线结果</span><b>${perfSnapshot().online} 条</b></div>
        <div><span>自动回收上限</span><b>${coverLimit} 张 / 在线 ${onlineLimit} 条</b></div>
      </div>
      <div class="perf-actions">
        <button class="mini-link" data-shrink-covers>${icon('disc')}压缩曲库封面</button>
        <button class="mini-link" data-clear-cover>${icon('trash')}清理封面缓存</button>
        <button class="mini-link" data-clear-online>${icon('refresh')}清理在线结果</button>
      </div>
    </div>
    <div class="appearance-foot"><button class="mini-link" data-appearance-reset>恢复默认</button><span>主题包背景为内置抽象图；自定义图片只保存在本机 IndexedDB。</span></div>
    <div class="modal-actions"><button class="btn primary" data-close>完成</button></div>`;
  card.querySelector('[data-close]').onclick = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelectorAll('[data-pack]').forEach(btn => btn.onclick = () => {
    state.appearance.pack = btn.dataset.pack;
    state.appearance.followCover = false;
    applyAppearance();
    renderAppearanceModal();
  });
  const onlineLoad = card.querySelector('[data-online-load]');
  if (onlineLoad) onlineLoad.onclick = () => loadOnlineThemes(true);
  const onlineGrid = card.querySelector('#onlineThemeGrid');
  if (onlineGrid) onlineGrid.onclick = e => {
    const install = e.target.closest('[data-online-install]');
    if (install) { installOnlineTheme(install.dataset.onlineInstall); return; }
    if (e.target.closest('[data-online-more]')) { onlineThemeVisible += 12; renderOnlineThemeSection(); return; }
    if (e.target.closest('[data-online-load]')) loadOnlineThemes(true);
  };
  const themeFile = card.querySelector('#apThemeFile');
  const themeImport = card.querySelector('[data-theme-import]');
  if (themeImport && themeFile) {
    themeImport.onclick = () => themeFile.click();
    themeFile.onchange = () => { const f = themeFile.files?.[0]; themeFile.value = ''; if (f) importThemeFile(f); };
  }
  const themeClear = card.querySelector('[data-theme-clear]');
  if (themeClear) themeClear.onclick = async () => {
    const ok = await confirmModal('清除导入主题？', '只会删除你自己导入的主题文件，内置主题和音乐库不受影响。');
    if (!ok) return;
    await Promise.all((state.customThemes || []).map(t => removeThemeAsset(t.id)));
    state.customThemes = [];
    await dbSetSetting('customThemes', state.customThemes);
    if (!THEME_PACKS[state.appearance.pack]) state.appearance.pack = 'liuli';
    applyAppearance();
    renderAppearanceModal();
    toast('已清除导入主题');
  };
  card.querySelector('#apFollowCover').onchange = e => {
    state.appearance.followCover = !!e.target.checked;
    applyAppearance();
  };
  const themeMotion = card.querySelector('#apThemeMotion');
  if (themeMotion) themeMotion.onchange = e => {
    state.themeMotion = !!e.target.checked;
    saveSetting('themeMotion', state.themeMotion);
    applyAppearance();
    toast(state.themeMotion ? '动态主题动画已开启' : '已切到静态预览，视频解码已暂停');
  };
  card.querySelectorAll('[data-theme-del]').forEach(btn => btn.onclick = async () => {
    const id = btn.dataset.themeDel;
    const theme = (state.customThemes || []).find(t => t.id === id);
    if (!theme || !(await confirmModal('删除这个主题？', `「${theme.name}」和它的动态资源会从本机删除，音乐库不受影响。`))) return;
    state.customThemes = (state.customThemes || []).filter(t => t.id !== id);
    await removeThemeAsset(id);
    await dbSetSetting('customThemes', state.customThemes);
    if (state.appearance.pack === id) state.appearance.pack = 'liuli';
    applyAppearance();
    renderAppearanceModal();
    renderOnlineThemeSection();
    toast(`已删除「${theme.name}」`);
  });
  card.querySelectorAll('[data-theme-repair]').forEach(btn => btn.onclick = () => {
    const theme = (state.customThemes || []).find(t => t.id === btn.dataset.themeRepair);
    if (theme) queueLegacyThemeRepair(theme);
  });
  card.querySelector('[data-appearance-upload]').onclick = () => card.querySelector('#apBgFile')?.click();
  card.querySelector('#apBgFile').onchange = e => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (!/^image\//.test(f.type)) { toast('请选择图片文件', true); return; }
    if (f.size > 6 * 1024 * 1024) { toast('图片超过 6MB，请先压缩', true); return; }
    const reader = new FileReader();
    reader.onload = () => {
      state.appearance.bgImage = String(reader.result || '');
      applyAppearance();
      renderAppearanceModal();
      toast('背景已更新');
    };
    reader.onerror = () => toast('读取图片失败', true);
    reader.readAsDataURL(f);
  };
  const clear = card.querySelector('[data-appearance-clear]');
  if (clear) clear.onclick = () => { state.appearance.bgImage = ''; applyAppearance(); renderAppearanceModal(); toast('已清除自定义背景'); };
  const opacity = card.querySelector('#apBgOpacity');
  if (opacity) {
    opacity.oninput = () => { state.appearance.bgOpacity = Number(opacity.value) || .6; applyPalette(currentTrack()); opacity.closest('.range-line').querySelector('b').textContent = `${Math.round(state.appearance.bgOpacity * 100)}%`; };
    opacity.onchange = () => saveSetting('appearance', state.appearance);
  }
  const blur = card.querySelector('#apBgBlur');
  if (blur) {
    blur.oninput = () => { state.appearance.bgBlur = Number(blur.value) || 46; applyPalette(currentTrack()); blur.closest('.range-line').querySelector('b').textContent = `${state.appearance.bgBlur}px`; };
    blur.onchange = () => saveSetting('appearance', state.appearance);
  }
  const low = card.querySelector('#apLowMemory');
  if (low) low.onchange = () => {
    state.lowMemory = !!low.checked;
    applyPerformanceMode();
    saveSetting('lowMemory', state.lowMemory);
    applyAppearance();
    toast(state.lowMemory ? '轻量模式已开启，动态主题已暂停' : '已恢复完整视觉效果');
    renderAppearanceModal();
  };
  const shrinkCovers = card.querySelector('[data-shrink-covers]');
  if (shrinkCovers) shrinkCovers.onclick = async () => {
    if (coverShrinkBusy) { toast('正在压缩封面，请稍候', true); return; }
    const ok = await confirmModal('压缩曲库封面？', '会把大于 24KB 的本地封面缩到最长边 720px 的 WebP，原图不保留；列表、详情和桌面歌词仍会清晰。');
    if (!ok) return;
    const r = await shrinkLibraryCovers();
    renderAppearanceModal();
    toast(r.total ? `已压缩 ${r.changed} 张封面，节省 ${fmtBytes(r.saved)}` : '曲库封面已经足够小，没有需要压缩的');
  };
  const clearCover = card.querySelector('[data-clear-cover]');
  if (clearCover) clearCover.onclick = () => {
    clearCoverCache();
    renderAppearanceModal();
    toast('封面缓存已清理');
  };
  const clearOnline = card.querySelector('[data-clear-online]');
  if (clearOnline) clearOnline.onclick = () => {
    const keep = new Set([state.currentId, ...(state.queue || []), ...(state.onlineList || []).map(t => t.id)].filter(Boolean));
    for (const id of [...onlineMap.keys()]) if (!keep.has(id)) onlineMap.delete(id);
    renderAppearanceModal();
    toast('在线结果缓存已清理');
  };
  card.querySelector('[data-appearance-reset]').onclick = () => {
    state.appearance = { ...DEFAULT_APPEARANCE };
    applyAppearance();
    renderAppearanceModal();
    toast('已恢复默认外观');
  };
  $('modal').onclick = e => { if (e.target === $('modal')) { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; } };
  bindThemeShots(card);
}

/* ---------------- 统一定时器 ----------------
 * 以前常驻 6 个 setInterval（240ms 歌词推送、1s 睡眠检查、10s 统计、15s 内存压力、
 * 30s 在线状态、5min 记录冲刷），每个都单独唤醒主线程；安卓上后台唤醒尤其费电。
 * 现在合成一个 250ms 心跳，按各自周期派发。 */
const heartbeat = (() => {
  const tasks = [];
  let timer = 0;
  function add(ms, fn, opts = {}) {
    tasks.push({ ms: Math.max(200, ms), fn, background: opts.background !== false, last: 0 });
  }
  function start() {
    if (timer) return;
    timer = setInterval(() => {
      const now = Date.now();
      const hidden = document.hidden;
      for (let i = 0; i < tasks.length; i++) {
        const task = tasks[i];
        if (hidden && !task.background) continue;
        if (now - task.last < task.ms) continue;
        task.last = now;
        try { task.fn(); } catch (e) { console.warn('[heartbeat]', e); }
      }
    }, 250);
  }
  return { add, start };
})();

/* ---------------- 循环 ---------------- */
let loopLast = 0;
let progressLast = 0;
let loopRaf = 0;
function kickLoop() {
  if (loopRaf) return;
  loopRaf = requestAnimationFrame(loop);
}
function loop(ts = 0) {
  // 主窗口收进托盘 / 最小化后不再画频谱与进度，音频继续播。
  if (document.hidden) { loopRaf = 0; return; }
  // 进度条 30fps 已经足够顺滑，避免 60fps 反复写 DOM 和算歌词。
  if (state.playing && ts - progressLast >= 33) {
    progressLast = ts;
    updateProgress();
  }
  // 频谱只在歌词页可见时画，切到 30fps，省电也省 CPU
  if (state.overlay && ts - loopLast >= 33) {
    loopLast = ts;
    if (state.stage) drawStage(); else drawSpectrum();
  }
  // 暂停且不在歌词页时完全停掉 rAF，不再空转。
  loopRaf = (state.playing || state.overlay) ? requestAnimationFrame(loop) : 0;
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  updateProgress();
  pushLyricsState(true);
  if (state.playing || state.overlay) kickLoop();
});

/* ---------------- 启动 ---------------- */
/* ---- 老内核兜底：flex gap（Chrome/Safari 14.1 以下对 flex 容器的 gap 无效） ---- */
function flexGapSupported() {
  try {
    const probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:absolute;left:-9999px;top:0;display:flex;flex-direction:row;column-gap:8px;height:0;overflow:hidden';
    const a = document.createElement('i'); a.style.cssText = 'width:10px;height:1px;flex:0 0 auto';
    const b = document.createElement('i'); b.style.cssText = 'width:10px;height:1px;flex:0 0 auto';
    probe.appendChild(a); probe.appendChild(b);
    (document.body || document.documentElement).appendChild(probe);
    const ok = probe.offsetWidth >= 27;
    probe.parentNode.removeChild(probe);
    return ok;
  } catch (e) { return true; }
}

function flexGapLength(value) {
  const m = /^(-?[\d.]+)(px|r?em|%)?$/.exec(String(value == null ? '' : value).trim());
  if (!m) return '';
  const n = parseFloat(m[1]);
  if (!isFinite(n) || n === 0) return '';
  return n + (m[2] || 'px');
}

/* 把样式表里所有 flex 容器的 gap 换算成子元素的 margin，只对缺 gap 的内核生效。
   返回生成的规则条数；force=true 时无视能力检测强制生成（诊断用）。 */
function installFlexGapFallback(force) {
  const root = document.documentElement;
  if (!root) return 0;
  if (root.classList.contains('nofg')) return 0;
  if (!force && flexGapSupported()) return 0;
  root.classList.add('nofg');
  const out = [];
  const rule = (cond, sel, body) => {
    const sels = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
    if (!sels.length) return;
    const scoped = sels.map((s) => 'html.nofg ' + s).join(',') + '{' + body + '}';
    out.push(cond ? '@media ' + cond + '{' + scoped + '}' : scoped);
  };
  const walk = (list, cond) => {
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      if (r.cssRules && typeof r.conditionText === 'string') {
        walk(r.cssRules, cond ? cond + ' and ' + r.conditionText : r.conditionText);
        continue;
      }
      const st = r.style;
      if (!st || !r.selectorText) continue;
      const display = st.getPropertyValue('display');
      if (display !== 'flex' && display !== 'inline-flex') continue;
      const imp = st.getPropertyPriority('gap') ? ' !important' : '';
      const gap = String(st.getPropertyValue('gap') || '').trim();
      const parts = gap.split(/\s+/).filter(Boolean);
      let rowRaw = st.getPropertyValue('row-gap');
      let colRaw = st.getPropertyValue('column-gap');
      if (parts.length) {
        if (!rowRaw) rowRaw = parts[0];
        if (!colRaw) colRaw = parts[1] || parts[0];
      }
      const rowGap = flexGapLength(rowRaw);
      const colGap = flexGapLength(colRaw);
      if (!rowGap && !colGap) continue;
      const dir = String(st.getPropertyValue('flex-direction') || 'row');
      const wraps = String(st.getPropertyValue('flex-wrap') || '').indexOf('wrap') >= 0;
      const body = [];
      if (dir.indexOf('column') === 0) {
        if (rowGap) body.push('margin-top:' + rowGap + imp);
        if (colGap) body.push('margin-left:0');
      } else {
        if (colGap) body.push(dir.indexOf('reverse') >= 0 ? 'margin-right:' + colGap + imp : 'margin-left:' + colGap + imp);
        if (wraps && rowGap) body.push('margin-top:' + rowGap + imp);
      }
      if (!body.length) continue;
      rule(cond, r.selectorText + ' > *:not(:first-child)', body.join(';'));
    }
  };
  const sheets = document.styleSheets;
  for (let i = 0; i < sheets.length; i++) {
    let list = null;
    try { list = sheets[i].cssRules; } catch (e) { continue; }
    if (list) { try { walk(list, ''); } catch (e) { /* 单张表异常不影响其他表 */ } }
  }
  if (!out.length) return 0;
  const el = document.createElement('style');
  el.id = 'liuli-flex-gap-fallback';
  el.textContent = out.join('\n');
  (document.head || root).appendChild(el);
  return out.length;
}

try { window.__liuliFlexGap = { supported: flexGapSupported, install: installFlexGapFallback }; } catch (e) { /* 诊断挂点失败可忽略 */ }

/* ---- 双布局：手机端走手机音乐 App 的形态，电脑端保持桌面布局 ---- */
const uiMobileQuery = typeof window.matchMedia === 'function'
  ? window.matchMedia('(max-width: 900px), (pointer: coarse)')
  : null;
function isUiMobile() {
  return !!((uiMobileQuery && uiMobileQuery.matches) || window.innerWidth <= 900);
}
function syncUiMode() {
  const mobile = isUiMobile();
  const root = document.documentElement;
  root.classList.toggle('ui-mobile', mobile);
  root.classList.toggle('ui-desktop', !mobile);
  if (!mobile && document.body) document.body.classList.remove('drawer-open');
}
try { syncUiMode(); } catch (e) { /* 首帧前先把布局类挂上，避免闪一下桌面布局 */ }
try {
  if (uiMobileQuery) {
    const onMedia = () => syncUiMode();
    if (typeof uiMobileQuery.addEventListener === 'function') uiMobileQuery.addEventListener('change', onMedia);
    else if (typeof uiMobileQuery.addListener === 'function') uiMobileQuery.addListener(onMedia);
  }
  let uiResizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(uiResizeTimer);
    uiResizeTimer = setTimeout(syncUiMode, 120);
  }, { passive: true });
} catch (e) { /* 老内核不接受 options 参数也不影响布局 */ }

async function boot() {
  applyTheme();
  installFlexGapFallback();
  syncUiMode();
  loadPluginHealth();
  try { localStorage.removeItem('liuli-plex-client-id'); } catch (e) { /* 已移除的 Plex 授权残留 */ }
  let savedSettings = {};
  try {
    await openDB();
  } catch (e) {
    toast('本地数据库不可用，导入的音乐将无法保存（请用 http:// 打开，而不是直接双击文件）', true, 6000);
  }
  try {
    const [tracks, playlists, settings] = await Promise.all([
      dbAll('tracks'), dbAll('playlists'), dbGetSettings()
    ]);
    savedSettings = settings || {};
    if (settings?.musicServers) dbSetSetting('musicServers', []).catch(() => {});
    state.tracks = tracks || [];
    state.playlists = playlists || [];
    state.tracks.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));

    if (settings.theme) state.theme = settings.theme;
    if (settings.sort) { state.sort = settings.sort; $('sort').value = settings.sort; }
    if (['recent', 'name', 'artist', 'plays', 'count'].includes(settings.wallSort)) state.wallSort = settings.wallSort;
    if (settings.mode) state.mode = settings.mode;
    if (settings.keymap && typeof settings.keymap === 'object') {      const merged = { ...DEFAULT_KEYMAP };
      for (const act of Object.keys(DEFAULT_KEYMAP)) {
        const v = settings.keymap[act];
        if (typeof v === 'string' && v.trim() && v.length <= 24) merged[act] = v.trim();
      }
      state.keymap = merged;
    }
    if (Array.isArray(settings.podcasts)) {
      state.podcasts = settings.podcasts
        .filter(f => f && typeof f.url === 'string' && /^https?:\/\//i.test(f.url))
        .slice(0, 60)
        .map(f => ({ url: f.url, title: String(f.title || ''), image: String(f.image || ''), addedAt: Number(f.addedAt) || Date.now() }));
    }
    if (['album', 'artist', 'folder'].includes(settings.browseMode)) state.browseMode = settings.browseMode;
    if (typeof settings.volume === 'number') state.volume = settings.volume;
    if (settings.rate) state.rate = settings.rate;
    if (settings.lastId) state.currentId = settings.lastId;
    pendingLastTrack = normalizeLastTrack(settings.lastTrack);
    if (pendingLastTrack && pendingLastTrack.id !== state.currentId) pendingLastTrack = null;
    if (Array.isArray(settings.eqGains) && settings.eqGains.length === EQ_BANDS.length) state.eqGains = settings.eqGains.slice();
    else if (Array.isArray(settings.eqGains) && settings.eqGains.length === 8) state.eqGains = [0, ...settings.eqGains, 0];
    if (settings.eqPreset) state.eqPreset = settings.eqPreset;
    if (typeof settings.eqEnabled === 'boolean') state.eqEnabled = settings.eqEnabled;
    if (typeof settings.rgEnabled === 'boolean') state.rgEnabled = settings.rgEnabled;
    if (typeof settings.skipSilence === 'boolean') state.skipSilence = settings.skipSilence;
    if (typeof settings.loudNorm === 'boolean') state.loudNorm = settings.loudNorm;
    if (Array.isArray(settings.searchHistory)) state.searchHistory = settings.searchHistory.filter(v => typeof v === 'string' && v.trim()).slice(0, 8);
    if (Array.isArray(settings.paraEq)) {
      state.paraEq = settings.paraEq
        .filter(f => f && typeof f === 'object')
        .slice(0, 12)
        .map(f => ({
          type: ['PK', 'LS', 'HS'].includes(String(f.type || '').toUpperCase()) ? String(f.type).toUpperCase() : 'PK',
          fc: clamp(Number(f.fc) || 1000, 20, 20000),
          gain: clamp(Number(f.gain) || 0, -18, 18),
          q: clamp(Number(f.q) || 0.7, 0.1, 12)
        }));
    }
    if (settings.webdav && typeof settings.webdav === 'object') {
      state.webdav = {
        url: String(settings.webdav.url || ''),
        user: String(settings.webdav.user || ''),
        pass: String(settings.webdav.pass || ''),
        file: String(settings.webdav.file || 'liuli-backup.json')
      };
    }
    if (settings.downloads && typeof settings.downloads === 'object') {
      state.downloads = {
        dir: String(settings.downloads.dir || ''),
        template: String(settings.downloads.template || '{artist} - {title}'),
        concurrency: clamp(Number(settings.downloads.concurrency) || 2, 1, 3),
        quality: ['lossless', 'high', 'medium', 'low'].includes(settings.downloads.quality) ? settings.downloads.quality : 'lossless',
        embedCover: settings.downloads.embedCover !== false,
        embedLyrics: settings.downloads.embedLyrics !== false,
        autoWebdav: !!settings.downloads.autoWebdav,
        webdavDir: String(settings.downloads.webdavDir || 'liuli-music')
      };
    }
    if (Array.isArray(settings.customThemes)) {
      state.customThemes = settings.customThemes.filter(t => t && t.id && (t.vars || t.image || t.iframe || t.iframeKey || Number(t.iframeBytes))).slice(-12).map(t => ({
        id: String(t.id), name: String(t.name || '导入主题').slice(0, 32),
        desc: String(t.desc || '导入主题').slice(0, 60), version: String(t.version || '').slice(0, 24),
        packageName: String(t.packageName || '').slice(0, 80), author: String(t.author || '').slice(0, 40),
        vars: t.vars && typeof t.vars === 'object' ? t.vars : {},
        image: /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(String(t.image || '')) ? String(t.image) : '',
        thumb: /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(String(t.thumb || '')) ? String(t.thumb) : '',
        iframe: String(t.iframe || '').slice(0, THEME_IFRAME_STORE_LIMIT), iframeBytes: Number(t.iframeBytes) || 0, iframeKey: String(t.iframeKey || '').slice(0, 80), scheme: t.scheme === 'light' || t.scheme === 'dark' ? t.scheme : '', createdAt: Number(t.createdAt) || 0
      }));
      await migrateThemeAssets();
    }
    if (typeof settings.themeMotion === 'boolean') state.themeMotion = settings.themeMotion;
    if (settings.appearance && typeof settings.appearance === 'object') {
      const pack = (THEME_PACKS[settings.appearance.pack] || state.customThemes.some(t => t.id === settings.appearance.pack)) ? settings.appearance.pack : 'liuli';
      state.appearance = {
        pack,
        followCover: settings.appearance.followCover !== false,
        bgImage: String(settings.appearance.bgImage || ''),
        bgOpacity: clamp(Number(settings.appearance.bgOpacity) || .6, .15, .9),
        bgBlur: clamp(Number(settings.appearance.bgBlur) || 46, 6, 120)
      };
    }
    if (typeof settings.crossfade === 'boolean') state.crossfade = settings.crossfade;
    if (typeof settings.gapless === 'boolean') state.gapless = settings.gapless;
    if (settings.connections && typeof settings.connections === 'object') {
      state.connections = normalizeConnections(settings.connections);
    }
    if (['auto', 'lossless', 'high', 'medium', 'low'].includes(settings.mfQuality)) state.mfQuality = settings.mfQuality;
    if (typeof settings.lowMemory === 'boolean') state.lowMemory = settings.lowMemory;
    if ([80, 120, 200, 500].includes(Number(settings.cacheLimitMB))) {
      state.cacheLimitMB = Number(settings.cacheLimitMB);
      if (window.liuliDesktop?.setCacheLimit) window.liuliDesktop.setCacheLimit(state.cacheLimitMB).catch(() => {});
    }
    if (typeof settings.aggregateOnline === 'boolean') state.aggregateOnline = settings.aggregateOnline;
    if (typeof settings.watchFolder === 'string') state.watchFolder = settings.watchFolder;
    if (Array.isArray(settings.musicAccounts)) {
      state.accounts = settings.musicAccounts.filter(a => a && a.platform && a.cookie).map(a => ({
        platform: String(a.platform),
        cookie: String(a.cookie),
        nickname: String(a.nickname || ''),
        avatar: String(a.avatar || ''),
        userId: String(a.userId || ''),
        updatedAt: Number(a.updatedAt) || 0
      }));
    }
    if (settings[STATS_KEY]) state.stats = normalizeStats(settings[STATS_KEY]);
    sceneSettings = normalizeSceneSettings(settings.sceneSettings);
    if (window.liuliDesktop?.scenePrefs) window.liuliDesktop.scenePrefs(sceneSettings).catch(() => {});
  } catch (e) {
    console.error(e);
  }

  applyTheme();
  applyPerformanceMode();
  noticeAutoLite();
  bindEvents();
  buildEqUi();
  applyVolume();
  renderSleep();
  heartbeat.add(1000, checkSleepTimer);
  heartbeat.add(400, skipSilenceTick);
  renderNav();
  downloadQueueLoad();
  renderAll();
  renderDownloadBadge();
  applyCrossfadeButton();
  updateConnectionBadge();
  applyPresenceConfig();
  heartbeat.add(30000, () => { if (state.playing) schedulePresence(0); }, { background: false });
  heartbeat.add(15000, memoryPressureTick);

  // 弹窗打开时给 body 打标记（原来靠 CSS :has()，老浏览器不认；
  // 现在统一在这里观察 hidden 属性，样式用 body.modal-open 兜住）。
  const modalEl = $('modal');
  if (modalEl && window.MutationObserver) {
    new MutationObserver(() => {
      document.body.classList.toggle('modal-open', !modalEl.hidden);
    }).observe(modalEl, { attributes: true, attributeFilter: ['hidden'] });
  }

  // 桌面端文件夹监听：启动时恢复上次目录，文件有变化就自动入库
  if (window.liuliDesktop?.onLibraryChanged) {
    window.liuliDesktop.onLibraryChanged(() => syncWatchFolder());
    if (state.watchFolder) setTimeout(resumeWatchFolder, 1200);
  }

  // 手机端在线更新：启动后静默查一次（6 小时内不重复），有新版本就在「我的」和抽屉里提示
  if (mobilePlatform()) setTimeout(() => { autoCheckMobileUpdate().catch(() => {}); }, 4200);

  // 桌面端在线更新：启动后静默查一次（6 小时内不重复），有新版本直接后台下载并拉起安装
  if (desktopUpdateHost()) setTimeout(() => { autoCheckDesktopUpdate().catch(() => {}); }, 5600);

  // 0.13.0 起不再随包内置版权录音：清掉旧的 10 首内置器乐，
  // 换成「${HOT_CHART.name}」在线歌单（元数据随包，音频由音源插件解析）。
  const firstHotRun = (Number(savedSettings.hotChartVersion) || 0) < HOT_CHART.version;
  const hadBuiltin = state.tracks.some(t => t.builtin || t.demo);
  try {
    const hot = await ensureHotPlaylist(savedSettings);
    if (hot && firstHotRun) {
      state.view = { type: 'playlist', id: hot.id };
      renderNav();
      renderMain();
      if (hadBuiltin) toast(`已移除内置的 10 首器乐，换成${HOT_CHART.name}；国内平台音源正在自动安装`, false, 5200);
    }
  } catch (e) {
    console.error(e);
  }

  // 插件可能很大，别挡首屏：等界面出来、主线程空下来再激活，激活完补一次导航与在线视图。
  schedulePluginBoot(async () => {
    renderNav();
    if (state.view.type === 'online') {
      if (!state.onlineSource && activeSources().length) loadOnlineSource(activeSources()[0].sourceId);
      else renderMain();
    }
    // 0.14.0：清空旧的示例 / 电台插件，一次性安装国内主流音乐平台音源。
    try { await ensureDomesticPlugins(savedSettings); } catch (e) { console.warn('国内平台音源初始化失败', e); }
    renderNav();
    if (state.view.type === 'online') renderMain();
    // 音源插件就绪后，静默恢复上次的在线曲目；只解析 URL，不自动播放。
    if (pendingLastTrack && state.currentId === pendingLastTrack.id) {
      const t = pendingLastTrack;
      loadTrack(t, false).catch(() => {});
    }
  });

  // 桌面歌词：把播放状态按固定节拍推给独立窗口（后台也要推）
  heartbeat.add(250, pushLyricsState);
  heartbeat.start();

  // 队列落盘：改队列时防抖写一次，另有 20 秒兜底与退出前强制写
  setInterval(() => persistQueue(), 20000);
  window.addEventListener('pagehide', () => persistQueue(true));
  window.addEventListener('beforeunload', () => persistQueue(true));
  document.addEventListener('visibilitychange', () => { if (document.hidden) persistQueue(); });

  // 恢复上次播放的曲目（不自动播放）
  const localLast = state.currentId ? state.tracks.find(t => t.id === state.currentId) || null : null;
  if (localLast) {
    state.queue = visibleTracks().map(x => x.id);
    loadTrack(localLast, false);
  } else if (pendingLastTrack) {
    // 在线曲目的 URL 会过期，先恢复标题/歌手占位，等音源插件加载完再静默解析一次。
    onlineMap.set(pendingLastTrack.id, pendingLastTrack);
    state.queue = [pendingLastTrack.id];
    state.qIndex = 0;
  } else if (state.currentId && (trackById(state.currentId) || lastLoadedTrack?.id === state.currentId)) {
    // 插件加载回调可能已经先把在线曲目接回来了，不要再用品牌色覆盖它的封面色。
    state.queue = [state.currentId];
    state.qIndex = 0;
  } else {
    applyPalette(BRAND_PALETTE);
  }

  // 上次的播放队列优先于「整个曲库」这个默认队列；位置留到元数据就绪后再跳。
  const savedQueue = normalizeSavedQueue(savedSettings?.savedQueue);
  if (savedQueue) {
    for (const snap of savedQueue.online) {
      const t = normalizeLastTrack(snap);
      if (t) onlineMap.set(t.id, t);
    }
    const ids = savedQueue.ids.filter(id => !!trackById(id));
    if (ids.length > 1 && ids.includes(state.currentId)) {
      state.queue = ids;
      state.qIndex = ids.indexOf(state.currentId);
      if (savedQueue.pos > 3) {
        const seekSaved = () => {
          const el = player();
          if (!el.src) return;
          try { el.currentTime = Math.min(savedQueue.pos, Math.max(0, (el.duration || 0) - 1)); } catch (e) { /* 还没准备好 */ }
          updateProgress();
        };
        audio.addEventListener('loadedmetadata', seekSaved, { once: true });
        setTimeout(seekSaved, 1400);
      }
    }
  }

  renderAll();
  pushTrayState();
  kickLoop();

  // PWA：缓存外壳，断网也能打开；网络优先，不会拿到旧代码
  if ('serviceWorker' in navigator && /^https?:/.test(location.protocol)) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* 不支持就静默跳过 */ });
  }

  // 调试参数：?demo=1 打开华语热歌榜；?lyrics=1 打开歌词页
  const params = new URLSearchParams(location.search);
  if (params.get('portFallback')) {
    toast(`端口 ${params.get('portFallback')} 被其他程序占用，本次改用临时端口。曲库和设置不会从原端口载入；关闭占用程序后重启琉音即可恢复。`, true, 12000);
  }
  if (params.get('demo') === '1') {
    const hot = hotPlaylist();
    if (hot) {
      setView('playlist', hot.id);
      const list = playlistTracks(hot);
      const first = list[0];
      if (first) {
        state.queue = list.map(x => x.id);
        loadTrack(first, params.get('autoplay') === '1');
        renderAll();
      }
    }
  }
  if (params.get('lyrics') === '1') {
    state.overlay = true;
    $('overlay').classList.add('open');
    $('overlay').setAttribute('aria-hidden', 'false');
  }
  if (params.get('autoplay') === '1' && params.get('demo') !== '1') {
    const t = currentTrack() || state.tracks[0];
    if (t) {
      state.queue = visibleTracks().map(x => x.id);
      loadTrack(t, true);
    }
  }
  const pos = Number(params.get('pos') || 0);
  if (pos > 0) {
    const seek = () => {
      const el = player();
      if (!el.src) return;
      try { el.currentTime = pos; } catch (e) { /* 还没准备好 */ }
      updateProgress();
    };
    audio.addEventListener('loadedmetadata', seek, { once: true });
    setTimeout(seek, 900);
  }
  if (params.get('mini') === '1') enterMini();
  if (params.get('theme')) { state.theme = params.get('theme'); applyTheme(); }
  if (params.get('online') === '1') setView('online');

  // 轻量调试 / 扩展入口：控制台里可直接用 liuli.* 操作播放器
  window.liuli = {
    state, playQueue, setView, loadTrack, togglePlay, step, openHotPlaylist, playHotChart, enterMini, exitMini, renderAll, applyPalette, renderLyrics, renderLyricMeta, sourceDisplayName, compatMode: COMPAT_MODE, cpuCores: CPU_CORES,
    loadOnlineSource, installDemoPlugin, installOpenAudioPlugin, searchOnline, downloadOnline, playOnlineIndex,
    openDesktopLyrics, openTextDesktopLyrics, openEq, syncWatchFolder, chooseWatchFolder, editTagsModal, currentTrack, openMFBrowser,
    openSceneModal, openSceneTune, toggleSceneMode, applySceneState, sceneSettings: () => sceneSettings, lyricsStyle: () => lyricsStyle,
    fetchOnlineLyrics, fetchOnlineCover, checkForUpdates, autoCheckDesktopUpdate, autoCheckMobileUpdate, createSmartPlaylist, smartMatches, persistPlaylist,
    lrclibBestLyrics, queueRemoteLyricsFallback, openLyricsEditor, cycleTrackQuality, toggleLyricRoma, setLyricRoma, buildLyricRows,
    replayGainDb, effectiveVolume, webdavUpload, webdavDownload, webdavFileURL, backupPayload,
    queueDownload, pickDownloadVariant, qualityLabel, openOptionsModal, openAppearanceModal, openMigrateModal, openLinkModal, openAccountModal, openTrackComments,
    PLUGIN_MARKET, PLUGIN_CATALOG_VERSION, installMarketPlugin, installPluginFromUrl, fetchPluginText, installPluginText, execMusicFreePlugin, mfLyricPayload,
    installAllDomesticPlugins, installExtendedPlugins, installGlobalPlugins, installEveryPlugin, clearAllPlugins, ensureDomesticPlugins, probeCatalogEntry, probeCatalogSources, pluginHealth, EXTENDED_PLUGIN_MARKET, GLOBAL_PLUGIN_MARKET, CORE_GLOBAL_PLUGIN_MARKET,
    optimizeCoverBlob, shrinkLibraryCovers, perfSnapshot, trimMemory, mfRequire, readTags, ensurePluginDeps,
    importPluginLine, installPluginLinks, handlePluginOpenPayload, pluginInstallTargets, installPluginSubscription, pluginSecurityScan,
    audioFingerprint, fingerprintGroups, removeDuplicateGroups, openPluginManager, openLanModal,
    openListeningReport, statTick, statFlush, downloadReportCard,
    openYearRecap, openChaptersModal, openCommandPalette, downloadPodcastEpisode, podcastExportOpml, podcastImportOpml, paintParaEq, pushSearchHistory,
    openPodcastModal, podcastTrack, chapterStep, announce,
    setPlayRate, cycleRate, trackRate, applyTrackRate,
    applyLibraryBackup, openBackupExportModal, openBackupImportPreview, importLibraryBackup, openBackupModal, BACKUP_DEFAULTS,
    importThemeFile, normalizeImportedTheme, applyCustomVars, themePack, allThemePacks,
    dailyMix, homeContinue, homeNewTracks, homeArtists, playHomeMix, playHomeContinue,
    streamAudio, audio, toast, openErrorLog,
    localDeck: () => audio, spareDeck: () => spareAudio,
    gaplessState: () => ({ enabled: state.gapless, next: gaplessNextId, ready: gaplessReady, url: !!gaplessUrl }),
    audioGraph: () => ({ ready: graphReady, eq: eqNodes.length, remote: remoteMode, state: actx?.state || '' }),
    openConnectionsModal, lastfmBeginAuth, lastfmFinishAuth, listenbrainzValidate,
    applyPresenceConfig, presenceActivity, scrobbleStart, scrobbleFinalize, preloadGapless,
    saveConnections,
    probeRemote: url => {
      const t = {
        id: 'probe:' + Date.now(), remote: true, title: '远程流测试', artist: 'probe',
        url, duration: 0, format: 'STREAM', cover: null, colors: hashPalette('probe')
      };
      onlineMap.set(t.id, t);
      state.queue = [t.id];
      state.qIndex = 0;
      loadTrack(t, true);
      return t.id;
    },
    debug: () => ({
      graphReady, remoteMode, eqNodes: eqNodes.length,
      sources: pluginSources.size, plugins: state.plugins.length,
      lyricsActive
    })
  };

  // 系统协议 /「用琉音打开 .js」：Electron 主进程把参数送到渲染层。
  try {
    window.liuliDesktop?.onPluginOpen?.(payload => {
      setTimeout(() => handlePluginOpenPayload(payload).catch(e => toast(`打开音源失败：${e.message || e}`, true, 4600)), 0);
    });
  } catch (e) { /* 网页版没有这个桥 */ }
}

/* 关闭 / 页面隐藏时保存状态 */
window.addEventListener('beforeunload', () => {
  try {
    statFlush();
    state.stats.updatedAt = Date.now();
    dbSetSetting(STATS_KEY, state.stats).catch(() => {});
    dbSetSetting('lastId', state.currentId || '').catch(() => {});
    dbSetSetting('lastTrack', lastTrackSnapshot(currentTrack())).catch(() => {});
    dbSetSetting('volume', state.volume).catch(() => {});
    if (lyricsChan) lyricsChan.postMessage({ type: 'closed' });
  } catch (e) { /* ignore */ }
});

window.addEventListener('online', () => scheduleScrobbleFlush(1200));
heartbeat.add(300000, () => { if (!scrobbleQueueBusy) scheduleScrobbleFlush(0); });
setTimeout(() => scheduleScrobbleFlush(0), 12000);

/* 启动收尾：index.html 里放了一个 6 秒的兜底计时器，正常启动就清掉它；
 * 万一 boot 抛错，把错误写进控制台并保留兜底面板，让用户看到人话而不是白屏。 */
Promise.resolve()
  .then(() => boot())
  .then(() => { window.__liuliBooted = true; })
  .catch(e => {
    console.error('[boot] 启动失败', e);
    const el = document.getElementById('bootFallback');
    if (el) el.style.display = 'flex';
  })
  .finally(() => { if (window.__liuliBootGuard) clearTimeout(window.__liuliBootGuard); });

/* ==========================================================================
 * 琉音 0.46.0 扩展包
 * 这一整段都在 app.js 的模块作用域里执行，可以复用上面的 state / 播放器 / 弹窗。
 * 新增能力：
 *   1 拼音首字母搜索 + 列表字母索引条
 *   2 播放时阻止系统休眠
 *   3 手机遥控（局域网遥控页 + PIN）
 *   4 相似歌曲自动续播（Last.fm）
 *   5 Subsonic / Navidrome / Airsonic 服务器音乐库
 *   6 MusicBrainz 一键补全元数据与封面
 *   7 CUE 分轨导入（同一音频文件内的虚拟分段）
 *   8 WebDAV 音乐文件双向同步
 * ========================================================================== */

const EXT_CFG_KEY = 'liuli-ext-config-v1';
const EXT_DEFAULT_CFG = {
  pinyin: true,
  alphaBar: true,
  keepAwake: true,
  remote: false,
  remotePin: '',
  autoRadio: false,
  server: { url: '', user: '', pass: '', enabled: false },
  cue: true
};
const extCfg = (() => {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(EXT_CFG_KEY) || '{}') || {}; } catch (e) { saved = {}; }
  const cfg = { ...EXT_DEFAULT_CFG, ...saved };
  cfg.server = { ...EXT_DEFAULT_CFG.server, ...(saved.server || {}) };
  return cfg;
})();
function extSaveCfg() {
  try { localStorage.setItem(EXT_CFG_KEY, JSON.stringify(extCfg)); } catch (e) { /* ignore */ }
}

/* ---------------- 1. 拼音首字母 ---------------- */
let pyLoading = null;
const pyCache = new Map();

function pyTable() {
  const t = window.LIULI_PY;
  return t && t.map ? t : null;
}
function loadPinyinTable() {
  if (pyTable()) return Promise.resolve(pyTable());
  if (pyLoading) return pyLoading;
  pyLoading = new Promise(resolve => {
    const s = document.createElement('script');
    s.src = 'assets/js/pinyin-init.js';
    s.async = true;
    s.onload = () => { pyLoading = null; resolve(pyTable()); };
    s.onerror = () => { pyLoading = null; resolve(null); };
    document.head.appendChild(s);
  });
  return pyLoading;
}
/** 把一段文本转成“首字母串”，数组形式按词切分：['zhong','guo'] -> 'z g' */
function pyInitials(text) {
  const src = String(text == null ? '' : text);
  if (!src) return '';
  const hit = pyCache.get(src);
  if (hit != null) return hit;
  const tab = pyTable();
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const code = src.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fa5 && tab) {
      const c = tab.map.charAt(code - tab.base);
      out += c && c !== '#' ? c : ch;
    } else if (/[A-Za-z0-9]/.test(ch)) {
      out += ch.toLowerCase();
    } else {
      out += ' ';
    }
  }
  out = out.replace(/\s+/g, ' ').trim();
  if (pyCache.size < 8000) pyCache.set(src, out);
  return out;
}
function pyWords(text) {
  return pyInitials(text).split(' ').filter(Boolean);
}

/** 统一搜索匹配：原文子串 + 拼音首字母（支持 z g / zg / zguo 这类写法） */
function mqMatch(t, q) {
  if (!q) return true;
  const raw = `${t.title || ''} ${t.artist || ''} ${t.album || ''} ${t.path || ''} ${t.fileName || ''}`.toLowerCase();
  if (raw.includes(q)) return true;
  if (!extCfg.pinyin || !pyTable()) return false;
  if (!/^[a-z0-9 ]+$/.test(q)) return false;
  const qc = q.replace(/\s+/g, '');
  if (!qc) return false;
  const fields = [t.title, t.artist, t.album];
  for (const f of fields) {
    if (!f) continue;
    const words = pyWords(f);
    if (!words.length) continue;
    if (words.join('').includes(qc)) return true;
    if (words.some(w => w.startsWith(qc))) return true;
    // 「中国风」=> zgf，允许用户只打 zf 这种“首字母跳过中间词”的写法：逐词前缀串
    let acc = '';
    for (const w of words) {
      acc += w;
      if (acc.startsWith(qc)) return true;
    }
  }
  return false;
}

/* 搜索框第一次动就预载拼音表；空闲时也先拉一次，避免首字卡顿 */
(function hookPinyinPrefetch() {
  const boot = () => {
    loadPinyinTable();
    const input = $('search');
    if (input) input.addEventListener('input', () => loadPinyinTable(), { passive: true, once: true });
  };
  if (document.readyState === 'complete') setTimeout(boot, 900);
  else window.addEventListener('load', () => setTimeout(boot, 900), { once: true });
})();

/* ---------------- 本地列表字母索引条 ---------------- */
const ALPHA = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
let alphaBarEl = null;
let alphaBarTick = 0;

function alphaLetterOf(t) {
  const w = pyWords(t && t.title).join('');
  const c = w.charAt(0);
  return c && /[a-z0-9]/.test(c) ? c.toUpperCase() : '#';
}
function ensureAlphaBar() {
  if (alphaBarEl) return alphaBarEl;
  const bar = document.createElement('div');
  bar.className = 'alpha-bar';
  bar.hidden = true;
  bar.innerHTML = ALPHA.map(l => `<button type="button" data-alpha="${l}">${l}</button>`).join('');
  bar.addEventListener('click', e => {
    const b = e.target.closest('[data-alpha]');
    if (!b) return;
    jumpToLetter(b.dataset.alpha);
  });
  document.body.appendChild(bar);
  alphaBarEl = bar;
  return bar;
}
function jumpToLetter(letter) {
  const list = visibleTracks();
  if (!list.length) return;
  if (!pyTable()) {
    loadPinyinTable().then(ok => { if (ok) jumpToLetter(letter); });
    return;
  }
  const target = list.find(t => alphaLetterOf(t) === letter);
  if (!target) { toast(`当前列表没有 ${letter === '#' ? '以数字或符号' : letter} 开头的曲目`); return; }
  const esc2 = s => String(s).replace(/["\\]/g, '\\$&');
  let row = document.querySelector(`[data-id="${esc2(target.id)}"]`);
  if (!row) {
    const idx = list.indexOf(target);
    const rows = document.querySelectorAll('#main [data-id]');
    row = rows[Math.min(idx, rows.length - 1)] || null;
  }
  if (row) {
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row.classList.add('alpha-hit');
    setTimeout(() => row.classList.remove('alpha-hit'), 1200);
  }
}
function refreshAlphaBar() {
  const bar = ensureAlphaBar();
  const listView = ['library', 'home', 'playlist', 'smart', 'recent', 'album', 'artist', 'folder', 'search'].includes(state.view.type);
  const count = listView ? visibleTracks().length : 0;
  const show = extCfg.alphaBar && listView && count > 24 && innerWidth > 760;
  bar.hidden = !show;
  if (!show) return;
  if (!pyTable() && count) { loadPinyinTable().then(() => { alphaBarTick = 0; }); return; }
  const have = new Set();
  if (pyTable()) for (const t of visibleTracks()) have.add(alphaLetterOf(t));
  bar.querySelectorAll('[data-alpha]').forEach(b => {
    const on = have.has(b.dataset.alpha);
    b.classList.toggle('off', !on);
  });
}

/* ---------------- 2. 播放时阻止系统休眠 ---------------- */
let keepAwakeOn = false;
function syncKeepAwake() {
  const want = !!extCfg.keepAwake && !!state.playing;
  if (want === keepAwakeOn) return;
  keepAwakeOn = want;
  try { window.liuliDesktop?.keepAwake?.(want); } catch (e) { /* ignore */ }
  try {
    if (want && navigator.wakeLock && !window.__liuliWakeLock) {
      navigator.wakeLock.request('screen').then(l => {
        window.__liuliWakeLock = l;
        l.addEventListener('release', () => { window.__liuliWakeLock = null; });
      }).catch(() => {});
    } else if (!want && window.__liuliWakeLock) {
      window.__liuliWakeLock.release().catch(() => {});
      window.__liuliWakeLock = null;
    }
  } catch (e) { /* ignore */ }
}

/* ---------------- 3. 手机遥控 ---------------- */
let remoteInfo = null;
let remotePushing = false;

async function ensureRemotePin() {
  if (!extCfg.remotePin || !/^\d{4,8}$/.test(extCfg.remotePin)) {
    extCfg.remotePin = String(Math.floor(100000 + Math.random() * 900000));
    extSaveCfg();
  }
  return extCfg.remotePin;
}
async function setRemoteEnabled(on) {
  if (!window.liuliDesktop?.remoteEnable) { toast('遥控需要桌面端', true); return; }
  const pin = await ensureRemotePin();
  const r = await window.liuliDesktop.remoteEnable({ on: !!on, pin });
  if (!r?.ok) { toast(r?.error || '遥控服务启动失败', true); extCfg.remote = false; extSaveCfg(); return; }
  extCfg.remote = !!on;
  extSaveCfg();
  remoteInfo = r;
  if (on) {
    const urls = (r.urls || []).map(u => u.url);
    toast(`遥控已开启：${urls[0] || `端口 ${r.port}`} · 密码 ${pin}`, false, 7000);
  } else {
    toast('遥控已关闭');
  }
  paintRemoteSection();
}
function remoteCommand(c) {
  try {
    if (!c || !c.c) return;
    if (c.c === 'playpause') togglePlay();
    else if (c.c === 'next') step(1);
    else if (c.c === 'prev') step(-1);
    else if (c.c === 'vol') { const v = clamp(Number(c.v) || 0, 0, 100) / 100; if (typeof setVolume === 'function') setVolume(v); else player().volume = v; }
    else if (c.c === 'seek') { const el = player(); const d = Number(el.duration) || 0; const p = clamp(Number(c.v) || 0, 0, 100) / 100; if (d) el.currentTime = d * p; }
    else if (c.c === 'like') { const t = currentTrack(); if (t) toggleFav(t).then(() => renderAll()); }
    else if (c.c === 'mode') cycleMode();
  } catch (e) { /* ignore */ }
}
(function hookRemoteCommands() {
  const api = window.liuliDesktop;
  if (!api?.onRemoteCommand) return;
  api.onRemoteCommand(remoteCommand);
  if (extCfg.remote) setTimeout(() => setRemoteEnabled(true), 2500);
})();
function pushRemoteState() {
  if (!extCfg.remote || !window.liuliDesktop?.remotePush) return;
  const el = player();
  const t = currentTrack();
  let coverUrl = '';
  try { coverUrl = t ? coverURL(t) : ''; } catch (e) { coverUrl = ''; }
  try {
    window.liuliDesktop.remotePush({
      title: t ? (t.title || '未播放') : '未播放',
      artist: t ? (t.artist || '') : '',
      album: t ? (t.album || '') : '',
      playing: !!state.playing,
      pos: Number(el.currentTime) || 0,
      dur: Number(el.duration) || (t && t.duration) || 0,
      volume: Math.round((state.muted ? 0 : state.volume) * 100),
      mode: state.mode,
      fav: !!(t && t.fav),
      cover: coverUrl || ''
    });
  } catch (e) { /* ignore */ }
}

/* ---------------- 4. 相似歌曲自动续播 ---------------- */
let radioBusy = false;
let radioFor = '';
async function autoRadioExtend() {
  if (!extCfg.autoRadio || radioBusy) return;
  if (!state.playing || !state.queue.length) return;
  const t = currentTrack();
  if (!t || !state.queue.length) return;
  if (state.qIndex < state.queue.length - 2) return;
  if (state.mode === 'one') return;
  const lf = state.connections?.lastfm || {};
  if (!lf.apiKey) return;
  const key = `${t.title}|${t.artist}`;
  if (radioFor === key) return;
  if (!t.title || !t.artist) return;
  radioBusy = true;
  radioFor = key;
  try {
    const data = await lastfmCall('track.getSimilar', {
      artist: t.artist, track: t.title, limit: 12, autocorrect: 1
    });
    const sims = data?.similartracks?.track;
    const list = Array.isArray(sims) ? sims : sims ? [sims] : [];
    if (!list.length) return;
    const byName = new Map();
    for (const tr of state.tracks) {
      if (!tr.title) continue;
      byName.set(`${String(tr.title).toLowerCase()}|${String(tr.artist || '').toLowerCase()}`, tr.id);
    }
    const added = [];
    for (const s of list) {
      const id = byName.get(`${String(s.name || '').toLowerCase()}|${String(s.artist?.name || '').toLowerCase()}`);
      if (!id || state.queue.includes(id) || added.includes(id)) continue;
      added.push(id);
      if (added.length >= 3) break;
    }
    if (!added.length) return;
    state.queue.push(...added);
    if (state.view.type === 'queue') renderMain();
    toast(`已按相似度续播 ${added.length} 首`);
  } catch (e) {
    /* 静默：断网或没配 Last.fm 都不打扰听歌 */
  } finally {
    radioBusy = false;
  }
}

/* ---------------- 5. Subsonic / Navidrome ---------------- */
function srvBase() {
  return String(extCfg.server.url || '').trim().replace(/\/+$/, '');
}
function srvParams() {
  const s = extCfg.server;
  const salt = Math.random().toString(36).slice(2, 10);
  let token = '';
  try { token = window.CryptoJS.MD5(String(s.pass || '') + salt).toString(); } catch (e) { token = ''; }
  return `u=${encodeURIComponent(s.user)}&t=${token}&s=${salt}&v=1.16.1&c=LiuliMusic&f=json`;
}
async function srvCall(path) {
  const base = srvBase();
  if (!/^https?:\/\//i.test(base)) throw new Error('先填服务器地址，例如 http://192.168.1.5:4533');
  const url = `${base}/rest/${path}${path.includes('?') ? '&' : '?'}${srvParams()}`;
  const r = await netText(url, { timeout: 20000 });
  if (!r?.ok) throw new Error(r?.error || '连不上服务器');
  let json;
  try { json = JSON.parse(r.text); } catch (e) { throw new Error('服务器返回的不是 Subsonic 数据'); }
  const sub = json?.['subsonic-response'];
  if (!sub) throw new Error('服务器返回格式不认识');
  if (sub.status && sub.status !== 'ok') throw new Error(sub.error?.message || '服务器返回错误');
  return sub;
}
function srvCoverURL(id, size = 300) {
  if (!id) return '';
  const base = srvBase();
  if (!/^https?:\/\//i.test(base)) return '';
  return `${base}/rest/getCoverArt?id=${encodeURIComponent(id)}&size=${size}&${srvParams()}`;
}
function srvStreamURL(id) {
  return `${srvBase()}/rest/stream?id=${encodeURIComponent(id)}&${srvParams()}`;
}
async function srvTest() {
  const sub = await srvCall('ping');
  return sub?.version || 'ok';
}

/* 写回：收藏（star / unstar）、评分（setRating）、播放上报（scrobble）。
 * 全部是尽力而为——服务器不认或没配置就静默失败，不影响本地播放。 */
async function srvWrite(path) {
  try { await srvCall(path); return true; }
  catch (e) { console.warn('[琉音] 服务器写回失败', e?.message || e); return false; }
}
function srvSongId(t) {
  return t && t._srv && /^srv-/.test(String(t.id)) ? String(t.id).slice(4) : '';
}
function srvStar(id, star = true) {
  if (!id) return Promise.resolve(false);
  return srvWrite(`${star ? 'star' : 'unstar'}?id=${encodeURIComponent(id)}`);
}
function srvRate(id, rating) {
  if (!id) return Promise.resolve(false);
  const n = clamp(Math.round(Number(rating) || 0), 0, 5);
  return srvWrite(`setRating?id=${encodeURIComponent(id)}&rating=${n}`);
}

function playServerSong(song, coverId) {
  const id = `srv-${song.id}`;
  let t = trackById(id);
  if (!t) {
    t = {
      id,
      title: String(song.title || '未命名'),
      artist: String(song.artist || ''),
      album: String(song.album || ''),
      duration: Number(song.duration) || 0,
      cover: srvCoverURL(coverId || song.coverArt || song.id, 300),
      url: srvStreamURL(song.id),
      platform: 'Subsonic',
      addedAt: Date.now(),
      _srv: true
    };
    state.tracks.push(t);
  } else {
    t.url = srvStreamURL(song.id);
    t._prefetchedAt = 0;
  }
  const idx = state.queue.indexOf(id);
  if (idx >= 0) { state.qIndex = idx; loadTrack(t, true); }
  else playQueue([id], 0);
}

function closeXOverlay() {
  const ov = document.getElementById('xOverlay');
  if (ov) ov.remove();
}
function xOverlay(title, bodyHtml) {
  closeXOverlay();
  const ov = document.createElement('div');
  ov.id = 'xOverlay';
  ov.className = 'x-overlay';
  ov.innerHTML = `<div class="x-panel">
    <div class="x-head"><h3>${esc(title)}</h3><button class="x-close" type="button" aria-label="关闭">×</button></div>
    <div class="x-body">${bodyHtml}</div>
  </div>`;
  ov.addEventListener('click', e => { if (e.target === ov || e.target.closest('.x-close')) closeXOverlay(); });
  document.body.appendChild(ov);
  return ov;
}

async function openServerLibrary() {
  if (!srvBase()) { toast('先在设置里填 Subsonic / Navidrome 服务器地址', true); return; }
  const ov = xOverlay('服务器音乐库', '<div class="x-loading">正在读取专辑…</div>');
  const body = ov.querySelector('.x-body');
  const renderAlbums = async (type) => {
    body.innerHTML = '<div class="x-loading">正在读取…</div>';
    try {
      const sub = await srvCall(`getAlbumList2?type=${encodeURIComponent(type)}&size=48`);
      const albums = sub?.albumList2?.album || [];
      if (!albums.length) { body.innerHTML = '<div class="x-loading">服务器上还没有专辑</div>'; return; }
      body.innerHTML = `<div class="x-tabs">
          ${['newest', 'frequent', 'random', 'alphabeticalByName'].map(k => `<button type="button" data-srvtype="${k}" class="${k === type ? 'on' : ''}">${k === 'newest' ? '最新' : k === 'frequent' ? '常听' : k === 'random' ? '随机' : '按字母'}</button>`).join('')}
        </div>
        <div class="x-albums">${albums.map(a => `
          <button type="button" class="x-album" data-album="${esc(a.id)}">
            <img loading="lazy" src="${esc(srvCoverURL(a.coverArt || a.id, 200))}" alt="">
            <strong>${esc(a.name || a.title || '未命名')}</strong>
            <em>${esc(a.artist || '')}${a.songCount ? ` · ${a.songCount} 首` : ''}</em>
          </button>`).join('')}</div>`;
    } catch (e) {
      body.innerHTML = `<div class="x-loading err">${esc(e.message || '读取失败')}</div>`;
    }
  };
  body.addEventListener('click', async e => {
    const tab = e.target.closest('[data-srvtype]');
    if (tab) { renderAlbums(tab.dataset.srvtype); return; }
    const al = e.target.closest('[data-album]');
    if (!al) return;
    body.innerHTML = '<div class="x-loading">正在读取曲目…</div>';
    try {
      const sub = await srvCall(`getAlbum?id=${encodeURIComponent(al.dataset.album)}`);
      const songs = sub?.album?.song || [];
      body.innerHTML = `<div class="x-songs">${songs.map(s => `
        <button type="button" class="x-song" data-song="${esc(s.id)}" data-cover="${esc(s.coverArt || al.dataset.album)}">
          <span class="x-s-title">${esc(s.title || '')}</span>
          <span class="x-s-artist">${esc(s.artist || '')}</span>
          <span class="x-s-dur">${fmtTime(s.duration || 0)}</span>
        </button>`).join('')}</div>
        <div class="x-foot"><button type="button" class="mini-link" data-back>← 返回专辑</button>
        <button type="button" class="mini-link" data-allplay>播放整张</button></div>`;
      const songMap = new Map(songs.map(s => [String(s.id), s]));
      body.querySelectorAll('[data-song]').forEach(btn => {
        btn.onclick = () => {
          const s = songMap.get(btn.dataset.song);
          if (s) playServerSong(s, btn.dataset.cover);
        };
      });
      body.querySelector('[data-back]').onclick = () => renderAlbums('newest');
      body.querySelector('[data-allplay]').onclick = () => {
        const ids = songs.map(s => {
          playServerSong(s, s.coverArt || al.dataset.album);
          return `srv-${s.id}`;
        });
        if (ids.length) playQueue(ids, 0);
      };
    } catch (err) {
      body.innerHTML = `<div class="x-loading err">${esc(err.message || '读取失败')}</div>`;
    }
  });
  renderAlbums('newest');
}

/* ---------------- 6. MusicBrainz 补全 ---------------- */
const MB_API = 'https://musicbrainz.org/ws/2/';
function mbQuery(q) {
  return `${MB_API}recording?query=${encodeURIComponent(q)}&fmt=json&limit=6`;
}
async function mbLookup(t) {
  if (!t?.title) throw new Error('这首没有标题，无法匹配');
  const parts = [`recording:"${String(t.title).replace(/["\\]/g, ' ')}"`];
  if (t.artist) parts.push(`artist:"${String(t.artist).replace(/["\\]/g, ' ')}"`);
  const r = await netText(mbQuery(parts.join(' AND ')), { timeout: 20000, headers: { 'User-Agent': 'LiuliMusic/0.42 ( https://github.com/wj5666619/liuli-music )' } });
  if (!r?.ok) throw new Error(r?.error || '连不上 MusicBrainz');
  const json = JSON.parse(r.text || '{}');
  const recs = json.recordings || [];
  if (!recs.length) throw new Error('MusicBrainz 没有匹配结果');
  const best = recs.find(x => (x.releases || []).length) || recs[0];
  const rel = (best.releases || [])[0] || {};
  const coverRel = (best.releases || []).find(x => x.id) || rel;
  let date = rel.date || '';
  const info = {
    title: best.title || t.title,
    artist: (best['artist-credit'] || []).map(a => a.name || a.artist?.name || '').join(' / ') || t.artist,
    album: rel.title || t.album || '',
    year: date ? String(date).slice(0, 4) : '',
    releaseId: coverRel.id || '',
    score: best.score || 0
  };
  if (info.releaseId) {
    try {
      const c = await window.liuliDesktop?.fetchBytes?.({ url: `https://coverartarchive.org/release/${info.releaseId}/front-500` });
      if (c?.ok && c.bytes) info.cover = { bytes: c.bytes, mime: c.mime || 'image/jpeg' };
    } catch (e) { /* 没封面也能写标签 */ }
  }
  return info;
}
async function mbScrapeTrack(t) {
  if (!t) return;
  toast('正在 MusicBrainz 查询…');
  try {
    const info = await mbLookup(t);
    const ok = await confirmModal('用 MusicBrainz 的结果写入？', [
      `标题：${info.title || '（空）'}`,
      `歌手：${info.artist || '（空）'}`,
      `专辑：${info.album || '（空）'}`,
      `年份：${info.year || '（空）'}`,
      info.cover ? '封面：已找到' : '封面：没有找到',
      `匹配度：${info.score || '—'}`
    ].join(' · '));
    if (!ok) return;
    t.title = info.title || t.title;
    t.artist = info.artist || t.artist;
    t.album = info.album || t.album;
    t.year = info.year || t.year;
    if (window.liuliDesktop?.writeTags && (t.absPath || t.path)) {
      const payload = { title: t.title, artist: t.artist, album: t.album, year: t.year };
      if (info.cover?.bytes) payload.cover = { data: info.cover.bytes, mime: info.cover.mime };
      const w = await window.liuliDesktop.writeTags(t.absPath || t.path, payload);
      if (!w?.ok) toast(w?.error || '标签写入失败，只更新了曲库', true);
    }
    if (info.cover?.bytes) {
      try {
        const blob = new Blob([info.cover.bytes], { type: info.cover.mime || 'image/jpeg' });
        t.cover = blob;
        if (coverURLs?.delete) coverURLs.delete(t.id);
      } catch (e) { /* ignore */ }
    }
    await dbPut('tracks', t);
    renderAll();
    toast('已按 MusicBrainz 补全');
  } catch (e) {
    toast(e.message || 'MusicBrainz 查询失败', true);
  }
}

/* ---------------- 7. CUE 分轨 ---------------- */
function cueTime(str) {
  const m = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(String(str || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) / 75;
}
function parseCue(text) {
  const lines = String(text || '').split(/\r?\n/);
  const albumTitle = { v: '' };
  const albumPerformer = { v: '' };
  let fileName = '';
  const tracks = [];
  let cur = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let m;
    if ((m = /^FILE\s+(?:"([^"]+)"|(\S+))/i.exec(line))) {
      fileName = m[1] || m[2] || '';
      continue;
    }
    if ((m = /^TRACK\s+(\d+)\s+(AUDIO|BINARY)/i.exec(line))) {
      cur = { no: Number(m[1]), title: '', performer: '', start: null };
      tracks.push(cur);
      continue;
    }
    if ((m = /^INDEX\s+(\d+)\s+(\S+)/i.exec(line))) {
      if (!cur) continue;
      if (Number(m[1]) === 1) cur.start = cueTime(m[2]);
      else if (Number(m[1]) === 0) cur.pregap = cueTime(m[2]);
      continue;
    }
    if ((m = /^TITLE\s+(.+)$/i.exec(line))) {
      const v = m[1].replace(/^"|"$/g, '').trim();
      if (cur) cur.title = cur.title || v;
      else albumTitle.v = v;
      continue;
    }
    if ((m = /^PERFORMER\s+(.+)$/i.exec(line))) {
      const v = m[1].replace(/^"|"$/g, '').trim();
      if (cur) cur.performer = cur.performer || v;
      else albumPerformer.v = v;
    }
  }
  return { fileName, albumTitle: albumTitle.v, albumPerformer: albumPerformer.v, tracks: tracks.filter(t => t.start != null) };
}
function cueImportFiles(fileList) {
  const files = [...fileList];
  const cueFile = files.find(f => /\.cue$/i.test(f.name));
  if (!cueFile) { toast('请选择一个 .cue 文件', true); return; }
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = parseCue(reader.result);
      if (!parsed.tracks.length) { toast('这个 CUE 里没有找到 INDEX 01 分轨', true); return; }
      const audioFiles = files.filter(f => !/\.cue$/i.test(f.name));
      const want = String(parsed.fileName || '').split(/[\\/]/).pop().toLowerCase();
      let audio = audioFiles.find(f => f.name.toLowerCase() === want)
        || audioFiles.find(f => want && f.name.toLowerCase().includes(want.replace(/\.[a-z0-9]+$/, '')))
        || (audioFiles.length === 1 ? audioFiles[0] : null);
      if (!audio) {
        toast(`CUE 指向「${parsed.fileName || '未知音频'}」，请把它和 .cue 一起选中再导入`, true, 7000);
        return;
      }
      const album = parsed.albumTitle || audio.name.replace(/\.[^.]+$/, '');
      const stamp = Date.now();
      const base = (parsed.tracks[0].start || 0);
      const out = [];
      for (let i = 0; i < parsed.tracks.length; i++) {
        const tr = parsed.tracks[i];
        const next = parsed.tracks[i + 1];
        const start = tr.start;
        const end = next ? next.start : null;
        const t = {
          id: `cue-${stamp}-${i}`,
          title: tr.title || `${album} - ${String(i + 1).padStart(2, '0')}`,
          artist: tr.performer || parsed.albumPerformer || '',
          album,
          duration: end ? Math.max(0, Math.round(end - start)) : 0,
          file: audio,
          fileName: audio.name,
          absPath: window.liuliDesktop?.pathForFile ? window.liuliDesktop.pathForFile(audio) : '',
          addedAt: stamp + i,
          _cueStart: start - base,
          _cueEnd: end ? end - base : null,
          _cueSource: audio.name
        };
        out.push(t);
        try { await dbPut('tracks', t); } catch (e) { /* ignore */ }
      }
      state.tracks.push(...out);
      renderAll();
      toast(`已导入 ${out.length} 个分轨（同一文件内分段）`);
    } catch (e) {
      toast(e.message || 'CUE 解析失败', true);
    }
  };
  reader.onerror = () => toast('读取 CUE 失败', true);
  reader.readAsText(cueFile, 'utf-8');
}

/* 播放时把 CUE 分段收拢在起止点内（旁路实现：任何异常都不许影响原播放） */
const _loadTrackExt = loadTrack;
loadTrack = function (t, autoplay = true, skipFade = false) {
  /* 分轨条目可能只剩 absPath（重启后），先把 File 惰性补回来，失败也继续走原逻辑 */
  if (t && t._cueStart != null && !t.file && t.absPath && state.watchFolder && window.liuliDesktop?.readFolderFiles) {
    try { state.__cuePendingFile = window.liuliDesktop.readFolderFiles(state.watchFolder, [t.absPath]); }
    catch (e) { state.__cuePendingFile = null; }
  }
  const p = _loadTrackExt.call(this, t, autoplay, skipFade);
  persistQueue(); // 换歌就记一次，切歌频繁时由防抖合并
  if (!t || !t._cueStart) {
    state.__cueEnd = null;
    return p;
  }
  state.__cueEnd = t._cueEnd == null ? null : t._cueEnd;
  const seek = () => {
    try {
      const el = player();
      if (!el) return;
      el.currentTime = t._cueStart;
      setTimeout(() => { try { el.currentTime = t._cueStart; } catch (e) { /* ignore */ } }, 260);
    } catch (e) { /* ignore */ }
  };
  Promise.resolve(p).then(seek, () => { /* 基础加载失败：交给原逻辑的提示 */ });
  if (state.__cuePendingFile) {
    state.__cuePendingFile.then(r => {
      const got = r && r.files && r.files[0];
      if (got && got.bytes) {
        try {
          t.file = new File([got.bytes], t.fileName || 'cue-audio', { type: '' });
          seek();
        } catch (e) { /* ignore */ }
      }
      state.__cuePendingFile = null;
    }, () => { state.__cuePendingFile = null; });
  }
  return p;
};

/* ---------------- 8. WebDAV 音乐文件双向同步 ---------------- */
function webdavAuth() {
  const c = state.webdav || {};
  const raw = `${c.user || ''}:${c.pass || ''}`;
  try { return { Authorization: `Basic ${btoa(unescape(encodeURIComponent(raw)))}` }; } catch (e) { return {}; }
}
function webdavDirURL(sub) {
  const base = String(state.webdav?.url || '').replace(/\/+$/, '');
  const dir = String(sub || state.downloads?.webdavDir || 'liuli-music').replace(/^\/+|\/+$/g, '');
  const [root, query] = base.split('?');
  const url = `${root}/${dir.split('/').map(encodeURIComponent).join('/')}/`;
  return query ? `${url}?${query}` : url;
}
async function webdavEnsureDir(url) {
  const r = await webdavRequest('MKCOL', url, webdavAuth());
  return r; // 405 表示已存在
}
async function webdavUploadFiles() {
  const list = visibleTracks().filter(t => t.absPath && t.file);
  if (!list.length) { toast('当前列表没有可直接上传的本地文件', true); return; }
  const pick = list.slice(0, 20);
  const desktop = !!window.liuliDesktop?.webdavPutBinary;
  if (!desktop) {
    toast('浏览器里没有文件直读权限，WebDAV 批量上传请在桌面版使用', true);
    return;
  }
  const ok = await confirmModal('上传到 WebDAV 音乐目录？', `将上传当前列表前 ${pick.length} 个本地音频到 ${state.downloads?.webdavDir || 'liuli-music'}/。文件名按「歌手 - 标题」生成，已存在会被覆盖。桌面端改为流式上传，单个文件不再受 160MB 限制。`);
  if (!ok) return;
  const dir = webdavDirURL();
  await webdavEnsureDir(dir);
  // 上传进度：主进程按 1MB 块回报，这里只显示当前文件百分比
  let liveTotal = 0;
  let liveSent = 0;
  if (window.liuliDesktop?.onWebdavProgress) {
    window.liuliDesktop.onWebdavProgress(d => {
      liveSent = Number(d.sent) || 0;
      liveTotal = Number(d.total) || liveTotal;
      if (liveTotal > 0) {
        const pct = Math.min(100, Math.round((liveSent / liveTotal) * 100));
        toast(`上传中 ${pct}% · ${fmtBytes(liveSent)} / ${fmtBytes(liveTotal)}`, false, 900);
      }
    });
  }
  let done = 0, failed = 0;
  for (const t of pick) {
    const name = `${t.artist || '未知歌手'} - ${t.title || '未命名'}.${(t.fileName || t.path || 'x.mp3').split('.').pop()}`.replace(/[\\/:*?"<>|]+/g, '_');
    const url = dir + encodeURIComponent(name);
    liveTotal = 0;
    const r = await window.liuliDesktop.webdavPutBinary({ url, headers: webdavAuth(), filePath: t.absPath, uploadId: t.id });
    if (r?.ok && (!r.status || r.status < 400)) done++; else {
      failed++;
      console.warn('WebDAV 上传失败', name, r?.error || r?.status);
    }
    toast(`上传中 ${done + failed}/${pick.length}…`, false, 1200);
  }
  toast(`WebDAV 上传完成：成功 ${done} 首${failed ? `，失败 ${failed} 首` : ''}`, failed > 0);
}
async function webdavPullFiles() {
  const dir = webdavDirURL();
  const r = await webdavRequest('PROPFIND', dir, { ...webdavAuth(), Depth: '1', 'Content-Type': 'application/xml' },
    '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:resourcetype/></d:prop></d:propfind>');
  if (!r?.ok) { toast(r?.error || '列目录失败，检查 WebDAV 地址', true); return; }
  if (r.status >= 400) { toast(`列目录失败 · HTTP ${r.status}`, true); return; }
  const files = [...String(r.text || '').matchAll(/<[^>]*href>([^<]+)<\/[^>]*href>/gi)]
    .map(m => decodeURIComponent(m[1]))
    .filter(h => /\.(mp3|flac|m4a|aac|ogg|opus|wav)$/i.test(h));
  const uniq = [...new Set(files)];
  if (!uniq.length) { toast('远端目录里还没有音频文件'); return; }
  const ok = await confirmModal('从 WebDAV 拉取音频？', `发现 ${uniq.length} 个音频，将下载到下载目录后再扫描入库。`);
  if (!ok) return;
  const outDir = state.downloads?.dir || await window.liuliDesktop?.defaultDownloadDir?.();
  if (!outDir) { toast('先设置下载目录', true); return; }
  let done = 0, failed = 0;
  for (const href of uniq.slice(0, 50)) {
    const name = href.split('/').pop();
    const abs = /^https?:/i.test(href) ? href : dir + encodeURIComponent(name);
    const got = await window.liuliDesktop?.webdavGetBinary?.({ url: abs, headers: webdavAuth(), dir: outDir, name });
    if (got?.ok) done++; else failed++;
    toast(`下载中 ${done + failed}…`, false, 1000);
  }
  toast(`下载完成：成功 ${done} 个${failed ? `，失败 ${failed} 个` : ''}。可在「更多设置 → 文件夹」里扫描 ${outDir} 入库。`, failed > 0, 8000);
}

/* ---------------- 设置面板注入 ---------------- */
function extOptionsHTML() {
  const srv = extCfg.server || {};
  return `
  <div class="ext-sec" data-ext="search">
    <div class="ext-sec-head">搜索与列表</div>
    <label class="ext-row"><input type="checkbox" id="extPinyin" ${extCfg.pinyin ? 'checked' : ''}><span>拼音首字母搜索</span><em>打 zg / zhongguo 也能搜到「中国风」</em></label>
    <label class="ext-row"><input type="checkbox" id="extAlphaBar" ${extCfg.alphaBar ? 'checked' : ''}><span>列表字母索引条</span><em>右侧 A–Z 快速跳转，手机端不显示</em></label>
  </div>
  <div class="ext-sec" data-ext="power">
    <div class="ext-sec-head">播放与省电</div>
    <label class="ext-row"><input type="checkbox" id="extKeepAwake" ${extCfg.keepAwake ? 'checked' : ''}><span>播放时阻止系统休眠</span><em>关掉屏幕保护与自动睡眠，暂停后自动恢复</em></label>
    <label class="ext-row"><input type="checkbox" id="extAutoRadio" ${extCfg.autoRadio ? 'checked' : ''}><span>相似歌曲自动续播</span><em>队列快放完时按 Last.fm 相似度补 3 首本地曲目</em></label>
  </div>
  <div class="ext-sec" data-ext="remote">
    <div class="ext-sec-head">手机遥控</div>
    <label class="ext-row"><input type="checkbox" id="extRemote" ${extCfg.remote ? 'checked' : ''}><span>开启局域网遥控</span><em>手机浏览器打开遥控页，控制电脑上的播放</em></label>
    <div class="ext-remote-info" id="extRemoteInfo"></div>
  </div>
  <div class="ext-sec" data-ext="server">
    <div class="ext-sec-head">服务器音乐库（Subsonic / Navidrome）</div>
    <div class="ext-grid">
      <input class="ext-input" id="extSrvUrl" placeholder="http://192.168.1.5:4533" value="${esc(srv.url || '')}">
      <input class="ext-input" id="extSrvUser" placeholder="账号" value="${esc(srv.user || '')}">
      <input class="ext-input" id="extSrvPass" type="password" placeholder="密码" value="${esc(srv.pass || '')}">
    </div>
    <div class="ext-actions">
      <button type="button" class="mini-link" id="extSrvTest">测试连接</button>
      <button type="button" class="mini-link" id="extSrvOpen">打开音乐库</button>
      <span class="ext-hint" id="extSrvHint"></span>
    </div>
  </div>
  <div class="ext-sec" data-ext="cue">
    <div class="ext-sec-head">CUE 分轨</div>
    <div class="ext-actions">
      <button type="button" class="mini-link" id="extCuePick">导入 .cue 分轨</button>
      <span class="ext-hint">同时选中 .cue 和它指向的音频文件（flac/mp3/wav 均可）</span>
    </div>
  </div>
  <div class="ext-sec" data-ext="webdav">
    <div class="ext-sec-head">WebDAV 音乐文件同步</div>
    <div class="ext-actions">
      <button type="button" class="mini-link" id="extWdUp">上传当前列表音频</button>
      <button type="button" class="mini-link" id="extWdDown">从远端拉取音频</button>
    </div>
    <p class="ext-hint">用「更多设置 → 连接」里填的 WebDAV 账号，目录为下载设置里的 WebDAV 子目录。</p>
  </div>`;
}
function paintRemoteSection() {
  const box = document.getElementById('extRemoteInfo');
  if (!box) return;
  if (!extCfg.remote) { box.innerHTML = '<span class="ext-hint">未开启</span>'; return; }
  const urls = (remoteInfo?.urls || []).map(u => u.url);
  const pin = extCfg.remotePin;
  box.innerHTML = urls.length
    ? urls.map(u => `<div class="ext-remote-row"><code>${esc(u)}remote</code><button type="button" class="mini-link" data-copy="${esc(u)}remote">复制</button></div>`).join('')
      + `<div class="ext-hint">遥控密码：<strong>${esc(pin)}</strong></div>`
    : `<div class="ext-hint">已开启，端口 ${remoteInfo?.port || '—'}，密码 <strong>${esc(pin)}</strong></div>`;
  box.querySelectorAll('[data-copy]').forEach(b => {
    b.onclick = () => {
      const v = b.dataset.copy;
      try { navigator.clipboard.writeText(v); toast('链接已复制'); } catch (e) { toast(v); }
    };
  });
}
function bindExtOptions() {
  const card = $('modalCard');
  if (!card) return;
  const on = (id, ev, fn) => { const el = card.querySelector('#' + id); if (el) el[ev] = fn; };
  on('extPinyin', 'onchange', e => { extCfg.pinyin = e.target.checked; extSaveCfg(); if (extCfg.pinyin) loadPinyinTable().then(() => renderAll()); else renderAll(); });
  on('extAlphaBar', 'onchange', e => { extCfg.alphaBar = e.target.checked; extSaveCfg(); refreshAlphaBar(); });
  on('extKeepAwake', 'onchange', e => { extCfg.keepAwake = e.target.checked; extSaveCfg(); syncKeepAwake(); });
  on('extAutoRadio', 'onchange', e => { extCfg.autoRadio = e.target.checked; extSaveCfg(); toast(e.target.checked ? '相似续播已开启' : '相似续播已关闭'); });
  on('extRemote', 'onchange', e => setRemoteEnabled(e.target.checked));
  on('extSrvTest', 'onclick', async () => {
    const hint = card.querySelector('#extSrvHint');
    extCfg.server = {
      url: card.querySelector('#extSrvUrl')?.value.trim() || '',
      user: card.querySelector('#extSrvUser')?.value.trim() || '',
      pass: card.querySelector('#extSrvPass')?.value || ''
    };
    extSaveCfg();
    if (hint) hint.textContent = '正在连接…';
    try {
      const v = await srvTest();
      if (hint) hint.textContent = `连接成功 · 服务器版本 ${v}`;
    } catch (e) {
      if (hint) hint.textContent = e.message || '连接失败';
    }
  });
  on('extSrvOpen', 'onclick', () => {
    const card2 = $('modalCard');
    extCfg.server = {
      url: card2.querySelector('#extSrvUrl')?.value.trim() || '',
      user: card2.querySelector('#extSrvUser')?.value.trim() || '',
      pass: card2.querySelector('#extSrvPass')?.value || ''
    };
    extSaveCfg();
    $('modal').hidden = true;
    openServerLibrary();
  });
  on('extCuePick', 'onclick', () => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.multiple = true;
    inp.accept = '.cue,audio/*';
    inp.onchange = () => cueImportFiles(inp.files || []);
    inp.click();
  });
  on('extWdUp', 'onclick', () => webdavUploadFiles());
  on('extWdDown', 'onclick', () => webdavPullFiles());
  paintRemoteSection();
}

const _openOptionsModalExt = openOptionsModal;
openOptionsModal = function (...args) {
  const r = _openOptionsModalExt.apply(this, args);
  try {
    const card = $('modalCard');
    if (card && !card.querySelector('.ext-sec')) {
      const host = card.querySelector('.options-wrap') || card;
      const actions = host.querySelector('.modal-actions');
      if (actions) actions.insertAdjacentHTML('beforebegin', extOptionsHTML());
      else host.insertAdjacentHTML('beforeend', extOptionsHTML());
      bindExtOptions();
    }
  } catch (e) { console.warn('[ext] 设置注入失败', e); }
  return r;
};

/* ---------------- 右键菜单挂 MusicBrainz ---------------- */
const _showCtxMenuExt = showCtxMenu;
showCtxMenu = function (t, x, y) {
  _showCtxMenuExt.call(this, t, x, y);
  try {
    const m = $('ctxMenu');
    if (!m || !t) return;
    const danger = m.querySelector('[data-ctx="del"]');
    const btn = document.createElement('button');
    btn.dataset.ctx = 'mb';
    btn.innerHTML = `${icon('globe')}MusicBrainz 补全`;
    if (danger) m.insertBefore(btn, danger);
    else m.appendChild(btn);
    const w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`;
    m.style.top = `${Math.max(8, Math.min(y, innerHeight - h - 8))}px`;
  } catch (e) { /* ignore */ }
};
const _runCtxActionExt = runCtxAction;
runCtxAction = async function (action) {
  if (action === 'mb') {
    const t = ctxTarget;
    hideCtxMenu();
    if (t) await mbScrapeTrack(t);
    return;
  }
  return _runCtxActionExt.call(this, action);
};

/* ---------------- 服务器曲目评分（Subsonic setRating） ---------------- */
const _showCtxMenuSrv = showCtxMenu;
showCtxMenu = function (t, x, y) {
  _showCtxMenuSrv.call(this, t, x, y);
  try {
    const m = $('ctxMenu');
    const id = srvSongId(t);
    if (!m || !id) return;
    const danger = m.querySelector('[data-ctx="del"]');
    const bar = document.createElement('div');
    bar.className = 'ctx-rate';
    bar.style.cssText = 'display:flex;align-items:center;gap:2px;padding:5px 10px;flex-wrap:wrap';
    const cur = Number(t._srvRating) || 0;
    bar.innerHTML = `<span style="opacity:.55;font-size:12px;margin-right:6px">服务器评分</span>` +
      [1, 2, 3, 4, 5].map(n => `<button data-ctx-rate="${n}" title="${n} 星" style="background:none;border:0;padding:0 1px;font-size:15px;line-height:1;cursor:pointer;color:${n <= cur ? 'var(--accent, #e8c07a)' : 'inherit'}">${n <= cur ? '★' : '☆'}</button>`).join('') +
      `<button data-ctx-rate="0" title="清空评分" style="background:none;border:0;padding:0 4px;font-size:12px;cursor:pointer;opacity:.6">清空</button>`;
    if (danger) m.insertBefore(bar, danger);
    else m.appendChild(bar);
    const w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`;
    m.style.top = `${Math.max(8, Math.min(y, innerHeight - h - 8))}px`;
  } catch (e) { /* ignore */ }
};
$('ctxMenu').addEventListener('click', async e => {
  const btn = e.target.closest('[data-ctx-rate]');
  if (!btn) return;
  e.stopPropagation();
  const t = ctxTarget;
  const id = srvSongId(t);
  const rating = clamp(Number(btn.dataset.ctxRate) || 0, 0, 5);
  hideCtxMenu();
  if (!id) return;
  await srvRate(id, rating);
  t._srvRating = rating;
  toast(rating ? `已给服务器曲目打 ${rating} 星` : '已清空服务器评分');
}, true);

/* ---------------- 播客 / 有声书（RSS 订阅） ----------------
 * 订阅任意 RSS / Atom 播客，列出最新 60 集，点了就直接播（走远程播放通道），
 * 单集进度记在本机，下次点同一集从上次位置续上。 */
const PODCAST_POS_KEY = 'podcast-pos';
const podcastCache = new Map();

function podcastFeeds() {
  return Array.isArray(state.podcasts) ? state.podcasts : [];
}
function savePodcastFeeds(list) {
  state.podcasts = list.slice(0, 60);
  saveSetting('podcasts', state.podcasts);
}
function podcastPosMap() {
  try {
    const raw = JSON.parse(localStorage.getItem(PODCAST_POS_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch (e) { return {}; }
}
function podcastPos(id) {
  return Number(podcastPosMap()[id]) || 0;
}
function savePodcastPos(id, sec) {
  const map = podcastPosMap();
  if (!(sec > 5)) delete map[id];
  else map[id] = Math.round(sec);
  try { localStorage.setItem(PODCAST_POS_KEY, JSON.stringify(map)); } catch (e) { /* ignore */ }
}

function fmtPodTime(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(r).padStart(2, '0')}`;
}

async function podcastFetchText(url) {
  if (window.liuliDesktop?.fetchText) {
    const r = await window.liuliDesktop.fetchText({ url, timeout: 20000 });
    if (!r?.ok || (Number(r.status) || 0) >= 400) throw new Error(r?.error || `HTTP ${r?.status || '失败'}`);
    return r.text || '';
  }
  const res = await withTimeout(fetch(url, { headers: { Accept: 'application/rss+xml, application/xml, text/xml, */*' } }), 20000, '拉取 RSS 超时');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function podcastParse(xml, fallbackTitle = '') {
  const doc = new DOMParser().parseFromString(String(xml || ''), 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('不是有效的 RSS / Atom 文档');
  const channel = doc.getElementsByTagName('channel')[0] || doc.getElementsByTagName('feed')[0];
  if (!channel) throw new Error('没找到 channel / feed 节点');
  const textOf = (parent, tag) => (parent.getElementsByTagName(tag)[0]?.textContent || '').trim();
  const title = textOf(channel, 'title') || fallbackTitle || '未命名播客';
  let image = textOf(channel, 'url');
  if (!image) {
    const itImg = channel.getElementsByTagName('itunes:image')[0];
    image = itImg?.getAttribute('href') || '';
  }
  const items = [...channel.getElementsByTagName('item'), ...channel.getElementsByTagName('entry')];
  const dur = raw => {
    const s = String(raw || '').trim();
    if (!s) return 0;
    if (/^\d+$/.test(s)) return Number(s);
    const parts = s.split(':').map(v => Number(v) || 0);
    return parts.reduce((acc, v) => acc * 60 + v, 0);
  };
  const episodes = items.slice(0, 60).map((it, i) => {
    const enc = it.getElementsByTagName('enclosure')[0];
    let audio = enc?.getAttribute('url') || '';
    if (!audio) {
      const link = it.getElementsByTagName('link')[0];
      audio = link?.getAttribute('href') || (link?.textContent || '').trim();
    }
    const guid = textOf(it, 'guid') || it.getElementsByTagName('id')[0]?.textContent?.trim() || audio || `ep-${i}`;
    const pub = textOf(it, 'pubDate') || textOf(it, 'published') || textOf(it, 'updated');
    const cover = (() => {
      const img = it.getElementsByTagName('itunes:image')[0];
      return img?.getAttribute('href') || '';
    })();
    return {
      guid,
      title: textOf(it, 'title') || `第 ${i + 1} 集`,
      audio,
      cover,
      duration: dur(textOf(it, 'itunes:duration') || textOf(it, 'duration')),
      published: pub ? String(pub).slice(0, 25) : '',
      desc: (textOf(it, 'description') || textOf(it, 'summary')).replace(/<[^>]+>/g, ' ').trim().slice(0, 200)
    };
  }).filter(ep => !!ep.audio);
  return { title, image, episodes };
}

async function podcastLoadFeed(feed, force = false) {
  const hit = podcastCache.get(feed.url);
  if (hit && !force && Date.now() - hit.at < 10 * 60 * 1000) return hit.data;
  const xml = await podcastFetchText(feed.url);
  const data = podcastParse(xml, feed.title);
  podcastCache.set(feed.url, { data, at: Date.now() });
  return data;
}


function hidePodcastModal() {
  const card = $('modalCard');
  $('modal').hidden = true;
  $('modal').onclick = null;
  if (card) card.className = 'modal-card';
}


/* 播客进度：每 15 秒记一次当前集位置 */
setInterval(() => {
  const t = currentTrack();
  if (!t || !/^pod-/.test(t.id)) return;
  const el = player();
  if (el && el.src && !el.paused && el.currentTime > 5) savePodcastPos(t.id, el.currentTime);
}, 15000);


let extTickN = 0;
function extTick() {
  extTickN++;
  syncKeepAwake();
  pushRemoteState();
  const el = player();
  if (state.__cueEnd != null && el && !el.paused && el.currentTime >= state.__cueEnd - 0.18) {
    state.__cueEnd = null;
    step(1, true);
    return;
  }
  if (extTickN % 3 === 0) refreshAlphaBar();
  if (extTickN % 4 === 0) autoRadioExtend();
}
setInterval(extTick, 1000);

window.__liuliExt = {
  version: '0.46.0',
  cfg: extCfg,
  py: pyInitials,
  mqMatch,
  loadPy: loadPinyinTable,
  openOptions: () => openOptionsModal(),
  parseCue,
  cueTime,
  openServerLibrary,
  mbScrapeTrack,
  cueImportFiles,
  webdavUploadFiles,
  webdavPullFiles,
  setRemoteEnabled,
  refreshAlphaBar
};


/* ================= 0.46.0 扩展包 =================
 * 1) 参数均衡编辑器  2) 跳过静音 / 音量一致性  3) M4B 章节
 * 4) 播客增强（倍速、跳片头、下载、OPML）  5) 听歌报告  6) 搜索历史 + Ctrl+K 命令面板
 */

/* ---------- 1. 参数均衡 ---------- */
const PARA_TYPES = [['PK', '峰值'], ['LS', '低架'], ['HS', '高架']];

function paintParaEq() {
  const list = $('eqParaList');
  if (list) {
    const rows = state.paraEq || [];
    if (!rows.length) {
      list.dataset.rendered = '0';
      list.innerHTML = '<div class="eq-para-empty">还没有滤波器，点「加一条」或导入 AutoEQ</div>';
    } else if (list.dataset.rendered !== String(rows.length)) {
      list.dataset.rendered = String(rows.length);
      const opts = f => PARA_TYPES.map(([v, l]) => `<option value="${v}"${f.type === v ? ' selected' : ''}>${l}</option>`).join('');
      list.innerHTML = rows.map((f, i) => '<div class="eq-para-row" data-para-row="' + i + '">'
        + '<select data-para="type">' + opts(f) + '</select>'
        + `<input data-para="fc" type="number" min="20" max="20000" step="10" value="${Math.round(Number(f.fc) || 1000)}" title="中心频率 Hz">`
        + `<input data-para="gain" type="number" min="-18" max="18" step="0.5" value="${Number(f.gain) || 0}" title="增益 dB">`
        + `<input data-para="q" type="number" min="0.1" max="12" step="0.1" value="${Number(f.q) || 0.7}" title="Q 值">`
        + `<button class="eq-para-del" data-para-del="${i}" title="删除">✕</button>`
        + '</div>').join('');
    }
  }
  const ss = $('skipSilenceToggle');
  if (ss) ss.checked = !!state.skipSilence;
  const ln = $('loudNormToggle');
  if (ln) ln.checked = !!state.loudNorm;
}

(function initParaEqUi() {
  const list = $('eqParaList');
  if (list) {
    list.addEventListener('input', e => {
      const row = e.target.closest('[data-para-row]');
      const key = e.target.dataset ? e.target.dataset.para : '';
      if (!row || !key) return;
      const f = (state.paraEq || [])[Number(row.dataset.paraRow)];
      if (!f) return;
      if (key === 'type') f.type = ['PK', 'LS', 'HS'].includes(e.target.value) ? e.target.value : 'PK';
      else if (key === 'fc') f.fc = clamp(Number(e.target.value) || 1000, 20, 20000);
      else if (key === 'gain') f.gain = clamp(Number(e.target.value) || 0, -18, 18);
      else if (key === 'q') f.q = clamp(Number(e.target.value) || 0.7, 0.1, 12);
      saveSetting('paraEq', state.paraEq);
      rebuildParaEq();
    });
    list.addEventListener('click', e => {
      const del = e.target.closest('[data-para-del]');
      if (!del) return;
      state.paraEq.splice(Number(del.dataset.paraDel), 1);
      saveSetting('paraEq', state.paraEq);
      list.dataset.rendered = '';
      paintParaEq();
      rebuildParaEq();
    });
  }
  const add = $('eqParaAdd');
  if (add) add.onclick = () => {
    if ((state.paraEq || []).length >= 12) { toast('最多 12 条滤波器', true); return; }
    state.paraEq = [...(state.paraEq || []), { type: 'PK', fc: 1000, gain: 3, q: 1 }];
    saveSetting('paraEq', state.paraEq);
    if (list) list.dataset.rendered = '';
    paintParaEq();
    rebuildParaEq();
    toast('加了一条峰值滤波器，拖动数值实时生效');
  };
})();

/* ---------- 2. 跳过静音 / 音量一致性开关 ---------- */
(function initAudioExtras() {
  const ss = $('skipSilenceToggle');
  if (ss) ss.onchange = () => {
    state.skipSilence = !!ss.checked;
    saveSetting('skipSilence', state.skipSilence);
    silenceSince = 0;
    skipBudget = 0;
    toast(state.skipSilence ? '跳过静音：开（本地文件生效）' : '跳过静音：关');
  };
  const ln = $('loudNormToggle');
  if (ln) ln.onchange = () => {
    state.loudNorm = !!ln.checked;
    saveSetting('loudNorm', state.loudNorm);
    applyLoudNorm();
    toast(state.loudNorm ? '音量一致性：开（压限 3.5:1）' : '音量一致性：关');
  };
})();

/* ---------- 3. M4B / MP4 章节 ---------- */
function chapterExt(t) {
  return String(t && (t.fileName || t.path) || '').split('.').pop().toLowerCase();
}

async function loadChapters(t) {
  if (!t || t.remote) return [];
  if (Array.isArray(t._chapters)) return t._chapters;
  if (!['m4b', 'm4a', 'mp4', 'm4r', 'aac', 'mp3'].includes(chapterExt(t))) return [];
  if (!window.liuliDesktop?.readChapters) return [];
  const filePath = t.absPath || desktopPathFor(t.file);
  if (!filePath) return [];
  try {
    const r = await window.liuliDesktop.readChapters(filePath);
    if (!r?.ok || !Array.isArray(r.chapters)) return [];
    t._chapters = r.chapters;
    return r.chapters;
  } catch (e) {
    return [];
  }
}

async function openChaptersModal(t = currentTrack()) {
  if (!t) { toast('先播一首有声书（m4b / mp4）', true); return; }
  const chapters = await loadChapters(t);
  if (!chapters.length) {
    toast('这首没有章节信息（m4b / mp4 的 chpl，或 MP3 的 CHAP 帧）', true, 3200);
    return;
  }
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card';
  card.innerHTML = `<h3>章节 · ${esc(t.title || '')}</h3>
    <div class="options-hint">共 ${chapters.length} 章，点一行跳到该章。</div>
    <div id="chapterList"></div>
    <div class="modal-actions"><button class="btn" data-close>关闭</button></div>`;
  const list = card.querySelector('#chapterList');
  const render = () => {
    const cur = player().currentTime || 0;
    list.replaceChildren();
    chapters.forEach((c, i) => {
      const next = chapters[i + 1];
      const isCur = cur >= c.start - 0.5 && (!next || cur < next.start);
      const btn = document.createElement('button');
      btn.className = `chapter-row${isCur ? ' current' : ''}`;
      btn.innerHTML = `<strong style="flex:1;min-width:80px">${esc(c.title)}</strong><span>${fmtPodTime(c.start)}</span>`;
      btn.onclick = () => {
        const el = player();
        if (!el.src) { toast('还没有加载音频', true); return; }
        el.currentTime = c.start;
        toast(`跳到：${c.title}`);
        render();
      };
      list.append(btn);
    });
  };
  render();
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
}

async function chapterStep(dir) {
  const t = currentTrack();
  if (!t) { toast('先播一首有声书（m4b / mp4 / mp3）', true); return; }
  const chapters = await loadChapters(t);
  if (chapters.length < 2) { toast('这首没有章节信息', true); return; }
  const el = player();
  const cur = el.currentTime || 0;
  let idx = 0;
  chapters.forEach((c, i) => { if (cur >= c.start - 0.5) idx = i; });
  const next = clamp(idx + dir, 0, chapters.length - 1);
  if (next === idx && dir > 0) { toast('已经是最后一章'); return; }
  el.currentTime = chapters[next].start;
  toast(`第 ${next + 1}/${chapters.length} 章 · ${chapters[next].title}`);
}
/* 右键菜单加「章节」 */
const _showCtxMenuChap = showCtxMenu;
showCtxMenu = function (t, x, y) {
  _showCtxMenuChap.call(this, t, x, y);
  try {
    const m = $('ctxMenu');
    if (!t || !m) return;
    const danger = m.querySelector('[data-ctx="del"]');
    const put = (id, html) => {
      const btn = document.createElement('button');
      btn.dataset.ctx = id;
      btn.innerHTML = html;
      if (danger) m.insertBefore(btn, danger); else m.appendChild(btn);
    };
    let added = false;
    if (!t.remote && ['m4b', 'mp4', 'm4a', 'm4r', 'mp3'].includes(chapterExt(t)) && !m.querySelector('[data-ctx="chap"]')) {
      put('chap', '章节列表');
      added = true;
    }
    if (Number(t.rate) > 0 && !m.querySelector('[data-ctx="rateFollow"]')) {
      put('rateFollow', `倍速跟随全局（当前 ${t.rate}×）`);
      added = true;
    }
    if (added) {
      const w = m.offsetWidth, h = m.offsetHeight;
      m.style.left = `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`;
      m.style.top = `${Math.max(8, Math.min(y, innerHeight - h - 8))}px`;
    }
  } catch (e) { /* ignore */ }
};
const _runCtxActionChap = runCtxAction;
runCtxAction = async function (action) {
  if (action === 'chap') {
    const t = ctxTarget;
    hideCtxMenu();
    if (t) await openChaptersModal(t);
    return;
  }
  if (action === 'rateFollow') {
    const t = ctxTarget;
    hideCtxMenu();
    if (!t) return;
    delete t.rate;
    if (!t.remote) dbPut('tracks', t).catch(() => {});
    const cur = currentTrack();
    if (cur && cur.id === t.id) {
      // 走统一的 applyTrackRate，均衡器那条链上的 audio 也要一起改回来
      applyTrackRate(cur);
    }
    toast(`这首跟随全局倍速了：${state.rate}×`);
    return;
  }
  return _runCtxActionChap.call(this, action);
};

/* ---------- 4. 播客增强 ---------- */
function podcastTrack(feed, ep) {
  const id = `pod-${String(ep.guid || ep.title).slice(0, 110)}`;
  return {
    id,
    title: ep.title,
    artist: feed.title,
    album: '播客',
    url: ep.audio,
    cover: ep.cover || feed.image || '',
    duration: ep.duration || 0,
    remote: true,
    quality: 'podcast',
    colors: hashPalette(ep.title || 'podcast'),
    addedAt: Date.now(),
    pageUrl: ep.audio,
    sourceName: feed.title || '播客',
    rate: Number(feed.speed) > 0 ? Number(feed.speed) : undefined
  };
}

function playPodcastEpisode(feed, ep) {
  const t = podcastTrack(feed, ep);
  onlineMap.set(t.id, t);
  state.queue = [t.id];
  state.qIndex = 0;
  const resume = podcastPos(t.id);
  const skip = clamp(Number(feed.skipIntro) || 0, 0, 300);
  const seekTo = resume > 10 ? resume : (skip > 0 ? skip : 0);
  if (seekTo > 0) {
    const el = player();
    const seekOnce = () => {
      try { el.currentTime = Math.max(0, Math.min(seekTo, (el.duration || seekTo + 5) - 2)); } catch (e) { /* ignore */ }
    };
    el.addEventListener('loadedmetadata', seekOnce, { once: true });
    setTimeout(seekOnce, 2500);
  }
  loadTrack(t, true);
  hidePodcastModal();
  const bits = [];
  if (resume > 10) bits.push(`从 ${fmtPodTime(resume)} 继续`);
  else if (skip > 0) bits.push(`跳过片头 ${skip}s`);
  if (Number(feed.speed) > 0) bits.push(`${feed.speed}×`);
  toast(`正在播放：${ep.title}${bits.length ? ` · ${bits.join(' · ')}` : ''}`);
}

function downloadPodcastEpisode(feed, ep) {
  const t = podcastTrack(feed, ep);
  onlineMap.set(t.id, t);
  const task = downloadOnline(t);
  if (task) toast(`已加入下载：${ep.title}`, false, 2600);
}

function podcastExportOpml() {
  const feeds = podcastFeeds();
  if (!feeds.length) { toast('还没有订阅可以导出', true); return; }
  const body = feeds.map(f => `    <outline type="rss" text="${esc(f.title || f.url)}" title="${esc(f.title || f.url)}" xmlUrl="${esc(f.url)}"/>`).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head><title>琉音播客订阅</title></head>\n  <body>\n${body}\n  </body>\n</opml>\n`;
  const blob = new Blob([xml], { type: 'text/x-opml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `liuli-podcasts-${new Date().toISOString().slice(0, 10)}.opml`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast(`已导出 ${feeds.length} 个订阅`);
}

async function podcastImportOpml(text) {
  const urls = [...String(text || '').matchAll(/xmlUrl\s*=\s*["']([^"']+)["']/gi)]
    .map(m => m[1].replace(/&amp;/g, '&'))
    .filter(u => /^https?:\/\//i.test(u));
  if (!urls.length) { toast('这个文件里没有 xmlUrl 订阅项', true); return; }
  const exists = new Set(podcastFeeds().map(f => f.url));
  const fresh = [...new Set(urls)].filter(u => !exists.has(u));
  if (!fresh.length) { toast('这些订阅都已经在了'); return; }
  savePodcastFeeds([...fresh.map(url => ({ url, title: '', image: '', addedAt: Date.now() })), ...podcastFeeds()]);
  toast(`导入 ${fresh.length} 个订阅，正在拉取标题`);
  for (const url of fresh.slice(0, 20)) {
    try {
      const data = await podcastLoadFeed({ url, title: '' }, true);
      const cur = podcastFeeds().find(f => f.url === url);
      if (cur) { cur.title = data.title; cur.image = data.image; }
    } catch (e) { /* 单个失败不影响其它 */ }
  }
  savePodcastFeeds(podcastFeeds());
  if (!$('modal').hidden) openPodcastModal();
}

function openPodcastModal() {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card';
  const feeds = podcastFeeds();
  card.innerHTML = `
    <h3>播客 / 有声书</h3>
    <p class="options-hint">订阅 RSS 或 Atom 地址，列最新 60 集；每个源可单独设倍速和片头跳过，单集可下载。</p>
    <div style="display:flex;gap:8px;margin:10px 0 12px;flex-wrap:wrap">
      <input id="podUrl" type="url" placeholder="https://example.com/feed.xml" style="flex:1;min-width:200px" spellcheck="false">
      <button class="btn primary" data-pod-add>订阅</button>
      <button class="mini-link" data-pod-opml-in>导入 OPML</button>
      <button class="mini-link" data-pod-opml-out>导出 OPML</button>
      <input type="file" id="podOpmlFile" accept=".opml,.xml,text/xml,text/x-opml" hidden>
    </div>
    <div id="podFeeds"></div>
    <div class="modal-actions"><button class="btn" data-close>关闭</button></div>`;
  const list = card.querySelector('#podFeeds');
  const addBox = card.querySelector('#podUrl');
  const opmlFile = card.querySelector('#podOpmlFile');
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };

  card.querySelector('[data-pod-opml-out]').onclick = podcastExportOpml;
  card.querySelector('[data-pod-opml-in]').onclick = () => opmlFile.click();
  opmlFile.onchange = async e => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try { await podcastImportOpml(await f.text()); } catch (err) { toast(`导入失败：${err.message || err}`, true); }
  };

  const renderFeeds = () => {
    const now = podcastFeeds();
    list.replaceChildren();
    if (!now.length) {
      const empty = document.createElement('div');
      empty.className = 'options-hint';
      empty.textContent = '还没有订阅，先粘一个 RSS 地址。';
      list.append(empty);
      return;
    }
    now.forEach(feed => {
      const row = document.createElement('div');
      row.style.cssText = 'border:1px solid rgba(127,127,127,.22);border-radius:10px;padding:10px 12px;margin-bottom:10px';
      const speedOpts = [0, 1, 1.1, 1.25, 1.5, 1.75, 2].map(v => `<option value="${v}"${Number(feed.speed || 0) === v ? ' selected' : ''}>${v ? `${v}×` : '默认'}</option>`).join('');
      row.innerHTML = `
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <strong style="flex:1;min-width:150px">${esc(feed.title || feed.url)}</strong>
          <button class="mini-link" data-pod-open>展开</button>
          <button class="mini-link" data-pod-refresh>刷新</button>
          <button class="mini-link" data-pod-del>取消订阅</button>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px;font-size:12px">
          <span style="opacity:.6">默认倍速</span>
          <select data-pod-speed style="background:transparent;border:1px solid rgba(127,127,127,.28);border-radius:6px;padding:2px 4px;color:inherit">${speedOpts}</select>
          <span style="opacity:.6">跳过片头</span>
          <input data-pod-skip type="number" min="0" max="300" step="5" value="${clamp(Number(feed.skipIntro) || 0, 0, 300)}" style="width:64px;background:transparent;border:1px solid rgba(127,127,127,.28);border-radius:6px;padding:2px 4px;color:inherit"> 秒
        </div>
        <div class="options-hint" style="margin-top:6px;word-break:break-all">${esc(feed.url)}</div>
        <div data-pod-eps hidden style="margin-top:8px"></div>`;
      const eps = row.querySelector('[data-pod-eps]');
      const openBtn = row.querySelector('[data-pod-open]');
      row.querySelector('[data-pod-speed]').onchange = e => {
        const cur = podcastFeeds().find(f => f.url === feed.url);
        if (!cur) return;
        cur.speed = Number(e.target.value) || 0;
        savePodcastFeeds(podcastFeeds());
        toast(cur.speed ? `这个源默认 ${cur.speed}×` : '这个源恢复默认倍速');
      };
      row.querySelector('[data-pod-skip]').onchange = e => {
        const cur = podcastFeeds().find(f => f.url === feed.url);
        if (!cur) return;
        cur.skipIntro = clamp(Number(e.target.value) || 0, 0, 300);
        savePodcastFeeds(podcastFeeds());
        toast(cur.skipIntro ? `这个源跳过片头 ${cur.skipIntro} 秒` : '已取消片头跳过');
      };
      const fill = async (force = false) => {
        eps.hidden = false;
        eps.textContent = '正在拉取…';
        try {
          const data = await podcastLoadFeed(feed, force);
          if (data.title && data.title !== feed.title) {
            const cur = podcastFeeds().find(f => f.url === feed.url);
            if (cur) { cur.title = data.title; cur.image = data.image || cur.image; savePodcastFeeds(podcastFeeds()); }
          }
          eps.replaceChildren();
          if (!data.episodes.length) {
            eps.textContent = '这个源里没有找到可播放的单集（enclosure / link 都为空）';
            return;
          }
          data.episodes.forEach(ep => {
            const item = document.createElement('div');
            item.style.cssText = 'padding:8px 0;border-top:1px solid rgba(127,127,127,.14)';
            const pos = podcastPos(`pod-${String(ep.guid).slice(0, 110)}`);
            item.innerHTML = `
              <div style="display:flex;gap:8px;align-items:center">
                <button class="mini-link" data-pod-play style="flex:0 0 auto">播放</button>
                <button class="mini-link" data-pod-dl style="flex:0 0 auto">下载</button>
                <span style="flex:1;min-width:110px">${esc(ep.title)}</span>
                <span style="opacity:.6;font-size:12px;white-space:nowrap">${[ep.duration ? fmtPodTime(ep.duration) : '', pos > 10 ? `续 ${fmtPodTime(pos)}` : ''].filter(Boolean).join(' · ')}</span>
              </div>
              ${ep.published ? `<div style="opacity:.5;font-size:12px;margin-top:2px">${esc(ep.published)}</div>` : ''}`;
            item.querySelector('[data-pod-play]').onclick = () => playPodcastEpisode(feed, ep);
            item.querySelector('[data-pod-dl]').onclick = () => downloadPodcastEpisode(feed, ep);
            eps.append(item);
          });
        } catch (e) {
          eps.textContent = `拉取失败：${e.message || e}`;
        }
      };
      openBtn.onclick = () => {
        if (!eps.hidden) { eps.hidden = true; openBtn.textContent = '展开'; return; }
        openBtn.textContent = '收起';
        fill(false);
      };
      row.querySelector('[data-pod-refresh]').onclick = () => fill(true);
      row.querySelector('[data-pod-del]').onclick = () => {
        savePodcastFeeds(podcastFeeds().filter(f => f.url !== feed.url));
        podcastCache.delete(feed.url);
        renderFeeds();
        toast('已取消订阅');
      };
      list.append(row);
    });
  };

  const addFeed = async () => {
    const url = String(addBox.value || '').trim();
    if (!/^https?:\/\//i.test(url)) { toast('填一个 http(s) 开头的 RSS 地址', true); return; }
    if (podcastFeeds().some(f => f.url === url)) { toast('这个源已经订阅过了'); return; }
    addBox.value = '';
    savePodcastFeeds([{ url, title: '', image: '', addedAt: Date.now() }, ...podcastFeeds()]);
    renderFeeds();
    try {
      const data = await podcastLoadFeed({ url, title: '' }, true);
      const cur = podcastFeeds().find(f => f.url === url);
      if (cur) { cur.title = data.title; cur.image = data.image; }
      savePodcastFeeds(podcastFeeds());
      renderFeeds();
      toast(`已订阅：${data.title}（${data.episodes.length} 集）`);
    } catch (e) {
      toast(`订阅失败：${e.message || e}`, true);
    }
  };
  card.querySelector('[data-pod-add]').onclick = addFeed;
  addBox.onkeydown = e => { if (e.key === 'Enter') addFeed(); };
  renderFeeds();
}

/* ---------- 4.5 无障碍播报 ---------- */
let srTimer = 0;
function announce(text) {
  const box = $('srStatus');
  if (!box || !text) return;
  box.textContent = '';
  clearTimeout(srTimer);
  srTimer = setTimeout(() => { box.textContent = String(text).slice(0, 200); }, 40);
}

const _toastA11y = toast;
toast = function (msg, isError = false, ms = 2200, detail = '') {
  if (isError) announce(`提示：${msg}`);
  return _toastA11y.call(this, msg, isError, ms, detail);
};

const _loadTrackA11y = loadTrack;
loadTrack = async function (t, autoplay = true, skipFade = false) {
  const res = await _loadTrackA11y.call(this, t, autoplay, skipFade);
  try {
    if (t) announce(`正在播放：${t.title || '未知曲目'}${t.artist ? ` · ${t.artist}` : ''}`);
  } catch (e) { /* ignore */ }
  return res;
};
/* ---------- 5. 听歌报告 ---------- */
function openYearRecap(year = new Date().getFullYear()) {
  const tracks = state.tracks || [];
  const from = new Date(`${year}-01-01T00:00:00`).getTime();
  const to = new Date(`${year + 1}-01-01T00:00:00`).getTime();
  const yearTracks = tracks.filter(t => (Number(t.lastPlayed) || 0) >= from && (Number(t.lastPlayed) || 0) < to);
  const totalPlays = tracks.reduce((n, t) => n + (Number(t.plays) || 0), 0);
  const totalSec = tracks.reduce((n, t) => n + (Number(t.duration) || 0), 0);
  const artistMap = new Map();
  const albumMap = new Map();
  const songMap = new Map();
  for (const t of tracks) {
    const plays = Number(t.plays) || 0;
    if (!plays) continue;
    const a = t.artist || '未知歌手';
    artistMap.set(a, (artistMap.get(a) || 0) + plays);
    const al = t.album || '未分专辑';
    albumMap.set(al, (albumMap.get(al) || 0) + plays);
    songMap.set(t.title || '未命名', (songMap.get(t.title || '未命名') || 0) + plays);
  }
  const top = (map, n) => [...map.entries()].sort((x, y) => y[1] - x[1]).slice(0, n);
  const longest = tracks.slice().sort((a, b) => (Number(b.duration) || 0) - (Number(a.duration) || 0))[0];
  const artists = top(artistMap, 5);
  const albums = top(albumMap, 3);
  const songs = top(songMap, 5);
  const yearSec = yearTracks.reduce((n, t) => n + (Number(t.duration) || 0), 0);

  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card';
  const line = (rows, unit = '次') => rows.length
    ? rows.map(([k, v], i) => `<div style="display:flex;gap:10px;padding:5px 0;border-top:1px solid rgba(127,127,127,.12)"><span style="width:20px;opacity:.5">${i + 1}</span><span style="flex:1;min-width:90px">${esc(k)}</span><span style="opacity:.65;font-size:12px">${v}${unit}</span></div>`).join('')
    : '<div class="options-hint">还没有数据</div>';
  card.innerHTML = `
    <h3>听歌报告 · ${year}</h3>
    <div class="options-hint">依据本机播放次数与最近播放时间统计，不上传任何数据。</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;margin:12px 0">
      <div style="border:1px solid rgba(127,127,127,.2);border-radius:10px;padding:10px"><div style="font-size:22px">${yearTracks.length}</div><div style="opacity:.6;font-size:12px">今年听过的歌</div></div>
      <div style="border:1px solid rgba(127,127,127,.2);border-radius:10px;padding:10px"><div style="font-size:22px">${totalPlays}</div><div style="opacity:.6;font-size:12px">累计播放次数</div></div>
      <div style="border:1px solid rgba(127,127,127,.2);border-radius:10px;padding:10px"><div style="font-size:22px">${fmtPodTime(totalSec)}</div><div style="opacity:.6;font-size:12px">曲库总时长</div></div>
      <div style="border:1px solid rgba(127,127,127,.2);border-radius:10px;padding:10px"><div style="font-size:22px">${fmtPodTime(yearSec)}</div><div style="opacity:.6;font-size:12px">今年的曲目时长</div></div>
    </div>
    <div class="options-section-head"><strong>最常听的歌手</strong><em>Top 5</em></div>
    ${line(artists)}
    <div class="options-section-head" style="margin-top:10px"><strong>最常听的专辑</strong><em>Top 3</em></div>
    ${line(albums)}
    <div class="options-section-head" style="margin-top:10px"><strong>单曲循环榜</strong><em>Top 5</em></div>
    ${line(songs)}
    <div class="options-hint" style="margin-top:10px">${longest ? `最长一首：${esc(longest.title || '')} · ${fmtPodTime(longest.duration || 0)}` : ''}</div>
    <div class="modal-actions">
      <button class="btn" data-report-copy>复制文案</button>
      <button class="btn primary" data-close>关闭</button>
    </div>`;
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  $('modal').onclick = e => { if (e.target === modalEl()) close(); };
  card.querySelector('[data-report-copy]').onclick = () => {
    const text = `琉音 ${year} 听歌报告\n今年听过 ${yearTracks.length} 首 · 累计播放 ${totalPlays} 次\n最常听：${artists.map(([k, v]) => `${k}（${v} 次）`).join('、') || '暂无'}\n单曲循环：${songs[0] ? `${songs[0][0]}（${songs[0][1]} 次）` : '暂无'}`;
    copyText(text, '报告文案已复制');
  };
}

function modalEl() { return $('modal'); }

/* ---------- 6. 搜索历史 + Ctrl+K 命令面板 ---------- */
const SEARCH_HISTORY_MAX = 8;

function pushSearchHistory(q) {
  const text = String(q || '').trim();
  if (text.length < 2) return;
  const list = [text, ...(state.searchHistory || []).filter(v => v !== text)].slice(0, SEARCH_HISTORY_MAX);
  state.searchHistory = list;
  saveSetting('searchHistory', list);
}

function renderSearchHistory() {
  const wrap = $('searchHistory');
  const input = $('search');
  if (!wrap || !input) return;
  const show = document.activeElement === input && !input.value.trim() && (state.searchHistory || []).length;
  wrap.hidden = !show;
  if (!show) return;
  wrap.replaceChildren();
  for (const q of state.searchHistory || []) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = q;
    b.onclick = () => {
      input.value = q;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    };
    wrap.append(b);
  }
}

(function initSearchHistory() {
  const input = $('search');
  if (!input) return;
  let box = $('searchHistory');
  if (!box) {
    box = document.createElement('div');
    box.id = 'searchHistory';
    box.className = 'search-history';
    box.hidden = true;
    input.parentElement.append(box);
  }
  input.addEventListener('focus', renderSearchHistory);
  input.addEventListener('input', () => { if (!input.value.trim()) renderSearchHistory(); else box.hidden = true; });
  input.addEventListener('blur', () => setTimeout(() => { box.hidden = true; }, 150));
  const commitHistory = () => { pushSearchHistory(input.value); renderSearchHistory(); };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') setTimeout(commitHistory, 30);
  }, true);
  input.addEventListener('blur', commitHistory);
  document.addEventListener('click', e => { if (!e.target.closest('#searchHistory') && e.target !== input) box.hidden = true; });
})();

const COMMAND_LIST = () => [
  { id: 'play', label: '播放 / 暂停', hint: '空格', run: () => togglePlay() },
  { id: 'next', label: '下一首', hint: 'Ctrl+→', run: () => step(1) },
  { id: 'prev', label: '上一首', hint: 'Ctrl+←', run: () => step(-1) },
  { id: 'lib', label: '跳转 · 音乐库', run: () => { setView('library') } },
  { id: 'fav', label: '跳转 · 我喜欢', run: () => { setView('favorites') } },
  { id: 'recent', label: '跳转 · 最近播放', run: () => { setView('recent') } },
  { id: 'queue', label: '跳转 · 播放队列', run: () => { setView('queue') } },
  { id: 'online', label: '跳转 · 在线音源', run: () => { setView('online') } },
  { id: 'opt', label: '打开选项中心', run: () => openOptionsModal() },
  { id: 'eq', label: '打开均衡器', run: () => openEq() },
  { id: 'pod', label: '播客 / 有声书', run: () => openPodcastModal() },
  { id: 'recap', label: '年度听歌回顾', run: () => openYearRecap() },
  { id: 'chap', label: '当前曲目的章节', run: () => openChaptersModal() },
  { id: 'chapPrev', label: '上一章', run: () => chapterStep(-1) },
  { id: 'chapNext', label: '下一章', run: () => chapterStep(1) },
  { id: 'random', label: '随机播一首', run: () => { const list = state.tracks; if (!list.length) { toast('曲库还是空的', true); return; } const t = list[Math.floor(Math.random() * list.length)]; state.queue = [t.id]; state.qIndex = 0; loadTrack(t, true); } },
  { id: 'import', label: '导入音乐文件夹', run: () => { const f = $('btnImport'); if (f) f.click(); } },
  { id: 'lyrics', label: '全屏歌词', run: () => (state.overlay ? closeOverlay() : openOverlay()) }
];

let ckFiltered = [];
function openCommandPalette() {
  const card = $('modalCard');
  $('modal').hidden = false;
  card.className = 'modal-card';
  card.innerHTML = `
    <h3>命令面板</h3>
    <input id="ckInput" type="text" placeholder="输入命令或视图名，回车执行" style="width:100%" autocomplete="off" spellcheck="false">
    <div class="ck-list" id="ckList"></div>
    <div class="modal-actions"><button class="btn" data-close>关闭</button><span>Ctrl / ⌘ + K 随时呼出</span></div>`;
  const input = card.querySelector('#ckInput');
  const list = card.querySelector('#ckList');
  let active = 0;
  const render = () => {
    const q = input.value.trim().toLowerCase();
    ckFiltered = COMMAND_LIST().filter(c => !q || c.label.toLowerCase().includes(q) || c.id.includes(q));
    active = Math.min(active, Math.max(0, ckFiltered.length - 1));
    list.replaceChildren();
    if (!ckFiltered.length) { list.innerHTML = '<div class="options-hint">没有匹配的命令</div>'; return; }
    ckFiltered.forEach((c, i) => {
      const btn = document.createElement('button');
      btn.className = `ck-item${i === active ? ' active' : ''}`;
      btn.innerHTML = `<span>${esc(c.label)}</span>${c.hint ? `<em>${esc(c.hint)}</em>` : ''}`;
      btn.onclick = () => { close(); c.run(); };
      list.append(btn);
    });
  };
  const close = () => { $('modal').hidden = true; $('modal').onclick = null; card.className = 'modal-card'; };
  card.querySelector('[data-close]').onclick = close;
  $('modal').onclick = e => { if (e.target === $('modal')) close(); };
  input.addEventListener('input', () => { active = 0; render(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, ckFiltered.length - 1); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); render(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const cmd = ckFiltered[active];
      if (cmd) { close(); cmd.run(); }
    }
  });
  render();
  setTimeout(() => input.focus(), 30);
}

document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 'k') {
    e.preventDefault();
    e.stopPropagation();
    openCommandPalette();
  }
}, true);

/* 选项中心「更多设置」里的听歌报告入口 */
const _openOptionsExt = openOptionsModal;
openOptionsModal = function () {
  _openOptionsExt.apply(this, arguments);
  const card = $('modalCard');
  const grid = card.querySelector('.options-shortcuts');
  if (!grid || grid.querySelector('[data-year-report]')) return;
  const btn = document.createElement('button');
  btn.dataset.yearReport = '1';
  btn.innerHTML = `${icon('chart') || icon('eq')}<span>年度回顾</span>`;
  btn.onclick = () => openYearRecap();
  grid.append(btn);
};
