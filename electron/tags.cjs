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

/* ---------------- MP4 / M4A / M4B 写回 ----------------
 * MP4 没有 ID3，元数据在 moov/udta/meta/ilst 里，每个条目是 size + type + data。
 * 只重写 标题 / 艺人 / 专辑 / 年份 / 歌词 / 封面，其余条目原样保留。
 * moov 变长会让后面的 mdat 整体位移，所以必须同步平移 stco / co64 里的块偏移。
 */
const MP4_MANAGED = new Set(['\u00a9nam', '\u00a9ART', '\u00a9alb', '\u00a9day', '\u00a9lyr', 'covr']);
const MP4_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'udta', 'meta', 'ilst']);

function mp4Box(type, payload) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(payload.length + 8, 0);
  Buffer.from(type, 'latin1').copy(head, 4);
  return Buffer.concat([head, payload]);
}

function mp4Boxes(buf, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let head = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = Number(buf.readBigUInt64BE(p + 8));
      head = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < head || p + size > end) break;
    out.push({ type, start: p, size, dataStart: p + head, end: p + size });
    p += size;
  }
  return out;
}

function mp4DataAtom(flag, payload) {
  const head = Buffer.alloc(16);
  head.writeUInt32BE(payload.length + 16, 0);
  head.write('data', 4, 'latin1');
  head.writeUInt32BE(flag >>> 0, 8);
  return Buffer.concat([head, payload]);
}

const mp4TextItem = (type, value) => mp4Box(type, mp4DataAtom(1, Buffer.from(String(value), 'utf8')));

function mp4CoverItem(cover) {
  const data = cover.data;
  const png = /png/i.test(cover.mime || '') || (data[0] === 0x89 && data[1] === 0x50);
  return mp4Box('covr', mp4DataAtom(png ? 14 : 13, data));
}

function mp4Hdlr() {
  return mp4Box('hdlr', Buffer.concat([
    Buffer.alloc(4), // version + flags
    Buffer.alloc(4), // pre_defined
    Buffer.from('mdir', 'latin1'), // handler_type
    Buffer.alloc(12), // reserved
    Buffer.from('appl\0', 'latin1')
  ]));
}

function shiftChunkOffsets(buf, start, end, moovStart, delta) {
  for (const box of mp4Boxes(buf, start, end)) {
    if (box.type === 'stco' || box.type === 'co64') {
      const wide = box.type === 'co64';
      if (box.dataStart + 8 > box.end) continue;
      const count = buf.readUInt32BE(box.dataStart + 4);
      const step = wide ? 8 : 4;
      let p = box.dataStart + 8;
      for (let i = 0; i < count && p + step <= box.end; i++, p += step) {
        const value = wide ? Number(buf.readBigUInt64BE(p)) : buf.readUInt32BE(p);
        if (value <= moovStart) continue; // 指向 moov 之前的数据不受位移影响
        const next = value + delta;
        if (wide) buf.writeBigUInt64BE(BigInt(next), p);
        else if (next <= 0xffffffff) buf.writeUInt32BE(next, p);
      }
      continue;
    }
    if (MP4_CONTAINERS.has(box.type)) {
      shiftChunkOffsets(buf, box.type === 'meta' ? box.dataStart + 4 : box.dataStart, box.end, moovStart, delta);
    }
  }
}

