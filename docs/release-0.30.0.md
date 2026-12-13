# 琉璃音乐 0.30.0

## MusicFree 主题包兼容

- 支持 `.mftheme` ZIP：`config.json`、`index.css`、`preview.png`、`imgs/`、`iframes/` 一次导入。
- 语义变量映射到琉璃现有主题变量；主色自动换算 HSL，封面辉光、按钮、进度条一起换色。
- `config.iframe.app` 的动态背景进入 `sandbox="allow-scripts"` 的 iframe，只作视觉层，不能读取主窗口、不能弹窗或导航。
- 主题预览图、iframe 随设置保存/恢复；导入上限 12 个，单包 8MB，解压上限 9MB。

## 桌面歌词描边

- 外观弹窗新增“文字描边”开关与颜色选择，默认关闭。
- 逐字歌词使用滤镜描边，保留渐变字心；普通歌词行使用 `-webkit-text-stroke`。
- 桌面歌词窗、游戏模式、听歌模式同步生效。

## 体积

- 没有新增运行时依赖。
- `app.min.js` 362.3KB，较 0.29.2 的 363.8KB 略小；Service Worker 升级到 `liuli-shell-v53`。
- 安装包体积以本次 Release 资产为准。

## 验证

- 用 MusicFree 官方 `night-star` 主题打成 `.mftheme` 实测：13 个语义变量、525KB 预览图正确导入并生效。
- 实测含 `iframes/app.html` 的主题：iframe 创建、沙箱属性、粒子背景渲染正常。
- 实测描边开关：`localStorage` 持久化、歌词窗 `--lyr-stroke-width` / `--lyr-stroke-color` 同步、逐字渐变字心可见。
- `node --check` 全部通过，UI 冒烟无 pageerror。
