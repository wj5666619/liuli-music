/* 琉璃音乐 · Service Worker
 * 策略：网络优先，失败回落缓存 —— 本地服务在时永远拿最新文件，断网/服务停掉时还能打开壳。
 * 不做跨域缓存（在线音源插件自己处理请求）。
 */
const CACHE = 'liuli-shell-v82';

const CORE = [
  './',
  './index.html',
  './lyrics-win.html',
  './manifest.webmanifest',
  './assets/css/style.css',
  './assets/css/lyrics-win.css',
  './assets/js/qrc.min.js',
  './assets/js/core.min.js',
  './assets/js/app.min.js',
  './assets/js/hot.min.js',
  './assets/js/plugin-catalog.min.js',
  './assets/js/lyrics-win.min.js',
  './assets/vendor/crypto-js.min.js',
  './assets/vendor/dayjs.min.js',
  './assets/vendor/he.min.js',
  './assets/vendor/qrcode-generator.js',
  './assets/vendor/big-integer.min.js',
  './assets/vendor/qs.min.js',
  './assets/icon.svg',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/apple-touch-icon.png',
  './assets/backdrops/starry.webp',
  './assets/backdrops/sakura.webp',
  './assets/backdrops/coast.webp',
  './assets/backdrops/aurora.webp'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(CORE.map(url => cache.add(url).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('liuli-shell-') && k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== location.origin) return;      // 跨域交给网络，不污染缓存
  if (req.headers.has('range')) return;            // 分片音频不缓存

  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res && res.ok && res.status === 200) {
        const copy = res.clone();
        const cache = await caches.open(CACHE);
        cache.put(req, copy).catch(() => {});
      }
      return res;
    } catch (err) {
      const cached = await caches.match(req);
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const shell = await caches.match('./index.html');
        if (shell) return shell;
      }
      throw err;
    }
  })());
});





