const quick = window.liuliQuick;
const $ = id => document.getElementById(id);
const BATCH = 10;
const state = { total: 0, currentIndex: -1, currentId: '', start: 0, loaded: [], loading: false, ended: false, active: -1, snapshotAt: 0 };
let loadSeq = 0;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmt(t) {
  const n = Math.max(0, Number(t) || 0);
  return `${Math.floor(n / 60)}:${String(Math.floor(n % 60)).padStart(2, '0')}`;
}
function coverHtml(item, cls) {
  if (item?.cover) return `<img src="${esc(item.cover)}" alt="" draggable="false">`;
  return `<span>${cls === 'big' ? '♪' : '♫'}</span>`;
}
function modeLabel(mode) {
  return { list: '列表循环', one: '单曲循环', shuffle: '随机播放' }[mode] || '列表循环';
}
function setHeader(snap) {
  const cur = snap?.current || null;
  if (cur) {
    $('quickAvatar').innerHTML = coverHtml(cur, 'big');
    $('quickKicker').textContent = snap?.playing ? '正在播放' : '已暂停';
    $('quickTitle').textContent = cur.title || '未在播放';
    $('quickArtist').textContent = [cur.artist, cur.album].filter(Boolean).join(' · ') || '未知歌手';
  } else {
    $('quickAvatar').innerHTML = '<span class="quick-note">♪</span>';
    $('quickKicker').textContent = '快速切歌';
    $('quickTitle').textContent = '未在播放';
    $('quickArtist').textContent = '队列为空时先从曲库播放一首';
  }
  $('quickMode').textContent = modeLabel(snap?.mode);
  paintStat();
}
function paintStat() {
  const n = state.total || 0;
  const pos = state.currentIndex >= 0 ? state.currentIndex + 1 : 0;
  $('quickStat').textContent = n ? `队列 ${n} 首 · 当前 ${pos}` : '队列 0 首';
}
function paintFoot() {
  const foot = $('quickFoot');
  if (!state.total) { foot.textContent = '队列为空'; foot.classList.add('done'); return; }
  if (state.start + state.loaded.length >= state.total) { foot.textContent = '已到队列末尾'; foot.classList.add('done'); return; }
  foot.classList.remove('done');
  foot.textContent = state.loading ? '正在加载 10 首…' : '继续下滑加载 10 首';
}
function emptyState() {
  $('quickList').innerHTML = `<div class="quick-empty"><strong>队列还是空的</strong><span>先在主界面播放一首，或者在歌单里点“播放全部”。</span></div>`;
}
function rowHtml(item) {
  const current = item.id === state.currentId || item.index === state.currentIndex;
  const active = item.index === state.active;
  return `<div class="quick-row${current ? ' current playing' : ''}${active ? ' active' : ''}" data-index="${item.index}" data-id="${esc(item.id)}" role="button" tabindex="-1">
    <div class="quick-row-cover">${coverHtml(item)}</div>
    <div class="quick-row-meta"><div class="quick-row-title">${esc(item.title || '未知曲目')}</div><div class="quick-row-artist">${esc(item.artist || '未知歌手')}</div></div>
    <div class="quick-row-time">${item.duration ? fmt(item.duration) : ''}</div>
  </div>`;
}
function bindRows() {
  $('quickList').querySelectorAll('.quick-row').forEach(row => {
    row.onclick = () => playRow(Number(row.dataset.index));
  });
}
function playRow(index) {
  const item = state.loaded.find(x => x.index === index);
  if (!item) return;
  if (window.liuliQuick?.play) window.liuliQuick.play({ id: item.id, index: item.index });
}
function paintActive(index) {
  state.active = index;
  $('quickList').querySelectorAll('.quick-row').forEach(row => {
    row.classList.toggle('active', Number(row.dataset.index) === index);
  });
}
function moveActive(dir) {
  if (!state.loaded.length) return;
  let i = state.loaded.findIndex(x => x.index === state.active);
  if (i < 0) i = state.loaded.findIndex(x => x.index === state.currentIndex);
  i = Math.max(0, Math.min(state.loaded.length - 1, i + dir));
  paintActive(state.loaded[i].index);
  $('quickList').querySelector(`[data-index="${state.loaded[i].index}"]`)?.scrollIntoView({ block: 'nearest' });
}

