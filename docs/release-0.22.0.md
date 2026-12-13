## 琉璃音乐 0.22.0

这一版把主题包、选择性备份与插件权限收紧补齐，并接入 Jellyfin / Emby；仍然是琉璃自己的 MIT 实现，没有并入任何 AGPL 源码。

### 主题包与外观
- **导入 `.mftheme` / `.css`**：外观设置新增导入入口。JSON 主题支持 `vars`、`css`、`accent`、`accent2`、`background`；CSS 只提取 `--变量` 和 `data:image` 背景。
- **安全过滤**：拒绝 `javascript:`、`@import`、`expression` 和外部 `url()`；变量长度、数量都有上限。导入主题会进入主题网格并持久化，可一键清除。
- **背景与变量**：自定义主题的主色、辅助色、氛围背景会参与现有的封面取色和毛玻璃背景；切回内置主题时会清理旧变量。

### 选择性备份与恢复
- **导出前勾选**：曲目索引、歌单、歌词、播放统计、设置与外观五类可独立选择；设置快照明确排除密码、Cookie、账号令牌，背景图也不写入。
- **恢复前预览**：导入先显示分项清单和数量，再按勾选恢复；已有曲目会更新歌词、偏移、收藏、播放次数与最近播放。
- **同名歌单**：可选「追加曲目」或「整体替换」；智能歌单会按名称更新，不再重复堆积。
- **兼容旧备份**：没有 `includes` 字段的旧 JSON 仍按全量恢复处理。

### 插件执行权限收紧
- **静态风险扫描**：安装前检查 Node / Electron 模块、桌面主进程桥、动态代码执行、Cookie / 本地存储、子进程、WebSocket / Worker 等危险 API。
- **安装授权**：命中风险会弹出确认框并列出具体能力；手动安装可选择取消，插件管理会显示「高风险」徽章。
- **受限全局**：执行时屏蔽 `window`、`globalThis`、`self`、`document`、`localStorage`、`sessionStorage`、`indexedDB`、`process`、`Function` 等；`fetch` 只允许 http(s) / data 地址。
- **边界**：这是页面内的权限收紧，不是操作系统级沙箱；只安装你信任的插件仍是前提。完整的 iframe / Worker 隔离留到后续版本。

### Jellyfin / Emby
- **服务器类型**：音乐服务器弹窗新增 Subsonic / Navidrome、Jellyfin、Emby 三种类型。
- **登录与令牌**：Jellyfin / Emby 走 `Users/AuthenticateByName` 登录，保存 `AccessToken` 与用户 ID；后续请求自动带 `X-Emby-Token`。
- **曲库能力**：最近添加、搜索、封面、时长、格式与 `/Audio/{id}/stream` 播放都已接通；Subsonic 原有逻辑不变。
- **网页版限制**：纯浏览器仍可能被 CORS 拦住，桌面版通过主进程请求更稳。

### 体积与兼容
- 没有新增 vendor 依赖；`app.min.js` 约 342KB，Service Worker 缓存版本升到 `liuli-shell-v43`。
- 旧备份、旧主题、Subsonic 服务器和已安装插件保持兼容。

### 已知边界
- Plex 原生接入、macOS Now Playing / Linux MPRIS、KRC / QRC、音译 / 伴唱尚未完成。
- 插件仍是页面内执行；高风险插件即使确认后执行，也只应来自可信作者。
