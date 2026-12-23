# 琉音 0.41.12 · 再降一档

0.41.11 把界面拆成手机和电脑两套排版。这版回到「能不能装、跑不跑得动」：macOS 又多一条更老的构建线，Linux 老机器不再被 FUSE 卡住，后台空闲时彻底安静下来。

## 这次的改动

**macOS 10.11 / 10.12（El Capitan / Sierra）**
- 新增 `liuli-music-0.41.12-elcapitan-x64.dmg` / `.zip`，Electron 20.3.12 构建，最低系统 10.11。
- Now Playing 小工具用 `-mmacosx-version-min=10.11` 编译；如果当前 Xcode 的 SDK 不接受 10.11（近两年的 Xcode 已把 x86_64 的下限抬到 10.13），CI 会自动退回 10.13 编译，安装包本身仍然标 10.11。
- 现在 macOS 一共四条线：主线（11+，Electron 45）、Catalina 10.15、High Sierra 10.13–10.14、El Capitan 10.11–10.12。

**Linux 老发行版加了 tar.gz**
- `liuli-music-<版本>-linux-legacy.tar.gz`：glibc 2.17 起可用，解压即跑，不需要 FUSE。
- 之前只有 AppImage，最小化安装的发行版（没有 `libfuse2`）会直接报 "AppImages require FUSE"；这条包绕开了它。

**后台省电（全平台）**
- 窗口隐藏、最小化或失焦时，给 `<html>` 挂 `idle`，把 `animation-play-state` 整体设成 `paused`，同时撤掉背景层的 `will-change`。
- 这不是隐藏元素，画面还在，只是动画不再推进，合成线程不再每帧重绘；回到前台 `idle` 立刻移除，视觉没有跳变。
- 低端机放在后台长时间挂着，CPU 与耗电都会明显下降。

**低配模式再收一层**
- `data-perf="low"` 下额外去掉 `modal-card` / 播放页封面 / `nowbar` 这类大面积元素的柔和阴影，少一层离屏合成。
- 毛玻璃、动态光晕、频谱动画在上一版已经按 `data-perf="low"` 关掉，这版补的是阴影与合成层。

**首启降级提示**
- 老系统（Windows NT 5.x/6.x、Android < 9、iOS < 15、macOS < 10.15）或 4 GB 内存 / 2 核以下的机器，仍然自动进省资源模式。
- 第一次启动会用一条提示说明「已自动降级，可在选项里改回完整效果」，按版本记一次，之后不再打扰。

## 校验

- `npm run build:ui` 通过：`app.min.js` 459.1 KB、`style.min.css` 180.8 KB、`sw.js` → `liuli-shell-0.41.12`。
- Electron 45 实跑：`data-perf="full"`、`html.ui-desktop`、无 `compat`，`idle` 类随 `visibilitychange` 正常挂上/移除。
- 强制 `data-perf="low"` 后 `backdrop-filter` 计算值为 `none`，阴影计算值为 `none`。
- 老内核路径未回归：`flex gap` 兜底、ES2018 语法下限、运行时 API 补齐都与 0.41.11 一致。

## 已知限制

- macOS 10.11 / 10.12 只在 CI 上验证「能构建出包」，没有真机安装验证；Electron 20 的 Chromium 104 对 `dvh`、`aspect-ratio` 这类新属性支持不完整，手机端布局只在触屏/窄窗口才生效，桌面上不受影响。
- tar.gz 不是自解压包，需要用户自己解压后运行里面的可执行文件；桌面歌词仍依赖窗口合成器。
- `idle` 暂停的是 CSS 动画，JS 侧的定时器按各自的 `heartbeat` 规则运行（播放进度、歌词同步在后台仍继续，避免切回来时间错位）。