function rewriteMp4(raw, tags) {
  const top = mp4Boxes(raw, 0, raw.length);
  const moov = top.find(b => b.type === 'moov');
  if (!moov) throw new Error('不是有效的 MP4 / M4A 文件');
  const moovKids = mp4Boxes(raw, moov.dataStart, moov.end);
  const udta = moovKids.find(b => b.type === 'udta') || null;
  const udtaKids = udta ? mp4Boxes(raw, udta.dataStart, udta.end) : [];
  const metaInUdta = !!udtaKids.find(b => b.type === 'meta');
  const meta = (metaInUdta ? udtaKids.find(b => b.type === 'meta') : null) || moovKids.find(b => b.type === 'meta') || null;
  let ilst = null;
  let hdlr = null;
  if (meta) {
    const metaKids = mp4Boxes(raw, meta.dataStart + 4, meta.end);
    ilst = metaKids.find(b => b.type === 'ilst') || null;
    hdlr = metaKids.find(b => b.type === 'hdlr') || null;
  }

  const items = [];
  if (ilst) {
    for (const it of mp4Boxes(raw, ilst.dataStart, ilst.end)) {
      if (!MP4_MANAGED.has(it.type)) items.push(raw.subarray(it.start, it.end));
    }
  }
  const t = tags || {};
  const text = (key) => String(t[key] == null ? '' : t[key]).trim();
  if (text('title')) items.push(mp4TextItem('\u00a9nam', text('title')));
  if (text('artist')) items.push(mp4TextItem('\u00a9ART', text('artist')));
  if (text('album')) items.push(mp4TextItem('\u00a9alb', text('album')));
  if (text('year')) items.push(mp4TextItem('\u00a9day', text('year').slice(0, 10)));
  if (text('lyrics')) items.push(mp4TextItem('\u00a9lyr', text('lyrics').slice(0, 200000)));
  if (t.cover && t.cover.data && t.cover.data.length) items.push(mp4CoverItem(t.cover));

  const metaBuf = mp4Box('meta', Buffer.concat([
    Buffer.alloc(4), // version + flags
    hdlr ? raw.subarray(hdlr.start, hdlr.end) : mp4Hdlr(),
    mp4Box('ilst', Buffer.concat(items))
  ]));

  const rawKids = moovKids.filter(b => b.type !== 'meta');
  const keptUdta = udtaKids.filter(b => b.type !== 'meta').map(b => raw.subarray(b.start, b.end));
  let newKids;
  if (metaInUdta) {
    newKids = rawKids.filter(b => b.type !== 'udta').map(b => raw.subarray(b.start, b.end));
    newKids.push(mp4Box('udta', Buffer.concat([...keptUdta, metaBuf])));
  } else if (meta) {
    newKids = rawKids.map(b => raw.subarray(b.start, b.end));
    newKids.push(metaBuf); // 原本就挂在 moov 下，跟随原位置
  } else {
    const other = rawKids.filter(b => b.type !== 'udta').map(b => raw.subarray(b.start, b.end));
    const otherUdta = rawKids.filter(b => b.type === 'udta').map(b => raw.subarray(b.start, b.end));
    newKids = [...other, mp4Box('udta', Buffer.concat([...otherUdta, metaBuf]))];
  }
  const newMoov = mp4Box('moov', Buffer.concat(newKids));

  const delta = newMoov.length - moov.size;
  const out = Buffer.concat([raw.subarray(0, moov.start), newMoov, raw.subarray(moov.end)]);
  const dataAfter = top.some(b => b.start >= moov.end && b.type === 'mdat');
  if (delta && dataAfter) shiftChunkOffsets(out, moov.start, moov.start + newMoov.length, moov.start, delta);
  return out;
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
  else if (raw.length > 8 && /^(ftyp|moov|mdat|free|skip|wide)$/.test(raw.subarray(4, 8).toString('ascii'))) out = rewriteMp4(raw, tags || {});
  else throw new Error('只支持 MP3（ID3v2 或无标签 MP3）、FLAC 与 MP4 / M4A / M4B 文件');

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

/* ---------------- M4B / MP4 章节（chpl） ----------------
 * chpl 结构：size(4) 'chpl' version+flags(4) reserved(4) count(1)
 * 之后每条：start(8, 100ns 单位) titleLen(1) title(utf8)
 * 章节一般挂在 moov/udta/chpl，少数实现挂在 moov/chpl。
 */
function mp4Walk(buf, start, end, visit) {
  let p = start;
  while (p + 8 <= end) {
    let size = u32be(buf, p);
    const type = Buffer.from(buf.subarray(p + 4, p + 8)).toString('latin1');
    let header = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      const hi = u32be(buf, p + 8);
      const lo = u32be(buf, p + 12);
      size = hi * 4294967296 + lo;
      header = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < header || p + size > end) break;
    visit(type, p + header, p + size, p);
    p += size;
  }
}

function findMp4Box(buf, start, end, target, depth = 0) {
  let found = null;
  mp4Walk(buf, start, end, (type, bodyStart, bodyEnd) => {
    if (found) return;
    if (type === target) { found = { start: bodyStart, end: bodyEnd }; return; }
    if (depth < 6 && ['moov', 'trak', 'mdia', 'minf', 'stbl', 'udta', 'meta', 'ilst', 'edts', 'tref'].includes(type)) {
      let inner = bodyStart;
      if (type === 'meta') inner += 4; // meta 是 fullbox
      const hit = findMp4Box(buf, inner, bodyEnd, target, depth + 1);
      if (hit) found = hit;
    }
  });
  return found;
}

