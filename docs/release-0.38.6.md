# 琉音 0.38.6

0.38.6 重做桌面端更新下载：不再只依赖 GitHub 直连和第三方 GitHub 代理，加入豆包 CDN 直链、全线路并发测速、系统代理识别和 6 连接分片下载；更新弹窗会直接显示实际线路、线程数与实时速度。

## 线路体检

Windows 真机，0.38.5 安装包，每条线路拉取前 4 MB：

| 线路 | 不开 VPN | 开 VPN |
| --- | --- | --- |
| 豆包 CDN | 4 MB / 3.45 s，约 1.21 MB/s | 4 MB / 0.29 s，约 14.2 MB/s |
| GitHub 直连 | 20 s 超时，未完成 | 4 MB / 3.16 s，约 1.33 MB/s |
| ghfast | 超时或极慢 | 4 MB / 3.52 s，约 1.19 MB/s |
| gh-proxy.com | 超时 | 20 s 只完成 0.7 MB |
| gh-proxy.org | 4 MB / 12.54 s，约 0.33 MB/s | 20 s 只完成 0.9 MB |
| llkk / moeyy | 连接失败 / 503 | 连接失败 / 超时 |

云主机直连复测：豆包 CDN 约 9.0 MB/s，GitHub 直连约 2.9 MB/s，gh-proxy.com 约 1.3 MB/s；ghfast、gh-proxy.org 已降到 0.1 MB/s 左右，只保留为兜底。

结论：无论开关 VPN，豆包 CDN 都是当前最快线路；GitHub 直连只作为无 CDN 映射时的兜底；llkk、moeyy 已从默认线路移除。

## 下载逻辑

- 新增 `update-routes.json`，按安装包文件名下发豆包 CDN 等直链；通过 jsDelivr 与 GitHub raw 同时获取，缓存 6 小时。
- 所有线路并发拉 1 MB 实测，不再因为“直连够快”跳过测速；4 秒内没跑完的线路按已传字节计速或淘汰。
- 按实测速度选前 3 条可用线路，安装包切成 6 块并行下载；单片失败自动换线路重试。
- 自动读取 Electron 系统代理；开系统代理/VPN 时，curl 下载也走同一条代理，不再绕过。
- 单连接速度低于 48 KB/s 持续 15 秒会中止，避免慢线路把 80 MB 安装包拖到十几分钟。
- 更新弹窗显示“已选线路 · 速度”和“线路 · 线程数”，下载中能看到实际速度，不再只显示百分比。
- 新增 `npm run test:update-routes`：并发体检 CDN、GitHub 直连和镜像线路，输出 HTTP 状态与 MB/s。

## 校验与兼容

- 安装包最终仍按 GitHub Release 的 SHA256 校验；CDN/镜像只加速传输，不能替换安装包内容。
- 旧版本 0.38.5 不认识 `update-routes.json`，升级到 0.38.6 这一次仍走原有 GitHub 直连 + 代理逻辑；0.38.6 之后的更新才会使用 CDN 直链。本次会同时给出 0.38.6 的 CDN 下载地址，避免首次升级等待。
- Windows 10/11 使用系统 `curl.exe`；macOS / Linux 使用系统 `curl`，不新增运行时依赖。

版本 0.38.6，PWA 缓存 `liuli-shell-v74`。
