## 琉璃音乐 0.28.0

这一版把 QQ 音乐 / 酷狗音乐的桌面登录补成扫码：不用再手动去浏览器里翻 Cookie，打开平台官方登录窗口，扫码完成后自动把登录态接进账号面板。网页版仍保留 Cookie 登录，不强行改变原有用法。

### 桌面扫码登录
- 账号中心切到 QQ 音乐或酷狗音乐，未登录时显示「扫码登录」。
- 点开后弹出一个独立的官方登录窗口；窗口使用临时 session，不与主窗口共享 Cookie，也不会持久化到磁盘。
- 扫码成功后每 1.2 秒读取一次该窗口的 Cookie，命中 `uin / qqmusic_uin / wxuin` + `qqmusic_key / qm_keyst`，或 `userid / KugouID` + `token / KgAuthToken` 后自动关闭窗口并写入本机账号。
- 关闭窗口、页面加载失败或 5 分钟未完成，会在面板里提示原因，不会卡住。
- 登录窗口设置 `nodeIntegration:false`、`contextIsolation:true`、`sandbox:true`，只允许 qq.com / kugou.com 的同站弹窗，其它链接交给系统浏览器。
- 只读取平台在登录成功后写下的 Cookie，不接触账号密码、不逆向私有扫码接口。
- 网页版没有 `window.liuliDesktop.loginPlatform` 时，自动回到原来的 Cookie 粘贴方式。

### 账号面板
- QQ / 酷狗未登录时，桌面版显示「扫码登录」与「打开登录页」两个入口；已登录后保留「刷新资料与歌单」。
- 二维码区域改为登录状态提示，不再显示无法扫描的假二维码。
- 扫码成功后直接复用 `importAccountCookie` 的校验与资料读取：QQ 需要 `uin` 或 `qqmusic_key=` / `qm_keyst=`，酷狗需要 `userid` + `token`。
- 接口风控时仍会明确提示「资料读取失败」，但 Cookie 已经保存，对应 MusicFree 插件可以继续读取。

### 体积
- `app.min.js` 约 355KB；没有新增依赖，登录窗口全部走 Electron 内置 `session` 与 `BrowserWindow`。
- Service Worker 升到 `liuli-shell-v49`。

### 已知边界
- 真实扫码需要平台登录页可用；如果平台改登录流程或加验证码，窗口仍会打开，但自动识别可能失败，此时可关闭窗口改用手动 Cookie。
- 扫码只在桌面版可用；网页版受浏览器同源策略限制，不能读取第三方登录窗口的 Cookie。
- 登录窗口是临时 session，关闭后不会保留平台登录态；账号面板保存的是复制出来的 Cookie。
