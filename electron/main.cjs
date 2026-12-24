/* 琉音 · Electron 桌面外壳（Windows / macOS / Linux）
 * 不依赖任何第三方包：内置一个只读的本地静态服务器，
 * 这样 ES 模块 / IndexedDB / MediaSession 都有稳定的 http 源。
 * 运行：npm install electron --save-dev && npm run desktop
 */
const { app, BrowserWindow, shell, Menu, ipcMain, globalShortcut, dialog, Tray, nativeImage, screen, session } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { Readable } = require('stream');
const { writeAudioTags, readMp4Chapters, readId3Chapters } = require('./tags.cjs');
const { DiscordPresence } = require('./discord.cjs');

const ROOT = path.join(__dirname, '..');
const SMOKE = process.argv.includes('--smoke');
const ELECTRON_MAJOR = Number(String(process.versions.electron || '0').split('.')[0]) || 0;
/* Electron 22 是最后一个支持 Windows 7 / 8 / 8.1 的桌面运行时。
   普通包继续用新运行时；win7 包用 22，并单独走老系统更新资产。 */
const LEGACY_WIN = process.platform === 'win32' && ELECTRON_MAJOR > 0 && ELECTRON_MAJOR <= 22;
const LEGACY_MAC = process.platform === 'darwin' && ELECTRON_MAJOR > 0 && ELECTRON_MAJOR <= 32;
const PORT = Number(process.env.LIULI_PORT) || 5180;

/* 桌面端固定端口：IndexedDB 与 Service Worker 都按 origin 隔离，
   端口每次随机变会让曲库“每次启动都消失”。配合单实例锁避免端口冲突。 */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv = [], workingDirectory = '') => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    queuePluginOpen(pluginArgsPayload(argv, workingDirectory));
  });
}

/* macOS 的 Cmd+C / Cmd+V / Cmd+Q 依赖应用菜单；把菜单整个置空会让这些
   系统级快捷键失效。Windows / Linux 仍然保持无菜单，省掉一条占位栏。 */
function setupApplicationMenu() {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  const appName = '琉音';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: appName,
      submenu: [
        { role: 'about', label: `关于 ${appName}` },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${appName}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: `退出 ${appName}` }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' }
      ]
    }
  ]));
}

/* MusicFree 1.0 支持 musicfree://install/<url> 与“用琉音打开 .js”。
   桌面端把协议和文件打开都转给渲染层，由它走同一套插件安装与风险确认。 */
const PLUGIN_SCHEMES = ['musicfree', 'liuli'];
let pendingPluginOpen = { links: [], files: [] };

function pluginArgsPayload(argv = [], cwd = process.cwd()) {
  const links = [];
  const files = [];
  for (const raw of argv) {
    const arg = String(raw || '').trim();
    if (!arg) continue;
    if (PLUGIN_SCHEMES.some(scheme => new RegExp(`^${scheme}:\\/\\/install\\/`, 'i').test(arg))) {
      links.push(arg);
      continue;
    }
    if (/\.js$/i.test(arg)) {
      try {
        const file = path.isAbsolute(arg) ? arg : path.join(cwd || process.cwd(), arg);
        if (!fs.existsSync(file)) continue;
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > 8 * 1024 * 1024) continue;
        files.push({ name: path.basename(file), path: file, code: fs.readFileSync(file, 'utf8') });
      } catch (e) {
        console.warn('PLUGIN_FILE_READ_FAIL', arg, e.message);
      }
    }
  }
  return { links, files };
}

function queuePluginOpen(payload = {}) {
  const links = Array.isArray(payload.links) ? payload.links : [];
  const files = Array.isArray(payload.files) ? payload.files : [];
  if (!links.length && !files.length) return;
  pendingPluginOpen = {
    links: [...pendingPluginOpen.links, ...links],
    files: [...pendingPluginOpen.files, ...files]
  };
  flushPluginOpen();
}

function flushPluginOpen() {
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
  if (!pendingPluginOpen.links.length && !pendingPluginOpen.files.length) return;
  const payload = pendingPluginOpen;
  pendingPluginOpen = { links: [], files: [] };
  win.webContents.send('plugin:open', payload);
}

function registerPluginProtocol() {
  for (const scheme of PLUGIN_SCHEMES) {
    try {
      if (process.defaultApp && process.argv[1]) {
        app.setAsDefaultProtocolClient(scheme, process.execPath, [path.resolve(process.argv[1])]);
      } else {
        app.setAsDefaultProtocolClient(scheme);
      }
    } catch (e) {
      console.warn('PLUGIN_PROTOCOL_FAIL', scheme, e.message);
    }
  }
}

if (SMOKE || LEGACY_WIN) app.disableHardwareAcceleration();

/* 桌面播放器不需要 Cast、自动填充和后台组件更新。
   关掉这些 Chromium 常驻服务，减少空闲进程和后台网络。 */
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-features', 'MediaRouter,OptimizationHints,AutofillServerCommunication');
/* Wayland 下 X11 的全局热键 API 不可用，媒体键和 Ctrl+Alt+Q/G/M 会静默失效。
   打开 Chromium 的 GlobalShortcutsPortal 后走系统桌面门户注册。 */
if (process.platform === 'linux' && (process.env.XDG_SESSION_TYPE === 'wayland' || process.env.WAYLAND_DISPLAY)) {
  app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
  '.lrc': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2'
};

let server = null;
let win = null;
let lyricsWin = null;
let quickWin = null;
let quickReqSeq = 0;
const quickPending = new Map();
let sceneWin = null;
let sceneMode = '';
let sceneDisplayId = '';
const SCENE_DEFAULT = {
  game: { align: 'top', offset: 9, width: 90, scale: 1, glass: .65, lines: 2, meta: 1, cover: 0, progress: 0, stroke: 1 },
  listen: { align: 'bottom', offset: 6, width: 88, scale: 1, glass: .8, lines: 3, meta: 1, cover: 1, progress: 1, stroke: .65 }
};
let scenePrefs = {
  game: { ...SCENE_DEFAULT.game },
  listen: { ...SCENE_DEFAULT.listen }
};
function normalizeSceneConfig(mode, raw) {
  const d = SCENE_DEFAULT[mode] || SCENE_DEFAULT.game;
  const s = raw && typeof raw === 'object' ? raw : {};
  const num = (key, fallback, min, max) => {
    const n = Number(s[key]);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  return {
    align: ['top', 'center', 'bottom'].includes(s.align) ? s.align : d.align,
    offset: Math.round(num('offset', d.offset, 2, 24)),
    width: Math.round(num('width', d.width, 56, 100)),
    scale: Math.round(num('scale', d.scale, .8, 1.5) * 100) / 100,
    glass: Math.round(num('glass', d.glass, 0, 1) * 100) / 100,
    lines: Math.round(num('lines', d.lines, 1, 3)),
    meta: s.meta === undefined ? d.meta : (s.meta ? 1 : 0),
    cover: s.cover === undefined ? d.cover : (s.cover ? 1 : 0),
    progress: s.progress === undefined ? d.progress : (s.progress ? 1 : 0),
    stroke: Math.round(num('stroke', d.stroke, 0, 3) * 100) / 100
  };
}
function sceneURL(mode, cfg) {
  const q = new URLSearchParams({
    scene: mode,
    align: cfg.align,
    off: String(cfg.offset),
    width: String(cfg.width),
    scale: String(cfg.scale),
    glass: String(cfg.glass),
    lines: String(cfg.lines),
    meta: String(cfg.meta),
    cover: String(cfg.cover),
    progress: String(cfg.progress),
    stroke: String(cfg.stroke)
  });
  return `${baseURL}/lyrics-win.html?${q.toString()}`;
}
let tray = null;
let baseURL = '';
let quitting = false;
let lyricsLocked = false;
let libraryWatch = { root: '', watcher: null, watchers: [], dirs: new Set(), timer: null };
let discordPresence = null;

function handleMediaProxy(req, res) {
  let target = '';
  let forwarded = {};
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    target = u.searchParams.get('url') || '';
    const raw = u.searchParams.get('h') || '';
    if (raw) {
      try { forwarded = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) || {}; } catch (e) { forwarded = {}; }
    }
  } catch (e) { /* ignore */ }
  if (!/^https?:\/\//i.test(target)) { res.writeHead(400); res.end('Bad media url'); return; }
  const headers = {};
  if (forwarded && typeof forwarded === 'object') {
    for (const [k, v] of Object.entries(forwarded)) {
      if (!v || /^(host|content-length|connection)$/i.test(k)) continue;
      headers[k] = String(v);
    }
  }
  if (!headers['User-Agent'] && !headers['user-agent']) headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36';
  if (req.headers.range) headers.Range = req.headers.range;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 45000);
  req.on('close', () => { try { ac.abort(); } catch (e) { /* ignore */ } });
  fetch(target, { headers, redirect: 'follow', signal: ac.signal }).then(async upstream => {
    clearTimeout(timer);
    const pass = {};
    for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'etag', 'last-modified']) {
      const v = upstream.headers.get(key);
      if (v) pass[key] = v;
    }
    if (!pass['content-type']) pass['content-type'] = 'application/octet-stream';
    res.writeHead(upstream.status, pass);
    if (req.method === 'HEAD' || !upstream.body) { res.end(); return; }
    Readable.fromWeb(upstream.body).on('error', () => { try { res.destroy(); } catch (e) { /* ignore */ } }).pipe(res);
  }).catch(e => {
    clearTimeout(timer);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Media proxy failed: ' + (e.message || 'network error'));
  });
}

