/* 琉璃音乐 · Electron preload
 * 只暴露桌面能力（桌面歌词窗口），不向页面暴露 Node。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('liuliDesktop', {
  isDesktop: true,
  openLyrics: () => ipcRenderer.invoke('lyrics:open'),
  closeLyrics: () => ipcRenderer.invoke('lyrics:close'),
  setLyricsLock: v => ipcRenderer.invoke('lyrics:lock', !!v),
  onLyricsLock: cb => {
    ipcRenderer.on('lyrics:lock-state', (_e, v) => cb(!!v));
  }
});
