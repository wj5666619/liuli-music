/* 琉璃音乐 · 本地 AI 控制接口
 * 只监听 127.0.0.1，所有 /v1 接口都要 token。
 * 主进程只负责 HTTP/SSE 与转发，真正的播放控制由页面里的播放器执行。
 */
'use strict';

const http = require('http');
const crypto = require('crypto');

function json(res, status, data, extra = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extra
  });
  res.end(body);
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Liuli-Token');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体超过 1MB'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try { resolve(JSON.parse(text)); }
      catch (e) { reject(new Error('请求体不是有效 JSON')); }
    });
    req.on('error', reject);
  });
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function createAiApi({ token, port = 4789, host = '127.0.0.1', invoke, version = '' }) {
  let server = null;
  let actualPort = 0;
  let currentToken = String(token || '');
  let lastState = {};
  const clients = new Set();
  const startedAt = Date.now();

  function auth(req, url) {
    const header = String(req.headers.authorization || '');
    const bearer = header.match(/^Bearer\s+(.+)$/i)?.[1] || '';
    const xToken = String(req.headers['x-liuli-token'] || '');
    const qToken = url.searchParams.get('token') || '';
    return safeEqual(bearer || xToken || qToken, currentToken);
  }

  function sendEvent(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (e) { /* 客户端已断开 */ }
  }

  function broadcast(event, data) {
    for (const res of clients) sendEvent(res, event, data);
  }

  function setState(state) {
    lastState = state && typeof state === 'object' ? state : {};
    broadcast('state', lastState);
  }

  function stateEnvelope() {
    return {
      ...lastState,
      api: {
        clients: clients.size,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        version
      }
    };
  }

  function info() {
    return {
      enabled: !!server,
      host,
      port: actualPort,
      baseUrl: actualPort ? `http://${host}:${actualPort}` : '',
      token: currentToken,
      clients: clients.size,
      endpoints: [
        'GET /v1/health',
        'GET /v1/state',
        'GET /v1/events',
        'POST /v1/play',
        'POST /v1/pause',
        'POST /v1/resume',
        'POST /v1/toggle',
        'POST /v1/next',
        'POST /v1/prev',
        'POST /v1/seek',
        'POST /v1/volume',
        'POST /v1/search',
        'GET|POST /v1/queue',
        'GET /v1/lyrics',
        'POST /v1/command'
      ]
    };
  }

  async function handle(req, res) {
    cors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    let url;
    try { url = new URL(req.url, `http://${host}:${actualPort || port}`); }
    catch (e) { return json(res, 400, { ok: false, error: '无效的 URL' }); }
    const route = url.pathname.replace(/\/+$/, '') || '/';

    if (route === '/v1/health') {
      return json(res, 200, { ok: true, app: 'liuli-music', version, authRequired: true });
    }
    if (!auth(req, url)) {
      return json(res, 401, { ok: false, error: '缺少或错误的 token' }, {
        'WWW-Authenticate': 'Bearer realm="liuli-music"'
      });
    }

    if (route === '/' || route === '/v1') {
      return json(res, 200, { ok: true, ...info() });
    }
    if (route === '/v1/state' && req.method === 'GET') {
      return json(res, 200, { ok: true, state: stateEnvelope() });
    }
    if (route === '/v1/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write('retry: 3000\n\n');
      clients.add(res);
      sendEvent(res, 'hello', { ok: true, version, clients: clients.size });
      sendEvent(res, 'state', stateEnvelope());
      const hb = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (e) { /* ignore */ }
      }, 15000);
      const done = () => { clearInterval(hb); clients.delete(res); };
      req.on('close', done);
      res.on('error', done);
      return;
    }

    if (route === '/v1/queue' && req.method === 'GET') {
      const st = await invoke('state', {});
      return json(res, 200, { ok: true, queue: st.queue || [] });
    }
    if (route === '/v1/lyrics' && req.method === 'GET') {
      const st = await invoke('state', {});
      return json(res, 200, { ok: true, lyrics: st.lyrics || [] });
    }

    if (!['POST', 'GET'].includes(req.method)) {
      return json(res, 405, { ok: false, error: '只支持 GET / POST' });
    }

    let body = {};
    if (req.method === 'POST') {
      try { body = await readBody(req); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
    }

    let action = '';
    let payload = body && typeof body === 'object' ? body : {};
    if (route === '/v1/command') {
      action = String(payload.action || '');
      payload = payload.payload && typeof payload.payload === 'object' ? payload.payload : payload;
    } else {
      action = route.replace(/^\/v1\//, '');
      if (action === 'queue') action = 'enqueue';
    }
    const allowed = new Set(['play', 'pause', 'resume', 'toggle', 'next', 'prev', 'seek', 'volume', 'search', 'enqueue']);
    if (!allowed.has(action)) {
      return json(res, 404, { ok: false, error: `未知接口：${route}` });
    }
    try {
      const result = await invoke(action, payload);
      if (result && result.state) lastState = result.state;
      if (result && result.state) broadcast('state', stateEnvelope());
      return json(res, 200, { ok: true, ...(result || {}) });
    } catch (e) {
      return json(res, 400, { ok: false, error: e.message || '控制失败' });
    }
  }

  function start() {
    if (server) return Promise.resolve(info());
    return new Promise((resolve, reject) => {
      const bind = (p, isRetry) => {
        server = http.createServer((req, res) => {
          handle(req, res).catch(e => {
            try { json(res, 500, { ok: false, error: e.message || '服务内部错误' }); } catch (_) { /* ignore */ }
          });
        });
        server.once('error', err => {
          server = null;
          if (err.code === 'EADDRINUSE' && !isRetry) { bind(0, true); return; }
          reject(err);
        });
        server.listen(p, host, () => {
          actualPort = server.address().port;
          resolve(info());
        });
      };
      bind(port, false);
    });
  }

  function stop() {
    for (const res of clients) { try { res.end(); } catch (e) { /* ignore */ } }
    clients.clear();
    if (server) { server.close(); server = null; actualPort = 0; }
  }

  function setToken(next) {
    currentToken = String(next || '');
    broadcast('token', { changed: true });
  }

  return { start, stop, info, setState, setToken, broadcast };
}

module.exports = { createAiApi };
