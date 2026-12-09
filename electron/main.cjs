/* 琉璃音乐 · Electron 桌面外壳（Windows / macOS / Linux）
 * 不依赖任何第三方包：内置一个只读的本地静态服务器，
 * 这样 ES 模块 / IndexedDB / MediaSession 都有稳定的 http 源。
 * 运行：npm install electron --save-dev && npm run desktop
 */
const { app, BrowserWindow, shell, Menu, ipcMain, globalShortcut } = require('electron');
const path = require('path');
const http = require('http');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const SMOKE = process.argv.includes('--smoke');
const PORT = Number(process.env.LIULI_PORT) || 5180;

/* 桌面端固定端口：IndexedDB 与 Service Worker 都按 origin 隔离，
   端口每次随机变会让曲库“每次启动都消失”。配合单实例锁避免端口冲突。 */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
}

if (SMOKE) app.disableHardwareAcceleration();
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
let baseURL = '';
let lyricsLocked = false;

function startServer() {
  return new Promise((resolve, reject) => {
    const handler = (req, res) => {
      let filePath;
      try {
        filePath = decodeURIComponent(req.url.split('?')[0]);
      } catch (e) {
        res.writeHead(400); res.end('Bad request'); return;
      }
      if (filePath === '/') filePath = '/index.html';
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

function toggleLyricsLock(v) {
  lyricsLocked = !!v;
  if (lyricsWin && !lyricsWin.isDestroyed()) {
    lyricsWin.setIgnoreMouseEvents(lyricsLocked, { forward: true });
    lyricsWin.webContents.send('lyrics:lock-state', lyricsLocked);
  }
}

function createLyricsWindow() {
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
    title: '桌面歌词 · 琉璃音乐',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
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

async function createWindow() {
  const port = await startServer();
  baseURL = `http://127.0.0.1:${port}`;
  win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 880,
    minHeight: 560,
    backgroundColor: '#0b0d12',
    show: false,
    autoHideMenuBar: true,
    title: '琉璃音乐 · Liquid Music',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  Menu.setApplicationMenu(null);
  win.once('ready-to-show', () => win.show());
  win.loadURL(`${baseURL}/index.html`);

  win.webContents.once('did-finish-load', async () => {
    if (!SMOKE) return;
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const out = process.env.LIULI_SMOKE_OUT || path.join(ROOT, '.tmp');
    try {
      fs.mkdirSync(out, { recursive: true });
      await wait(2200);
      fs.writeFileSync(path.join(out, 'electron-main.png'), (await win.webContents.capturePage()).toPNG());
      createLyricsWindow();
      await wait(1600);
      if (lyricsWin && !lyricsWin.isDestroyed()) {
        fs.writeFileSync(path.join(out, 'electron-lyrics.png'), (await lyricsWin.webContents.capturePage()).toPNG());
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

app.whenReady().then(createWindow);

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('quit', () => { if (server) server.close(); });
