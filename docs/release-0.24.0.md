## 琉璃音乐 0.24.0

这一版把 Plex 的登录流程补齐，并让本地酷狗 KRC 歌词可以直接读进来。

### Plex 账号授权
- 服务器弹窗新增「用 Plex 账号授权」，先在 `plex.tv` 创建 strong pin，再打开官方登录页。
- 应用每 2 秒轮询一次 pin，最多等 3 分钟；拿到 `authToken` 后自动回填到 Token 框。
- 随后请求 `plex.tv/api/resources`，自动寻找 `provides=server` 的设备，优先本地连接，其次 HTTPS，最后中继，并回填服务器地址和名称。
- 手动粘贴 `X-Plex-Token` 的路径仍然保留，授权失败不会影响手动连接。

### 本地 KRC 逐字歌词
- 支持拖入 / 手动导入 `.krc`，识别 `krc1` 头、XOR 解密、zlib 解压。
- 把 `<offset,dur,0>` 逐字标记转换成增强 LRC 的 `<mm:ss.xx>`，现有逐字高亮、歌词偏移、桌面歌词无需改动。
- 普通 `.lrc`、双语行、网易云译文 / 音译、备份恢复保持不变。
- 浏览器和桌面版都使用 `DecompressionStream`，不额外引入解压库。

### 体积
- `app.min.js` 约 353KB，没有新增 vendor。
- Service Worker 升到 `liuli-shell-v45`。

### 已知边界
- 本地 QRC 仍未直接解析；QRC 加密格式更复杂，留到后续。
- 伴唱 / 和声标记、macOS Now Playing / Linux MPRIS、插件 iframe / Worker 级沙箱仍未完成。
- Plex 授权只在模拟 `plex.tv` 与模拟服务器上验证，真实账号登录仍建议手动 Token 兜底。
