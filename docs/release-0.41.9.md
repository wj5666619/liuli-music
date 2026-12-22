# 琉音 0.41.9 · 老机器也能跑

> 发布于 2026.12.22

这一版专治「装上了、打开是白屏」：把打包产物的语法降到老内核能读的水平，缺的运行时 API 补上，实在跑不起来也给出人话提示，而不是空白页。

## 老系统适配

- **语法降级**：源码里有 491 处可选链 `?.`、72 处空值合并 `??`、151 处 class field，这些要 Chrome 80 / Safari 14.1 才齐活。构建时用 esbuild 统一降到 **ES2018**（Chrome 64 / Safari 12 / Firefox 62 可解析），产物用 acorn 逐档验证：ES2017 不通过、ES2018 通过。
- **运行时补丁**：`Object.fromEntries`、`Array.prototype.at / flat / flatMap`、`String.prototype.replaceAll / matchAll`、`structuredClone`、`globalThis` 在 index.html 里按缺失补齐（约 1.2KB，原生有就走原生）。
- **不再白屏**：index.html 加了 6 秒启动兜底，内核过旧或脚本没跑起来时，亮出一块说明面板：安卓去更新 Android System WebView、iPhone 升级 iOS、Windows 7 用带 win7 的安装包。
- **安卓内核门槛**：Capacitor 配置 `minWebViewVersion: 64`，低于这个版本会由原生层提示升级，而不是进到白屏页面。
- **Windows 7 / 8.1**：继续走 Electron 22 老构建，老机器默认关闭硬件加速与后台联网组件，减少驱动崩溃与常驻进程。
- **iOS**：部署目标仍是 iOS 15，Safari 15 原生支持上述语法，无需降级路径。

## 资源占用

- **老机搜索并发降到 3**（新机仍是 4）：低端机少一条并发连接，主线程少一次同时解包，滚动时不掉帧。
- 窗口隐藏 / 最小化时完全停掉 rAF 循环（频谱、进度、歌词都不再计算），音频继续播放 —— 这条沿用上一版，本次随低端机开关一起复核。
- 低端设备（内存 ≤4GB、核心 ≤2、老系统）继续自动套用 `compat`：关闭毛玻璃、光斑、转场动画，封面缓存 36 → 16 张、在线列表 260 → 120 条。

## 体积

- `app.min.js` 455.6KB → 455.3KB（降级后又压回去一点）；其余产物持平。
- 新增构建依赖 esbuild（只在打包时用，不进安装包）。

## 校验

- `npm run build:ui` 通过，产物语法下限用 acorn 验证为 ES2018。
- Electron 45 下启动：`__liuliBooted = true`、兜底面板保持隐藏、在线音源 18 个、polyfill 全部就位。
- 播放复测：279 秒曲目连续播放 0.1→7.1 秒，无中断。
