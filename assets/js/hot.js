/* ============================================================
 * 琉璃音乐 · hot.js
 * 华语热歌榜（网易云音乐「热歌榜」快照）。
 *
 * 只保存歌曲元数据，不下载、不打包任何版权录音。
 * 播放时交给用户自行安装的 MusicFree 音源插件解析；没有插件时
 * 会提示先装音源，而不是假装本地已有这首歌。
 * ============================================================ */

export const HOT_CHART = {
  version: 1,
  key: 'netease-hot-3778678',
  name: '华语热歌榜 · Top 10',
  source: '网易云音乐 · 热歌榜',
  sourceUrl: 'https://music.163.com/#/discover/toplist?id=3778678',
  updatedAt: '2026-12-10',
  tracks: [
    { id: 287398, title: '我不难过', artist: '孙燕姿', album: '未完成', duration: 320, cover: 'https://p1.music.126.net/Pzxy6py26NgNmhJjYMf2RQ==/109951169724216323.jpg' },
    { id: 1973665667, title: '海屿你', artist: '马也_Crabbit', album: '海屿你', duration: 296, cover: 'https://p1.music.126.net/Enhy6dPn4gpyqrKhVEQvgA==/109951170483249998.jpg' },
    { id: 1842728629, title: '如果呢', artist: '郑润泽', album: '如果呢', duration: 258, cover: 'https://p1.music.126.net/-xMsNLpquZTmMZlIztTgHg==/109951165953469081.jpg' },
    { id: 3462903358, title: '成全', artist: '江辰', album: '成全', duration: 221, cover: 'https://p1.music.126.net/KEyTobXu64eE_5XKe1Wtsw==/109951174306188045.jpg' },
    { id: 2041026502, title: '愿与愁', artist: '林俊杰', album: '愿与愁', duration: 232, cover: 'https://p1.music.126.net/vtnI8JpimWnZSzkXdmIB3w==/109951168558210782.jpg' },
    { id: 1851652156, title: '忘不掉的你', artist: 'h3R3', album: '忘不掉的你', duration: 172, cover: 'https://p1.music.126.net/4BCskpY6Rmm-QReHnY8W6Q==/109951166071009318.jpg' },
    { id: 2741144144, title: '99', artist: 'TizzyT', album: '99', duration: 282, cover: 'https://p1.music.126.net/D-kiZM7mbHrqdB6X8Yoi8Q==/109951171947326885.jpg' },
    { id: 2163210456, title: '两 难', artist: '加木', album: '两 难', duration: 170, cover: 'https://p1.music.126.net/Qvenb5t_hL37b7hRfscjaw==/109951169686160429.jpg' },
    { id: 2600493765, title: '恋人', artist: '李荣浩', album: '黑马', duration: 276, cover: 'https://p1.music.126.net/0bk3Iqe2OZGBH2Iuyx7RzA==/109951170045577565.jpg' },
    { id: 167691, title: '天龙八部之宿敌', artist: '许嵩', album: '天龙八部之宿敌', duration: 263, cover: 'https://p1.music.126.net/Ezo6K3rPFowvnkDtxf-w6Q==/109951172321459335.jpg' }
  ]
};

function coverURL(url) {
  const clean = String(url || '').replace(/^http:\/\//i, 'https://');
  return clean ? `${clean}${clean.includes('?') ? '&' : '?'}param=400y400` : '';
}

/** 生成可直接放进歌单的在线曲目快照（不含任何音频文件） */
export function buildHotTracks() {
  const addedAt = Date.now();
  return HOT_CHART.tracks.map((t, i) => {
    const cover = coverURL(t.cover);
    return {
      id: `hot-${HOT_CHART.key}-${t.id}`,
      title: t.title,
      artist: t.artist,
      album: t.album,
      year: '2026',
      duration: t.duration,
      cover,
      colors: null,
      sourceId: '',
      sourceName: HOT_CHART.source,
      platform: 'netease',
      needsResolve: true,
      mfItem: {
        id: String(t.id),
        songId: String(t.id),
        platform: 'netease',
        title: t.title,
        artist: t.artist,
        album: t.album,
        artwork: cover,
        duration: t.duration
      },
      pageUrl: `https://music.163.com/song?id=${t.id}`,
      remote: true,
      addedAt: addedAt + i
    };
  });
}