function startServer() {
  return new Promise((resolve, reject) => {
    // macOS 关掉最后一个窗口后不会退出进程，重新开窗时如果又 listen 同一个端口，
    // 会误判“端口被占用”并切到临时 origin，曲库看起来就丢了。已有服务直接复用。
    if (server && server.listening) {
      resolve(server.address().port);
      return;
    }
    const handler = (req, res) => {
      if (req.url.startsWith('/__liuli_proxy')) { handleMediaProxy(req, res); return; }
      let filePath;
      try {
        filePath = decodeURIComponent(req.url.split('?')[0]);
      } catch (e) {
        res.writeHead(400); res.end('Bad request'); return;
      }
      if (filePath === '/') filePath = '/index.html';
      // Chromium 会自己去要 /favicon.ico，直接指到已有图标，省掉一条固定 404
      if (filePath === '/favicon.ico') filePath = '/assets/icon.ico';
      const full = path.join(ROOT, filePath);
      if (!full.startsWith(ROOT + path.sep) && full !== ROOT) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      fs.stat(full, (err, stat) => {
        if (err || !stat.isFile()) { res.writeHead(404); res.end('Not found'); return; }
        const type = MIME[path.extname(full).toLowerCase()] || 'application/octet-stream';
        const size = stat.size;
        const baseHeaders = {
          'Content-Type': type,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-cache'
        };

        // 支持 Range：大 FLAC / MP3 拖动进度时不必整首重下
        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
          if (!m || (m[1] === '' && m[2] === '')) {
            res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return;
          }
          let start = m[1] === '' ? size - Number(m[2]) : Number(m[1]);
          let end = m[1] === '' || m[2] === '' ? size - 1 : Number(m[2]);
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= size) {
            res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return;
          }
          start = Math.max(0, start);
          end = Math.min(size - 1, end);
          res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${size}`,
            'Content-Length': end - start + 1
          });
          if (req.method === 'HEAD') { res.end(); return; }
          fs.createReadStream(full, { start, end }).pipe(res);
          return;
        }

        res.writeHead(200, { ...baseHeaders, 'Content-Length': size });
        if (req.method === 'HEAD') { res.end(); return; }
        fs.createReadStream(full).pipe(res);
      });
    };
    const listen = port => {
      server = http.createServer(handler);
      server.once('error', err => {
        if (err.code === 'EADDRINUSE' && port !== 0) {
          console.warn(`[liuli] 端口 ${port} 被占用，改用临时端口（本次曲库可能读不到）`);
          listen(0);
        } else {
          reject(err);
        }
      });
      server.listen(port, '127.0.0.1', () => resolve(server.address().port));
    };
    listen(PORT);
  });
}

const AUDIO_EXT = new Set(['.mp3', '.flac', '.m4a', '.m4b', '.aac', '.ogg', '.oga', '.opus', '.wav', '.webm']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '$RECYCLE.BIN', 'System Volume Information']);

function isInside(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t === r || t.startsWith(r + path.sep);
}

async function scanAudioFolder(root, limit = 8000) {
  const found = [];
  const walk = async (dir, depth) => {
    if (found.length >= limit) return;
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch (e) { return; }
    for (const entry of entries) {
      if (found.length >= limit) return;
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 12) await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !AUDIO_EXT.has(path.extname(entry.name).toLowerCase())) continue;
      try {
        const stat = await fs.promises.stat(full);
        if (stat.size < 1024 || stat.size > 256 * 1024 * 1024) continue;
        found.push({
          path: full,
          rel: path.relative(root, full).split(path.sep).join('/'),
          name: entry.name,
          size: stat.size,
          mtime: Math.round(stat.mtimeMs)
        });
      } catch (e) { /* 单个文件读不到就跳过 */ }
    }
  };
  await walk(root, 0);
  return found.sort((a, b) => a.rel.localeCompare(b.rel, 'zh-CN'));
}

function stopLibraryWatch() {
  if (libraryWatch.timer) { clearTimeout(libraryWatch.timer); libraryWatch.timer = null; }
  if (libraryWatch.watcher) {
    try { libraryWatch.watcher.close(); } catch (e) { /* ignore */ }
    libraryWatch.watcher = null;
  }
  for (const w of libraryWatch.watchers || []) {
    try { (w.w || w).close(); } catch (e) { /* ignore */ }
  }
  libraryWatch.watchers = [];
  libraryWatch.dirs = new Set();
}

function listWatchDirs(root, depth = 0, out = []) {
  if (depth > 12) return out;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return out; }
  out.push(root);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    listWatchDirs(path.join(root, entry.name), depth + 1, out);
  }
  return out;
}

function attachLibraryWatchers(root, notify) {
  if (process.platform === 'win32' || process.platform === 'darwin') return 1;
  const dirs = listWatchDirs(root);
  const want = new Set(dirs);
  for (const dir of dirs) {
    if (libraryWatch.dirs.has(dir)) continue;
    try {
      const w = fs.watch(dir, { persistent: true }, () => {
        notify();
        // 新建子目录时补挂监听；稍等一下让目录真正落盘
        setTimeout(() => attachLibraryWatchers(root, notify), 300);
      });
      w.on('error', () => notify());
      libraryWatch.watchers.push({ w, dir });
      libraryWatch.dirs.add(dir);
    } catch (e) { /* 单个目录挂不上不影响其它目录 */ }
  }
  // 删掉的目录：关闭旧 watcher，避免句柄泄漏
  libraryWatch.watchers = libraryWatch.watchers.filter(item => {
    if (want.has(item.dir)) return true;
    try { item.w.close(); } catch (e) { /* ignore */ }
    libraryWatch.dirs.delete(item.dir);
    return false;
  });
  return libraryWatch.watchers.length;
}

function startLibraryWatch(root) {
  stopLibraryWatch();
  libraryWatch.root = root;
  const notify = () => {
    if (libraryWatch.timer) clearTimeout(libraryWatch.timer);
    libraryWatch.timer = setTimeout(() => {
      libraryWatch.timer = null;
      if (win && !win.isDestroyed()) win.webContents.send('library:changed', { root: libraryWatch.root });
    }, 900);
  };
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      libraryWatch.watcher = fs.watch(root, { recursive: true }, notify);
      libraryWatch.watcher.on('error', () => notify());
      return { ok: true, root, recursive: true, dirs: 1 };
    }
    const count = attachLibraryWatchers(root, notify);
    if (!count) return { ok: false, error: '没有可监听的子目录（检查权限）' };
    return { ok: true, root, recursive: true, dirs: count };
  } catch (e) {
    return { ok: false, error: e.message || '无法监听这个文件夹' };
  }
}

function sceneState() {
  const active = !!sceneWin && !sceneWin.isDestroyed();
  return { active, mode: active ? sceneMode : '', displayId: active ? sceneDisplayId : '' };
}

function notifySceneState() {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  if (!win.webContents.isLoadingMainFrame()) win.webContents.send('scene:state', sceneState());
}

function closeSceneWindow() {
  if (sceneWin && !sceneWin.isDestroyed()) {
    try { sceneWin.close(); } catch (e) { /* ignore */ }
  }
  sceneWin = null;
  sceneMode = '';
  sceneDisplayId = '';
  notifySceneState();
}

function createSceneWindow(mode, config) {
  if (!baseURL || !['game', 'listen'].includes(mode)) return false;
  const cfg = normalizeSceneConfig(mode, config || scenePrefs[mode]);
  scenePrefs[mode] = cfg;

  // 普通桌面歌词和全屏场景不要叠在一起，只保留用户刚打开的那一个。
  if (lyricsWin && !lyricsWin.isDestroyed()) lyricsWin.close();
  if (sceneWin && !sceneWin.isDestroyed()) {
    sceneWin.destroy();
    sceneWin = null;
  }

  const point = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point);
  const bounds = display.bounds;
  sceneMode = mode;
  sceneDisplayId = String(display.id);

  sceneWin = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    title: mode === 'game' ? '游戏歌词 · 琉音' : '听歌歌词 · 琉音',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
      webgl: false
    }
  });

  // screen-saver 是 Windows / macOS 上最高的常规置顶层级。
  // 游戏请使用「无边框全屏」或「窗口化」，独占全屏会绕过桌面合成器。
  sceneWin.setAlwaysOnTop(true, 'screen-saver');
  try { sceneWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) { /* ignore */ }
  try { sceneWin.setIgnoreMouseEvents(true, { forward: true }); } catch (e) { /* ignore */ }
  try { sceneWin.setMenuBarVisibility(false); } catch (e) { /* ignore */ }

  sceneWin.loadURL(sceneURL(mode, cfg));
  sceneWin.once('ready-to-show', () => {
    if (!sceneWin || sceneWin.isDestroyed()) return;
    sceneWin.showInactive();
  });
  sceneWin.on('closed', () => {
    if (sceneWin) sceneWin = null;
    sceneMode = '';
    sceneDisplayId = '';
    notifySceneState();
  });
  notifySceneState();
  return true;
}

function toggleSceneWindow(mode, config) {
  if (!['game', 'listen'].includes(mode)) return sceneState();
  if (sceneWin && !sceneWin.isDestroyed() && sceneMode === mode) {
    closeSceneWindow();
    return sceneState();
  }
  if (createSceneWindow(mode, config)) return sceneState();
  return { active: false, mode: '', displayId: '' };
}

function toggleLyricsLock(v) {  lyricsLocked = !!v;
  if (lyricsWin && !lyricsWin.isDestroyed()) {
    lyricsWin.setIgnoreMouseEvents(lyricsLocked, { forward: true });
    lyricsWin.webContents.send('lyrics:lock-state', lyricsLocked);
  }
}

function createLyricsWindow() {
  if (!baseURL) return false;
  if (sceneWin && !sceneWin.isDestroyed()) closeSceneWindow();
  if (lyricsWin && !lyricsWin.isDestroyed()) {
    lyricsWin.show();
    lyricsWin.focus();
    return true;
  }
  lyricsWin = new BrowserWindow({
    width: 920,
    height: 210,
    minWidth: 420,
    minHeight: 140,
    frame: false,
    transparent: true,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    title: '桌面歌词 · 琉音',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
      webgl: false
    }
  });
  lyricsWin.setAlwaysOnTop(true, 'screen-saver');
  try {
    lyricsWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } catch (e) { /* Windows 上不支持时忽略 */ }
  lyricsLocked = false;
  lyricsWin.loadURL(`${baseURL}/lyrics-win.html`);
  lyricsWin.on('closed', () => {
    lyricsWin = null;
    lyricsLocked = false;
    globalShortcut.unregister('CommandOrControl+Alt+L');
  });
  return true;
}

/* ---------- 快速切歌小窗 ---------- */
function askMainRenderer(type, payload, timeout = 2600) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return Promise.resolve(null);
  return new Promise(resolve => {
    const id = ++quickReqSeq;
    const timer = setTimeout(() => {
      quickPending.delete(id);
      resolve(null);
    }, timeout);
    quickPending.set(id, { resolve, timer });
    try {
      win.webContents.send('quick:request-main', { id, type, payload: payload || {} });
    } catch (e) {
      clearTimeout(timer);
      quickPending.delete(id);
      resolve(null);
    }
  });
}

function closeQuickWindow() {
  if (quickWin && !quickWin.isDestroyed()) {
    try { quickWin.close(); } catch (e) { /* ignore */ }
  }
  quickWin = null;
}

function createQuickWindow() {
  if (!baseURL) return false;
  if (quickWin && !quickWin.isDestroyed()) {
    quickWin.show();
    quickWin.focus();
    try { quickWin.webContents.send('quick:show'); } catch (e) { /* ignore */ }
    return true;
  }
  const point = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point);
  const b = display.bounds;
  const width = 336;
  const height = 466;
  quickWin = new BrowserWindow({
    x: Math.round(b.x + (b.width - width) / 2),
    y: Math.round(b.y + (b.height - height) / 2 - 24),
    width,
    height,
    minWidth: 300,
    minHeight: 380,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    title: '快速切歌 · 琉音',
    webPreferences: {
      preload: path.join(__dirname, 'preload-quick.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
      webgl: false
    }
  });
  quickWin.setAlwaysOnTop(true, 'pop-up-menu');
  try { quickWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) { /* ignore */ }
  try { quickWin.setMenuBarVisibility(false); } catch (e) { /* ignore */ }
  quickWin.loadURL(`${baseURL}/quick-win.html`);
  quickWin.once('ready-to-show', () => {
    if (!quickWin || quickWin.isDestroyed()) return;
    quickWin.show();
    quickWin.focus();
    try { quickWin.webContents.send('quick:show'); } catch (e) { /* ignore */ }
  });
  quickWin.on('blur', () => {
    // 点击主界面或游戏时会自动收起，避免一直挡在最上面。
    if (quickWin && !quickWin.isDestroyed()) closeQuickWindow();
  });
  quickWin.on('closed', () => { quickWin = null; });
  return true;
}

function toggleQuickWindow() {
  if (quickWin && !quickWin.isDestroyed()) {
    closeQuickWindow();
    return false;
  }
  return createQuickWindow();
}

function showMainWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

let desktopMediaState = {};
let macNowPlaying = null;
let mprisService = null;

/* HTTP 缓存治理：Chromium 默认没有容量上限，封面、在线试听和网页资源会一路涨到几百 MB。
   这里按用户设定的上限做空闲清理，只清 HTTP 缓存，不动曲库、封面库和下载文件。 */
const CACHE_LIMIT_CHOICES = [80, 120, 200, 500];
let cachePolicy = { limitMB: 120, lastTrim: 0 };
let cacheGuardTimer = null;
let cacheTrimBusy = false;

function cachePolicyFile() {
  return path.join(app.getPath('userData'), 'cache-policy.json');
}

function loadCachePolicy() {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePolicyFile(), 'utf8'));
    const limit = Number(raw?.limitMB);
    cachePolicy = {
      limitMB: CACHE_LIMIT_CHOICES.includes(limit) ? limit : 120,
      lastTrim: Number(raw?.lastTrim) || 0
    };
  } catch (e) {
    cachePolicy = { limitMB: 120, lastTrim: 0 };
  }
  return cachePolicy;
}

function saveCachePolicy() {
  try {
    fs.writeFileSync(cachePolicyFile(), JSON.stringify(cachePolicy));
  } catch (e) {
    console.warn('CACHE_POLICY_SAVE_FAIL', e.message);
  }
}

function formatCacheInfo(size = 0) {
  return {
    ok: true,
    size: Number(size) || 0,
    limitMB: cachePolicy.limitMB,
    choices: CACHE_LIMIT_CHOICES,
    lastTrim: cachePolicy.lastTrim
  };
}

async function readHttpCacheSize() {
  try {
    const size = await session.defaultSession.getCacheSize();
    return Number(size) || 0;
  } catch (e) {
    return 0;
  }
}

async function trimHttpCache(reason = 'manual') {
  if (cacheTrimBusy) return { ok: false, busy: true };
  cacheTrimBusy = true;
  const before = await readHttpCacheSize();
  try {
    await session.defaultSession.clearCache();
    cachePolicy.lastTrim = Date.now();
    saveCachePolicy();
    console.info('HTTP_CACHE_TRIMMED', reason, before, cachePolicy.limitMB);
    return { ok: true, size: 0, freed: before, limitMB: cachePolicy.limitMB, lastTrim: cachePolicy.lastTrim, reason };
  } catch (e) {
    return { ok: false, error: e.message || '清理缓存失败' };
  } finally {
    cacheTrimBusy = false;
  }
}

async function cacheGuardTick() {
  if (cacheTrimBusy) return;
  const size = await readHttpCacheSize();
  if (size <= cachePolicy.limitMB * 1024 * 1024 * 1.15) return;
  // 播放过程中不主动清缓存，避免在线音频临时断流；暂停或空闲后再回收。
  if (desktopMediaState.playing) return;
  await trimHttpCache('auto');
}

function startCacheGuard() {
  loadCachePolicy();
  clearInterval(cacheGuardTimer);
  cacheGuardTimer = setInterval(() => { cacheGuardTick().catch(() => {}); }, 90 * 1000);
  setTimeout(() => { cacheGuardTick().catch(() => {}); }, 12 * 1000);
}

function publishDesktopMedia(state) {
  desktopMediaState = Object.assign({}, state || {}, { receivedAt: Date.now() });
  if (mprisService) {
    try { mprisService.publish(desktopMediaState); } catch (e) { /* 总线断开时不影响播放 */ }
  }
  if (macNowPlaying) macNowPlaying.update(desktopMediaState);
}

function macNowPlayingBinary() {
  const candidates = [
    path.join(process.resourcesPath || '', 'native', 'nowplaying'),
    path.join(__dirname, '..', 'native', 'macos', 'nowplaying')
  ];
  return candidates.find(p => {
    try { return fs.statSync(p).isFile(); } catch (e) { return false; }
  }) || '';
}

function startMacNowPlaying() {
  if (process.platform !== 'darwin') return null;
  const bin = macNowPlayingBinary();
  if (!bin) {
    console.warn('NOWPLAYING_HELPER_MISSING');
    return null;
  }
  let child = null;
  let stopped = false;
  let outBuf = '';
  const launch = () => {
    try {
      child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      console.warn('NOWPLAYING_SPAWN_FAIL', err.message || err);
      return null;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdin.on('error', () => { /* helper 退出后继续播放，不把 EPIPE 抛到主进程 */ });
    child.on('error', err => {
      /* spawn 的失败是异步 error 事件；没有监听器会直接崩主进程。 */
      console.warn('NOWPLAYING_SPAWN_ERROR', err.message || err);
      child = null;
    });
    child.stdout.on('data', chunk => {
      outBuf += chunk;
      const lines = outBuf.split('\n');
      outBuf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && msg.action && msg.action !== 'ready' && msg.action !== 'error') {
            sendMediaCommand(msg);
          }
        } catch (e) { /* helper 调试输出或坏行 */ }
      }
    });
    child.stderr.on('data', line => {
      if (String(line).trim()) console.warn('NOWPLAYING_HELPER', String(line).trim());
    });
    child.on('exit', code => {
      if (!stopped) console.warn('NOWPLAYING_EXIT', code);
      child = null;
    });
    return child;
  };
  launch();
  return {
    update(state) {
      if (stopped) return;
      if (!child) launch();
      if (!child || !child.stdin.writable) return;
      try { child.stdin.write(JSON.stringify(state || {}) + '\n'); } catch (e) { /* ignore */ }
    },
    stop() {
      stopped = true;
      if (child) { try { child.kill(); } catch (e) { /* ignore */ } child = null; }
    }
  };
}

function startMprisService() {
  if (process.platform !== 'linux') return;
  try {
    const { createMpris } = require('./mpris.cjs');
    mprisService = createMpris({
      getState: () => desktopMediaState,
      onCommand: cmd => sendMediaCommand(cmd),
      onRaise: showMainWindow,
      onQuit: () => app.quit()
    });
    mprisService.start().catch(err => {
      console.warn('MPRIS_START_FAIL', err.message || err);
      try { mprisService.stop(); } catch (e) { /* ignore */ }
      mprisService = null;
    });
  } catch (err) {
    console.warn('MPRIS_LOAD_FAIL', err.message || err);
  }
}

function sendMediaCommand(cmd) {
  if (!win || win.isDestroyed()) return;
  if (!win.webContents.isDestroyed()) win.webContents.send('media:command', cmd);
}

function trayIcon() {
  const file = process.platform === 'win32'
    ? path.join(ROOT, 'assets', 'icon.ico')
    : path.join(ROOT, 'assets', 'icon-192.png');
  let img = nativeImage.createFromPath(file);
  if (process.platform !== 'win32' && !img.isEmpty()) img = img.resize({ width: 22, height: 22 });
  return img;
}

function windowIcon() {
  const file = path.join(ROOT, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon-512.png');
  return nativeImage.createFromPath(file);
}

/* Windows 通知气泡会按 DPI 放大图标，32px 图标在 150% 缩放下会糊。
   固定给壳层一张 128px 的高清图标，由系统按需下采样。 */
function notificationIcon() {
  const file = path.join(ROOT, 'assets', 'icon-128.png');
  const img = nativeImage.createFromPath(file);
  return img.isEmpty() ? trayIcon() : img;
}

function taskbarIcon(name) {
  const file = path.join(ROOT, 'assets', 'taskbar', `${name}.png`);
  const img = nativeImage.createFromPath(file);
  return img.isEmpty() ? null : img;
}

function updateThumbar(playing) {
  if (process.platform !== 'win32' || !win || win.isDestroyed()) return false;
  const prev = taskbarIcon('prev');
  const next = taskbarIcon('next');
  const toggle = taskbarIcon(playing ? 'pause' : 'play');
  if (!prev || !next || !toggle) return false;
  try {
    win.setThumbarButtons([
      { icon: prev, tooltip: '上一首', click: () => sendMediaCommand('prev') },
      { icon: toggle, tooltip: playing ? '暂停' : '播放', click: () => sendMediaCommand('toggle') },
      { icon: next, tooltip: '下一首', click: () => sendMediaCommand('next') }
    ]);
    return true;
  } catch (e) {
    console.warn('THUMBAR_FAIL', e.message);
    return false;
  }
}

function createTray() {
  if (tray) return;
  try {
    const img = trayIcon();
    if (img.isEmpty()) return;
    tray = new Tray(img);
    tray.setToolTip('琉音 · LUCENT');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: showMainWindow },
      { label: '快速切歌（Ctrl+Alt+Q）', click: () => toggleQuickWindow() },
      { label: '游戏模式（Ctrl+Alt+G）', click: () => toggleSceneWindow('game') },
      { label: '听歌模式（Ctrl+Alt+M）', click: () => toggleSceneWindow('listen') },
      { label: '关闭悬浮歌词', click: closeSceneWindow },
      { type: 'separator' },
      { label: '播放 / 暂停', click: () => sendMediaCommand('toggle') },
      { label: '上一首', click: () => sendMediaCommand('prev') },
      { label: '下一首', click: () => sendMediaCommand('next') },
      { type: 'separator' },
      { label: '退出琉音', click: () => app.quit() }
    ]));
    tray.on('double-click', showMainWindow);
    tray.on('click', () => { if (process.platform === 'win32') showMainWindow(); });
  } catch (e) {
    console.warn('TRAY_FAIL', e.message);
  }
}

function registerMediaKeys() {
  const keys = [
    ['MediaPlayPause', 'toggle'],
    ['MediaNextTrack', 'next'],
    ['MediaPreviousTrack', 'prev']
  ];
  for (const [accelerator, cmd] of keys) {
    try {
      const ok = globalShortcut.register(accelerator, () => sendMediaCommand(cmd));
      if (!ok) console.warn('MEDIA_KEY_BUSY', accelerator);
    } catch (e) {
      console.warn('MEDIA_KEY_FAIL', accelerator, e.message);
    }
  }
}

function registerQuickKey() {
  try {
    const ok = globalShortcut.register('CommandOrControl+Alt+Q', () => toggleQuickWindow());
    if (!ok) console.warn('QUICK_KEY_BUSY', 'CommandOrControl+Alt+Q');
  } catch (e) {
    console.warn('QUICK_KEY_FAIL', e.message);
  }
}

function registerSceneKeys() {
  const keys = [
    ['CommandOrControl+Alt+G', 'game'],
    ['CommandOrControl+Alt+M', 'listen']
  ];
  for (const [accelerator, mode] of keys) {
    try {
      const ok = globalShortcut.register(accelerator, () => toggleSceneWindow(mode));
      if (!ok) console.warn('SCENE_KEY_BUSY', accelerator);
    } catch (e) {
      console.warn('SCENE_KEY_FAIL', accelerator, e.message);
    }
  }
}

async function createWindow() {
  const port = await startServer();
  baseURL = `http://127.0.0.1:${port}`;
  win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 880,
    minHeight: 560,
    backgroundColor: '#0b0d12',
    /* 以前是 show:false 等 ready-to-show，用户要先盯着空白等 JS 起来。
       现在窗口立刻出现，底色就是主题深色，页面自带首帧骨架，
       内容填进来时不会闪白。 */
    show: true,
    autoHideMenuBar: true,
    title: '琉音 · LUCENT',
    icon: windowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true,
      spellcheck: false,
      webgl: false
    }
  });
  createTray();
  /* 窗口已在创建时显示；这里只兜底处理「被系统最小化到不可见」的情况。 */
  win.once('ready-to-show', () => { if (!win.isVisible() && !win.isMinimized()) win.show(); });
  win.loadURL(`${baseURL}/index.html${port === PORT ? '' : `?portFallback=${PORT}`}`);
  registerMediaKeys();
  updateThumbar(false);

  /* Windows 注销 / 关机时系统会先发 query-session-end。
     如果不标记 quitting，下面的 close 处理会把窗口藏到托盘、挡住关机。
     关机也可能被别的程序取消，所以 12 秒内没等到 session-end 就恢复托盘行为。 */
  if (process.platform === 'win32') {
    let sessionEnding = false;
    win.on('query-session-end', () => {
      quitting = true;
      setTimeout(() => { if (!sessionEnding) quitting = false; }, 12000);
    });
    win.on('session-end', () => { sessionEnding = true; quitting = true; });
  }

  win.on('close', e => {
    if (quitting || !tray || tray.isDestroyed()) return;
    e.preventDefault();
    win.hide();
    try {
      if (process.platform === 'win32' && tray.displayBalloon) {
        const icon = notificationIcon();
        tray.displayBalloon({
          title: '琉音',
          content: '已最小化到托盘，右键托盘图标可以退出。',
          iconType: 'custom',
          icon,
          largeIcon: true
        });
      }
    } catch (err) { /* ignore */ }
  });

  win.webContents.once('did-finish-load', async () => {
    flushPluginOpen();
    if (!SMOKE) return;
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const out = process.env.LIULI_SMOKE_OUT || path.join(ROOT, '.tmp');
    try {
      fs.mkdirSync(out, { recursive: true });
      await wait(2200);
      const metrics = () => app.getAppMetrics().map(m => ({
        type: m.type, pid: m.pid,
        workingSetMB: +(m.memory.workingSetSize / 1024).toFixed(1),
        privateMB: +(m.memory.privateBytes / 1024).toFixed(1)
      }));
      console.log('MEM_MAIN', JSON.stringify(metrics()));
      console.log('MEM_MAIN_PRIVATE', JSON.stringify(await process.getProcessMemoryInfo()));
      fs.writeFileSync(path.join(out, 'electron-main.png'), (await win.webContents.capturePage()).toPNG());
      createLyricsWindow();
      await wait(1600);
      if (lyricsWin && !lyricsWin.isDestroyed()) {
        fs.writeFileSync(path.join(out, 'electron-lyrics.png'), (await lyricsWin.webContents.capturePage()).toPNG());
      }
      createSceneWindow('game');
      await wait(900);
      if (sceneWin && !sceneWin.isDestroyed()) {
        console.log('SCENE_GAME_STATE', JSON.stringify({
          alwaysOnTop: sceneWin.isAlwaysOnTop(),
          focusable: sceneWin.isFocusable(),
          bounds: sceneWin.getBounds(),
          mode: sceneMode
        }));
        fs.writeFileSync(path.join(out, 'electron-scene-game.png'), (await sceneWin.webContents.capturePage()).toPNG());
      }
      createSceneWindow('listen');
      await wait(900);
      if (sceneWin && !sceneWin.isDestroyed()) {
        fs.writeFileSync(path.join(out, 'electron-scene-listen.png'), (await sceneWin.webContents.capturePage()).toPNG());
      }
      console.log('SMOKE_OK');
    } catch (err) {
      console.error('SMOKE_FAIL', err);
    }
    app.quit();
  });

  // 外链走系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // F11 全屏、Ctrl+Shift+I 开发者工具、Ctrl+Alt+L 解除歌词锁定
  win.webContents.on('before-input-event', (e, input) => {
    if (input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
    if (input.control && input.shift && input.key.toLowerCase() === 'i') win.webContents.toggleDevTools();
  });
}

/* 账号登录：打开平台官方登录页，扫码后从独立 session 读取 Cookie。
   不逆向私有扫码接口，也不把账号密码带进应用；只拿平台自己写下的登录 Cookie。 */
const LOGIN_SITES = {
  qq: {
    name: 'QQ 音乐',
    // QQ 音乐网页「QQ 登录」实际走 graph.qq.com 的授权扫码页；直接打开它比 xlogin 更稳定。
    url: 'https://graph.qq.com/connect/?appid=100497308&redirect_uri=https%253A%252F%252Fy.qq.com%252Fportal%252Fwx_redirect.html%253Flogin_type%253D1%2526surl%253Dhttps%25253A%25252F%25252Fy.qq.com%25252F&scope=get_user_info%2Cget_app_friends&response_type=code&state=state&redirect_type=parent',
    makeCookie: cookies => cookieMap(cookies, /(^|\.)qq\.com$/i),
    complete: map => !!(map.uin || map.qqmusic_uin || map.wxuin) && !!(map.qqmusic_key || map.qm_keyst)
  },
  kugou: {
    name: '酷狗音乐',
    url: 'https://login-user.kugou.com/login/',
    makeCookie: cookies => cookieMap(cookies, /(^|\.)kugou\.com$/i),
    complete: map => !!(map.userid || map.KugouID || map.kugouid) && !!(map.token || map.KgAuthToken || map.kugou_token)
  }
};

function cookieMap(cookies, domainRe) {
  const map = {};
  for (const c of cookies || []) {
    if (!domainRe.test(String(c.domain || ''))) continue;
    if (!c.name || c.value == null) continue;
    map[c.name] = String(c.value);
  }
  return map;
}

function cookieText(map) {
  return Object.entries(map).map(([k, v]) => `${k}=${v}`).join('; ');
}

function openPlatformLogin(platform) {
  const conf = LOGIN_SITES[platform];
  if (!conf) return Promise.reject(new Error('未知登录平台'));
  return new Promise(resolve => {
    const partition = `liuli-login-${platform}-${Date.now()}`;
    const sess = session.fromPartition(partition);
    const loginWin = new BrowserWindow({
      width: 440,
      height: 660,
      minWidth: 360,
      minHeight: 520,
      parent: win || undefined,
      modal: false,
      show: true,
      autoHideMenuBar: true,
      title: `${conf.name} · 扫码登录`,
      backgroundColor: '#15151b',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        partition
      }
    });
    let done = false;
    let timer = null;
    const finish = result => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      if (!loginWin.isDestroyed()) loginWin.close();
      resolve(result);
    };
    try { loginWin.webContents.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'); } catch (e) { /* ignore */ }
    const loginHostRe = platform === 'qq' ? /(^|\.)qq\.com$/i : /(^|\.)kugou\.com$/i;
    loginWin.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const u = new URL(url);
        if (u.protocol === 'https:' && loginHostRe.test(u.hostname)) return { action: 'allow' };
      } catch (e) { /* fall through */ }
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    loginWin.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (isMainFrame && code !== -3) finish({ ok: false, error: `登录页加载失败：${desc || code}` });
    });
    loginWin.on('closed', () => finish({ ok: false, error: '登录窗口已关闭' }));
    timer = setInterval(async () => {
      if (done) return;
      try {
        const cookies = await sess.cookies.get({});
        const map = conf.makeCookie(cookies);
        if (conf.complete(map)) {
          const text = cookieText(map);
          if (text) finish({ ok: true, platform, cookie: text });
        }
      } catch (e) { /* 窗口还没准备好时继续轮询 */ }
    }, 1200);
    setTimeout(() => finish({ ok: false, error: '登录超时，请重试' }), 5 * 60 * 1000);
    loginWin.loadURL(conf.url).catch(err => finish({ ok: false, error: err.message || '登录页加载失败' }));
  });
}

