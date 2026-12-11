/* 琉璃音乐 · Discord Rich Presence（无第三方依赖）
 *
 * 直接连 Discord 本机 IPC，不引入 discord-rpc。
 * 只在本机 127.0.0.1 / named pipe 上通信；没有 clientId 或未开启时完全不启动。
 */
const net = require('net');
const path = require('path');
const os = require('os');

function frame(op, payload) {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const out = Buffer.allocUnsafe(8 + json.length);
  out.writeUInt32LE(json.length, 0);
  out.writeUInt32LE(op, 4);
  json.copy(out, 8);
  return out;
}

class DiscordPresence {
  constructor() {
    this.clientId = '';
    this.enabled = false;
    this.socket = null;
    this.connected = false;
    this.ready = false;
    this.destroyed = false;
    this.lastActivity = null;
    this.error = '';
    this.retryTimer = null;
    this.retryDelay = 1000;
    this.buffer = Buffer.alloc(0);
  }

  configure({ clientId = '', enabled = false } = {}) {
    const nextId = String(clientId || '').trim();
    const nextEnabled = !!enabled && /^\d{10,24}$/.test(nextId);
    const changed = nextId !== this.clientId || nextEnabled !== this.enabled;
    this.clientId = nextId;
    this.enabled = nextEnabled;
    this.error = nextEnabled ? this.error : '';
    if (!this.enabled) {
      this.clear();
      this.close();
      return this.status();
    }
    if (changed || !this.socket) {
      this.close();
      this.retryDelay = 1000;
      this.connect();
    }
    return this.status();
  }

  status() {
    return {
      supported: true,
      configured: !!this.clientId,
      enabled: this.enabled,
      connected: !!(this.connected && this.ready),
      error: this.error || ''
    };
  }

  setActivity(activity) {
    this.lastActivity = activity && typeof activity === 'object' ? activity : null;
    if (!this.enabled) return;
    if (!this.socket) this.connect();
    if (this.ready) this.sendActivity();
  }

  clear() {
    this.lastActivity = null;
    if (this.ready) this.sendActivity();
  }

  sendActivity() {
    if (!this.ready || !this.socket) return;
    try {
      this.socket.write(frame(1, {
        cmd: 'SET_ACTIVITY',
        args: {
          pid: process.pid,
          activity: this.lastActivity || null
        },
        nonce: `${Date.now()}-${Math.random().toString(16).slice(2)}`
      }));
    } catch (e) {
      this.error = e.message || '写入 Discord 失败';
      this.close();
    }
  }

  connect() {
    if (this.destroyed || !this.enabled || this.socket) return;
    clearTimeout(this.retryTimer);
    const pipes = this.pipeCandidates();
    const tryPipe = index => {
      if (this.destroyed || !this.enabled) return;
      if (index >= pipes.length) {
        this.scheduleRetry();
        return;
      }
      const pipe = pipes[index];
      const socket = net.connect(pipe);
      let settled = false;
      const onFail = () => {
        if (settled) return;
        settled = true;
        try { socket.destroy(); } catch (e) { /* ignore */ }
        tryPipe(index + 1);
      };
      socket.once('error', onFail);
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        socket.removeListener('error', onFail);
        this.socket = socket;
        this.buffer = Buffer.alloc(0);
        this.connected = true;
        this.error = '';
        this.retryDelay = 1000;
        socket.on('data', chunk => this.onData(chunk));
        socket.on('error', err => { this.error = err.message || 'Discord connection error'; });
        socket.on('close', () => this.onClose(socket));
        try {
          socket.write(frame(0, { v: 1, client_id: this.clientId }));
        } catch (e) {
          this.error = e.message || '握手失败';
          this.close();
        }
      });
    };
    tryPipe(0);
  }

  pipeCandidates() {
    if (process.platform === 'win32') {
      return Array.from({ length: 10 }, (_, i) => `\\\\?\\pipe\\discord-ipc-${i}`);
    }
    const base = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || os.tmpdir();
    const dirs = new Set([
      base,
      path.join(base, 'app', 'com.discordapp.Discord'),
      '/tmp',
      path.join(os.homedir(), '.config', 'discord')
    ]);
    const out = [];
    for (const dir of dirs) {
      for (let i = 0; i < 10; i++) out.push(path.join(dir, `discord-ipc-${i}`));
    }
    return out;
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 8) {
      const len = this.buffer.readUInt32LE(0);
      if (len <= 0 || len > 4 * 1024 * 1024) {
        this.error = 'Discord 返回了异常数据';
        this.close();
        return;
      }
      if (this.buffer.length < 8 + len) return;
      const op = this.buffer.readUInt32LE(4);
      const body = this.buffer.subarray(8, 8 + len).toString('utf8');
      this.buffer = this.buffer.subarray(8 + len);
      try {
        const msg = JSON.parse(body);
        this.onMessage(op, msg);
      } catch (e) {
        this.error = 'Discord 返回内容不是 JSON';
      }
    }
  }

  onMessage(op, msg) {
    const evt = msg && msg.evt;
    if (evt === 'READY') {
      this.ready = true;
      this.connected = true;
      this.error = '';
      this.sendActivity();
      return;
    }
    if (evt === 'ERROR') {
      this.error = (msg.data && (msg.data.message || msg.data.code)) || 'Discord 拒绝了状态更新';
    }
  }

  onClose(socket) {
    if (socket !== this.socket) return;
    this.socket = null;
    this.connected = false;
    this.ready = false;
    if (!this.destroyed && this.enabled) this.scheduleRetry();
  }

  scheduleRetry() {
    clearTimeout(this.retryTimer);
    if (this.destroyed || !this.enabled || this.retryTimer) return;
    const wait = this.retryDelay;
    this.retryDelay = Math.min(30000, Math.round(this.retryDelay * 1.7));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, wait);
  }

  close() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    this.ready = false;
    this.buffer = Buffer.alloc(0);
    if (socket) {
      try { socket.destroy(); } catch (e) { /* ignore */ }
    }
  }

  destroy() {
    this.destroyed = true;
    this.enabled = false;
    this.clear();
    this.close();
  }
}

module.exports = { DiscordPresence, frame };
