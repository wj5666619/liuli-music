/* ============================================================
 * 琉璃音乐 · demo.js
 * 内置原创曲目：十首程序合成的器乐（无第三方录音/采样），
 * 随应用一起分发，首次打开自动入库，也可手动“载入内置音乐”。
 * ============================================================ */

import { uid } from './core.js';

/** 曲目清单；音频、歌词、封面都在 assets 下，离线可用 */
export const BUILTIN = [
  {
    file: 'liuli-night', title: '琉璃夜色', album: '内置 · 夜色章',
    mood: '氛围 / 夜色', cover: 'assets/covers/night-cover.jpg',
    colors: { accent: [264, 62, 58], accent2: [292, 70, 62] }
  },
  {
    file: 'liuli-rain', title: '雨后玻璃', album: '内置 · 夜色章',
    mood: 'Lo-fi / 雨', cover: 'assets/covers/rain-cover.jpg',
    colors: { accent: [174, 45, 52], accent2: [196, 50, 60] }
  },
  {
    file: 'liuli-flight', title: '夜航', album: '内置 · 远行章',
    mood: '合成器 / 夜行', cover: 'assets/covers/flight-cover.jpg',
    colors: { accent: [196, 70, 55], accent2: [168, 65, 58] }
  },
  {
    file: 'liuli-sea', title: '玻璃海', album: '内置 · 远行章',
    mood: 'Chill / 海', cover: 'assets/covers/sea-cover.jpg',
    colors: { accent: [176, 55, 62], accent2: [198, 60, 66] }
  },
  {
    file: 'liuli-morning', title: '晨雾电台', album: '内置 · 清晨章',
    mood: 'Lo-fi / 清晨', cover: 'assets/covers/morning-cover.jpg',
    colors: { accent: [22, 72, 66], accent2: [40, 70, 68] }
  },
  {
    file: 'liuli-stardust', title: '星尘回声', album: '内置 · 星尘章',
    mood: '氛围 / 星尘', cover: 'assets/covers/stardust-cover.jpg',
    colors: { accent: [280, 55, 50], accent2: [315, 60, 60] }
  },
  {
    file: 'liuli-alley', title: '雨巷来信', album: '内置 · 雨巷章',
    mood: 'Lo-fi / 雨巷', cover: 'assets/covers/alley-cover.jpg',
    colors: { accent: [174, 48, 55], accent2: [196, 52, 62] }
  },
  {
    file: 'liuli-tide', title: '潮汐明信片', album: '内置 · 潮汐章',
    mood: 'Chill / 潮汐', cover: 'assets/covers/tide-cover.jpg',
    colors: { accent: [198, 62, 58], accent2: [176, 58, 64] }
  },
  {
    file: 'liuli-neon', title: '霓虹走廊', album: '内置 · 霓虹章',
    mood: 'Synthwave / 城市夜', cover: 'assets/covers/neon-cover.jpg',
    colors: { accent: [290, 65, 56], accent2: [210, 75, 62] }
  },
  {
    file: 'liuli-pine', title: '松间风', album: '内置 · 山野章',
    mood: 'Ambient / 山野', cover: 'assets/covers/pine-cover.jpg',
    colors: { accent: [138, 35, 48], accent2: [160, 38, 56] }
  }
];

const DURATION = 48;

async function fetchBlob(url) {
  const res = await fetch(url, { cache: 'force-cache' });
  if (!res.ok) throw new Error(`内置资源缺失：${url}（${res.status}）`);
  return res.blob();
}

/** 载入内置曲目，返回可直接入库的完整 track 对象 */
export async function buildDemoTracks(onProgress = () => {}) {
  const out = [];
  for (let i = 0; i < BUILTIN.length; i++) {
    const d = BUILTIN[i];
    onProgress(i, BUILTIN.length, d.title);
    const [audio, cover, lrcRes] = await Promise.all([
      fetchBlob(`assets/audio/${d.file}.mp3`),
      fetchBlob(d.cover),
      fetch(`assets/audio/${d.file}.lrc`, { cache: 'force-cache' })
    ]);
    const name = `${d.title}.mp3`;
    const file = new File([audio], name, { type: 'audio/mpeg', lastModified: 1700000000000 });
    const lrc = lrcRes.ok ? await lrcRes.text() : '';
    out.push({
      id: uid(),
      name,
      path: `builtin/${name}`,
      size: file.size,
      lastModified: file.lastModified,
      title: d.title,
      artist: 'Liuli Studio',
      album: d.album,
      year: '2026',
      duration: DURATION,
      format: 'MP3',
      addedAt: Date.now() - i * 1000,
      fav: false,
      plays: 0,
      lastPlayed: 0,
      lrcOffset: 0,
      lrc,
      cover,
      colors: d.colors,
      file,
      demo: true,
      builtin: true,
      mood: d.mood
    });
  }
  onProgress(BUILTIN.length, BUILTIN.length, '');
  return out;
}
