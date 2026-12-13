## 琉璃音乐 0.25.0

这一版把 QQ 音乐的 QRC 逐字歌词接进本地导入，浏览器和桌面版都能解。

### 本地 QRC
- 支持拖入 / 文件夹导入 / 手动导入 `.qrc`，也能按同名规则自动匹配音频。
- 解密链路：十六进制密文 → QQ 私有变体 3DES/ECB → 去 PKCS#7 填充 → zlib 解压 → XML。
- 纯 JavaScript 实现，没有引入 Node crypto 或第三方解密包；QRC 的 3DES 与标准 DES 的 IP 字节序、PC2 偏移、S3/S4 表差异都在 `assets/js/qrc.js` 中处理。
- QRC 的 `[行开始,时长]文本(字开始,时长)` 转成增强 LRC 的 `<mm:ss.xx>`，逐字高亮、歌词偏移、桌面歌词沿用现有渲染。
- 失败时会区分「密文不是十六进制 / 长度不是 8 的倍数 / 解压失败 / 没有时间轴」，不会静默吞掉。

### 兼容
- 普通 `.lrc`、KRC、双语行、网易云译文 / 音译、歌词备份恢复保持不变。
- `LRC_EXT` 现在包含 `lrc / krc / qrc`，文件夹导入会把三种侧车都参与同名匹配。

### 体积
- `app.min.js` 约 353KB；新增 `qrc.js` 约 11KB，没有新增 vendor。
- Service Worker 升到 `liuli-shell-v46`。

### 已知边界
- QRC 只解析逐字主歌词；QRC 自带的翻译 / 罗马音需要另外的 CDATA 块，本地文件里通常没有。
- 伴唱 / 和声标记、macOS Now Playing / Linux MPRIS、插件 iframe / Worker 级沙箱仍未完成。
- Plex 授权仍只在模拟环境验证，真实账号登录保留手动 Token 兜底。
