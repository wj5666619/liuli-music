/* ============================================================
 * 琉璃音乐 · 示例音源插件
 * ------------------------------------------------------------
 * 演示插件协议的最小用法，内置两个音源：
 *   1) 本地合成音源：用 Web Audio 现场合成 WAV，完全离线，点开就能听
 *   2) SomaFM 电台：公开网络电台，需要有外网访问能力
 *
 * 插件协议（可直接抄）：
 *   liuli.meta({ name, version, author, desc })   可选，插件元信息
 *   liuli.registerSource({
 *     id, name, desc,                             唯一 id、显示名、说明
 *     list():  Item[]                             返回条目列表（可 async）
 *     search(q): Item[]                           可选，搜索
 *     list 或 search 里每一条 Item：
 *       { id, title, artist, album, url, cover?, duration?, format? }
 *   })
 *
 * 插件在页面里以普通脚本执行（不是沙箱隔离），只装你信任的文件。
 * ============================================================ */

liuli.meta({
  name: '示例音源',
  version: '1.1',
  author: '琉璃音乐',
  desc: '本地合成音 + 公开网络电台，用来演示插件链路'
});

/* ---------- 1. 本地合成音源（离线可用） ---------- */
function writeStr(dv, offset, str) {
  for (let i = 0; i < str.length; i++) dv.setUint8(offset + i, str.charCodeAt(i));
}

function makeWavUrl(seconds, render, sr = 22050) {
  const n = Math.floor(seconds * sr);
  const buf = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(buf);
  writeStr(dv, 0, 'RIFF');
  dv.setUint32(4, 36 + n * 2, true);
  writeStr(dv, 8, 'WAVE');
  writeStr(dv, 12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sr, true);
  dv.setUint32(28, sr * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  writeStr(dv, 36, 'data');
  dv.setUint32(40, n * 2, true);

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let v = render(t) || 0;
    // 头尾各 0.4 秒淡入淡出，避免爆音
    const fade = Math.min(1, t / 0.4, (seconds - t) / 0.4);
    v *= Math.max(0, fade) * 0.32;
    dv.setInt16(44 + i * 2, Math.max(-1, Math.min(1, v)) * 32767, true);
  }
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

const SYNTH = [
  {
    id: 'pad',
    title: '低频垫音',
    artist: '琉璃合成器 · Pad',
    seconds: 8,
    render: t =>
      Math.sin(2 * Math.PI * 110 * t) * 0.6 +
      Math.sin(2 * Math.PI * 164 * t + 1.2) * 0.3 +
      Math.sin(2 * Math.PI * 220 * t + 2.4) * 0.12
  },
  {
    id: 'glass',
    title: '玻璃琶音',
    artist: '琉璃合成器 · Arp',
    seconds: 7,
    render: t => {
      const notes = [523.25, 659.25, 783.99, 1046.5];
      const step = Math.floor(t * 2) % notes.length;
      const local = (t * 2) % 1;
      const env = Math.max(0, 1 - local * 1.6);
      return Math.sin(2 * Math.PI * notes[step] * t) * env;
    }
  },
  {
    id: 'wash',
    title: '夜航底噪',
    artist: '琉璃合成器 · Noise',
    seconds: 9,
    render: t => {
      let n = 0;
      for (let k = 1; k <= 5; k++) n += Math.sin(2 * Math.PI * 60 * k * t + k) / k;
      return n * 0.5 + Math.sin(2 * Math.PI * 0.25 * t) * 0.15;
    }
  }
];

/* 生成的 blob URL 缓存住，避免每次刷新音源都重新合成 */
const synthUrls = {};
function synthUrl(s) {
  if (!synthUrls[s.id]) synthUrls[s.id] = makeWavUrl(s.seconds, s.render);
  return synthUrls[s.id];
}

liuli.registerSource({
  id: 'synth',
  name: '本地合成音源',
  desc: '离线可用 · 3 条现场合成的音轨',

  async list() {
    return SYNTH.map(s => ({
      id: s.id,
      title: s.title,
      artist: s.artist,
      album: '插件合成',
      url: synthUrl(s),
      duration: s.seconds,
      format: 'WAV'
    }));
  },

  async search(q) {
    const key = String(q || '').trim().toLowerCase();
    const items = await this.list();
    return items.filter(t => (t.title + t.artist).toLowerCase().includes(key));
  }
});

/* ---------- 2. SomaFM 公开网络电台 ---------- */
const STATIONS = [
  { id: 'groovesalad', title: 'Groove Salad', tag: '氛围 · 缓拍', url: 'https://ice1.somafm.com/groovesalad-128-mp3', cover: 'https://somafm.com/img3/groovesalad-400.jpg' },
  { id: 'lush', title: 'Lush', tag: '梦幻流行 · 女声', url: 'https://ice1.somafm.com/lush-128-mp3', cover: 'https://somafm.com/img3/lush-400.jpg' },
  { id: 'spacestation', title: 'Space Station Soma', tag: '太空环境音', url: 'https://ice1.somafm.com/spacestation-128-mp3', cover: 'https://somafm.com/img3/spacestation-400.jpg' },
  { id: 'dronezone', title: 'Drone Zone', tag: '低频 · 长音', url: 'https://ice1.somafm.com/dronezone-128-mp3', cover: 'https://somafm.com/img3/dronezone-400.jpg' },
  { id: 'indiepop', title: 'Indie Pop Rocks', tag: '独立流行', url: 'https://ice1.somafm.com/indiepop-128-mp3', cover: 'https://somafm.com/img3/indiepop-400.jpg' },
  { id: 'beatblender', title: 'Beat Blender', tag: '深层浩室 · 缓拍', url: 'https://ice1.somafm.com/beatblender-128-mp3', cover: 'https://somafm.com/img3/beatblender-400.jpg' }
];

liuli.registerSource({
  id: 'soma',
  name: 'SomaFM 电台',
  desc: '公开网络电台 · 需要外网访问',

  async list() {
    return STATIONS.map(s => ({
      id: s.id,
      title: s.title,
      artist: 'SomaFM · ' + s.tag,
      album: '公开网络电台',
      url: s.url,
      cover: s.cover,
      format: 'MP3 流（128k）'
    }));
  },

  async search(q) {
    const key = String(q || '').trim().toLowerCase();
    return STATIONS.filter(s => (s.title + ' ' + s.tag).toLowerCase().includes(key))
      .map(s => ({
        id: s.id,
        title: s.title,
        artist: 'SomaFM · ' + s.tag,
        album: '公开网络电台',
        url: s.url,
        cover: s.cover,
        format: 'MP3 流（128k）'
      }));
  }
});
