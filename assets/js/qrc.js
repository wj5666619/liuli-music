/* QRC（QQ 音乐逐字歌词）解码。
 * QRC 用 QQ 私有变体 3DES/ECB + zlib，和标准 DES 有三处差异：
 * 1) 进入 IP 前两个 32 位字内部字节反序；
 * 2) 密钥调度按小端读 4 字节字，PC2 的 D 半部偏移是 27；
 * 3) S3 / S4 各改了一个值。
 * 算法参考 WXRIW/QQMusicDecoder（MIT），这里用查表 + 通用位置换重写。
 */
const QRC_KEY = new Uint8Array([33, 64, 35, 41, 40, 42, 36, 37, 49, 50, 51, 90, 88, 67, 33, 64, 33, 64, 35, 41, 40, 78, 72, 76]);

const SBOX = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
    4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 15, 12, 0, 1, 10, 6, 9, 11, 5,
    0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
    13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
    10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
    4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
    9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
    1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
    7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11]
];

const IP0 = [57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7];
const IP1 = [56, 48, 40, 32, 24, 16, 8, 0, 58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6];
const C_PERM = [56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35];
const D_PERM = [62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3];
const PC2 = [13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3, 25, 7, 15, 6, 26, 19, 12, 1, 40, 51, 30, 36, 46, 54, 29, 39, 50, 44, 32, 47, 43, 48, 38, 55, 33, 52, 45, 41, 49, 35, 28, 31];
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];

function u32(n) { return n >>> 0; }
function bitnum(a, b, c) { return ((((a[Math.floor(b / 32) * 4 + 3 - Math.floor((b % 32) / 8)] >> (7 - (b % 8))) & 1) << c) >>> 0); }
function bitIn(a, b, c) { return ((((a >>> (31 - b)) & 1) << c) >>> 0); }
function bitLeft(a, b, c) { return ((((a << b) & 0x80000000) >>> c) >>> 0); }
function sboxBit(a) { return ((a & 0x20) | ((a & 31) >> 1) | ((a & 1) << 4)) >>> 0; }

function keySchedule(key, decrypt) {
  const schedule = Array.from({ length: 16 }, () => new Uint8Array(6));
  let c = 0, d = 0;
  for (let i = 0, j = 31; i < 28; i++, j--) c = u32(c | bitnum(key, C_PERM[i], j));
  for (let i = 0, j = 31; i < 28; i++, j--) d = u32(d | bitnum(key, D_PERM[i], j));
  for (let i = 0; i < 16; i++) {
    const s = SHIFTS[i];
    c = u32(((c << s) | (c >>> (28 - s))) & 0xfffffff0);
    d = u32(((d << s) | (d >>> (28 - s))) & 0xfffffff0);
    const to = decrypt ? 15 - i : i;
    for (let j = 0; j < 24; j++) schedule[to][j >> 3] |= bitIn(c, PC2[j], 7 - (j & 7));
    for (let j = 24; j < 48; j++) schedule[to][j >> 3] |= bitIn(d, PC2[j] - 27, 7 - (j & 7));
  }
  return schedule;
}

function ip(input) {
  let s0 = 0, s1 = 0;
  for (let i = 0; i < 32; i++) s0 = u32(s0 | bitnum(input, IP0[i], 31 - i));
  for (let i = 0; i < 32; i++) s1 = u32(s1 | bitnum(input, IP1[i], 31 - i));
  return [s0, s1];
}

function invIp(state) {
  const out = new Uint8Array(8);
  const put = (src, value) => {
    const group = src < 32 ? 0 : 1;
    const idx = group === 0 ? 3 - Math.floor((src % 32) / 8) : 7 - Math.floor((src % 32) / 8);
    out[idx] |= (value & 1) << (7 - (src % 8));
  };
  for (let i = 0; i < 32; i++) put(IP0[i], (state[0] >>> (31 - i)) & 1);
  for (let i = 0; i < 32; i++) put(IP1[i], (state[1] >>> (31 - i)) & 1);
  return out;
}

