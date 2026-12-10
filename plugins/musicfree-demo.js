/* MusicFree 兼容示例源 · 单文件 CommonJS 协议
 * 不联网，返回内置示例曲目，用于验证 module.exports / search / getMediaSource。
 */
module.exports = {
  platform: 'MusicFree 示例',
  version: '1.0',
  author: '琉璃音乐',
  supportedSearchType: ['music'],
  search(query, page, type) {
    if (type !== 'music') return { isEnd: true, data: [] };
    const all = [
      { id: 'mf-night', title: '琉璃夜航', artist: 'Liuli Studio', album: 'Liquid', duration: 208, url: './assets/audio/liuli-night.mp3' },
      { id: 'mf-rain', title: '雨幕信号', artist: 'Liuli Studio', album: 'Liquid', duration: 196, url: './assets/audio/liuli-rain.mp3' },
      { id: 'mf-flight', title: '飞行颂歌', artist: 'Liuli Studio', album: 'Liquid', duration: 224, url: './assets/audio/liuli-flight.mp3' }
    ];
    const q = String(query || '').trim().toLowerCase();
    const data = q ? all.filter(x => (x.title + x.artist + x.album).toLowerCase().includes(q)) : all;
    return { isEnd: true, data };
  },
  getMediaSource(item, quality) {
    return { url: item.url, quality: quality || 'standard' };
  },
  getLyric() {
    return { rawLrc: '[00:00.00]MusicFree 示例\n[00:03.00]module.exports 已生效\n[00:06.00]getMediaSource 返回本地音频' };
  }
};
