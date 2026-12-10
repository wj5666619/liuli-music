/* 琉璃音乐 · 音频标签写回
 * 只处理 MP3 的 ID3v2.2/2.3/2.4 与 FLAC 的 Vorbis Comment。
 * 写前复制一份 .liuli-bak，写临时文件后再替换，避免中途失败损坏原文件。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const TEXT_IDS = new Set(['TIT2', 'TPE1', 'TALB', 'TYER', 'TDRC']);
const V2_TO_V3 = { TT2: 'TIT2', TP1: 'TPE1', TAL: 'TALB', TYE: 'TYER' };

const u32be = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
const u32le = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

function putSyncsafe(buf, value, offset) {
  buf[offset] = (value >>> 21) & 0x7f;
  buf[offset + 1] = (value >>> 14) & 0x7f;
  buf[offset + 2] = (value >>> 7) & 0x7f;
  buf[offset + 3] = value & 0x7f;
}

function decodeId3Text(data) {
  if (!data || !data.length) return '';
  const enc = data[0];
  let body = data.subarray(1);
  try {
    if (enc === 1) {
      if (body[0] === 0xff && body[1] === 0xfe) body = body.subarray(2);
      else if (body[0] === 0xfe && body[1] === 0xff) body = body.subarray(2);
      return Buffer.from(body).toString('utf16le').replace(/\0/g, '').trim();
    }
    if (enc === 2) return Buffer.from(body).toString('utf16le').replace(/\0/g, '').trim();
    if (enc === 3) return Buffer.from(body).toString('utf8').replace(/\0/g, '').trim();
    return Buffer.from(body).toString('latin1').replace(/\0/g, '').trim();
  } catch (e) {
    return '';
  }
}

function id3TextFrame(id, value) {
  const body = Buffer.concat([
    Buffer.from([1]), // UTF-16 with BOM
    Buffer.from('\uFEFF' + String(value == null ? '' : value), 'utf16le')
  ]);
  const head = Buffer.alloc(10);
  head.write(id, 0, 'ascii');
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

function id3PictureFrame(data, mime = 'image/jpeg') {
  if (!data || !data.length) return null;
  const body = Buffer.concat([
    Buffer.from([0]), // ISO-8859-1 描述
    Buffer.from(String(mime || 'image/jpeg') + '\0', 'latin1'),
    Buffer.from([3]), // front cover
    Buffer.from('\0', 'latin1'),
    data
  ]);
  const head = Buffer.alloc(10);
  head.write('APIC', 0, 'ascii');
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

function id3LyricsFrame(text) {
  const lyrics = String(text || '').trim();
  if (!lyrics) return null;
  const b = Buffer.from('\uFEFF' + lyrics, 'utf16le');
  const body = Buffer.concat([
    Buffer.from([1]), // UTF-16
    Buffer.from('chi', 'latin1'),
    Buffer.from('\uFEFF' + '歌词', 'utf16le'),
    Buffer.from([0, 0]),
    b
  ]);
  const head = Buffer.alloc(10);
  head.write('USLT', 0, 'ascii');
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

function picToApic(data) {
  if (!data || data.length < 5) return null;
  const enc = data[0];
  const fmt = Buffer.from(data.subarray(1, 4)).toString('ascii').toUpperCase();
  const mime = fmt === 'PNG' ? 'image/png' : 'image/jpeg';
  return Buffer.concat([
    Buffer.from([enc]),
    Buffer.from(mime + '\0', 'latin1'),
    data.subarray(4)
  ]);
}

function parseId3(buf) {
  const version = buf[3];
  const flags = buf[5];
  const tagSize = syncsafe(buf, 6);
  let p = 10;
  if (flags & 0x40) {
    if (p + 4 > buf.length) return { version, frames: [], audioStart: 0 };
    p += version === 4 ? syncsafe(buf, p) : u32be(buf, p) + 4;
  }
  const end = Math.min(buf.length, 10 + tagSize);
  const frames = [];
  while (p < end) {
    let id, size, header, flag1 = 0, flag2 = 0;
    if (version === 2) {
      if (p + 6 > end) break;
      id = Buffer.from(buf.subarray(p, p + 3)).toString('ascii');
      size = (buf[p + 3] << 16) | (buf[p + 4] << 8) | buf[p + 5];
      header = 6;
    } else {
      if (p + 10 > end) break;
      id = Buffer.from(buf.subarray(p, p + 4)).toString('ascii');
      size = version === 4 ? syncsafe(buf, p + 4) : u32be(buf, p + 4);
      flag1 = buf[p + 8];
      flag2 = buf[p + 9];
      header = 10;
    }
    if (!/^[A-Z0-9]{3,4}$/.test(id) || size <= 0 || p + header + size > end) break;
    const data = buf.subarray(p + header, p + header + size);
    if (id === 'PIC') {
      const apic = picToApic(data);
      if (apic) frames.push({ id: 'APIC', data: apic, flag1: 0, flag2: 0 });
    } else if (id.length === 3) {
      const nid = V2_TO_V3[id];
      if (nid) frames.push({ id: nid, data, flag1: 0, flag2: 0 });
    } else {
      frames.push({ id, data, flag1, flag2 });
    }
    p += header + size;
  }
  const footer = version === 4 && (flags & 0x10) ? 10 : 0;
  return { version, frames, audioStart: 10 + tagSize + footer };
}

function safeFrame(f) {
  if (!f || !f.data || !f.data.length) return false;
  if (f.id === 'APIC') return true;
  // 压缩 / 加密 / 分组帧在重写后无法保证可读，直接丢弃。
  return !(f.flag1 & 0x80) && !(f.flag1 & 0x40) && !(f.flag2 & 0x08) && !(f.flag2 & 0x04);
}

function packFrame(f) {
  const head = Buffer.alloc(10);
  head.write(f.id, 0, 'ascii');
  head.writeUInt32BE(f.data.length, 4);
  return Buffer.concat([head, f.data]);
}

function rewriteId3(raw, tags) {
  const hasTag = raw.subarray(0, 3).toString('ascii') === 'ID3';
  const old = hasTag ? parseId3(raw) : { version: 3, frames: [], audioStart: 0 };
  const hasCover = !!(tags.cover && tags.cover.data && tags.cover.data.length);
  const hasLyrics = !!String(tags.lyrics || '').trim();
  const kept = [];
  for (const f of old.frames) {
    if (TEXT_IDS.has(f.id) || (!f.id.startsWith('T') && !['APIC', 'USLT'].includes(f.id))) continue;
    if ((f.id === 'APIC' && hasCover) || (f.id === 'USLT' && hasLyrics)) continue;
    if (!safeFrame(f)) continue;
    kept.push(f);
  }
  const text = [];
  for (const [id, key] of [['TIT2', 'title'], ['TPE1', 'artist'], ['TALB', 'album'], ['TYER', 'year']]) {
    const value = String(tags[key] || '').trim();
    if (value) text.push(id3TextFrame(id, value));
  }
  const extra = [];
  if (hasCover) {
    const pic = id3PictureFrame(tags.cover.data, tags.cover.mime || 'image/jpeg');
    if (pic) extra.push(pic);
  }
  if (hasLyrics) {
    const lyr = id3LyricsFrame(tags.lyrics);
    if (lyr) extra.push(lyr);
  }
  const body = Buffer.concat([...kept.map(packFrame), ...text, ...extra, Buffer.alloc(1024)]);
  const header = Buffer.alloc(10);
  header.write('ID3', 0, 'ascii');
  header[3] = 3; // 统一写成 ID3v2.3，兼容性最好
  header[4] = 0;
  header[5] = 0;
  putSyncsafe(header, body.length, 6);
  return Buffer.concat([header, body, raw.subarray(old.audioStart || 0)]);
}

function parseComments(data) {
  if (!data || data.length < 8) return { vendor: 'liuli-music', list: [] };
  let p = 0;
  const vendorLen = u32le(data, p); p += 4;
  if (vendorLen > data.length - p) return { vendor: 'liuli-music', list: [] };
  const vendor = Buffer.from(data.subarray(p, p + vendorLen)).toString('utf8');
  p += vendorLen;
  if (p + 4 > data.length) return { vendor, list: [] };
  const count = u32le(data, p); p += 4;
  const list = [];
  for (let i = 0; i < count && p + 4 <= data.length; i++) {
    const len = u32le(data, p); p += 4;
    if (len <= 0 || p + len > data.length) break;
    const s = Buffer.from(data.subarray(p, p + len)).toString('utf8');
    p += len;
    const eq = s.indexOf('=');
    if (eq > 0) list.push({ key: s.slice(0, eq), value: s.slice(eq + 1) });
  }
  return { vendor, list };
}

function buildComments(vendor, list) {
  const parts = [];
  const v = Buffer.from(String(vendor || 'liuli-music'), 'utf8');
  const head = Buffer.alloc(4); head.writeUInt32LE(v.length, 0);
  parts.push(head, v);
  const count = Buffer.alloc(4); count.writeUInt32LE(list.length, 0); parts.push(count);
  for (const c of list) {
    const s = Buffer.from(`${c.key}=${c.value}`, 'utf8');
    const n = Buffer.alloc(4); n.writeUInt32LE(s.length, 0);
    parts.push(n, s);
  }
  return Buffer.concat(parts);
}

function u32beBuffer(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function flacPictureBlock(data, mime = 'image/jpeg') {
  if (!data || !data.length) return null;
  const mimeBuf = Buffer.from(String(mime || 'image/jpeg'), 'ascii');
  const desc = Buffer.alloc(0);
  const nums = Buffer.alloc(16); // width / height / depth / colors 都写 0，播放器仍能显示
  return Buffer.concat([
    Buffer.from([0, 0, 0, 3]), // picture type 3 = front cover
    u32beBuffer(mimeBuf.length), mimeBuf,
    u32beBuffer(desc.length), desc,
    nums,
    u32beBuffer(data.length), data
  ]);
}

function rewriteFlac(raw, tags) {
  let p = 4;
  const blocks = [];
  while (p + 4 <= raw.length) {
    const head = raw[p];
    const type = head & 0x7f;
    const len = (raw[p + 1] << 16) | (raw[p + 2] << 8) | raw[p + 3];
    const start = p + 4;
    if (start + len > raw.length) break;
    blocks.push({ type, data: raw.subarray(start, start + len) });
    p = start + len;
    if (head & 0x80) break;
  }
  const audio = raw.subarray(p);
  let idx = blocks.findIndex(b => b.type === 4);
  let vendor = 'liuli-music';
  let list = [];
  if (idx >= 0) {
    const parsed = parseComments(blocks[idx].data);
    vendor = parsed.vendor || vendor;
    list = parsed.list;
  }
  const hasCover = !!(tags.cover && tags.cover.data && tags.cover.data.length);
  const hasLyrics = !!String(tags.lyrics || '').trim();
  const wanted = new Set(['TITLE', 'ARTIST', 'ALBUM', 'DATE', 'LYRICS', 'UNSYNCEDLYRICS']);
  list = list.filter(c => {
    const key = String(c.key).toUpperCase();
    if (!wanted.has(key)) return true;
    if (key === 'LYRICS' || key === 'UNSYNCEDLYRICS') return !hasLyrics;
    return false;
  });
  const add = (key, value) => { if (String(value || '').trim()) list.push({ key, value: String(value).trim() }); };
  add('TITLE', tags.title);
  add('ARTIST', tags.artist);
  add('ALBUM', tags.album);
  add('DATE', tags.year);
  if (hasLyrics) add('LYRICS', tags.lyrics);
  const commentBlock = buildComments(vendor, list);
  if (idx >= 0) blocks[idx] = { type: 4, data: commentBlock };
  else blocks.splice(Math.min(1, blocks.length), 0, { type: 4, data: commentBlock });

  if (hasCover) {
    const pic = flacPictureBlock(tags.cover.data, tags.cover.mime || 'image/jpeg');
    const oldPic = blocks.findIndex(b => b.type === 6);
    if (oldPic >= 0) blocks.splice(oldPic, 1);
    if (pic) blocks.splice(Math.min(1, blocks.length), 0, { type: 6, data: pic });
  }

  const out = [Buffer.from('fLaC', 'ascii')];
  blocks.forEach((b, i) => {
    const head = Buffer.alloc(4);
    head[0] = b.type | (i === blocks.length - 1 ? 0x80 : 0);
    head[1] = (b.data.length >>> 16) & 0xff;
    head[2] = (b.data.length >>> 8) & 0xff;
    head[3] = b.data.length & 0xff;
    out.push(head, b.data);
  });
  out.push(audio);
  return Buffer.concat(out);
}

function isMpegAudio(raw) {
  if (!raw || raw.length < 4) return false;
  if (raw[0] !== 0xff || (raw[1] & 0xe0) !== 0xe0) return false;
  const version = (raw[1] >>> 3) & 0x03;
  const layer = (raw[1] >>> 1) & 0x03;
  return version !== 1 && layer !== 0;
}

function writeAudioTags(filePath, tags) {
  if (!filePath || !path.isAbsolute(filePath)) throw new Error('无效的文件路径');
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('目标不是文件');
  const raw = fs.readFileSync(filePath);
  let out;
  if (raw.subarray(0, 3).toString('ascii') === 'ID3' || isMpegAudio(raw)) out = rewriteId3(raw, tags || {});
  else if (raw.subarray(0, 4).toString('ascii') === 'fLaC') out = rewriteFlac(raw, tags || {});
  else throw new Error('只支持 MP3（ID3v2 或无标签 MP3）与 FLAC 文件');

  const backup = `${filePath}.liuli-bak`;
  let madeBackup = false;
  if (!fs.existsSync(backup)) {
    fs.copyFileSync(filePath, backup);
    madeBackup = true;
  }

  const tmp = `${filePath}.liuli-tmp-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, out);
    try {
      fs.renameSync(tmp, filePath);
    } catch (e) {
      fs.copyFileSync(tmp, filePath);
      try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    }
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw e;
  }
  const now = fs.statSync(filePath);
  return { ok: true, backup, madeBackup, size: now.size, mtime: now.mtimeMs };
}

module.exports = { writeAudioTags, rewriteId3, rewriteFlac };
