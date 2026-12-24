/* 琉璃音乐 · Electron preload
 * 只暴露桌面能力（桌面歌词窗口），不向页面暴露 Node。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('liuliDesktop', {
  isDesktop: true,
  pathForFile: file => {
    try { return webUtils.getPathForFile(file) || ''; } catch (e) { return ''; }
  },
  writeTags: (filePath, tags) => ipcRenderer.invoke('tags:write', { path: filePath, tags }),
  getVersion: () => ipcRenderer.invoke('app:version'),
  cacheInfo: () => ipcRenderer.invoke('app:cache-info'),
  clearCache: () => ipcRenderer.invoke('app:cache-clear'),
  setCacheLimit: mb => ipcRenderer.invoke('app:cache-limit', mb),
  checkUpdate: () => ipcRenderer.invoke('app:check-update'),
  downloadUpdate: payload => ipcRenderer.invoke('app:download-update', payload || {}),
  cancelUpdate: () => ipcRenderer.invoke('app:cancel-update'),
  installUpdate: filePath => ipcRenderer.invoke('app:install-update', { path: filePath }),
  onUpdateProgress: cb => {
    ipcRenderer.removeAllListeners('app:update-progress');
    ipcRenderer.on('app:update-progress', (_e, data) => cb(data));
  },
  webdavRequest: payload => ipcRenderer.invoke('webdav:request', payload),
  webdavPutFile: payload => ipcRenderer.invoke('webdav:put-file', payload),
  chooseDownloadDir: () => ipcRenderer.invoke('downloads:choose-dir'),
  defaultDownloadDir: () => ipcRenderer.invoke('downloads:default-dir'),
  saveDownload: payload => ipcRenderer.invoke('downloads:save', payload),
  openDownloadDir: dir => ipcRenderer.invoke('downloads:open-dir', { dir }),
  copyDownload: payload => ipcRenderer.invoke('downloads:copy', payload),
  revealFile: path => ipcRenderer.invoke('downloads:reveal', { path }),
  fetchText: payload => ipcRenderer.invoke('net:fetch-text', typeof payload === 'string' ? { url: payload } : (payload || {})),
  lanInfo: () => ipcRenderer.invoke('net:lan-info'),
  chooseFolder: () => ipcRenderer.invoke('library:choose'),
  scanFolder: folder => ipcRenderer.invoke('library:scan', { folder }),
  readFolderFiles: (folder, paths) => ipcRenderer.invoke('library:read', { folder, paths }),
  watchFolder: folder => ipcRenderer.invoke('library:watch', { folder }),
  unwatchFolder: () => ipcRenderer.invoke('library:unwatch'),
  onLibraryChanged: cb => {
    ipcRenderer.removeAllListeners('library:changed');
    ipcRenderer.on('library:changed', (_e, data) => cb(data));
  },
  onMediaCommand: cb => {
    ipcRenderer.removeAllListeners('media:command');
    ipcRenderer.on('media:command', (_e, cmd) => cb(cmd));
  },
  setMediaState: state => ipcRenderer.send('media:state', state || {}),
  setTrayState: st => ipcRenderer.send('tray:state', st || {}),
  trayStatus: () => ipcRenderer.invoke('desktop:tray-status'),
  presenceConfigure: payload => ipcRenderer.invoke('presence:configure', payload || {}),
  presenceActivity: activity => ipcRenderer.invoke('presence:activity', activity || null),
  presenceStatus: () => ipcRenderer.invoke('presence:status'),
  loginPlatform: platform => ipcRenderer.invoke('account:login', String(platform || '')),
  openLyrics: () => ipcRenderer.invoke('lyrics:open'),
  closeLyrics: () => ipcRenderer.invoke('lyrics:close'),
  setLyricsLock: v => ipcRenderer.invoke('lyrics:lock', !!v),
  sceneToggle: (mode, config) => ipcRenderer.invoke('scene:toggle', String(mode || ''), config || null),
  scenePrefs: prefs => ipcRenderer.invoke('scene:prefs', prefs || {}),
  sceneConfig: (mode, config) => ipcRenderer.invoke('scene:config', String(mode || ''), config || {}),
  sceneClose: () => ipcRenderer.invoke('scene:close'),
  sceneState: () => ipcRenderer.invoke('scene:state'),
  onSceneState: cb => {
    ipcRenderer.removeAllListeners('scene:state');
    ipcRenderer.on('scene:state', (_e, st) => cb(st || {}));
  },
  onSceneConfig: cb => {
    ipcRenderer.removeAllListeners('scene:config');
    ipcRenderer.on('scene:config', (_e, cfg) => cb(cfg || {}));
  },
  onLyricsLock: cb => {
    ipcRenderer.on('lyrics:lock-state', (_e, v) => cb(!!v));
  },
  quickToggle: () => ipcRenderer.invoke('quick:toggle'),
  onQuickRequest: cb => {
    ipcRenderer.removeAllListeners('quick:request-main');
    ipcRenderer.on('quick:request-main', (_e, msg) => cb(msg || {}));
  },
  quickReply: (id, result) => ipcRenderer.send('quick:reply', { id, result }),
  onQuickPlay: cb => {
    ipcRenderer.removeAllListeners('quick:play-main');
    ipcRenderer.on('quick:play-main', (_e, payload) => cb(payload || {}));
  },
  onPluginOpen: cb => {
    ipcRenderer.removeAllListeners('plugin:open');
    ipcRenderer.on('plugin:open', (_e, payload) => cb(payload || {}));
  },
  /* ---- 0.42.0 新增 ---- */
  keepAwake: on => ipcRenderer.invoke('power:keep-awake', !!on),
  remoteEnable: payload => ipcRenderer.invoke('remote:enable', payload || {}),
  remotePush: state => ipcRenderer.send('remote:push', state || {}),
  onRemoteCommand: cb => {
    ipcRenderer.removeAllListeners('remote:cmd');
    ipcRenderer.on('remote:cmd', (_e, payload) => cb(payload || {}));
  },
  fetchBytes: payload => ipcRenderer.invoke('net:fetch-bytes', payload || {}),
  webdavPutBinary: payload => ipcRenderer.invoke('webdav:put-binary', payload || {}),
  readChapters: filePath => ipcRenderer.invoke('tags:chapters', { path: filePath }),
  onWebdavProgress: cb => {
    ipcRenderer.removeAllListeners('webdav:put-progress');
    ipcRenderer.on('webdav:put-progress', (_e, data) => cb(data || {}));
  },
  webdavGetBinary: payload => ipcRenderer.invoke('webdav:get-binary', payload || {})
});
