## 琉璃音乐 0.23.0

这一版补上 Plex 服务器和音译歌词，继续走独立 MIT 实现。

### Plex
- 音乐服务器类型新增 Plex，填地址和 `X-Plex-Token` 即可测试连接。
- 最近添加、搜索走 Plex XML 接口，读取标题、艺人、专辑、年份、时长、格式、封面。
- 播放使用 `/library/parts/...` 原始音频流，自动带 Token；封面也带 Token 和尺寸参数。
- 网页版仍可能受 CORS 限制，桌面版走主进程更稳。

### 音译 / 罗马音歌词
- 歌词工具栏新增「音」开关，可与「译」同时开启。
- 优先使用曲目已保存的 `romaLrc`；没有则从网易云歌词接口匹配 `romalrc`。
- MusicFree 结构化歌词里的 `romaji` / `roma` 会写入同一字段，插件歌词不再丢音译。
- 桌面歌词窗口同步当前行的音译，与译文用「·」分隔。

### 备份与兼容
- 歌词备份增加 `transLrc` / `romaLrc` 和来源字段，恢复时一并写回。
- 编辑、重新匹配或清空歌词会同时清掉旧译文与音译，避免时间轴错位。
- 没有新增 vendor；`app.min.js` 约 349KB，Service Worker 升到 `liuli-shell-v44`。

### 已知边界
- Plex 需要手动提供 Token，暂不做 MyPlex OAuth 登录。
- 伴唱 / 和声对齐、KRC / QRC 加密歌词、macOS Now Playing / Linux MPRIS 仍未完成。
- 插件仍是页面内权限收紧，不是操作系统级沙箱。
