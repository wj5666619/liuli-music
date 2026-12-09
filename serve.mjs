#!/usr/bin/env node
/**
 * 琉璃音乐 · 零依赖静态服务
 * ------------------------------------------------------------
 * 为什么不用 python -m http.server：
 *   1) 很多 Windows 机器没装 Python，装 Node 反而更常见
 *   2) python 的 http.server 不支持 Range，音频拖动进度条会失效
 *
 * 用法：node serve.mjs [--no-open] [--port 5173] [--host 0.0.0.0]
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const open = !args.includes('--no-open');
const portArg = args.indexOf('--port');
const PORT = Number(portArg > -1 ? args[portArg + 1] : process.env.PORT || 5173);
const hostArg = args.indexOf('--host');
const HOST = hostArg > -1 ? args[hostArg + 1] : '127.0.0.1';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2'
};

function resolveFile(urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0].split('#')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const abs = path.join(ROOT, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!abs.startsWith(ROOT)) return null;
  return abs;
}

function sendError(res, code, text) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }

  const file = resolveFile(req.url || '/');
  if (!file) return sendError(res, 403, 'Forbidden');

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return sendError(res, 404, 'Not found: ' + (req.url || '/'));

    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const baseHeaders = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
      'Last-Modified': st.mtime.toUTCString()
    };

    // 支持 Range，音频才能拖进度条
    const range = req.headers.range;
    if (range && /^bytes=/.test(range)) {
      const [s, e] = range.replace('bytes=', '').split('-');
      let start = s ? Number(s) : 0;
      let end = e ? Number(e) : st.size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
      start = Math.max(0, Math.min(start, st.size - 1));
      end = Math.min(end, st.size - 1);
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${st.size}`,
        'Content-Length': end - start + 1
      });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file, { start, end }).pipe(res);
    }

    res.writeHead(200, { ...baseHeaders, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
});

function openBrowser(url) {
  if (!open) return;
  const cmd = process.platform === 'win32' ? `start "" "${url}"`
    : process.platform === 'darwin' ? `open "${url}"`
    : `xdg-open "${url}"`;
  exec(cmd, err => {
    if (err) console.log(`Open ${url} manually in your browser.`);
  });
}

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.log(`Port ${PORT} is already in use.`);
    console.log(`Opening http://127.0.0.1:${PORT}/index.html`);
    openBrowser(`http://127.0.0.1:${PORT}/index.html`);
    process.exit(0);
  }
  console.error(err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const url = `http://127.0.0.1:${PORT}/index.html`;
  console.log('');
  console.log('  Liquid Music is running');
  console.log(`  ${url}`);
  console.log('');
  console.log('  Keep this window open. Press Ctrl+C to stop.');
  console.log('');
  openBrowser(url);
});
