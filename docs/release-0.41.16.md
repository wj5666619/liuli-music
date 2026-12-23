# 琉音 0.41.16 · 安装包瘦一圈

这版只干一件事：把包里用不到的东西删掉，装得更快、占得更少，功能一个没动。

## 裁掉的运行时文件（打包后、签名前执行）

- `dxcompiler.dll` **24.6 MB**：Dawn / WebGPU 用的 DirectX 着色器编译器。琉音不用 WebGPU，删掉不影响播放、界面、均衡器与可视化。
- `LICENSES.chromium.html` **5.5 MB**：Chromium 第三方许可全文，不是运行时依赖（项目自身的 `LICENSE` 仍在包里）。
- `electron_wer.dll` **0.4 MB**：Windows 错误上报插件，崩溃日志仍由 crashpad 写本地。
- `default_app.asar`：只有「没打包任何应用」时才会被加载的兜底包。
- 语言包只留 `zh-CN` 与 `en-US`，其余一次性清掉。

Windows 解包目录合计裁掉 **30.6 MB**。

## 包里不再重复带两份样式

`assets/css/style.css`（203 KB）与 `lyrics-win.css`（16 KB）是压缩前的源文件，页面实际加载的是 `min` 版。打包时只留 `.min`，仓库里的源文件不动，改样式照旧。

## 实测体积（同一套构建器 26.18.0，对比 0.41.15 线上资产）

| 产物 | 0.41.15 | 0.41.16 | 变化 |
|---|---|---|---|
| win-x64 安装包 | 113.9 MB | 106.7 MB | **−7.3 MB（−6.4%）** |
| win-x64 便携版 | 103.7 MB | 97.2 MB | **−6.5 MB（−6.2%）** |
| win 解包目录 | 312.1 MB | 281.5 MB | −30.6 MB（−9.8%） |
| mac x64 dmg | 112.9 MB | 112.7 MB | −0.2 MB |
| linux AppImage | 100.2 MB | 99.8 MB | −0.3 MB |
| Win7 x64 安装包 | 70.3 MB | 70.1 MB | −0.2 MB |

老系统包（Electron 22 / 32 运行时）本来就**不含** `dxcompiler`，所以那份体积基本不变，只少了许可全文与重复样式；Windows x64 主包吃到全部收益。

## 刻意保留的东西

- `vk_swiftshader.dll`、`d3dcompiler_47.dll`、`vulkan-1.dll`：老机器没有可用的 D3D11 驱动时，界面与可视化要靠它们软件渲染，删了会在 Win7 / 老核显上白屏。
- `chrome_100_percent.pak` / `chrome_200_percent.pak`：高 DPI 缩放要用，删了界面会糊。
- `icudtl.dat`、`resources.pak`、`ffmpeg.dll`：文本处理、界面资源、音频解码的底座。

## 验证

- 本地 electron-builder 26.18.0 + Electron 45.8.2 打包 `dir / nsis / portable`，钩子日志：`裁掉 4 个文件，共省 30.6 MB`。
- CI 日志同一行确认：`[prune] win-unpacked 裁掉 3 个文件，共省 30.4 MB`。
- 裁剪后 `LiuliMusic.exe` 真窗口启动：`document.readyState = complete`、`<audio>` 与 `<canvas>` 均在位、资源请求无 4xx。
- 同一份运行时未裁剪基线对比：`webgl` 结果一致，说明裁剪只少了用不到的 WebGPU 编译器，没有改变图形能力。
- 7z LZMA2 极限压缩对照：312.1 MB → 89.8 MB，281.5 MB → 84.0 MB，压缩后同样省 6.5%。

## 已知限制

- 体积地板由 Electron 本身决定：`LiuliMusic.exe` 单文件 239 MB，占解包体积 85%，这部分没有安全的压缩手段（UPX 会破坏签名并招杀软误报）。
- 想把这 239 MB 再压下来只能换运行时（Tauri / 原生），属重写量级，不在这一版范围。