function parseChpl(buf, start, end) {
  const out = [];
  if (start + 9 > end) return out;
  // version+flags 4 字节，之后 4 字节保留，1 字节 count
  let p = start + 8;
  const count = buf[p];
  p += 1;
  for (let i = 0; i < count && p + 9 <= end; i += 1) {
    const hi = u32be(buf, p);
    const lo = u32be(buf, p + 4);
    p += 8;
    const startSec = (hi * 4294967296 + lo) / 1e7;
    const len = buf[p];
    p += 1;
    if (p + len > end) break;
    const title = Buffer.from(buf.subarray(p, p + len)).toString('utf8').replace(/\0/g, '').trim() || `第 ${i + 1} 章`;
    p += len;
    out.push({ title, start: Math.max(0, Math.round(startSec * 100) / 100) });
  }
  return out;
}

/** 读文件里的章节；只读头部 64KB 定位 moov，再把 moov 整体读进来（上限 64MB） */
async function readMp4Chapters(filePath) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const stat = await fh.stat();
    const headLen = Math.min(stat.size, 64 * 1024);
    const head = Buffer.alloc(headLen);
    await fh.read(head, 0, headLen, 0);
    let moov = null;
    mp4Walk(head, 0, headLen, (type, bodyStart, bodyEnd, boxStart) => {
      if (type === 'moov') moov = { boxStart, size: bodyEnd - boxStart + 8 };
    });
    let buf;
    if (moov && moov.size <= 64 * 1024 * 1024 && moov.boxStart + moov.size <= stat.size) {
      buf = Buffer.alloc(moov.size);
      await fh.read(buf, 0, moov.size, moov.boxStart);
    } else if (stat.size <= 128 * 1024 * 1024) {
      buf = Buffer.alloc(stat.size);
      await fh.read(buf, 0, stat.size, 0);
    } else {
      // moov 放在文件尾：读最后 16MB 再找一次
      const tailLen = Math.min(stat.size, 16 * 1024 * 1024);
      buf = Buffer.alloc(tailLen);
      await fh.read(buf, 0, tailLen, stat.size - tailLen);
    }
    const chpl = findMp4Box(buf, 0, buf.length, 'chpl');
    if (!chpl) return [];
    return parseChpl(buf, chpl.start, chpl.end);
  } finally {
    await fh.close().catch(() => {});
  }
}

/* ---------------- MP3 / ID3 章节（CHAP） ----------------
 * v2.3 与 v2.4 的 CHAP 帧：elementID(0 结尾) + start(4, ms) + end(4) + startOffset(4) + endOffset(4)
 * 帧后半段是子帧区，标题一般在 TIT2 里。
 */
function parseChapFrame(data) {
  const nul = data.indexOf(0);
  if (nul < 0 || data.length < nul + 17) return null;
  const startMs = u32be(data, nul + 1);
  let p = nul + 17;
  let title = '';
  while (p + 10 <= data.length) {
    const id = Buffer.from(data.subarray(p, p + 4)).toString('ascii');
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = u32be(data, p + 4);
    if (size <= 0 || p + 10 + size > data.length) break;
    if (id === 'TIT2') title = decodeId3Text(data.subarray(p + 10, p + 10 + size));
    p += 10 + size;
  }
  return { title, start: Math.max(0, Math.round((startMs / 1000) * 100) / 100) };
}

async function readId3Chapters(filePath) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const head = Buffer.alloc(10);
    const got = await fh.read(head, 0, 10, 0);
    if (got.bytesRead < 10) return [];
    if (Buffer.from(head.subarray(0, 3)).toString('latin1') !== 'ID3') return [];
    const tagSize = syncsafe(head, 6);
    if (tagSize <= 10 || tagSize > 32 * 1024 * 1024) return [];
    const buf = Buffer.alloc(tagSize + 10);
    await fh.read(buf, 0, tagSize + 10, 0);
    const { frames } = parseId3(buf);
    const list = frames
      .filter(f => f.id === 'CHAP')
      .map(f => parseChapFrame(f.data))
      .filter(Boolean)
      .sort((a, b) => a.start - b.start);
    const seen = new Set();
    const out = [];
    for (const c of list) {
      const key = `${c.start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ title: c.title || `第 ${out.length + 1} 章`, start: c.start });
    }
    return out;
  } finally {
    await fh.close().catch(() => {});
  }
}

module.exports = { writeAudioTags, rewriteId3, rewriteFlac, rewriteMp4, readMp4Chapters, readId3Chapters };