ipcMain.handle('account:login', (_e, platform) => openPlatformLogin(String(platform || '')));

ipcMain.handle('lyrics:open', () => {
  if (!baseURL) return false;
  if (!globalShortcut.isRegistered('CommandOrControl+Alt+L')) {
    globalShortcut.register('CommandOrControl+Alt+L', () => toggleLyricsLock(!lyricsLocked));
  }
  return createLyricsWindow();
});

ipcMain.handle('lyrics:close', () => {
  if (lyricsWin && !lyricsWin.isDestroyed()) lyricsWin.close();
  return true;
});

ipcMain.handle('lyrics:lock', (_e, v) => {
  toggleLyricsLock(v);
  return lyricsLocked;
});

ipcMain.handle('scene:toggle', (_e, mode, config) => toggleSceneWindow(String(mode || ''), config));
ipcMain.handle('scene:close', () => { closeSceneWindow(); return sceneState(); });
ipcMain.handle('scene:state', () => sceneState());
ipcMain.handle('scene:prefs', (_e, prefs = {}) => {
  scenePrefs.game = normalizeSceneConfig('game', prefs.game);
  scenePrefs.listen = normalizeSceneConfig('listen', prefs.listen);
  return scenePrefs;
});
ipcMain.handle('scene:config', (_e, mode, config) => {
  const m = ['game', 'listen'].includes(String(mode)) ? String(mode) : 'game';
  scenePrefs[m] = normalizeSceneConfig(m, config);
  if (sceneWin && !sceneWin.isDestroyed() && sceneMode === m) {
    sceneWin.webContents.send('scene:config', scenePrefs[m]);
  }
  return scenePrefs[m];
});

