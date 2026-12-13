/* ============================================================
 * 琉璃音乐 · 桌面歌词窗口
 * 通过 BroadcastChannel 与主窗口同步（同一源，Electron 与浏览器都可用）
 * ============================================================ */

const $ = id => document.getElementById(id);
const chan = new BroadcastChannel('liuli-lyrics');
const SCENE_QUERY = new URLSearchParams(location.search).get('scene');
const SCENE_MODE = ['game', 'listen'].includes(SCENE_QUERY) ? SCENE_QUERY : '';
let payload = null;
let recvAt = 0;
let locked = false;
let lastIdx = -2;
let sceneLastIdx = -2;
let lastTitle = '';

if (SCENE_MODE) {
  document.body.dataset.scene = SCENE_MODE;
  $('scene').hidden = false;
  $('sceneBadge').textContent = SCENE_MODE === 'game' ? '游戏模式' : '听歌模式';
  $('sceneHint').textContent = SCENE_MODE === 'game' ? 'Ctrl+Alt+G 退出游戏模式' : 'Ctrl+Alt+M 退出听歌模式';
  document.title = SCENE_MODE === 'game' ? '游戏歌词 · 琉璃音乐' : '听歌歌词 · 琉璃音乐';
}

function fmtAccent(a) {
  return `hsl(${a[0]} ${a[1]}% ${a[2]}%)`;
}

