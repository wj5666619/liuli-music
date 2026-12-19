# 琉音 0.41.7 · 启动与体积

这一版不加功能，只把「打开就要等」这件事按路径重铺了一遍：三个大依赖改成用到才加载，音源插件等首屏画完再起床，封面与歌词挪到空闲时段补，老系统上自动关掉毛玻璃和大幅动画。同一个源码包、同一台机器，首屏可交互从 682ms 降到 320–380ms，启动期 CPU 约少一半，空闲 JS 堆 46MB → 35MB。

## 一、启动瘦身（A）

- `crypto-js / dayjs / he` 从 `index.html` 的同步 `<script>` 里移除（约 170KB），改为 `VENDOR_LIBS` + `ensureVendorLib()` 按需注入。MusicFree 插件只有在源码里真的出现 `require('he')`、`dayjs(`、`CryptoJS.` 等特征时才加载对应库；Last.fm 签名前会先 `await` 拿到 crypto-js。
- 音源插件延迟激活：`loadPlugins()` 不再卡在 boot 关键路径上，改由 `schedulePluginBoot()` 在 `requestIdleCallback(timeout 1500)`（不支持则 80ms 定时）里跑。进入「在线音源」页时若插件还没就绪，`ensurePluginsBooted()` 会等它完成再挑默认音源，不会出现空列表。
- 兼容模式真正落到 CSS：内联首帧脚本按 WinNT 5/6、Android < 9、iOS < 15、`deviceMemory ≤ 4`、`cores ≤ 2` 打 `html.compat`，`app.js` 二次确认。
- 逐字歌词只更新受影响的行：`updateLyric` 由全量遍历改为 `touched` 集合（含前后各一行与回退清进度），长歌词滚动时的 DOM 写入量降一个数量级。
- 封面与 Hero 图改为空闲调度：`scheduleCoverHydration()` 在 `requestIdleCallback(timeout 400)` 里分批补图，`renderMain()` 不再同步等待。
- 首帧骨架：列表区先渲染 3 条占位行，避免白屏直跳。

## 二、老系统与体积（B）

- `style.css` 里 40 处 `inset` 全部补上 `top/right/bottom/left` 长写（保留 `inset` 兜底），`body:has(.modal…)` 改写为 `body.modal-open` + `MutationObserver`，旧 Chromium 上不再出现弹层压不住页面滚动。
- 新增 `@supports not (backdrop-filter…)` 实色兜底，`html.compat` 下关闭毛玻璃、`.bg-glow`、`.bg-noise`、`.view-shift` 转场与频谱光晕。
- `sw.js` 预缓存清单改由 `scripts/build-ui.mjs` 按真实产物生成（23 项），缓存名跟随版本 `liuli-shell-0.41.7`；移除 4 张共约 188KB、默认主题用不到的 backdrops。
- 定时器收敛成单心跳：`statTick(10s)`、睡眠定时(1s)、presence(30s)、内存压力(15s)、桌面歌词推送(250ms)、scrobble 冲刷(5min) 全部登记到 `heartbeat`，只有一个 `setInterval`。
- 15 处 `<img>` 补 `decoding="async"`。

## 三、局部更新与内存（C）

- `renderPlaylists()` 加内容签名（歌单 id:名称:曲数:首曲 id + 当前选中项），签名不变就跳过重建。`renderAll()` 有 43 个调用点，切页、切歌、改设置时省掉大量无谓 DOM 重建。
- 实测堆占用：GC 后 `usedJSHeapSize` 46MB → 35MB，DOM 节点持平（约 1466）。
- 评估后放弃 `app.min.js` 拆包：该文件加载本身仅 10–16ms，拆分收益 40–80ms，但要动 16k 行共享作用域；`plugin-catalog.js` 因顶层的 `const PLUGIN_MARKET = PLUGIN_CATALOG` 被多处同步引用，改动态 import 会破坏现有调用，同样保留。

## 实测

- 首屏：DOMContentLoaded 682ms → 321–377ms，`load` 725ms → 324–384ms。
- 启动 CPU 采样（非 idle 部分）：约 600ms → 约 300ms。
- 酷我音源播放验证通过：2 秒拿到 4:32 时长，随后 `cur` 逐秒推进，`is-playing=true`。
- 全屏歌词页（`#lyrics`）打开正常，67 行歌词就位，无异常退出。
- 修掉一处回归：`schedulePluginBoot()` 返回 `undefined` 却挂了 `.catch`，启动时会抛 `Uncaught (in promise) TypeError`；现在内部自行 catch 并返回 `Promise.resolve()`。

## 兼容

- Windows 10/11、Windows 7/8.1 兼容包（x64 / ia32）、macOS（含 10.15 Catalina 包）、Linux、Android 7+、iOS 15+。
- Android 版本号 4107 / 0.41.7，iOS 版本号 4107 / 0.41.7。
- 本轮改动只涉及前端资源与版本号，音源插件、播放回退逻辑与 0.41.6 完全一致。
