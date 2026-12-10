/* 琉璃音乐 · Service Worker
 * 策略：网络优先，失败回落缓存 —— 本地服务在时永远拿最新文件，断网/服务停掉时还能打开壳。
 * 不做跨域缓存（在线音源插件自己处理请求）。
 */
const CACHE = 'liuli-shell-v20';

const CORE = [
  './',
  './index.html',
  './lyrics-win.html',
  './manifest.webmanifest',
'./plugins/subscription.json',
  './assets/css/style.css',
  './assets/css/lyrics-win.css',
  './assets/js/core.js',
  './assets/js/app.js',
  './assets/js/demo.js',
  './assets/js/lyrics-win.js',
  './assets/vendor/crypto-js.min.js',
  './assets/vendor/dayjs.min.js',
  './assets/vendor/he.min.js',
  './assets/vendor/qrcode-generator.js',
  './assets/icon.svg',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/apple-touch-icon.png',
  './assets/covers/night-cover.jpg',
  './assets/covers/rain-cover.jpg',
  './assets/covers/flight-cover.jpg',
  './assets/covers/sea-cover.jpg',
  './assets/covers/morning-cover.jpg',
  './assets/covers/stardust-cover.jpg',
  './assets/covers/alley-cover.jpg',
  './assets/covers/tide-cover.jpg',
  './assets/covers/neon-cover.jpg',
  './assets/covers/pine-cover.jpg',
  './assets/backdrops/starry.jpg',
  './assets/backdrops/sakura.jpg',
  './assets/backdrops/coast.jpg',
  './assets/backdrops/aurora.jpg',
  './assets/audio/liuli-night.mp3',
  './assets/audio/liuli-rain.mp3',
  './assets/audio/liuli-flight.mp3',
  './assets/audio/liuli-sea.mp3',
  './assets/audio/liuli-morning.mp3',
  './assets/audio/liuli-stardust.mp3',
  './assets/audio/liuli-alley.mp3',
  './assets/audio/liuli-tide.mp3',
  './assets/audio/liuli-neon.mp3',
  './assets/audio/liuli-pine.mp3',
  './assets/audio/liuli-night.lrc',
  './assets/audio/liuli-rain.lrc',
  './assets/audio/liuli-flight.lrc',
  './assets/audio/liuli-sea.lrc',
  './assets/audio/liuli-morning.lrc',
  './assets/audio/liuli-stardust.lrc',
  './assets/audio/liuli-alley.lrc',
  './assets/audio/liuli-tide.lrc',
  './assets/audio/liuli-neon.lrc',
  './assets/audio/liuli-pine.lrc'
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



