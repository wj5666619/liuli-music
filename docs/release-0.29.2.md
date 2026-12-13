## 琉璃音乐 0.29.2

这一版只修 0.29.1 的安装包回胀，功能与 0.29.1 完全一致。

### 原因
- 0.29.1 为 Windows / macOS 单独写了 `win.files` / `mac.files` 排除 D-Bus 依赖。
- electron-builder 的平台级 `files` 会覆盖通用白名单，未列出的文件退回默认包含，导致 `docs/` 下约 20MB 预览图进入 `app.asar`。
- 结果：macOS dmg 从 0.29.0 的约 83MB 涨到 108MB，Windows 便携版从约 75MB 涨到 100MB。

### 修复
- 删除平台级 `files` 覆盖，恢复通用白名单，并额外排除 `docs/`、`scripts/`、`native/` 源码。
- Windows / macOS 重新随包带约 1MB 的 D-Bus 依赖链，换取 20MB 预览图不再入包；Linux 继续保留 MPRIS 运行时。
- 版本号 `0.29.2`，Service Worker 缓存 `liuli-shell-v52`。

### 验证
- 三平台 CI 构建通过，核对 Release 资产大小。
- 主界面、歌词窗、媒体命令、MPRIS 回归沿用 0.29.1 结果。