async function loadMore() {
  if (!quick || state.loading || state.ended) return;
  if (state.total && state.start + state.loaded.length >= state.total) { state.ended = true; paintFoot(); return; }
  state.loading = true;
  paintFoot();
  const seq = ++loadSeq;
  let res = null;
  try {
    res = await quick.request('batch', { start: state.start + state.loaded.length, limit: BATCH });
  } catch (e) { res = null; }
  if (seq !== loadSeq) return;
  state.loading = false;
  if (!res || !Array.isArray(res.items) || !res.items.length) {
    state.ended = true;
    paintFoot();
    return;
  }
  state.total = Number(res.total) || state.total;
  for (const item of res.items) {
    if (!state.loaded.some(x => x.index === item.index)) state.loaded.push(item);
  }
  if ($('quickList').querySelector('.quick-empty')) $('quickList').innerHTML = '';
  $('quickList').insertAdjacentHTML('beforeend', res.items.map(rowHtml).join(''));
  bindRows();
  paintStat();
  paintFoot();
  if (!state.active) {
    const cur = state.loaded.find(x => x.index === state.currentIndex);
    state.active = cur ? cur.index : 0;
  }
  // 首次打开时把当前曲目滚到中间，但不要打断用户已经开始的滚动。
  if (state.loaded.length <= BATCH * 2) {
    const curRow = $('quickList').querySelector(`[data-index="${state.currentIndex}"]`);
    if (curRow) curRow.scrollIntoView({ block: 'center' });
  }
  if (state.start + state.loaded.length < state.total && $('quickList').scrollHeight <= $('quickList').clientHeight + 8) {
    await loadMore();
  }
}

async function refreshSnapshot(initial = false) {
  if (!quick) return;
  let snap = null;
  try { snap = await quick.request('snapshot', {}); } catch (e) { snap = null; }
  if (!snap) return;
  const beforeId = state.currentId;
  state.total = Number(snap.total) || 0;
  state.currentIndex = Number.isFinite(Number(snap.index)) ? Number(snap.index) : -1;
  state.currentId = snap.current?.id || '';
  setHeader(snap);
  if (initial || (!state.loaded.length && state.total)) {
    state.start = Math.max(0, (state.currentIndex >= 0 ? state.currentIndex : 0) - 2);
    $('quickList').innerHTML = '';
    state.loaded = [];
    state.ended = false;
    state.active = state.currentIndex;
    if (state.total) await loadMore();
    else emptyState();
    paintFoot();
    return;
  }
  if (state.currentId !== beforeId) {
    $('quickList').querySelectorAll('.quick-row').forEach(row => {
      const on = row.dataset.id === state.currentId;
      row.classList.toggle('current', on);
      row.classList.toggle('playing', on);
    });
    state.active = state.currentIndex;
    const curRow = $('quickList').querySelector(`[data-index="${state.currentIndex}"]`);
    curRow?.scrollIntoView({ block: 'nearest' });
  }
}

function closePanel() {
  try { window.liuliQuick?.hide(); } catch (e) { /* ignore */ }
}

$('quickClose').onclick = e => { e.stopPropagation(); closePanel(); };
$('quickList').onwheel = () => { /* 滚动事件由 scroll 统一处理 */ };
$('quickList').onscroll = () => {
  const el = $('quickList');
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 74) loadMore();
};
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { e.preventDefault(); closePanel(); return; }
  if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(1); return; }
  if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(-1); return; }
  if (e.key === 'Enter') { e.preventDefault(); playRow(state.active); }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshSnapshot(false); });

window.liuliQuick?.onShow?.(() => { refreshSnapshot(true); });
(async () => {
  await refreshSnapshot(true);
  setInterval(() => { if (!document.hidden) refreshSnapshot(false); }, 2600);
})();