function feistel(state, key) {
  let t1 = u32(bitLeft(state, 31, 0) | ((state & 0xf0000000) >>> 1) | bitLeft(state, 4, 5) |
    bitLeft(state, 3, 6) | ((state & 0x0f000000) >>> 3) | bitLeft(state, 8, 11) |
    bitLeft(state, 7, 12) | ((state & 0x00f00000) >>> 5) | bitLeft(state, 12, 17) |
    bitLeft(state, 11, 18) | ((state & 0x000f0000) >>> 7) | bitLeft(state, 16, 23));
  let t2 = u32(bitLeft(state, 15, 0) | ((state & 0x0000f000) << 15) | bitLeft(state, 20, 5) |
    bitLeft(state, 19, 6) | ((state & 0x00000f00) << 13) | bitLeft(state, 24, 11) |
    bitLeft(state, 23, 12) | ((state & 0x000000f0) << 11) | bitLeft(state, 28, 17) |
    bitLeft(state, 27, 18) | ((state & 0x0000000f) << 9) | bitLeft(state, 0, 23));

  const l = [
    (t1 >>> 24) & 255, (t1 >>> 16) & 255, (t1 >>> 8) & 255,
    (t2 >>> 24) & 255, (t2 >>> 16) & 255, (t2 >>> 8) & 255
  ];
  for (let i = 0; i < 6; i++) l[i] ^= key[i];

  state = u32((SBOX[0][sboxBit(l[0] >> 2)] << 28) |
    (SBOX[1][sboxBit(((l[0] & 3) << 4) | (l[1] >> 4))] << 24) |
    (SBOX[2][sboxBit(((l[1] & 15) << 2) | (l[2] >> 6))] << 20) |
    (SBOX[3][sboxBit(l[2] & 63)] << 16) |
    (SBOX[4][sboxBit(l[3] >> 2)] << 12) |
    (SBOX[5][sboxBit(((l[3] & 3) << 4) | (l[4] >> 4))] << 8) |
    (SBOX[6][sboxBit(((l[4] & 15) << 2) | (l[5] >> 6))] << 4) |
    SBOX[7][sboxBit(l[5] & 63)]);

  return u32(bitLeft(state, 15, 0) | bitLeft(state, 6, 1) | bitLeft(state, 19, 2) |
    bitLeft(state, 20, 3) | bitLeft(state, 28, 4) | bitLeft(state, 11, 5) |
    bitLeft(state, 27, 6) | bitLeft(state, 16, 7) | bitLeft(state, 0, 8) |
    bitLeft(state, 14, 9) | bitLeft(state, 22, 10) | bitLeft(state, 25, 11) |
    bitLeft(state, 4, 12) | bitLeft(state, 17, 13) | bitLeft(state, 30, 14) |
    bitLeft(state, 9, 15) | bitLeft(state, 1, 16) | bitLeft(state, 7, 17) |
    bitLeft(state, 23, 18) | bitLeft(state, 13, 19) | bitLeft(state, 31, 20) |
    bitLeft(state, 26, 21) | bitLeft(state, 2, 22) | bitLeft(state, 8, 23) |
    bitLeft(state, 18, 24) | bitLeft(state, 12, 25) | bitLeft(state, 29, 26) |
    bitLeft(state, 5, 27) | bitLeft(state, 21, 28) | bitLeft(state, 10, 29) |
    bitLeft(state, 3, 30) | bitLeft(state, 24, 31));
}

function desCrypt(input, schedule) {
  let [l, r] = ip(input);
  for (let i = 0; i < 15; i++) {
    const t = r;
    r = u32(feistel(r, schedule[i]) ^ l);
    l = t;
  }
  l = u32(feistel(r, schedule[15]) ^ l);
  return invIp([l, r]);
}

function tripleDesDecrypt(input) {
  const d3 = keySchedule(QRC_KEY.subarray(16, 24), true);
  const e2 = keySchedule(QRC_KEY.subarray(8, 16), false);
  const d1 = keySchedule(QRC_KEY.subarray(0, 8), true);
  const out = new Uint8Array(input.length);
  for (let i = 0; i < input.length; i += 8) {
    let block = new Uint8Array(input.subarray(i, i + 8));
    block = desCrypt(block, d3);
    block = desCrypt(block, e2);
    block = desCrypt(block, d1);
    out.set(block, i);
  }
  return out;
}

function clock(ms) {
  const total = Math.max(0, Math.round(ms));
  const cs = Math.floor(total / 10);
  const m = Math.floor(cs / 6000);
  const s = Math.floor(cs / 100) % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

function qrcBody(text) {
  let s = String(text || '').trim();
  const attr = /<Lyric_1[^>]*?LyricContent="([\s\S]*?)"\s*\/>/i.exec(s);
  if (attr) s = attr[1];
  else {
    const cdata = [...s.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)].map(m => m[1]).join('\n');
    if (cdata.trim()) s = cdata;
  }
  return s.replace(/&#10;|&#x0a;/gi, '\n').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/<[^>]*>/g, '');
}

function qrcToLrc(text) {
  const out = [];
  for (const raw of qrcBody(text).split(/\r?\n/)) {
    const line = raw.trim();
    const head = /^\[(\d+),(\d+)\](.*)$/.exec(line);
    if (!head) continue;
    const start = Number(head[1]);
    const body = head[3];
    const marks = [...body.matchAll(/\((\d+),(\d+)\)/g)];
    let rendered = `[${clock(start)}]`;
    if (marks.length) {
      let last = 0;
      for (const m of marks) {
        const word = body.slice(last, m.index);
        last = m.index + m[0].length;
        if (word) rendered += `<${clock(Number(m[1]))}>${word}`;
      }
      if (body.slice(last)) rendered += body.slice(last);
    } else rendered += body;
    if (rendered.replace(/^\[[^\]]*\]/, '').replace(/<[^>]*>/g, '').trim()) out.push(rendered);
  }
  return out.join('\n');
}

async function inflate(u8) {
  if (typeof DecompressionStream !== 'function') throw new Error('当前环境不支持 QRC 解压');
  const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function unpad(buf) {
  const n = buf.length ? buf[buf.length - 1] : 0;
  if (n >= 1 && n <= 8) {
    let ok = true;
    for (let i = buf.length - n; i < buf.length; i++) if (buf[i] !== n) ok = false;
    if (ok) return buf.subarray(0, buf.length - n);
  }
  return buf;
}

export async function decodeQrc(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('QRC 文件是空的');
  if (raw.startsWith('<')) {
    const lrc = qrcToLrc(raw);
    if (!lrc) throw new Error('QRC XML 里没有时间轴歌词');
    return lrc;
  }
  const hex = raw.replace(/[^0-9a-f]/gi, '');
  if (!hex || hex.length % 2) throw new Error('QRC 密文不是有效的十六进制');
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  if (bytes.length % 8) throw new Error('QRC 密文长度不是 8 的倍数');
  const plain = unpad(tripleDesDecrypt(bytes));
  let xml = '';
  try {
    xml = new TextDecoder('utf-8').decode(await inflate(plain));
  } catch (e) {
    throw new Error(`QRC 解密后无法解压：${e.message || '文件格式不匹配'}`);
  }
  const lrc = qrcToLrc(xml);
  if (!lrc) throw new Error('QRC 没有解析出逐字歌词');
  return lrc;
}
