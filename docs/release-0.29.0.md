## 琉璃音乐 0.29.0

这一版把播放状态接进系统媒体中心：macOS 用原生 Now Playing，Linux 用 MPRIS 2.2。系统自带播放键、锁屏 / 控制中心、桌面媒体面板都能看到当前歌曲并直接控制播放，不再只靠应用内的播放器。

### macOS Now Playing
- 新增一个很小的 Objective-C helper，通过 `MPNowPlayingInfoCenter` 写入标题、歌手、专辑、时长、进度、播放速率和封面。
- 通过 `MPRemoteCommandCenter` 接收系统播放 / 暂停 / 切换 / 停止 / 定位命令，回传给播放器，复用现有的媒体命令通道。
- helper 由 CI 在 macOS runner 上编译成 arm64 + x86_64 universal 二进制，随应用放进 `Contents/Resources/native/nowplaying`；非 macOS 构建不会带上它。
- 封面只在 `http(s):` / `file:` 地址时传给系统，避免把本地 data URL 反复通过 IPC 传输；封面异步加载并缓存。

### Linux MPRIS
- 新增 `org.mpris.MediaPlayer2.liuli` 服务，实现 `MediaPlayer2` 与 `MediaPlayer2.Player`：播放状态、循环、随机、音量、速率、Metadata、Position，以及 Next / Previous / Play / Pause / PlayPause / Stop / Seek / SetPosition / OpenUri。
- 支持 `PropertiesChanged` 与 `Seeked` 信号；只在曲目、播放状态、音量、速率或模式变化时发信号，避免每秒刷总线。
- 使用 `dbus-native` 纯 JS 实现，不需要编译原生模块；非 Linux 平台不加载。
- 系统媒体面板、`playerctl`、KDE / GNOME 的媒体控制都能读取和控制当前播放。

### 通用改进
- 渲染层把曲目、进度、播放状态、音量、速率、循环 / 随机同步给桌面主进程；切歌和播放 / 暂停时立即推送，播放中每秒最多一次。
- 补充 `navigator.mediaSession.playbackState` 与 `setPositionState`，浏览器 / 系统媒体会话的进度显示更准确。
- 系统命令统一走现有 `media:command` 通道，托盘菜单与全局媒体键行为不变。

### 体积
- `app.min.js` 约 365KB。
- `dbus-native` 约 536KB（未压缩、纯 JS），只在 Linux 运行时加载；macOS helper 是单个很小的原生二进制。
- Service Worker 升到 `liuli-shell-v50`。

### 已知边界
- macOS helper 需要在 macOS 上由 CI 编译；当前 Linux 开发环境无法本地验证 Objective-C 编译与媒体中心显示。
- Linux MPRIS 依赖会话 D-Bus；大多数桌面使用 `unix:path=/run/user/UID/bus`，已验证；少数使用 abstract 总线的环境可能需要在真实桌面上再确认。
- 系统媒体中心显示封面需要可访问的 `http(s):` / `file:` 封面地址；本地 blob / data URL 不会传给系统。