function hslToRgbTriple(h, s, l) {
  s = Number(s) / 100;
  l = Number(l) / 100;
  const k = n => (n + Number(h) / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return `${Math.round(f(0) * 255)}, ${Math.round(f(8) * 255)}, ${Math.round(f(4) * 255)}`;
}

const LYRICS_COLORS = { white: '#f4f6fb', warm: '#ffd8a8', mint: '#9fe8d8', rose: '#ffb3d9' };

function applyLyricsStyle(p) {
  const s = p.style || {};
  const size = Math.min(64, Math.max(20, Number(s.fontSize) || 34));
  const opacity = Math.min(1, Math.max(0.35, Number(s.opacity) || 1));
  const root = document.body.style;
  root.setProperty('--lyr-font', `${size}px`);
  root.setProperty('--lyr-opacity', opacity);
  root.setProperty('--lyr-accent', s.color && s.color !== 'accent' ? (LYRICS_COLORS[s.color] || '#f4f6fb') : 'var(--accent)');
  const strokeColor = /^#[0-9a-f]{6}$/i.test(String(s.strokeColor || '')) ? String(s.strokeColor) : '#0b0d12';
  root.setProperty('--lyr-stroke-width', s.stroke === true ? '0.65px' : '0px');
  root.setProperty('--lyr-stroke-color', strokeColor);
  document.body.dataset.lyrStroke = s.stroke === true ? '1' : '0';
  $('dl').dataset.lines = ['triple', 'double', 'single'].includes(s.lines) ? s.lines : 'triple';
  $('dl').dataset.mode = s.mode === 'text' ? 'text' : 'panel';
}

function setCoverHost(host, src) {
  if (!host) return;
  if (src) {
    if (host.firstChild && host.firstChild.tagName === 'IMG') {
      if (host.firstChild.getAttribute('src') !== src) host.firstChild.src = src;
    } else {
      host.innerHTML = `<img src="${escapeHtml(src)}" alt="">`;
    }
  } else {
    host.innerHTML = '';
  }
}

function applyStatic() {
  const p = payload;
  if (!p) return;
  $('dlTitle').textContent = p.title || '未在播放';
  $('dlArtist').textContent = p.artist || '';
  if (p.title !== lastTitle) {
    lastTitle = p.title;
    const suffix = SCENE_MODE === 'game' ? '游戏歌词' : SCENE_MODE === 'listen' ? '听歌歌词' : '桌面歌词';
    document.title = p.title ? `${p.title} · ${suffix}` : `${suffix} · 琉璃音乐`;
  }

  if (typeof p.cover === 'string') {
    setCoverHost($('dlCover'), p.cover);
    if (SCENE_MODE) setCoverHost($('sceneCover'), p.cover);
  }
  if (SCENE_MODE) {
    $('sceneTitle').textContent = p.title || '未在播放';
    $('sceneArtist').textContent = p.artist || '';
  }

  if (Array.isArray(p.accent) && p.accent.length === 3) {
    document.documentElement.style.setProperty('--accent', fmtAccent(p.accent));
    document.documentElement.style.setProperty('--accent-rgb', hslToRgbTriple(p.accent[0], p.accent[1], p.accent[2]));
    const a2 = [(p.accent[0] + 42) % 360, p.accent[1], Math.min(70, p.accent[2] + 8)];
    document.documentElement.style.setProperty('--accent-2', fmtAccent(a2));
  }
  if (p.theme) document.documentElement.dataset.theme = p.theme;
  applyLyricsStyle(p);

  const use = $('dlToggle').querySelector('svg');
  if (use) {
    use.innerHTML = p.playing
      ? '<rect x="7.5" y="5.5" width="3" height="13" rx="1"/><rect x="13.5" y="5.5" width="3" height="13" rx="1"/>'
      : '<path d="M8 5v14l10-7z"/>';
    use.style.fill = 'currentColor';
    use.style.stroke = 'none';
  }
}

function fillLine(el, lyric) {
  if (!lyric) { el.textContent = ''; el.className = 'kara'; return; }
  if (lyric.words?.length) {
    el.className = 'kara words';
    el.innerHTML = lyric.words.map(w => `<span class="word" data-wt="${Number(w.t).toFixed(3)}">${escapeHtml(w.text)}</span>`).join('');
  } else {
    el.className = 'kara';
    el.textContent = lyric.text || '';
  }
}

function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function paintWords(el, t) {
  const words = [...el.querySelectorAll('.word')];
  if (!words.length) return;
  let last = -1;
  words.forEach((w, i) => { if (Number(w.dataset.wt) <= t + 0.03) last = i; });
  words.forEach((w, i) => {
    w.classList.toggle('done', i <= last);
    w.classList.toggle('cur', i === last);
  });
}

function fmtTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${String(r).padStart(2, '0')}`;
}

function fillSceneLine(el, lyric) {
  if (!lyric) { el.textContent = ''; el.className = 'scene-kara'; return; }
  if (lyric.words?.length) {
    el.className = 'scene-kara words';
    el.innerHTML = lyric.words.map(w => `<span class="word" data-wt="${Number(w.t).toFixed(3)}">${escapeHtml(w.text)}</span>`).join('');
  } else {
    el.className = 'scene-kara';
    el.textContent = lyric.text || '';
  }
}

function paintScene(p, t, lyrics, idx) {
  const scene = $('scene');
  if (!scene || scene.hidden) return;
  const no = !lyrics.length;
  scene.classList.toggle('no-lyrics', no);
  const cur = idx >= 0 ? lyrics[idx] : null;
  const shown = cur || lyrics[0];
  const next = idx < 0 ? lyrics[1] : lyrics[idx + 1];

  if (no) {
    if (sceneLastIdx !== -3) {
      sceneLastIdx = -3;
      $('scenePrev').textContent = '';
      $('sceneNext').textContent = '';
      fillSceneLine($('sceneCur'), null);
      $('sceneCur').textContent = p.hasTrack ? '♪ ' + (p.title || '') : '在主窗口里选一首歌';
      $('sceneTr').textContent = '';
      $('sceneTr').style.display = 'none';
      $('sceneCur').style.setProperty('--p', '0%');
    }
  } else if (idx !== sceneLastIdx) {
    sceneLastIdx = idx;
    $('scenePrev').textContent = idx > 0 ? lyrics[idx - 1].text : '';
    fillSceneLine($('sceneCur'), shown || { text: '♪ ' + (p.title || '') });
    $('sceneCur').style.setProperty('--p', '0%');
    const tr = p.trans && shown && shown.tr ? shown.tr : '';
    const roma = p.roma && shown && shown.roma ? shown.roma : '';
    const harmony = shown && shown.harmony ? `和声·${shown.harmony}` : '';
    const extra = [tr, roma, harmony].filter(Boolean).join(' · ');
    $('sceneTr').textContent = extra;
    $('sceneTr').style.display = extra ? 'block' : 'none';
    $('sceneNext').textContent = next ? next.text : '';
  }

  const duration = Number(p.duration) || 0;
  const clock = Math.max(0, duration ? Math.min(duration, t) : t);
  $('sceneClock').textContent = `${fmtTime(clock)} / ${fmtTime(duration)}`;
  $('sceneFill').style.width = duration ? `${Math.max(0, Math.min(100, (clock / duration) * 100)).toFixed(2)}%` : '0%';

  if (cur) {
    const end = next ? next.t : cur.t + Math.max(2.5, (duration - cur.t) || 3);
    const span = Math.max(0.6, end - cur.t);
    if (cur.words?.length) paintWords($('sceneCur'), t);
    else {
      const progress = Math.max(0, Math.min(1, (t - cur.t) / span));
      $('sceneCur').style.setProperty('--p', (progress * 100).toFixed(1) + '%');
    }
  }
}

function tick() {
  if (payload) {
    const p = payload;
    const t = (p.time || 0) - (p.offset || 0) + (p.playing ? (performance.now() - recvAt) / 1000 : 0);
    const lyrics = p.lyrics || [];
    let idx = -1;
    for (let i = 0; i < lyrics.length; i++) {
      if (lyrics[i].t <= t + 0.05) idx = i; else break;
    }

    if (SCENE_MODE) {
      paintScene(p, t, lyrics, idx);
      requestAnimationFrame(tick);
      return;
    }

    const dl = $('dl');
    if (!lyrics.length) {
      dl.classList.add('no-lyrics');
      $('linePrev').textContent = '';
      $('lineNext').textContent = '';
      $('lineCur').className = 'kara';
      $('lineCur').textContent = p.hasTrack ? '♪ ' + (p.title || '') : '在主窗口里选一首歌';
      $('lineTr').textContent = '';
      $('lineTr').style.display = 'none';
      $('lineCur').style.setProperty('--p', '0%');
      lastIdx = -2;
      requestAnimationFrame(tick);
      return;
    }
    dl.classList.remove('no-lyrics');

    if (idx !== lastIdx) {
      lastIdx = idx;
      const cur = lyrics[idx];
      const upcoming = idx < 0 ? lyrics[0] : null;
      const next = idx < 0 ? lyrics[1] : lyrics[idx + 1];
      const shown = cur || upcoming;
      $('linePrev').textContent = idx > 0 ? lyrics[idx - 1].text : '';
      fillLine($('lineCur'), shown || { text: '♪ ' + (p.title || '') });
      const tr = p.trans && shown && shown.tr ? shown.tr : '';
      const roma = p.roma && shown && shown.roma ? shown.roma : '';
      const harmony = shown && shown.harmony ? `和声·${shown.harmony}` : '';
      const extra = [tr, roma, harmony].filter(Boolean).join(' · ');
      $('lineTr').textContent = extra;
      $('lineTr').style.display = extra ? 'block' : 'none';
      $('lineNext').textContent = next ? next.text : '';
    }

    if (idx >= 0) {
      const cur = lyrics[idx];
      const next = lyrics[idx + 1];
      const end = next ? next.t : cur.t + Math.max(2.5, ((p.duration || 0) - cur.t) || 3);
      const span = Math.max(0.6, end - cur.t);
      if (cur.words?.length) paintWords($('lineCur'), t);
      else {
        const progress = Math.max(0, Math.min(1, (t - cur.t) / span));
        $('lineCur').style.setProperty('--p', (progress * 100).toFixed(1) + '%');
      }
    }
  }
  requestAnimationFrame(tick);
}

chan.onmessage = e => {
  const m = e.data || {};
  if (m.type === 'state') {
    const sameLyrics = payload
      && payload.title === m.title
      && (payload.lyrics ? payload.lyrics.length : 0) === (m.lyrics ? m.lyrics.length : 0)
      && payload.trans === m.trans
      && payload.roma === m.roma
      && (payload.lyrics && payload.lyrics[0] ? payload.lyrics[0].t : -1) === (m.lyrics && m.lyrics[0] ? m.lyrics[0].t : -1);
    payload = m;
    recvAt = performance.now();
    if (!sameLyrics) { lastIdx = -2; sceneLastIdx = -2; }
    applyStatic();
  }
  if (m.type === 'closed') { /* 主窗口关闭 */ }
};

chan.postMessage({ type: 'hello' });
requestAnimationFrame(tick);

document.querySelectorAll('[data-cmd]').forEach(btn => {
  btn.addEventListener('click', () => {
    const cmd = btn.dataset.cmd;
    if (cmd === 'close') {
      if (window.liuliDesktop && window.liuliDesktop.closeLyrics) window.liuliDesktop.closeLyrics();
      else window.close();
      return;
    }
    if (cmd === 'lock') {
      if (!window.liuliDesktop || !window.liuliDesktop.setLyricsLock) return;
      locked = !locked;
      window.liuliDesktop.setLyricsLock(locked);
      $('dl').classList.toggle('locked', locked);
      $('dlHint').textContent = locked ? '已锁定：鼠标穿透，按 Ctrl+Alt+L 解除' : '拖住这块面板可以移动';
      return;
    }
    chan.postMessage({ type: 'cmd', cmd });
  });
});

if (window.liuliDesktop && window.liuliDesktop.onLyricsLock) {
  window.liuliDesktop.onLyricsLock(v => {
    locked = !!v;
    $('dl').classList.toggle('locked', locked);
    $('dlHint').textContent = locked ? '已锁定：鼠标穿透，按 Ctrl+Alt+L 解除' : '拖住这块面板可以移动';
  });
}

window.addEventListener('beforeunload', () => {
  try { chan.postMessage({ type: 'closed' }); } catch (e) { /* ignore */ }
});
