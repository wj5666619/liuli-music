# 琉音 0.41.10 · 门槛再压一档

0.41.9 解决了「打不开」，这版收掉「打开了但排版散架」，并把 macOS、Linux 的最低系统版本各往下拉一档。

## 这次的改动

**flex 间距兜底（覆盖 WebView 64–83）**
- 0.41.9 之后仍有 338 处 `gap` 声明，而 flex 容器的 `gap` 要 Chrome 84 / Safari 14.1 才生效。老内核下面板、导航、标签行会挤成一团。
- 启动时用一对 10px 探针实测内核是否真的撑开间距；不支持才给 `<html>` 加 `nofg`，然后遍历样式表，把每条 flex 规则换算成 `> *:not(:first-child)` 的 margin，方向按 `flex-direction` 区分（column 用 margin-top，row 用 margin-left，换行再加 margin-top）。
- 现代内核完全不受影响：探测通过就一行都不生成。强制生成实测 233 条规则 / 16.4KB，只在需要它的机器上存在。
- 有优先级残留的处理：原规则带 `!important` 时生成的 margin 也带，不会被普通规则盖掉。

**macOS 10.13 / 10.14**
- 新增 Electron 22 构建线，`liuli-music-<版本>-highsierra-x64.dmg` / `.zip`，最低系统从 10.15 Catalina 降到 10.13 High Sierra。
- Now Playing 小工具同步用 `-mmacosx-version-min=10.13` 编译（`build-legacy.sh` 现在接受 `MACOSX_MIN` 参数，默认仍是 10.15）。

**Linux 老发行版**
- 新增 Electron 22 的 `AppImage` / `deb`，glibc 2.17 起可用，覆盖 CentOS 7、Ubuntu 16.04 这类还在一线跑的机器（主线的 Electron 45 需要 glibc 2.31+）。

**没动的部分**
- Windows 7 / 8.1 仍是 Electron 22（这是 Electron 支持 Win7 的最后一条线），32 位包照旧。
- Android 最低仍是 7.0 / WebView 64，iOS 最低仍是 15。

## 校验

- `npm run build:ui` 通过；`app.min.js` 466,293 → 469,xxx B，产物语法下限经 acorn 复测仍为 **ES2018**（ES2017 失败、ES2018 通过），可选链残留 6 处均为 `s?.42:.72` 形态的三元表达式。
- Electron 45 实跑：`__liuliBooted = true`、兜底面板保持隐藏、`flexGapSupported()` 返回 `true`、`html.nofg` 未被添加（现代内核零影响）。
- 强制生成验证：233 条兜底规则，抽样 `.sidebar`（column, gap 6px）第二项起 `margin-top:6px`、`.brand`（row, gap 11px）第二项 `margin-left:11px`，首项 margin 为 0。

## 已知限制

- 兜底是「近似」：`justify-content: space-between` 的行会多出一点边距，`flex-wrap` 的纵向间距按行高估算，视觉上会比新内核松一点。
- 10.13 / 10.14 线不含 Apple Silicon（那批机器都在 11+，走主线）。
- Linux legacy 包的桌面歌词仍依赖窗口合成器，与主线一致。
