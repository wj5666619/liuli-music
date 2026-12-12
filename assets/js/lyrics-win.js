/* ============================================================
 * 琉璃音乐 · 桌面歌词窗口
 * 通过 BroadcastChannel 与主窗口同步（同一源，Electron 与浏览器都可用）
 * ============================================================ */

const $ = id => document.getElementById(id);
const chan = new BroadcastChannel('liuli-lyrics');

let payload = null;
let recvAt = 0;
let locked = false;
let lastIdx = -2;
let lastTitle = '';

function fmtAccent(a) {
  return `hsl(${a[0]} ${a[1]}% ${a[2]}%)`;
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
  $('dl').dataset.lines = ['triple', 'double', 'single'].includes(s.lines) ? s.lines : 'triple';
  $('dl').dataset.mode = s.mode === 'text' ? 'text' : 'panel';
}

function applyStatic() {
  const p = payload;
  if (!p) return;
  $('dlTitle').textContent = p.title || '未在播放';
  $('dlArtist').textContent = p.artist || '';
  if (p.title !== lastTitle) {
    lastTitle = p.title;
    document.title = p.title ? `${p.title} · 桌面歌词` : '桌面歌词 · 琉璃音乐';
  }

  const cover = $('dlCover');
  if (typeof p.cover === 'string') {
    if (p.cover) {
      if (cover.firstChild && cover.firstChild.tagName === 'IMG') {
        if (cover.firstChild.src !== p.cover) cover.firstChild.src = p.cover;
      } else {
        cover.innerHTML = `<img src="${p.cover}" alt="">`;
      }
    } else {
      cover.innerHTML = '';
    }
  }

  if (Array.isArray(p.accent) && p.accent.length === 3) {
    document.documentElement.style.setProperty('--accent', fmtAccent(p.accent));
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

function tick() {
  if (payload) {
    const p = payload;
    const t = (p.time || 0) - (p.offset || 0) + (p.playing ? (performance.now() - recvAt) / 1000 : 0);
    const lyrics = p.lyrics || [];
    let idx = -1;
    for (let i = 0; i < lyrics.length; i++) {
      if (lyrics[i].t <= t + 0.05) idx = i; else break;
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
      $('lineTr').textContent = tr;
      $('lineTr').style.display = tr ? 'block' : 'none';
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
      && (payload.lyrics && payload.lyrics[0] ? payload.lyrics[0].t : -1) === (m.lyrics && m.lyrics[0] ? m.lyrics[0].t : -1);
    payload = m;
    recvAt = performance.now();
    if (!sameLyrics) lastIdx = -2;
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
