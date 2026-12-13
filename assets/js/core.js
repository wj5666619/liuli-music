/* ============================================================
 * 琉璃音乐 · core.js
 * 纯逻辑层：标签解析（ID3v2 / FLAC）、LRC、取色、本地数据库
 * 不触碰 DOM，方便后续被 Electron / 插件层复用
 * ============================================================ */

export const AUDIO_EXT = ['mp3', 'flac', 'm4a', 'm4b', 'aac', 'ogg', 'oga', 'opus', 'wav', 'webm'];
export const LRC_EXT = ['lrc', 'krc', 'qrc'];

const TD = TextDecoder;

/** 本地歌词常见编码：UTF-8 / UTF-16（含无 BOM）/ GB18030。避免中文 LRC 直接乱码。 */
export function decodeTextBytes(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!b.length) return '';
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    return new TD('utf-8').decode(b.subarray(3)).replace(/^\uFEFF/, '');
  }
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
    return new TD('utf-16le').decode(b.subarray(2)).replace(/^\uFEFF/, '');
  }
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    return new TD('utf-16be').decode(b.subarray(2)).replace(/^\uFEFF/, '');
  }
  const probe = Math.min(b.length, 512);
  let zeroAtOdd = 0, zeroAtEven = 0;
  for (let i = 0; i < probe; i++) {
    if (b[i] === 0) {
      if (i % 2) zeroAtOdd++;
      else zeroAtEven++;
    }
  }
  if (zeroAtOdd > probe / 8 && zeroAtOdd > zeroAtEven * 2) {
    return new TD('utf-16le').decode(b).replace(/^\uFEFF/, '');
  }
  if (zeroAtEven > probe / 8 && zeroAtEven > zeroAtOdd * 2) {
    return new TD('utf-16be').decode(b).replace(/^\uFEFF/, '');
  }
  try {
    return new TD('utf-8', { fatal: true }).decode(b).replace(/^\uFEFF/, '');
  } catch (e) {
    try { return new TD('gb18030').decode(b).replace(/^\uFEFF/, ''); }
    catch (e2) { return new TD('utf-8').decode(b).replace(/^\uFEFF/, ''); }
  }
}