ipcMain.handle('quick:toggle', () => toggleQuickWindow());
ipcMain.handle('quick:request', (e, req = {}) => {
  if (!quickWin || quickWin.isDestroyed() || e.sender !== quickWin.webContents) return null;
  const type = ['snapshot', 'batch'].includes(String(req.type)) ? String(req.type) : '';
  if (!type) return null;
  return askMainRenderer(type, req.payload || {});
});
ipcMain.on('quick:reply', (e, msg = {}) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  const pending = quickPending.get(Number(msg.id));
  if (!pending) return;
  clearTimeout(pending.timer);
  quickPending.delete(Number(msg.id));
  pending.resolve(msg.result == null ? null : msg.result);
});
ipcMain.on('quick:play', (e, payload = {}) => {
  if (!quickWin || quickWin.isDestroyed() || e.sender !== quickWin.webContents) return;
  if (!win || win.isDestroyed()) return;
  const id = String(payload.id || '');
  const index = Number(payload.index);
  if (!id && !Number.isFinite(index)) return;
  try { win.webContents.send('quick:play-main', { id, index: Number.isFinite(index) ? index : -1 }); } catch (err) { /* ignore */ }
  closeQuickWindow();
});
ipcMain.on('quick:hide', (e) => {
  if (quickWin && !quickWin.isDestroyed() && e.sender === quickWin.webContents) closeQuickWindow();
});

ipcMain.handle('tags:write', (_e, payload = {}) => {
  try {
    const filePath = typeof payload.path === 'string' ? payload.path : '';
    const tags = payload.tags && typeof payload.tags === 'object' ? payload.tags : {};
    const clean = {};
    for (const key of ['title', 'artist', 'album', 'year']) {
      clean[key] = String(tags[key] == null ? '' : tags[key]).trim().slice(0, 120);
    }
    if (!clean.title) throw new Error('标题不能为空');
    if (tags.cover && tags.cover.data) clean.cover = { data: Buffer.from(tags.cover.data), mime: String(tags.cover.mime || 'image/jpeg') };
    if (tags.lyrics) clean.lyrics = String(tags.lyrics).slice(0, 200000);
    return writeAudioTags(filePath, clean);
  } catch (e) {
    return { ok: false, error: e.message || '写回失败' };
  }
});

ipcMain.handle('tags:chapters', async (_e, payload = {}) => {
  try {
    const filePath = typeof payload.path === 'string' ? payload.path : '';
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: '文件不存在' };
    const ext = (filePath.split('.').pop() || '').toLowerCase();
    const chapters = ext === 'mp3' ? await readId3Chapters(filePath) : await readMp4Chapters(filePath);
    return { ok: true, chapters };
  } catch (e) {
    return { ok: false, error: e.message || '读取章节失败' };
  }
});

ipcMain.handle('downloads:choose-dir', async () => {
  if (!win) return { ok: false, error: '窗口未就绪' };
  const r = await dialog.showOpenDialog(win, {
    title: '选择下载目录',
    properties: ['openDirectory', 'createDirectory'],
    buttonLabel: '用这个文件夹'
  });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
  return { ok: true, dir: r.filePaths[0] };
});

ipcMain.handle('downloads:default-dir', () => {
  try { return { ok: true, dir: path.join(app.getPath('music'), '琉音') }; }
  catch (e) { return { ok: false, error: e.message || '无法读取音乐目录' }; }
});

ipcMain.handle('downloads:save', async (_e, payload = {}) => {
  try {
    const dir = path.resolve(String(payload.dir || ''));
    if (!dir || !path.isAbsolute(dir)) throw new Error('下载目录无效');
    const name = String(payload.name || 'liuli-audio').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 180) || 'liuli-audio';
    const bytes = payload.bytes && payload.bytes.buffer
      ? Buffer.from(payload.bytes.buffer, payload.bytes.byteOffset || 0, payload.bytes.byteLength)
      : Buffer.from(payload.bytes || '');
    if (!bytes.length) throw new Error('音频数据为空');
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    const tmp = `${filePath}.liuli-dl-${Date.now()}`;
    fs.writeFileSync(tmp, bytes);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      fs.renameSync(tmp, filePath);
    } catch (e) {
      fs.copyFileSync(tmp, filePath);
      try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    }

    const ext = path.extname(filePath).toLowerCase();
    const tags = payload.tags && typeof payload.tags === 'object' ? payload.tags : {};
    const wantCover = !!payload.embedCover;
    const wantLyrics = !!payload.embedLyrics;
    let embeddedCover = false;
    let embeddedLyrics = false;
    let warning = '';
    const taggable = ext === '.mp3' || ext === '.flac';
    if ((wantCover || wantLyrics) && !taggable) warning = '这个格式暂不支持内嵌标签，已改为保存同名封面与歌词文件';
    if (taggable && (wantCover || wantLyrics)) {
      const clean = {};
      for (const key of ['title', 'artist', 'album', 'year']) clean[key] = String(tags[key] == null ? '' : tags[key]).trim().slice(0, 120);
      if (wantCover && payload.cover && payload.cover.data) clean.cover = { data: Buffer.from(payload.cover.data), mime: String(payload.cover.mime || 'image/jpeg') };
      if (wantLyrics && payload.lyrics) clean.lyrics = String(payload.lyrics).slice(0, 200000);
      try {
        const result = writeAudioTags(filePath, clean);
        embeddedCover = !!(clean.cover && clean.cover.data);
        embeddedLyrics = !!clean.lyrics;
        try { if (result.backup && fs.existsSync(result.backup)) fs.unlinkSync(result.backup); } catch (_) { /* ignore */ }
      } catch (e) {
        warning = '标签写入失败：' + (e.message || '未知错误');
      }
    }
    if (wantCover && !embeddedCover && payload.cover && payload.cover.data) {
      const mime = String(payload.cover.mime || 'image/jpeg');
      const extPic = /png/i.test(mime) ? '.png' : /webp/i.test(mime) ? '.webp' : '.jpg';
      try { fs.writeFileSync(filePath.replace(/\.[^.]+$/, '') + extPic, Buffer.from(payload.cover.data)); } catch (e) { /* ignore */ }
    }
    if (wantLyrics && !embeddedLyrics && payload.lyrics) {
      try { fs.writeFileSync(filePath.replace(/\.[^.]+$/, '') + '.lrc', String(payload.lyrics), 'utf8'); } catch (e) { /* ignore */ }
    }
    return { ok: true, filePath, name, size: bytes.length, embeddedCover, embeddedLyrics, warning };
  } catch (e) {
    return { ok: false, error: e.message || '保存失败' };
  }
});

ipcMain.handle('downloads:open-dir', async (_e, payload = {}) => {
  const dir = path.resolve(String(payload.dir || ''));
  if (!dir || !fs.existsSync(dir)) return { ok: false, error: '目录不存在' };
  const r = await shell.openPath(dir);
  return r ? { ok: false, error: r } : { ok: true };
});

