## 琉璃音乐 0.26.0

这一版处理本地歌词的两个常见兼容问题：编码乱码和超过 1 小时的时间轴。

### 编码自动识别
- `.lrc` / `.qrc` 改为先读字节再解码，不再默认按 UTF-8 读。
- 识别顺序：UTF-8 BOM → UTF-16LE / UTF-16BE BOM → 无 BOM UTF-16 的 NUL 分布判断 → 严格 UTF-8 → `gb18030` 回落。
- 中文 GBK 歌词、Windows 记事本保存的 UTF-16、带 BOM 的 UTF-8 都能直接导入；失败时仍回退 UTF-8，不会卡死。
- KRC 是二进制格式，继续走 KRC 解码，不受影响。

### 小时级时间轴
- `parseLRC` 支持 `[hh:mm:ss.xx]`、`[hh:mm:ss]`，以及逐字 `<hh:mm:ss.xx>`。
- 普通 `[mm:ss.xx]`、`[mm:ss]`、`[mm:ss:xx]` 行为不变，歌词偏移 `[offset:...]` 继续生效。
- 长录音、播客、有声书的歌词不会再被截成错误时间。

### 体积
- 复用浏览器内置 `TextDecoder`，没有新增依赖或 vendor。
- `app.min.js` 约 353KB；Service Worker 升到 `liuli-shell-v47`。

### 已知边界
- GB18030 依赖运行环境内置解码器；极老的环境会回退 UTF-8。
- 伴唱 / 和声标记、macOS Now Playing / Linux MPRIS、插件 iframe / Worker 级沙箱仍未完成。
- QRC 仍只解析逐字主歌词，QRC 自带翻译 / 罗马音 CDATA 本地文件通常没有。