/* ---------------- 基础工具 ---------------- */
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function esc(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

export function baseName(path) {
  const p = String(path || '');
  const name = p.split(/[\\/]/).pop() || p;
  return name.replace(/\.[^.]+$/, '');
}

export function guessFromName(name) {
  const s = baseName(name).replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  const m = s.match(/^(.{1,60}?)\s*[-–—]\s*(.{1,60})$/);
  if (m) return { artist: m[1].trim(), title: m[2].trim() };
  return { title: s, artist: '' };
}

/* ---------------- 标签解析 ---------------- */
function synchsafe(b, o) {
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}
function u32(b, o) {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function decodeBytes(bytes, enc) {
  if (!bytes || !bytes.length) return '';
  let b = bytes;
  try {
    if (enc === 1) {
      if (b[0] === 0xff && b[1] === 0xfe) return new TD('utf-16le').decode(b.subarray(2));
      if (b[0] === 0xfe && b[1] === 0xff) return new TD('utf-16be').decode(b.subarray(2));
      return new TD('utf-16le').decode(b);
    }
    if (enc === 2) return new TD('utf-16be').decode(b);
    if (enc === 3) return new TD('utf-8').decode(b);
    return new TD('windows-1252').decode(b);
  } catch (e) {
    return '';
  }
}

function cleanText(s) {
  return String(s || '').replace(/\u0000/g, '').replace(/\s+/g, ' ').trim();
}

function skipDesc(data, p, enc) {
  if (enc === 1 || enc === 2) {
    while (p + 1 < data.length) {
      if (data[p] === 0 && data[p + 1] === 0) return p + 2;
      p += 2;
    }
    return data.length;
  }
  while (p < data.length && data[p] !== 0) p++;
  return p + 1;
}

function parseGainDb(v) {
  const m = String(v || '').match(/(-?\d+(?:\.\d+)?)\s*dB/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? Math.max(-30, Math.min(30, n)) : null;
}

function handleFrame(id, data, out) {
  if (!data || data.length < 2) return;
  if (id === 'TXXX') {
    const enc = data[0];
    let p = 1;
    const descEnd = skipDesc(data, p, enc);
    const desc = cleanText(decodeBytes(data.subarray(p, Math.max(p, descEnd - 1)), enc)).toUpperCase();
    p = descEnd;
    const value = cleanText(decodeBytes(data.subarray(p), enc));
    if (desc.includes('REPLAYGAIN_TRACK_GAIN')) out.rgTrack = parseGainDb(value);
    else if (desc.includes('REPLAYGAIN_ALBUM_GAIN')) out.rgAlbum = parseGainDb(value);
    else if (desc.includes('REPLAYGAIN_TRACK_PEAK')) out.rgPeak = Number(value) || null;
    return;
  }
  if (id === 'APIC' || id === 'PIC') {
    if (id === 'APIC') {
      const enc = data[0];
      let p = 1, mime = '';
      while (p < data.length && data[p] !== 0) { mime += String.fromCharCode(data[p]); p++; }
      p += 1; // null
      p += 1; // picture type
      p = skipDesc(data, p, enc);
      if (p < data.length) {
        const type = /^image\//.test(mime) ? mime : 'image/jpeg';
        out.cover = new Blob([data.subarray(p)], { type });
      }
    } else {
      const enc = data[0];
      let fmt = '';
      for (let i = 1; i < 4; i++) fmt += String.fromCharCode(data[i] || 0);
      let p = 4; p += 1;
      p = skipDesc(data, p, enc);
      if (p < data.length) {
        const type = fmt.toUpperCase() === 'PNG' ? 'image/png' : 'image/jpeg';
        out.cover = new Blob([data.subarray(p)], { type });
      }
    }
    return;
  }
  if (id[0] !== 'T') return;
  const enc = data[0];
  const text = cleanText(decodeBytes(data.subarray(1), enc));
  if (!text) return;
  switch (id) {
    case 'TIT2': case 'TT2': out.title = text; break;
    case 'TPE1': case 'TP1': out.artist = text; break;
    case 'TPE2': if (!out.albumArtist) out.albumArtist = text; break;
    case 'TALB': case 'TAL': out.album = text; break;
    case 'TYER': case 'TYE': case 'TDRC': out.year = String(text).slice(0, 4); break;
    case 'TCOM': out.composer = text; break;
    case 'TRCK': out.track = text; break;
  }
}

function parseID3(u8) {
  const out = { title: '', artist: '', album: '', year: '', cover: null };
  const ver = u8[3], flags = u8[5];
  const total = synchsafe(u8, 6);
  let p = 10;
  if (ver === 3 || ver === 4) {
    if (flags & 0x40) p += (ver === 4 ? synchsafe(u8, p) : u32(u8, p) + 4);
  }
  const end = Math.min(u8.length, 10 + total);
  while (p + 6 < end) {
    const id = ver === 2
      ? String.fromCharCode(u8[p], u8[p + 1], u8[p + 2])
      : String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]);
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
    let size, hdr;
    if (ver === 2) {
      size = (u8[p + 3] << 16) | (u8[p + 4] << 8) | u8[p + 5];
      hdr = 6;
    } else {
      size = ver === 4 ? synchsafe(u8, p + 4) : u32(u8, p + 4);
      hdr = 10;
    }
    if (size <= 0 || p + hdr + size > end) break;
    handleFrame(id, u8.subarray(p + hdr, p + hdr + size), out);
    p += hdr + size;
  }
  return out;
}

function parseVorbis(block, out) {
  let p = 0;
  const vlen = u32(block, 0); p += 4 + vlen;
  const count = u32(block, p); p += 4;
  for (let i = 0; i < count && p + 4 <= block.length; i++) {
    const len = u32(block, p); p += 4;
    if (len <= 0 || p + len > block.length) break;
    const kv = new TD('utf-8').decode(block.subarray(p, p + len));
    p += len;
    const eq = kv.indexOf('=');
    if (eq < 0) continue;
    const k = kv.slice(0, eq).toUpperCase();
    const v = cleanText(kv.slice(eq + 1));
    if (!v) continue;
    if (k === 'TITLE') out.title = v;
    else if (k === 'ARTIST') out.artist = v;
    else if (k === 'ALBUM') out.album = v;
    else if (k === 'DATE') out.year = v.slice(0, 4);
    else if (k === 'TRACKNUMBER') out.track = v;
    else if (k === 'REPLAYGAIN_TRACK_GAIN') out.rgTrack = parseGainDb(v);
    else if (k === 'REPLAYGAIN_ALBUM_GAIN') out.rgAlbum = parseGainDb(v);
    else if (k === 'REPLAYGAIN_TRACK_PEAK') out.rgPeak = Number(v) || null;
  }
}

function parseFlacPic(block, out) {
  try {
    let p = 4; // picture type
    const mimeLen = u32(block, p); p += 4;
    const mime = new TD('utf-8').decode(block.subarray(p, p + mimeLen)); p += mimeLen;
    const descLen = u32(block, p); p += 4 + descLen;
    p += 16; // w/h/depth/colors
    const dataLen = u32(block, p); p += 4;
    if (dataLen > 0 && p + dataLen <= block.length) {
      out.cover = new Blob([block.subarray(p, p + dataLen)], { type: /^image\//.test(mime) ? mime : 'image/jpeg' });
    }
  } catch (e) { /* ignore */ }
}

function parseFlac(u8) {
  const out = { title: '', artist: '', album: '', year: '', cover: null, duration: 0 };
  let p = 4;
  while (p + 4 <= u8.length) {
    const head = u8[p];
    const last = head & 0x80;
    const type = head & 0x7f;
    const len = (u8[p + 1] << 16) | (u8[p + 2] << 8) | u8[p + 3];
    const start = p + 4;
    if (start + len > u8.length) break;
    if (type === 0 && len >= 18) {
      const block = u8.subarray(start, start + len);
      const rate = (block[10] << 12) | (block[11] << 4) | (block[12] >> 4);
      const samples = ((block[13] & 0x0f) * 4294967296) + (block[14] << 24) + (block[15] << 16) + (block[16] << 8) + block[17];
      if (rate > 0 && samples > 0) out.duration = samples / rate;
    } else if (type === 4) {
      parseVorbis(u8.subarray(start, start + len), out);
    } else if (type === 6) {
      parseFlacPic(u8.subarray(start, start + len), out);
    }
    p = start + len;
    if (last) break;
  }
  return out;
}

/* ---------------- MP4 / M4A / M4B 标签 ----------------
 * MP4 的 moov 可能在文件尾部，不能只读前 4MB。这里按顶层 atom 跳读，
 * 找到 moov 再解析 udta/meta/ilst；覆盖标题、艺人、专辑、年份、音轨号和封面。
 */
function mp4u16(u8, p) { return (u8[p] << 8) | u8[p + 1]; }
function mp4u32(u8, p) { return ((u8[p] << 24) | (u8[p + 1] << 16) | (u8[p + 2] << 8) | u8[p + 3]) >>> 0; }
function mp4type(u8, p) { return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]); }

function mp4Children(u8, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = mp4u32(u8, p);
    const type = mp4type(u8, p + 4);
    let head = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      const hi = mp4u32(u8, p + 8);
      const lo = mp4u32(u8, p + 12);
      size = hi * 4294967296 + lo;
      head = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < head || p + size > end) break;
    out.push({ type, start: p, dataStart: p + head, end: p + size });
    p += size;
  }
  return out;
}

