/* 琉音 · 快速切歌小窗 preload：只暴露小窗需要的三个能力 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('liuliQuick', {
  request: (type, payload) => ipcRenderer.invoke('quick:request', { type: String(type || ''), payload: payload || {} }),
  play: payload => ipcRenderer.send('quick:play', payload || {}),
  hide: () => ipcRenderer.send('quick:hide'),
  onShow: cb => {
    ipcRenderer.removeAllListeners('quick:show');
    ipcRenderer.on('quick:show', () => cb());
  }
});