ipcMain.handle('webdav:put-file', async (_e, payload = {}) => {
  const url = typeof payload.url === 'string' ? payload.url : '';
  const filePath = typeof payload.filePath === 'string' ? payload.filePath : '';
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'WebDAV 地址必须是 http(s) 链接' };
  if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: '本地文件不存在' };
  try {
    const body = await fs.promises.readFile(filePath);
    const headers = payload.headers && typeof payload.headers === 'object' ? payload.headers : {};
    headers['Content-Type'] = payload.contentType || 'application/octet-stream';
    const res = await fetch(url, { method: 'PUT', headers, body, redirect: 'follow', signal: AbortSignal.timeout(120000) });
    const text = await res.text().catch(() => '');
    return { ok: true, status: res.status, statusText: res.statusText, text: text.slice(0, 500) };
  } catch (e) {
    return { ok: false, error: e.message === 'fetch failed' ? '连不上 WebDAV，检查地址与网络' : (e.message || 'WebDAV 上传失败') };
  }
});

ipcMain.handle('downloads:copy', async (_e, payload = {}) => {
  try {
    const src = typeof payload.src === 'string' ? payload.src : '';
    let dir = typeof payload.dir === 'string' ? payload.dir : '';
    if (!src || !fs.existsSync(src)) throw new Error('源文件不存在');
    if (!dir) dir = path.join(app.getPath('music'), '琉音');
    fs.mkdirSync(dir, { recursive: true });
    let name = String(payload.name || path.basename(src)).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(0, 180) || path.basename(src);
    let dest = path.join(dir, name);
    let n = 1;
    while (fs.existsSync(dest) && path.resolve(dest) !== path.resolve(src)) {
      const ext = path.extname(name);
      dest = path.join(dir, `${path.basename(name, ext)} (${n++})${ext}`);
    }
    if (path.resolve(dest) !== path.resolve(src)) fs.copyFileSync(src, dest);
    return { ok: true, filePath: dest };
  } catch (e) { return { ok: false, error: e.message || '另存失败' }; }
});

ipcMain.handle('downloads:reveal', async (_e, payload = {}) => {
  const p = typeof payload.path === 'string' ? payload.path : '';
  if (!p || !fs.existsSync(p)) return { ok: false, error: '文件不存在' };
  shell.showItemInFolder(p);
  return { ok: true };
});

ipcMain.handle('app:version', () => app.getVersion());

ipcMain.handle('app:cache-info', async () => formatCacheInfo(await readHttpCacheSize()));

ipcMain.handle('app:cache-clear', async () => trimHttpCache('manual'));

ipcMain.handle('app:cache-limit', async (_e, value) => {
  const limit = Number(value);
  if (!CACHE_LIMIT_CHOICES.includes(limit)) return { ok: false, error: '缓存上限只能是 80 / 120 / 200 / 500 MB' };
  cachePolicy.limitMB = limit;
  saveCachePolicy();
  const info = formatCacheInfo(await readHttpCacheSize());
  if (info.size > limit * 1024 * 1024 * 1.15 && !desktopMediaState.playing) await trimHttpCache('limit');
  return formatCacheInfo(await readHttpCacheSize());
});

ipcMain.on('tray:state', (_e, s = {}) => {
  if (s.playing != null) updateThumbar(!!s.playing);
  if (!tray) return;
  const title = String(s.title || '').trim();
  const artist = String(s.artist || '').trim();
  let tip = '琉音 · LUCENT';
  if (title) tip = `${title}${artist ? ' — ' + artist : ''}`;
  tray.setToolTip(`${tip}${s.playing ? ' · 正在播放' : ''}`);
});

ipcMain.handle('desktop:tray-status', () => ({
  tray: !!tray,
  playPause: globalShortcut.isRegistered('MediaPlayPause'),
  next: globalShortcut.isRegistered('MediaNextTrack'),
  prev: globalShortcut.isRegistered('MediaPreviousTrack'),
  thumbar: process.platform === 'win32' && !!win && !win.isDestroyed()
}));