function mp4Find(u8, start, end, target, depth = 0) {
  if (depth > 7) return null;
  for (const box of mp4Children(u8, start, end)) {
    if (box.type === target) return box;
    // meta 在完整 box 头之后还有 4 字节 version/flags，不能直接当普通容器读。
    const childStart = box.dataStart + (box.type === 'meta' ? 4 : 0);
    if (['moov', 'udta', 'meta', 'trak', 'mdia'].includes(box.type)) {
      const hit = mp4Find(u8, childStart, box.end, target, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function mp4Text(payload, flag) {
  if (!payload.length) return '';
  try {
    const encoding = (flag & 0xffffff) === 2 ? 'utf-16be' : 'utf-8';
    const raw = new TextDecoder(encoding).decode(payload);
    return raw.replace(/\u0000+$/g, '').replace(/^\uFEFF/, '').trim();
  } catch (e) { return ''; }
}

function parseMp4Moov(u8) {
  const out = {};
  const ilst = mp4Find(u8, 0, u8.length, 'ilst');
  if (!ilst) return out;
  for (const item of mp4Children(u8, ilst.dataStart, ilst.end)) {
    const data = mp4Children(u8, item.dataStart, item.end).find(d => d.type === 'data');
    if (!data) continue;
    const flag = mp4u32(u8, data.dataStart);
    const payload = u8.subarray(data.dataStart + 8, data.end);
    switch (item.type) {
      case '\u00a9nam': out.title = mp4Text(payload, flag); break;
      case '\u00a9ART': out.artist = mp4Text(payload, flag); break;
      case 'aART': out.albumArtist = mp4Text(payload, flag); break;
      case '\u00a9alb': out.album = mp4Text(payload, flag); break;
      case '\u00a9day': {
        const year = mp4Text(payload, flag).match(/\d{4}/);
        if (year) out.year = Number(year[0]);
        break;
      }
      case '\u00a9gen': out.genre = mp4Text(payload, flag); break;
      case '\u00a9wrt': out.composer = mp4Text(payload, flag); break;
      case 'trkn':
        if (payload.length >= 4) out.track = mp4u16(payload, 2);
        break;
      case 'disk':
        if (payload.length >= 4) out.disc = mp4u16(payload, 2);
        break;
      case 'covr': {
        if (!payload.length) break;
        const kind = flag & 0xffffff;
        const mime = kind === 14 ? 'image/png' : kind === 13 ? 'image/jpeg'
          : payload[0] === 0x89 && payload[1] === 0x50 ? 'image/png' : 'image/jpeg';
        out.cover = new Blob([payload], { type: mime });
        break;
      }
      default: break;
    }
  }
  return out;
}

async function readMp4Tags(file) {
  try {
    const size = file.size;
    let p = 0;
    while (p + 8 <= size) {
      const head = new Uint8Array(await file.slice(p, Math.min(size, p + 16)).arrayBuffer());
      if (head.length < 8) break;
      let boxSize = mp4u32(head, 0);
      const type = mp4type(head, 4);
      let header = 8;
      if (boxSize === 1) {
        if (head.length < 16) break;
        boxSize = mp4u32(head, 8) * 4294967296 + mp4u32(head, 12);
        header = 16;
      } else if (boxSize === 0) {
        boxSize = size - p;
      }
      if (boxSize < header) break;
      if (type === 'moov') {
        // 正常 m4b 的 moov 只有几 MB；封顶 32MB 防止异常文件把内存吃满。
        const buf = new Uint8Array(await file.slice(p, Math.min(size, p + Math.min(boxSize, 32 * 1024 * 1024))).arrayBuffer());
        return parseMp4Moov(buf);
      }
      p += boxSize;
    }
  } catch (e) { /* 标签损坏不该影响播放 */ }
  return {};
}

/** 读取音频文件内嵌标签；容错返回空对象 */
export async function readTags(file) {
  try {
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const isID3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
    const isFlac = head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43;
    const isMp4 = head.length >= 8 && ['ftyp', 'moov', 'free', 'mdat'].includes(String.fromCharCode(head[4], head[5], head[6], head[7]));
    if (isMp4) return readMp4Tags(file);
    if (!isID3 && !isFlac) return {};
    const buf = new Uint8Array(await file.slice(0, Math.min(file.size, 4 * 1024 * 1024)).arrayBuffer());
    return isID3 ? parseID3(buf) : parseFlac(buf);
  } catch (e) {
    return {};
  }
}

/* ---------------- LRC ---------------- */
function lrcTime(m, offset = 0) {
  const frac = m[4] ? Number(m[4]) / Math.pow(10, m[4].length) : 0;
  const hours = m[1] ? Number(m[1]) : 0;
  return Math.max(0, hours * 3600 + Number(m[2]) * 60 + Number(m[3]) + frac - offset);
}

/** 伴唱 / 和声标记：支持行首标签、行内 // 分隔；只剥明确标记，普通括号不动。 */
function splitHarmony(text) {
  const raw = String(text || '').trim();
  const marker = /^(?:【(?:和声|伴唱|合唱|合)】|\[(?:和声|伴唱|合唱|合)\]|（(?:和声|伴唱|合唱|合)）|\((?:和声|伴唱|合唱|合)\)|(?:和声|伴唱|合唱)\s*[:：])\s*/.exec(raw);
  if (marker) return { main: '', harmony: raw.slice(marker[0].length).trim() };
  const sep = /\s+\/\/\s+/.exec(raw);
  if (sep && sep.index > 0 && raw.slice(sep.index + sep[0].length).trim()) {
    return { main: raw.slice(0, sep.index).trim(), harmony: raw.slice(sep.index + sep[0].length).trim() };
  }
  return { main: raw, harmony: '' };
}

/** 解析增强 LRC：同一行里的 <mm:ss.xx> 是逐字时间轴；普通 LRC 仍然按行滚动。 */
export function parseLRC(text) {
  const out = [];
  if (!text) return out;
  let offset = 0;
  const off = /\[offset\s*:\s*([+-]?\d+)\]/i.exec(text);
  if (off) offset = Number(off[1]) / 1000;
  const lineRe = /\[(?:(\d{1,3}):)?(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const wordRe = /<(?:(\d{1,3}):)?(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;
  for (const raw of text.split(/\r?\n/)) {
    const tags = [...raw.matchAll(lineRe)];
    if (!tags.length) continue;
    const content = raw.replace(lineRe, '').trim();
    if (!content) continue;
    const split = splitHarmony(content);
    const mainText = split.main;
    const harmonyText = split.harmony;
    const words = [];
    const marks = [...mainText.matchAll(wordRe)];
    if (marks.length) {
      const prefix = mainText.slice(0, marks[0].index).trim();
      if (prefix) words.push({ t: lrcTime(tags[0], offset), text: prefix });
      marks.forEach((m, i) => {
        const start = m.index + m[0].length;
        const end = i + 1 < marks.length ? marks[i + 1].index : mainText.length;
        const word = mainText.slice(start, end);
        if (word) words.push({ t: lrcTime(m, offset), text: word });
      });
    }
    for (const m of tags) {
      const item = {
        t: lrcTime(m, offset),
        text: mainText.replace(wordRe, '').replace(/\s+/g, ' ').trim()
      };
      if (harmonyText) item.harmony = harmonyText;
      if (words.length) item.words = words.map(w => ({ ...w }));
      out.push(item);
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}


export { decodeQrc } from './qrc.js';

/* KRC 是酷狗加密歌词：krc1 头 + XOR + zlib，解出后把 <offset,dur,0> 逐字标记转成增强 LRC。 */
const KRC_XOR_KEY = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47];

function krcClock(sec) {
  const total = Math.max(0, Math.round(Number(sec) * 100));
  const cs = total % 100;
  const s = Math.floor(total / 100) % 60;
  const m = Math.floor(total / 6000);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function krcXmlText(raw) {
  let text = String(raw || '').replace(/^\uFEFF/, '');
  const cdata = [...text.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)].map(m => m[1]).join('\n');
  if (cdata.trim()) text = cdata;
  return text
    .replace(/<language>[\s\S]*?<\/language>/gi, '')
    .replace(/<offset>[\s\S]*?<\/offset>/gi, '')
    .replace(/<\/?krc[^>]*>/gi, '')
    .replace(/<\/?lyric[^>]*>/gi, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

function krcToLrc(raw) {
  const text = krcXmlText(raw);
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const head = /^\[(\d{1,3}):(\d{1,2})(?:[.,](\d{1,3}))?\]/.exec(line);
    if (!head) continue;
    const start = Number(head[1]) * 60 + Number(head[2]) + Number((head[3] || '0').padEnd(3, '0').slice(0, 3)) / 1000;
    const body = line.slice(head[0].length);
    const marks = [...body.matchAll(/<(\d+),(\d+),(\d+)>/g)];
    let rendered = `[${krcClock(start)}]`;
    if (marks.length) {
      let last = 0;
      for (const m of marks) {
        rendered += body.slice(last, m.index);
        rendered += `<${krcClock(start + Number(m[1]) / 1000)}>`;
        last = m.index + m[0].length;
      }
      rendered += body.slice(last);
    } else {
      rendered += body;
    }
    if (rendered.replace(/^\[[^\]]*\]/, '').trim()) out.push(rendered);
  }
  return out.join('\n');
}

async function krcInflate(u8) {
  if (typeof DecompressionStream !== 'function') throw new Error('当前环境不支持 KRC 解压');
  const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function decodeKrc(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!bytes.length) throw new Error('KRC 文件是空的');
  const head = String.fromCharCode(...bytes.slice(0, 4));
  const payloads = head === 'krc1' ? [bytes.slice(4)] : [bytes.slice(4), bytes];
  let lastError = null;
  for (const payload of payloads) {
    if (!payload.length) continue;
    const plain = new Uint8Array(payload.length);
    for (let i = 0; i < payload.length; i++) plain[i] = payload[i] ^ KRC_XOR_KEY[i % KRC_XOR_KEY.length];
    try {
      const xml = new TextDecoder('utf-8').decode(await krcInflate(plain));
      const lrc = krcToLrc(xml);
      if (lrc.trim()) return lrc;
      lastError = new Error('KRC 解出来没有时间轴歌词');
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`KRC 解码失败：${lastError?.message || '文件格式不匹配'}`);
}

/* ---------------- 取色 ---------------- */
function rgb2hsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0, s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0));
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}

/** 从封面提取主色，返回 {accent:[h,s,l], accent2:[h,s,l]} */
export async function extractPalette(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const size = 40;
    const canvas = document.createElement('canvas');
    canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);
    if (bmp.close) bmp.close();

    const buckets = new Map();
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 200) continue;
      const [h, s, l] = rgb2hsl(data[i], data[i + 1], data[i + 2]);
      if (l < 0.1 || l > 0.95 || s < 0.12) continue;
      const key = Math.round(h / 18) * 18 % 360;
      const w = s * (1 - Math.abs(l - 0.5));
      const cur = buckets.get(key) || { w: 0, h: 0, s: 0, l: 0 };
      cur.w += w; cur.h += h * w; cur.s += s * w; cur.l += l * w;
      buckets.set(key, cur);
    }
    let best = null;
    for (const v of buckets.values()) if (!best || v.w > best.w) best = v;
    if (!best || best.w <= 0) return null;
    const h = Math.round(best.h / best.w);
    const s = clamp(Math.round((best.s / best.w) * 108), 42, 92);
    const l = clamp(Math.round(best.l / best.w), 42, 62);
    return {
      accent: [h, s, l],
      accent2: [(h + 42) % 360, s, clamp(l + 8, 46, 70)]
    };
  } catch (e) {
    return null;
  }
}

/** 没有封面时按名字生成稳定色调 */
export function hashPalette(str) {
  let hnum = 0;
  for (let i = 0; i < str.length; i++) hnum = (hnum * 31 + str.charCodeAt(i)) >>> 0;
  const h = hnum % 360;
  return { accent: [h, 68, 58], accent2: [(h + 48) % 360, 74, 64] };
}

/* ---------------- IndexedDB ---------------- */
const DB_NAME = 'liuli-music';
const DB_VER = 4;
let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('tracks')) db.createObjectStore('tracks', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('playlists')) db.createObjectStore('playlists', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'k' });
      if (!db.objectStoreNames.contains('plugins')) db.createObjectStore('plugins', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('themeAssets')) db.createObjectStore('themeAssets', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(store, mode) {
  return openDB().then(db => db.transaction(store, mode).objectStore(store));
}

export async function dbGet(store, key) {
  const s = await tx(store, 'readonly');
  return new Promise((res, rej) => {
    const r = s.get(key);
    r.onsuccess = () => res(r.result || null);
    r.onerror = () => rej(r.error);
  });
}

export async function dbAll(store) {
  const s = await tx(store, 'readonly');
  return new Promise((res, rej) => {
    const r = s.getAll();
    r.onsuccess = () => res(r.result || []);
    r.onerror = () => rej(r.error);
  });
}

export async function dbPut(store, value) {
  const s = await tx(store, 'readwrite');
  return new Promise((res, rej) => {
    const r = s.put(value);
    r.onsuccess = () => res(value);
    r.onerror = () => rej(r.error);
  });
}

export async function dbBulkPut(store, list) {
  const s = await tx(store, 'readwrite');
  return new Promise((res, rej) => {
    for (const v of list) s.put(v);
    s.transaction.oncomplete = () => res(list.length);
    s.transaction.onerror = () => rej(s.transaction.error);
  });
}

export async function dbDelete(store, key) {
  const s = await tx(store, 'readwrite');
  return new Promise((res, rej) => {
    const r = s.delete(key);
    r.onsuccess = () => res();
    r.onerror = () => rej(r.error);
  });
}

export async function dbClear(store) {
  const s = await tx(store, 'readwrite');
  return new Promise((res, rej) => {
    const r = s.clear();
    r.onsuccess = () => res();
    r.onerror = () => rej(r.error);
  });
}

export async function dbGetSettings() {
  const rows = await dbAll('settings');
  const out = {};
  for (const r of rows) out[r.k] = r.v;
  return out;
}

export async function dbSetSetting(k, v) {
  return dbPut('settings', { k, v });
}
