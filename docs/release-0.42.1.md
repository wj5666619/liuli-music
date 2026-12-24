# 琉音 0.42.1

**这是一个修复版，必须装。** 0.42.0 里点歌全部没反应，根因是扩展包把 `loadTrack` 的原函数另存在 `_loadTrackExt`，调用时却写成了 `_loadTrack`，于是每次点歌都抛 `ReferenceError: _loadTrack is not defined`——异常发生在播放链路最外层，表现就是「点了没反应、全部失效」。0.42.1 修掉了这个错，并把包装改成**旁路式**：CUE 分段的收尾逻辑挂在原播放的 Promise 之后，原逻辑照常返回，即使以后这里再出错，也不会把播放拖死。

## 修复内容

- `assets/js/app.js`：`loadTrack` 包装重写为「同步返回原 Promise + 旁路 seek」；修正 `_loadTrack` → `_loadTrackExt`；CUE 的 File 惰性重建改为 Promise 旁路，失败不影响播放。
- 版本号同步：桌面 `0.42.1`、Android `versionCode 4201`、iOS `MARKETING_VERSION 0.42.1`、`sw.js` 缓存名 `liuli-shell-0.42.1`。
- 官网、Release、手机更新清单跟着改到 0.42.1。

## 验证记录（本次真窗口）

- 修复前复现：点列表任意一首 → 控制台 `Uncaught (in promise) ReferenceError: _loadTrack is not defined at Gl (app.min.js)`，`<audio>` 的 `src` 为空、`paused=true`。
- 修复后同一操作：控制台异常 0 条；导入 3 秒测试音后点列表，`<audio>` 状态 `paused=false`、`readyState=4`、`currentTime` 0 → 1.44 s 正常推进、`duration=3`。
- 启动烟测：`__liuliBooted=true`、`__liuliExt.version=0.42.1`。

## 0.42.0 带来的能力（本版全部可用）

**拼音首字母搜索**：搜索框同时认原文和拼音首字母，`zg` / `zgf` / `zhongguo` 都能搜到「中国风」，`qlx` 找到《七里香》。20,902 字首字母表（`assets/js/pinyin-init.js`，21 KB）按需加载，不进主包。

**列表 A–Z 索引条**：列表超过 24 首、窗口宽于 760px 时出现，本列表没有的字母淡化，点一下滚到该字母第一首；手机端自动隐藏。

**播放时阻止休眠**：`powerSaveBlocker('prevent-display-sleep')` 挡屏保与自动睡眠，暂停、播完、睡眠定时立刻释放；网页端退化为 Screen Wake Lock。

**手机遥控**：桌面端开一个只管遥控页的局域网端口（默认 45123，占用自动 +1），手机浏览器打开 `http://电脑IP:45123/remote`，输 6 位 PIN 控制上一首 / 播放暂停 / 下一首 / 音量 / 进度 / 循环 / 喜欢，不经任何服务器。

**相似续播**：队列快放完时用 Last.fm `track.getSimilar` 补最多 3 首**本地已有**的相似曲目，单曲循环不触发。

**服务器音乐库（Subsonic / Navidrome / Airsonic）**：`t=MD5(密码+盐)` 标准认证，可按最新 / 常听 / 随机 / 字母浏览专辑并播放，封面走 `getCoverArt`，只读不回写。

**MusicBrainz 补全**：右键按标题 + 歌手查 `recording`，带出专辑、年份、封面，确认后写回文件标签并更新曲库。

**CUE 分轨**：同时选 `.cue` 与它 `FILE` 指向的音频，按 `INDEX 01` 拆虚拟分轨，共用同一份音频，不复制不转码。

**WebDAV 音频双向同步**：上传当前列表音频（整文件 PUT，单文件 ≤160 MB，先 MKCOL）或 PROPFIND 列目录后下载入库。

## 已知边界

- Subsonic 只浏览与播放，不回写评分收藏；服务器需允许明文 HTTP 或证书已被信任。
- MusicBrainz / Cover Art Archive 在国内部分网络需要代理；查不到时只提示，不改标签。
- CUE 依赖导入时那份音频；重启后需「音乐文件夹」能读到该文件才会自动接上。
- WebDAV 无断点续传。
- 拼音只提供首字母，不做全拼分词。