function versionParts(v) {
  return String(v || '').replace(/^v/i, '').split('.').map(n => Number(n) || 0);
}
function compareVersions(a, b) {
  const pa = versionParts(a), pb = versionParts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function pickUpdateAsset(assets = []) {
  const list = assets.filter(a => a && a.name && a.url).map(a => ({
    name: String(a.name),
    size: Number(a.size) || 0,
    url: String(a.url)
  }));
  const find = part => list.find(a => a.name.toLowerCase().includes(part.toLowerCase()));
  if (process.platform === 'win32') {
    if (LEGACY_WIN) {
      const arch = process.arch === 'ia32' ? 'ia32' : 'x64';
      return find(`win7-${arch}-setup.exe`) || null;
    }
    return find('win-x64-setup.exe') || find('win-x64-portable.exe') || null;
  }
  if (process.platform === 'darwin') {
    if (LEGACY_MAC) return find('catalina-x64.dmg') || null;
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    return find(`-${arch}.dmg`) || find('.dmg') || null;
  }
  if (process.platform === 'linux') return find('.AppImage') || find('.deb') || null;
  return null;
}

function updateDownloadDir() {
  return path.join(app.getPath('temp'), 'liuli-updates');
}

function safeUpdateUrl(raw) {
  try {
    const url = new URL(String(raw || ''));
    return url.protocol === 'https:'
      && url.hostname === 'github.com'
      && url.pathname.startsWith('/wj5666619/liuli-music/releases/download/');
  } catch (e) {
    return false;
  }
}

/* GitHub 的 release 下载在部分国内网络会被重置；并发测速后选最快线路，多连接分片下载。 */
const UPDATE_ROUTE_TTL = 7 * 24 * 60 * 60 * 1000;

function updateRouteFile() {
  return path.join(app.getPath('userData'), 'update-route.json');
}

function readUpdateRoute() {
  try {
    const raw = JSON.parse(fs.readFileSync(updateRouteFile(), 'utf8'));
    if (typeof raw?.prefix !== 'string' || Number(raw.at) < Date.now() - UPDATE_ROUTE_TTL) return null;
    return raw;
  } catch (e) {
    return null;
  }
}

function rememberUpdateRoute(prefix, speed) {
  try {
    fs.writeFileSync(updateRouteFile(), JSON.stringify({
      prefix: String(prefix || ''),
      speed: Math.round(Number(speed) || 0),
      at: Date.now()
    }));
  } catch (e) { /* 只是加速提示，写入失败不影响下载 */ }
}

/* 豆包 CDN 等直链由 update-routes.json 下发；仓库和 jsDelivr 同时试，任意一个通即可。
   只接受 https，且最终安装包仍会与 GitHub Release 的 SHA256 对比。 */
const UPDATE_HINT_TTL = 6 * 60 * 60 * 1000;
const UPDATE_HINT_SOURCES = [
  'https://cdn.jsdelivr.net/gh/wj5666619/liuli-music@main/update-routes.json',
  'https://raw.githubusercontent.com/wj5666619/liuli-music/main/update-routes.json'
];
let updateHintCache = { at: 0, assets: {} };

function updateHintFile() {
  return path.join(app.getPath('userData'), 'update-routes-cache.json');
}

function normalizeUpdateHint(item) {
  try {
    const url = new URL(String(item?.url || ''));
    if (url.protocol !== 'https:' || !url.pathname) return null;
    return {
      url: url.href,
      label: String(item?.label || url.hostname.replace(/^www\./, '')).slice(0, 28)
    };
  } catch (e) {
    return null;
  }
}

async function fetchUpdateHints() {
  try {
    const cached = JSON.parse(fs.readFileSync(updateHintFile(), 'utf8'));
    if (Number(cached?.at) >= Date.now() - UPDATE_HINT_TTL && cached?.assets) {
      updateHintCache = cached;
      return cached.assets;
    }
  } catch (e) {}
  let data = null;
  try {
    data = await Promise.any(UPDATE_HINT_SOURCES.map(source => fetch(source, {
      headers: { 'User-Agent': `LiuliMusic/${app.getVersion()}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(5000)
    }).then(async res => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!json?.assets) throw new Error('线路文件格式错误');
      return json;
    })));
  } catch (e) {}
  if (!data) return updateHintCache.assets || {};
  const assets = {};
  for (const [name, list] of Object.entries(data.assets)) {
    if (!Array.isArray(list)) continue;
    const valid = list.map(normalizeUpdateHint).filter(Boolean).slice(0, 4);
    if (valid.length) assets[String(name)] = valid;
  }
  updateHintCache = { at: Date.now(), assets };
  try { fs.writeFileSync(updateHintFile(), JSON.stringify(updateHintCache)); } catch (e) {}
  return assets;
}

async function updateHintsForAsset(name) {
  const assets = await fetchUpdateHints();
  return Array.isArray(assets[String(name)]) ? assets[String(name)] : [];
}

async function resolveUpdateProxy() {
  try {
    const rules = await session.defaultSession.resolveProxy('https://github.com/');
    for (const rule of String(rules || '').split(';')) {
      const m = rule.trim().match(/^(PROXY|HTTPS|SOCKS5?|SOCKS4)\s+([^:\s]+):(\d+)/i);
      if (!m) continue;
      return /SOCKS/i.test(m[1]) ? `socks5h://${m[2]}:${m[3]}` : `http://${m[2]}:${m[3]}`;
    }
  } catch (e) {}
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy;
  return envProxy && /^https?:\/\//i.test(envProxy) ? envProxy.replace(/\/$/, '') : '';
}

function updateCandidates(raw, hints = []) {
  const url = String(raw || '');
  const remembered = readUpdateRoute();
  const direct = { prefix: '', label: 'GitHub 直连' };
  const mirrors = [
    { prefix: 'https://ghfast.top/', label: 'ghfast' },
    { prefix: 'https://gh-proxy.com/', label: 'gh-proxy' },
    { prefix: 'https://gh-proxy.org/', label: 'gh-proxy.org' }
  ];
  const all = [
    ...(Array.isArray(hints) ? hints.map(normalizeUpdateHint).filter(Boolean) : []),
    direct,
    ...mirrors
  ].map(x => x.url
    ? { url: x.url, prefix: x.url, label: x.label, hint: true }
    : { url: x.prefix ? x.prefix + url : url, prefix: x.prefix, label: x.label, hint: false });
  const dedup = [];
  for (const c of all) {
    if (dedup.some(x => x.url === c.url)) continue;
    dedup.push(c);
  }
  const byRemembered = remembered
    ? dedup.find(x => x.prefix === remembered.prefix)
    : null;
  const ordered = byRemembered && byRemembered !== dedup[0]
    ? [dedup[0], byRemembered, ...dedup.filter(x => x !== dedup[0] && x !== byRemembered)]
    : dedup;
  return ordered.map((x, i) => ({ ...x, timeout: 900, direct: !x.hint && !x.prefix && i === 0 }));
}

function registerChild(token, child) {
  if (!token) return;
  token.child = child;
  if (!token.children) token.children = new Set();
  token.children.add(child);
}

function unregisterChild(token, child) {
  if (!token) return;
  if (token.child === child) token.child = null;
  try { token.children?.delete(child); } catch (e) {}
}

function downloadWithCurl(url, target, timeoutSec, token, range, proxy = '') {
  return new Promise(resolve => {
    const args = [
      '-L', '--fail', '--silent', '--show-error',
      '--connect-timeout', '8', '--max-time', String(timeoutSec),
      '--retry', '1', '--retry-delay', '1',
      '--speed-limit', '49152', '--speed-time', '15',
      '-A', `LiuliMusic/${app.getVersion()}`,
      '-o', target
    ];
    if (range) {
      args.push('-r', `${range.start}-${range.end}`);
      args.push('--max-filesize', String(range.end - range.start + 2048));
    }
    if (proxy) args.push('--proxy', proxy);
    else args.push('--noproxy', '*');
    if (process.platform === 'win32') args.push('--ssl-no-revoke');
    args.push(url);
    const child = spawn(process.platform === 'win32' ? 'curl.exe' : 'curl', args, { windowsHide: true });
    registerChild(token, child);
    let err = '';
    child.stderr?.on('data', d => { err = (err + d.toString()).slice(-400); });
    child.on('error', e => { unregisterChild(token, child); resolve({ ok: false, error: e.message }); });
    child.on('close', code => {
      unregisterChild(token, child);
      resolve({ ok: code === 0, code, error: err.trim() });
    });
  });
}

/* 每条线路并发拉 1MB 测真实速度；不再因为直连“勉强够快”就跳过测速。 */
function probeUpdateCandidate(candidate, token, slot, proxy = '', maxTime = 4) {
  return new Promise(resolve => {
    const probeFile = path.join(updateDownloadDir(), `probe-${process.pid}-${slot}.bin`);
    const args = [
      '-L', '--fail', '--silent', '--show-error',
      '--connect-timeout', '3', '--max-time', String(maxTime),
      '--max-filesize', '2097152',
      '-r', '0-1048575',
      '-o', probeFile,
      '-w', '%{http_code} %{size_download} %{time_total}',
      '-A', `LiuliMusic/${app.getVersion()}`
    ];
    if (proxy) args.push('--proxy', proxy);
    else args.push('--noproxy', '*');
    if (process.platform === 'win32') args.push('--ssl-no-revoke');
    args.push(candidate.url);
    const child = spawn(process.platform === 'win32' ? 'curl.exe' : 'curl', args, { windowsHide: true });
    registerChild(token, child);
    let out = '';
    child.stdout?.on('data', d => { out += d.toString(); });
    child.on('error', () => { unregisterChild(token, child); resolve({ ...candidate, speed: 0, ok: false }); });
    child.on('close', () => {
      unregisterChild(token, child);
      let speed = 0, ok = false;
      const parts = out.trim().split(/\s+/).map(Number);
      const [code, size, time] = parts;
      if ((code === 206 || code === 200) && size >= 65536 && time > 0) {
        speed = size / time;
        ok = true;
      }
      try { fs.unlinkSync(probeFile); } catch (e) {}
      resolve({ ...candidate, speed, ok });
    });
  });
}

async function probeUpdateCandidates(candidates, token, proxy = '') {
  fs.mkdirSync(updateDownloadDir(), { recursive: true });
  const probed = await Promise.all(candidates.map((c, i) => probeUpdateCandidate(c, token, i, proxy, 4)));
  if (token.cancelled) throw Object.assign(new Error('已取消下载'), { cancelled: true });
  const sorted = probed.sort((a, b) => b.speed - a.speed);
  const best = sorted[0];
  if (best?.ok && best.speed >= 256 * 1024) rememberUpdateRoute(best.prefix, best.speed);
  return sorted;
}

function removeDirSafe(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

/* 多连接分片下载：每条线路各自持有一个 Range 连接，最后按顺序拼接。 */
async function downloadUpdateParallel(candidates, partial, total, token, sendProgress, proxy = '') {
  const fastest = candidates[0]?.speed || 0;
  const bestLabel = candidates[0]?.label || '';
  let usable = candidates
    .filter(c => c.ok && c.speed >= Math.max(48 * 1024, fastest * 0.2))
    .slice(0, 3);
  if (!usable.length && candidates[0]?.ok) usable = [candidates[0]];
  if (!usable.length) return false;
  const workers = total >= 32 * 1024 * 1024 ? 6 : total >= 8 * 1024 * 1024 ? 4 : 2;
  const chunkSize = Math.ceil(total / workers);
  const dir = partial + '.parts';
  removeDirSafe(dir);
  fs.mkdirSync(dir, { recursive: true });
  const jobs = [];
  for (let i = 0; i < workers; i++) {
    const start = i * chunkSize;
    const end = Math.min(total - 1, start + chunkSize - 1);
    if (start > end) break;
    jobs.push({ i, start, end, file: path.join(dir, `part-${i}`), size: 0, expected: end - start + 1 });
  }
  const receivedBytes = () => jobs.reduce((sum, j) => {
    try { return sum + (fs.existsSync(j.file) ? fs.statSync(j.file).size : 0); } catch (e) { return sum; }
  }, 0);
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const bytes = receivedBytes();
    const secs = Math.max(0.2, (now - startedAt) / 1000);
    sendProgress({
      phase: 'download',
      received: bytes,
      total,
      speed: bytes >= total ? 0 : Math.round(bytes / secs),
      route: bestLabel,
      workers: jobs.length
    });
  }, 250);
  try {
    const runJob = async job => {
      let lastError = '连接更新服务器失败';
      for (let attempt = 0; attempt < usable.length * 2; attempt++) {
        if (token.cancelled) throw Object.assign(new Error('已取消下载'), { cancelled: true });
        const cand = usable[(job.i + attempt) % usable.length];
        try { fs.unlinkSync(job.file); } catch (e) {}
        const r = await downloadWithCurl(cand.url, job.file, 900, token, { start: job.start, end: job.end }, proxy);
        if (token.cancelled) throw Object.assign(new Error('已取消下载'), { cancelled: true });
        let size = 0;
        try { size = fs.statSync(job.file).size; } catch (e) {}
        if (r.ok && size === job.expected) { job.size = size; return; }
        lastError = r.error || `分片大小异常 ${size}/${job.expected}`;
      }
      throw new Error(lastError);
    };
    await Promise.all(jobs.map(runJob));
    clearInterval(timer);
    const finalBytes = receivedBytes();
    sendProgress({ phase: 'download', received: finalBytes, total, speed: 0, route: bestLabel, workers: jobs.length });
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(partial);
      let index = 0;
      const next = () => {
        if (index >= jobs.length) { out.end(); return; }
        const rs = fs.createReadStream(jobs[index].file);
        rs.on('error', reject);
        rs.on('end', () => { index += 1; next(); });
        rs.pipe(out, { end: false });
      };
      out.on('error', reject);
      out.on('finish', resolve);
      next();
    });
    removeDirSafe(dir);
    return true;
  } catch (e) {
    clearInterval(timer);
    removeDirSafe(dir);
    throw e;
  }
}

let activeUpdateDownload = null;

let updateReleaseState = { name: '', sums: {}, at: 0 };

function parseChecksums(text = '') {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.trim().match(/^([a-f0-9]{64})\s+\*?([^/\s]+)$/i);
    if (m) out[m[2]] = m[1].toLowerCase();
  }
  return out;
}

async function fetchReleaseChecksums(assets = []) {
  const asset = assets.find(a => /^(SHA256SUMS\.txt|checksums\.txt)$/i.test(a.name));
  if (!asset) return {};
  const res = await fetch(asset.url, {
    headers: { 'User-Agent': `LiuliMusic/${app.getVersion()}`, Accept: 'text/plain' },
    redirect: 'follow',
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error(`校验文件 HTTP ${res.status}`);
  return parseChecksums(await res.text());
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(file);
    rs.on('data', chunk => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

ipcMain.handle('app:check-update', async () => {
  const current = app.getVersion();
  try {
    const res = await fetch('https://api.github.com/repos/wj5666619/liuli-music/releases/latest', {
      headers: { 'User-Agent': `LiuliMusic/${current}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
    const data = await res.json();
    const latest = String(data.tag_name || '').replace(/^v/i, '');
    const assets = (data.assets || []).map(a => ({ name: a.name, size: a.size, url: a.browser_download_url, digest: a.digest || '' }));
    // GitHub 直接在 release 资产上给出 sha256 digest，比再下载 SHA256SUMS 更快，也更适合国内网络。
    const sums = {};
    for (const a of assets) {
      const m = String(a.digest || '').match(/^sha256:([a-f0-9]{64})$/i);
      if (m) sums[a.name] = m[1].toLowerCase();
    }
    if (!Object.keys(sums).length) {
      try { Object.assign(sums, await fetchReleaseChecksums(assets)); } catch (e) { console.warn('UPDATE_CHECKSUM_FETCH_FAIL', e.message); }
    }
    updateReleaseState = { name: String(data.tag_name || ''), sums, at: Date.now() };
    return {
      ok: true,
      current,
      latest,
      hasUpdate: compareVersions(latest, current) > 0,
      url: data.html_url,
      name: data.name,
      notes: data.body || '',
      publishedAt: data.published_at,
      assets,
      asset: pickUpdateAsset(assets),
      verified: Object.keys(sums).length > 0,
      checksum: updateReleaseState.sums[pickUpdateAsset(assets)?.name] || ''
    };
  } catch (e) {
    return { ok: false, current, error: e.message === 'fetch failed' ? '连不上 GitHub，检查网络或代理' : (e.message || '检查更新失败') };
  }
});

ipcMain.handle('app:download-update', async (event, payload = {}) => {
  const url = String(payload.url || '');
  const rawName = path.basename(String(payload.name || 'liuli-update.bin')).replace(/[^\w.\-]/g, '_');
  if (!safeUpdateUrl(url)) return { ok: false, error: '更新地址不是琉音的 GitHub Release' };
  const token = { cancelled: false, child: null, children: new Set() };
  activeUpdateDownload = token;
  try {
    const dir = updateDownloadDir();
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, rawName);
    const partial = target + '.part';
    try { fs.unlinkSync(partial); } catch (e) {}
    const total = Number(payload.size) || 0;
    if (total > 500 * 1024 * 1024) throw new Error('更新包超过 500MB，已拒绝');
    const sendProgress = data => { try { if (!event.sender.isDestroyed()) event.sender.send('app:update-progress', data); } catch (e) {} };
    let received = 0;
    let lastSent = 0;
    let lastSize = 0;
    let lastTime = Date.now();
    let speed = 0;
    const tick = () => {
      if (parallelActive) return;
      try {
        const size = fs.statSync(partial).size;
        if (size > 500 * 1024 * 1024) throw new Error('更新包超过 500MB，已拒绝');
        const now = Date.now();
        if (now - lastTime >= 500) {
          speed = Math.max(0, Math.round((size - lastSize) / ((now - lastTime) / 1000)));
          lastSize = size;
          lastTime = now;
        }
        if (size !== received) received = size;
        if (Date.now() - lastSent > 180) {
          lastSent = Date.now();
          sendProgress({ phase: 'download', received, total, speed });
        }
      } catch (e) {}
    };
    const timer = setInterval(tick, 300);
    let lastError = null;
    let ok = false;
    let parallelActive = total >= 4 * 1024 * 1024;
    let parallelDone = false;
    try {
      const proxy = await resolveUpdateProxy();
      const hints = total >= 4 * 1024 * 1024 ? await updateHintsForAsset(rawName) : [];
      let candidates = updateCandidates(url, hints);
      if (total >= 4 * 1024 * 1024) {
        sendProgress({ phase: 'probe', received: 0, total, speed: 0, routes: candidates.length, proxy: !!proxy });
        try {
          candidates = (await probeUpdateCandidates(candidates, token, proxy)).sort((a, b) => b.speed - a.speed);
          const best = candidates[0];
          if (best?.ok) sendProgress({ phase: 'probe', received: 0, total, speed: Math.round(best.speed), route: best.label, routes: candidates.length, proxy: !!proxy });
        } catch (e) {
          if (e.cancelled) throw e;
        }
      }
      if (total >= 4 * 1024 * 1024) {
        parallelActive = true;
        try {
          ok = await downloadUpdateParallel(candidates, partial, total, token, sendProgress, proxy);
        } catch (e) {
          if (e.cancelled) throw e;
          lastError = e.message;
        }
      }
      parallelDone = ok;
      parallelActive = false;
      if (!ok) {
        for (const candidate of candidates) {
          if (token.cancelled) throw Object.assign(new Error('已取消下载'), { cancelled: true });
          try { fs.unlinkSync(partial); } catch (e) {}
          received = 0; lastSize = 0; lastTime = Date.now();
          const r = await downloadWithCurl(candidate.url, partial, candidate.timeout, token, null, proxy);
          if (token.cancelled) throw Object.assign(new Error('已取消下载'), { cancelled: true });
          if (r.ok) { ok = true; break; }
          lastError = r.error || `curl ${r.code}`;
        }
      }
    } finally {
      clearInterval(timer);
      if (!parallelDone) tick();
    }
    if (!ok) throw new Error(`连接更新服务器失败：${lastError || '网络错误'}`);
    received = fs.statSync(partial).size;
    if (received > 500 * 1024 * 1024) throw new Error('更新包超过 500MB，已拒绝');
    if (total && Math.abs(received - total) > 1024) throw new Error('更新包大小不完整');
    try { fs.unlinkSync(target); } catch (e) {}
    fs.renameSync(partial, target);
    const expected = updateReleaseState.sums[rawName] || updateReleaseState.sums[String(payload.name || '')] || '';
    let verified = false;
    if (expected) {
      sendProgress({ phase: 'verify', received, total: total || received, speed: 0 });
      const actual = await sha256File(target);
      if (actual !== String(expected).toLowerCase()) {
        try { fs.unlinkSync(target); } catch (e) {}
        throw new Error(`更新包校验失败：SHA256 不一致（${actual.slice(0, 12)}…）`);
      }
      verified = true;
    }
    sendProgress({ phase: 'download', received, total: total || received, done: true, verified });
    return { ok: true, path: target, name: rawName, size: received, verified, warning: verified ? '' : '这个版本没有发布 SHA256 校验文件，已跳过校验' };
  } catch (e) {
    try { fs.unlinkSync(path.join(updateDownloadDir(), rawName + '.part')); } catch (err) {}
    if (e.cancelled) return { ok: false, cancelled: true, error: '已取消下载' };
    return { ok: false, error: e.message || '下载更新失败' };
  } finally {
    if (activeUpdateDownload === token) activeUpdateDownload = null;
  }
});

ipcMain.handle('app:cancel-update', async () => {
  const token = activeUpdateDownload;
  if (!token) return { ok: true };
  token.cancelled = true;
  try { token.children?.forEach(c => { try { c.kill(); } catch (err) {} }); } catch (e) {}
  try { token.child?.kill(); } catch (e) {}
  return { ok: true };
});

ipcMain.handle('app:install-update', async (_event, payload = {}) => {
  const file = String(payload.path || '');
  try {
    const dir = updateDownloadDir();
    if (!file || !file.startsWith(dir) || !fs.existsSync(file)) return { ok: false, error: '更新包不存在' };
    if (process.platform === 'linux') {
      try { fs.chmodSync(file, 0o755); } catch (e) {}
    }
    if (process.platform === 'win32') {
      const child = spawn(file, [], { detached: true, stdio: 'ignore', windowsHide: false });
      child.unref();
    } else {
      const opened = await shell.openPath(file);
      if (opened) return { ok: false, error: opened };
    }
    setTimeout(() => app.quit(), 2200);
    return { ok: true, launched: true };
  } catch (e) {
    return { ok: false, error: e.message || '启动安装程序失败' };
  }
});

ipcMain.handle('net:lan-info', () => {
  const urls = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.internal || !/^IPv4$/i.test(item.family)) continue;
      if (!item.address || item.address.startsWith('169.254.')) continue;
      urls.push({ name, address: item.address, url: `http://${item.address}:${PORT}/` });
    }
  }
  return { ok: true, port: PORT, urls };
});

ipcMain.handle('net:fetch-text', async (_e, payload = {}) => {
  const url = typeof payload.url === 'string' ? payload.url : '';
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: '只支持 http(s) 链接' };
  try {
    const method = String(payload.method || 'GET').toUpperCase();
    const headers = {
      'User-Agent': `LiuliMusic/${app.getVersion()}`,
      ...(payload.headers && typeof payload.headers === 'object' ? payload.headers : {})
    };
    if (payload.cookie) headers.Cookie = String(payload.cookie);
    const body = typeof payload.body === 'string' ? payload.body : (payload.body ? JSON.stringify(payload.body) : undefined);
    if (body && !headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, { method, headers, body, redirect: 'follow', signal: AbortSignal.timeout(Math.min(60000, Number(payload.timeout) || 30000)) });
    const text = await res.text();
    if (text.length > 4 * 1024 * 1024) return { ok: false, error: '响应超过 4MB，已拒绝' };
    const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    return {
      ok: true,
      status: res.status,
      text,
      headers: Object.fromEntries(res.headers.entries()),
      cookies
    };
  } catch (e) {
    return { ok: false, error: e.message === 'fetch failed' ? '连不上这个地址' : (e.message || '下载失败') };
  }
});

ipcMain.handle('presence:configure', (_e, payload = {}) => {
  if (!discordPresence) discordPresence = new DiscordPresence();
  return discordPresence.configure({
    clientId: payload.clientId,
    enabled: payload.enabled
  });
});

ipcMain.handle('presence:activity', (_e, activity = null) => {
  if (!discordPresence) discordPresence = new DiscordPresence();
  discordPresence.setActivity(activity);
  return discordPresence.status();
});

ipcMain.handle('presence:status', () => {
  if (!discordPresence) return { supported: true, configured: false, enabled: false, connected: false, error: '' };
  return discordPresence.status();
});

ipcMain.handle('webdav:request', async (_e, payload = {}) => {
  const url = typeof payload.url === 'string' ? payload.url : '';
  const method = String(payload.method || 'GET').toUpperCase();
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'WebDAV 地址必须是 http(s) 链接' };
  const headers = payload.headers && typeof payload.headers === 'object' ? payload.headers : {};
  const body = typeof payload.body === 'string' ? payload.body : undefined;
  try {
    const res = await fetch(url, { method, headers, body, redirect: 'follow', signal: AbortSignal.timeout(45000) });
    const text = await res.text();
    return {
      ok: true,
      status: res.status,
      statusText: res.statusText,
      text: text.slice(0, 2 * 1024 * 1024),
      headers: Object.fromEntries(res.headers.entries())
    };
  } catch (e) {
    return { ok: false, error: e.message === 'fetch failed' ? '连不上 WebDAV，检查地址与网络' : (e.message || 'WebDAV 请求失败') };
  }
});

ipcMain.handle('library:choose', async () => {
  if (!win) return { ok: false, error: '窗口未就绪' };
  const r = await dialog.showOpenDialog(win, {
    title: '选择要监听的音乐文件夹',
    properties: ['openDirectory'],
    buttonLabel: '开始监听'
  });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
  const root = r.filePaths[0];
  let stat;
  try { stat = await fs.promises.stat(root); } catch (e) { return { ok: false, error: '文件夹不存在' }; }
  if (!stat.isDirectory()) return { ok: false, error: '请选择一个文件夹' };
  return { ok: true, folder: root };
});

ipcMain.handle('library:scan', async (_e, payload = {}) => {
  const root = typeof payload.folder === 'string' ? payload.folder : '';
  if (!root) return { ok: false, error: '没有选择文件夹' };
  try {
    const stat = await fs.promises.stat(root);
    if (!stat.isDirectory()) return { ok: false, error: '路径不是文件夹' };
    const files = await scanAudioFolder(root);
    return { ok: true, root, files, count: files.length };
  } catch (e) {
    return { ok: false, error: e.message || '扫描失败' };
  }
});

ipcMain.handle('library:read', async (_e, payload = {}) => {
  const root = typeof payload.folder === 'string' ? payload.folder : '';
  const paths = Array.isArray(payload.paths) ? payload.paths.slice(0, 40) : [];
  if (!root || !paths.length) return { ok: false, error: '没有可读取的文件' };
  const out = [];
  for (const p of paths) {
    try {
      if (typeof p !== 'string' || !isInside(root, p) || !AUDIO_EXT.has(path.extname(p).toLowerCase())) {
        out.push({ path: p, error: '路径不在监听目录内' });
        continue;
      }
      const stat = await fs.promises.stat(p);
      if (!stat.isFile() || stat.size > 256 * 1024 * 1024) { out.push({ path: p, error: '文件过大或不存在' }); continue; }
      const bytes = await fs.promises.readFile(p);
      out.push({ path: p, bytes, size: stat.size, mtime: Math.round(stat.mtimeMs) });
    } catch (e) {
      out.push({ path: p, error: e.message || '读取失败' });
    }
  }
  return { ok: true, files: out };
});

ipcMain.handle('library:watch', (_e, payload = {}) => {
  const root = typeof payload.folder === 'string' ? payload.folder : '';
  if (!root) return { ok: false, error: '没有选择文件夹' };
  if (!fs.existsSync(root)) return { ok: false, error: '文件夹不存在' };
  return startLibraryWatch(root);
});

ipcMain.handle('library:unwatch', () => {
  stopLibraryWatch();
  return { ok: true };
});

ipcMain.on('media:state', (e, state) => {
  if (!win || e.sender !== win.webContents) return;
  publishDesktopMedia(state);
});

app.whenReady().then(async () => {
  /* 让 Windows 通知归到同一个 AppUserModelID，与安装包快捷方式一致，
     这样通知左上角会使用新版多尺寸 ICO，而不是临时生成的模糊小图。 */
  if (process.platform === 'win32') app.setAppUserModelId('com.wj5666619.liuli-music');
  try { fs.rmSync(path.join(app.getPath('userData'), 'ai-api.json'), { force: true }); } catch (e) { /* 已移除的 AI 接口残留 */ }
  setupApplicationMenu();
  registerPluginProtocol();
  // Windows / Linux：冷启动时协议链接或 .js 文件在 argv 里。
  queuePluginOpen(pluginArgsPayload(process.argv.slice(1)));
  await createWindow();
  startCacheGuard();
  registerSceneKeys();
  registerQuickKey();
  startMprisService();
  macNowPlaying = startMacNowPlaying();
});

app.on('open-url', (event, url) => {
  event.preventDefault();
  queuePluginOpen(pluginArgsPayload([url]));
});

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  queuePluginOpen(pluginArgsPayload([filePath]));
});

app.on('activate', () => {
  /* macOS 关闭窗口是隐藏到托盘，BrowserWindow 仍然存在。
     只判断“没有窗口”会漏掉这种情况，点 Dock 图标不会有反应。 */
  if (!win || win.isDestroyed()) createWindow();
  else showMainWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => { quitting = true; });

app.on('will-quit', () => {
  clearInterval(cacheGuardTimer);
  globalShortcut.unregisterAll();
  if (tray && !tray.isDestroyed()) { try { tray.destroy(); } catch (e) { /* ignore */ } tray = null; }
});

app.on('quit', () => {
  stopLibraryWatch();
  if (discordPresence) { try { discordPresence.destroy(); } catch (e) { /* ignore */ } discordPresence = null; }
  if (mprisService) { try { mprisService.stop(); } catch (e) { /* ignore */ } mprisService = null; }
  if (macNowPlaying) { try { macNowPlaying.stop(); } catch (e) { /* ignore */ } macNowPlaying = null; }
  if (server) server.close();
});


/* ===================== 0.42.0 · 省电 / 手机遥控 / 二进制传输 ===================== */
const { powerSaveBlocker } = require('electron');
const osMod = require('os');
const cryptoMod = require('crypto');

let keepAwakeId = null;
ipcMain.handle('power:keep-awake', (_e, on) => {
  try {
    if (on) {
      if (keepAwakeId == null) keepAwakeId = powerSaveBlocker.start('prevent-display-sleep');
      return { ok: true, active: powerSaveBlocker.isStarted(keepAwakeId) };
    }
    if (keepAwakeId != null) {
      try { powerSaveBlocker.stop(keepAwakeId); } catch (e) { /* ignore */ }
      keepAwakeId = null;
    }
    return { ok: true, active: false };
  } catch (e) {
    return { ok: false, error: e.message || '省电状态不可用' };
  }
});

/* ---------- 手机遥控 ---------- */
let remoteServer = null;
let remotePort = 0;
let remotePin = '';
let remoteState = {};
const REMOTE_PAGE = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>琉音遥控</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;min-height:100vh;background:radial-gradient(120% 80% at 50% 0%,#22304a 0%,#0c1018 62%,#080a0f 100%);color:#eef2f8;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;display:flex;align-items:center;justify-content:center;padding:18px}
.card{width:100%;max-width:420px;background:rgba(20,26,38,.92);border:1px solid rgba(255,255,255,.09);border-radius:22px;padding:20px;box-shadow:0 24px 60px rgba(0,0,0,.5)}
.cover{width:100%;aspect-ratio:1/1;border-radius:18px;object-fit:cover;background:linear-gradient(135deg,#2a3550,#151b28);display:block}
h1{font-size:17px;margin:14px 0 2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sub{color:#8f9bb3;font-size:13px;margin:0 0 12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bar{height:6px;border-radius:99px;background:rgba(255,255,255,.12);position:relative;margin:10px 0 6px}
.bar i{position:absolute;inset:0 auto 0 0;width:0;background:#5ac8fa;border-radius:99px}
.time{display:flex;justify-content:space-between;color:#7d8aa3;font-size:12px;font-variant-numeric:tabular-nums}
.seek{width:100%;margin:6px 0 2px}
.row{display:flex;align-items:center;justify-content:center;gap:22px;margin:14px 0 4px}
button{border:0;background:transparent;color:#eef2f8;font-size:26px;width:56px;height:56px;border-radius:50%;cursor:pointer}
button:active{background:rgba(255,255,255,.1)}
.play{background:#5ac8fa;color:#06202c;font-size:28px}
.vol{display:flex;align-items:center;gap:10px;margin-top:14px;color:#8f9bb3;font-size:12px}
.vol input{flex:1}
.foot{display:flex;gap:10px;margin-top:14px}
.foot button{flex:1;width:auto;height:40px;font-size:13px;background:rgba(255,255,255,.08);border-radius:12px}
.pin{display:flex;gap:8px;margin-top:8px}
.pin input{flex:1;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);border-radius:12px;color:#fff;padding:11px 12px;font-size:16px;text-align:center;letter-spacing:.3em}
.hint{color:#7d8aa3;font-size:12px;text-align:center;margin-top:10px}
.err{color:#ff8f8f}
</style></head>
<body><div class="card">
<img class="cover" id="cover" alt="">
<h1 id="title">未连接</h1>
<p class="sub" id="artist">在电脑上打开「设置 → 手机遥控」</p>
<div class="bar"><i id="prog"></i></div>
<div class="time"><span id="pos">0:00</span><span id="dur">0:00</span></div>
<input class="seek" id="seek" type="range" min="0" max="1000" value="0">
<div class="row">
  <button id="prev" aria-label="上一首">⏮</button>
  <button id="play" class="play" aria-label="播放/暂停">▶</button>
  <button id="next" aria-label="下一首">⏭</button>
</div>
<div class="vol"><span>音量</span><input id="vol" type="range" min="0" max="100" value="80"><span id="volv">80</span></div>
<div class="foot"><button id="mode">列表循环</button><button id="like">♡ 喜欢</button></div>
<div class="pin"><input id="pin" inputmode="numeric" maxlength="8" placeholder="遥控密码"></div>
<p class="hint" id="hint">输入电脑上显示的 6 位密码</p>
</div>
<script>
var pin = localStorage.getItem('liuli-remote-pin') || '';
var $ = function(id){ return document.getElementById(id); };
var dragging = false;
$('pin').value = pin;
function fmt(s){ s = Math.max(0, Math.floor(s||0)); return Math.floor(s/60) + ':' + String(s%60).padStart(2,'0'); }
function cmd(c, v){
  if (!pin) { $('hint').className = 'hint err'; $('hint').textContent = '先输入遥控密码'; return; }
  fetch('/api/cmd?pin=' + encodeURIComponent(pin) + '&c=' + encodeURIComponent(c) + '&v=' + encodeURIComponent(v == null ? '' : v)).catch(function(){});
}
function paint(s){
  if (!s || s.pinError) return;
  $('title').textContent = s.title || '未播放';
  $('artist').textContent = [s.artist, s.album].filter(Boolean).join(' · ') || '—';
  if (s.cover) { $('cover').src = s.cover; $('cover').style.display = 'block'; } else { $('cover').style.display = 'none'; }
  $('play').textContent = s.playing ? '⏸' : '▶';
  $('pos').textContent = fmt(s.pos);
  $('dur').textContent = fmt(s.dur);
  var p = s.dur ? Math.min(1000, Math.round(s.pos / s.dur * 1000)) : 0;
  $('prog').style.width = (p/10) + '%';
  if (!dragging) $('seek').value = p;
  $('vol').value = s.volume == null ? 80 : s.volume;
  $('volv').textContent = s.volume == null ? 80 : s.volume;
  $('mode').textContent = s.mode === 'one' ? '单曲循环' : s.mode === 'shuffle' ? '随机播放' : '列表循环';
  $('like').textContent = s.fav ? '♥ 已喜欢' : '♡ 喜欢';
}
function poll(){
  if (!pin) return;
  fetch('/api/state?pin=' + encodeURIComponent(pin)).then(function(r){ return r.json(); }).then(function(s){
    if (s && s.ok === false) { $('hint').className = 'hint err'; $('hint').textContent = '密码不对，或电脑端没开遥控'; return; }
    $('hint').className = 'hint'; $('hint').textContent = '已连接';
    paint(s);
  }).catch(function(){ $('hint').className = 'hint err'; $('hint').textContent = '连不上电脑，确认同一 Wi-Fi'; });
}
$('pin').addEventListener('change', function(){ pin = $('pin').value.trim(); localStorage.setItem('liuli-remote-pin', pin); poll(); });
$('play').onclick = function(){ cmd('playpause'); setTimeout(poll, 320); };
$('prev').onclick = function(){ cmd('prev'); setTimeout(poll, 420); };
$('next').onclick = function(){ cmd('next'); setTimeout(poll, 420); };
$('mode').onclick = function(){ cmd('mode'); setTimeout(poll, 420); };
$('like').onclick = function(){ cmd('like'); setTimeout(poll, 500); };
$('vol').oninput = function(){ $('volv').textContent = this.value; cmd('vol', this.value); };
$('seek').oninput = function(){ dragging = true; };
$('seek').onchange = function(){ dragging = false; cmd('seek', Math.round(this.value / 10)); setTimeout(poll, 500); };
setInterval(poll, 1500);
poll();
</script></body></html>`;

function remoteUrls(port) {
  const urls = [];
  for (const [name, list] of Object.entries(osMod.networkInterfaces())) {
    for (const item of list || []) {
      if (item.internal || !/^IPv4$/i.test(item.family)) continue;
      if (!item.address || item.address.startsWith('169.254.')) continue;
      urls.push({ name, address: item.address, url: `http://${item.address}:${port}/` });
    }
  }
  return urls;
}

function remoteDispatch(c, v) {
  if (!win || win.isDestroyed()) return false;
  win.webContents.send('remote:cmd', { c: String(c || ''), v: v === undefined ? '' : String(v) });
  return true;
}

function readJsonBody(req, done) {
  let raw = '';
  req.on('data', chunk => {
    raw += chunk;
    if (raw.length > 4096) { try { req.destroy(); } catch (e) { /* ignore */ } }
  });
  req.on('end', () => {
    try { done(JSON.parse(raw || '{}')); } catch (e) { done({}); }
  });
}

function startRemoteServer(pin) {
  return new Promise(resolve => {
    if (remoteServer) {
      remotePin = pin;
      resolve({ ok: true, port: remotePort, pin, urls: remoteUrls(remotePort) });
      return;
    }
    remotePin = String(pin || '');
    const handler = (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const send = (code, type, body) => {
        res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        res.end(body);
      };
      if (url.pathname === '/' || url.pathname === '/remote' || url.pathname === '/remote/') {
        send(200, 'text/html; charset=utf-8', REMOTE_PAGE);
        return;
      }
      if (url.pathname === '/api/state') {
        if (String(url.searchParams.get('pin') || '') !== remotePin) { send(200, 'application/json', JSON.stringify({ ok: false, error: 'pin' })); return; }
        send(200, 'application/json', JSON.stringify({ ok: true, ...remoteState }));
        return;
      }
      if (url.pathname === '/api/cmd') {
        const done = payload => {
          const p = String(payload.pin || url.searchParams.get('pin') || '');
          if (p !== remotePin) { send(200, 'application/json', JSON.stringify({ ok: false, error: 'pin' })); return; }
          const c = payload.c || url.searchParams.get('c') || '';
          const v = payload.v !== undefined ? payload.v : (url.searchParams.get('v') || '');
          send(200, 'application/json', JSON.stringify({ ok: remoteDispatch(c, v) }));
        };
        if (req.method === 'POST') readJsonBody(req, done);
        else done({});
        return;
      }
      send(404, 'text/plain; charset=utf-8', 'Not found');
    };
    const tryListen = (port, attempts) => {
      const srv = http.createServer(handler);
      srv.once('error', err => {
        try { srv.close(); } catch (e) { /* ignore */ }
        if (err.code === 'EADDRINUSE' && attempts > 0) { tryListen(port + 1, attempts - 1); return; }
        resolve({ ok: false, error: err.message || '端口被占用' });
      });
      srv.listen(port, '0.0.0.0', () => {
        remoteServer = srv;
        remotePort = srv.address().port;
        resolve({ ok: true, port: remotePort, pin: remotePin, urls: remoteUrls(remotePort) });
      });
    };
    tryListen(45123, 8);
  });
}

ipcMain.handle('remote:enable', (_e, payload = {}) => {
  if (!payload.on) {
    if (remoteServer) { try { remoteServer.close(); } catch (e) { /* ignore */ } remoteServer = null; remotePort = 0; }
    return { ok: true, off: true, urls: [] };
  }
  const pin = String(payload.pin || '').replace(/\D/g, '').slice(0, 8) || String(cryptoMod.randomInt(100000, 999999));
  return startRemoteServer(pin);
});

ipcMain.on('remote:push', (_e, s) => {
  if (s && typeof s === 'object') remoteState = s;
});

/* ---------- 二进制：封面下载 / WebDAV 音频上传下载 ---------- */
ipcMain.handle('net:fetch-bytes', async (_e, payload = {}) => {
  const url = typeof payload.url === 'string' ? payload.url : '';
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: '只支持 http(s) 链接' };
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': `LiuliMusic/${app.getVersion()} ( https://github.com/wj5666619/liuli-music )`,
        ...(payload.headers && typeof payload.headers === 'object' ? payload.headers : {})
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 12 * 1024 * 1024) return { ok: false, error: '文件超过 12MB' };
    return { ok: true, bytes: buf, mime: res.headers.get('content-type') || 'application/octet-stream' };
  } catch (e) {
    return { ok: false, error: e.message || '下载失败' };
  }
});

/* WebDAV 上传：桌面端流式发送，不再整文件读进内存，也不再卡 160MB；
   失败按 3 次退避重试，并把进度推给渲染进程（webdav:put-progress）。 */
ipcMain.handle('webdav:put-binary', async (event, payload = {}) => {
  const url = typeof payload.url === 'string' ? payload.url : '';
  const filePath = typeof payload.filePath === 'string' ? payload.filePath : '';
  const uploadId = String(payload.uploadId || '');
  if (!/^https?:\/\//i.test(url) || !filePath) return { ok: false, error: '参数不完整' };
  const sender = event?.sender;
  const pushProgress = (sent, total) => {
    if (!sender || sender.isDestroyed()) return;
    try { sender.send('webdav:put-progress', { uploadId, sent, total }); } catch {}
  };
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return { ok: false, error: '不是文件' };
    if (stat.size > 8 * 1024 * 1024 * 1024) return { ok: false, error: '单个文件超过 8GB，暂不上传' };
  } catch (e) {
    return { ok: false, error: e.message || '读不到文件' };
  }
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(stat.size),
    ...(payload.headers && typeof payload.headers === 'object' ? payload.headers : {})
  };
  let lastError = '';
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      let sent = 0;
      const stream = fs.createReadStream(filePath, { highWaterMark: 1 << 20 });
      stream.on('data', chunk => {
        sent += chunk.length;
        pushProgress(sent, stat.size);
      });
      const res = await fetch(url, {
        method: 'PUT',
        headers,
        body: require('stream').Readable.toWeb(stream),
        duplex: 'half',
        signal: AbortSignal.timeout(30 * 60 * 1000)
      });
      if (res.ok || res.status === 204) {
        pushProgress(stat.size, stat.size);
        return { ok: true, status: res.status, size: stat.size };
      }
      // 4xx 是地址/权限问题，重试没有意义
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      }
      lastError = `HTTP ${res.status}`;
      try { stream.destroy(); } catch {}
    } catch (e) {
      lastError = e?.message === 'fetch failed' ? '连不上 WebDAV，检查地址与网络' : (e?.message || '上传失败');
    }
    if (attempt < 3) await new Promise(r => setTimeout(r, 1200 * attempt));
  }
  return { ok: false, error: lastError || '上传失败' };
});

ipcMain.handle('webdav:get-binary', async (_e, payload = {}) => {
  const url = typeof payload.url === 'string' ? payload.url : '';
  const dir = path.resolve(String(payload.dir || ''));
  const name = String(payload.name || 'liuli-audio').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(0, 180) || 'liuli-audio';
  if (!/^https?:\/\//i.test(url) || !path.isAbsolute(dir)) return { ok: false, error: '参数不完整' };
  try {
    const res = await fetch(url, {
      headers: payload.headers && typeof payload.headers === 'object' ? payload.headers : {},
      redirect: 'follow',
      signal: AbortSignal.timeout(180000)
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) return { ok: false, error: '远端文件是空的' };
    if (buf.length > 256 * 1024 * 1024) return { ok: false, error: '文件超过 256MB' };
    await fs.promises.mkdir(dir, { recursive: true });
    const full = path.join(dir, name);
    await fs.promises.writeFile(full, buf);
    return { ok: true, path: full, size: buf.length };
  } catch (e) {
    return { ok: false, error: e.message || '下载失败' };
  }
});

