# 琉璃音乐 · Liquid Music

本地优先、全平台、零依赖的网页音乐播放器。封面取色的液态毛玻璃背景、沉浸歌词页、桌面歌词窗、8 段均衡器、频谱可视化，Windows / macOS / Linux / Android / iOS 用同一个代码库。

这是一个**参考 GitHub 上成熟开源播放器的架构与"优点功能"重新实现的独立作品**，不内置、不分发任何版权音源；随包附 10 首程序合成的原创器乐用于开箱演示，其余音乐来自你自己的本地文件、自建音乐服务器，或你安装的音源插件。

- GitHub 仓库：[wj5666619/liuli-music](https://github.com/wj5666619/liuli-music)
- 在线体验：[wj5666619.github.io/liuli-music](https://wj5666619.github.io/liuli-music/)
- Windows 安装包与便携版：[Releases v0.9.0](https://github.com/wj5666619/liuli-music/releases/tag/v0.9.0)
- macOS（Intel / Apple Silicon）与 Linux 包：[Releases v0.9.0](https://github.com/wj5666619/liuli-music/releases/tag/v0.9.0)（`.dmg` / `.zip` / `.AppImage` / `.deb`）
- 协议：[MIT](LICENSE)

![主界面](docs/preview-main.png)

## 功能与来源

| 功能 | 参考项目 | 本项目的实现 |
| --- | --- | --- |
| 本地音乐库、标签与封面 | museeks / MusicPlayer2 | 自写 ID3v2.2/2.3/2.4 + FLAC（Vorbis Comment / Picture）解析，无第三方库 |
| 封面取色 → 动态毛玻璃背景 | AlgerMusicPlayer | 封面采样聚类出主色，转 HSL 注入 CSS 变量，背景随歌曲切换 |
| 沉浸歌词页、点击歌词跳转 | YesPlayMusic | 全屏歌词覆盖层 + 点行 seek |
| 当前行逐字渐变（卡拉OK式） | MusicPlayer2 | 用 `background-clip:text` + 播放进度计算填充百分比 |
| 桌面歌词独立窗口 | MusicPlayer2 / Listen 1 | 独立透明置顶窗 + BroadcastChannel 状态同步 + 鼠标穿透 |
| 均衡器 | MusicPlayer2 / foobar2000 | 8 段 BiquadFilter 串联，7 组预设，可单独开关 |
| 频谱可视化 | MusicPlayer2 | AnalyserNode → Canvas，对数频段映射 + 发光 |
| 播放模式 / 倍速 / 快捷键 / 系统媒体键 | LX Music | MediaSession API + 全局键盘绑定 |
| 断点续播 / 视图滚动记忆 / 行内进度 | MusicPlayer2 / foobar2000 | 每首单独记录进度，封面底部显示已听比例；重开应用自动落回上次位置，切换视图保留滚动位置 |
| 迷你播放器 | AlgerMusicPlayer | 独立紧凑窗口态，一键收起 |
| 歌单 / 收藏 / 最近 / 搜索 / 排序 | museeks | IndexedDB 持久化，全部本地 |
| 播放队列 | museeks | 侧边栏独立队列视图：曲目可「下一首播放」、拖动或右键上移/下移调整顺序、移除、清空，与播放列表共用同一份顺序 |
| M3U 歌单导入 / 导出 | museeks | 导出当前视图为 UTF-8 `.m3u8`；导入按「路径 → 文件名 → 歌手+标题」匹配曲库，保留顺序 |
| M3U 缺失重定位 | museeks | 歌单内未匹配的曲目会保留为缺失项；选一个文件夹即可按文件名重新接回，不必重导整张歌单 |
| 专辑 / 歌手 / 文件夹浏览 | museeks / MusicPlayer2 | 按标签和相对目录自动聚合卡片，点进专辑、歌手、文件夹详情，可直接播放全部或导出 |
| 批量标签 / 重复清理 | MusicPlayer2 / foobar2000 | 勾选多首统一改标题、歌手、专辑；按歌手+标题+专辑识别重复，保留最长版本并同步修正歌单与队列 |
| 切歌淡入淡出 | MusicPlayer2 / foobar2000 | 底部淡入淡出按钮，切歌前 180ms 渐隐、新歌 320ms 渐入，避免大音量硬切 |
| 曲库备份 / 恢复 | museeks | 曲库索引、标签、歌单与播放统计导出为 JSON；恢复后导入同名音频会自动补全文件引用 |
| 库内标签编辑 | museeks / MusicPlayer2 | 右键曲目或歌曲详情页改标题、歌手、专辑、年份，写回 IndexedDB，不改音频文件 |
| MP3 / FLAC 标签写回 | MusicPlayer2 / foobar2000 | 桌面端可选「同时写回文件」：MP3 重写 ID3v2.3、FLAC 重写 Vorbis Comment，保留封面与文本帧，写前自动生成 `.liuli-bak` |
| 文件夹监听自动入库 | MusicPlayer2 / museeks | 桌面端选一个音乐文件夹后持续监听，新拷入的 MP3 / FLAC 等自动解析标签并加入曲库，重名或已存在的文件不重复导入 |
| 多源聚合搜索 | MusicFree | 已安装多个音源时可一键聚合：并行查询所有音源、按 URL 去重、合并成一份结果列表，单个音源失败不影响其他源 |
| 自建音乐服务器 | SPlayer / Feishin / YesPlayMusic | 直接连接 Navidrome、Airsonic、Gonic、Ampache 等 Subsonic / OpenSubsonic 服务：测试连接、最近添加专辑、在线搜索、封面与流播放；支持多台服务器，配置只存本机 |
| 系统托盘 / 全局媒体键 | YesPlayMusic | Electron 托盘常驻，关闭主窗口自动收进托盘；右键可显示主窗口、播放暂停、上一首、下一首、退出；注册系统媒体键并同步当前曲目到托盘提示 |
| 在线音频离线缓存 | MusicFree | 在线列表每行可下载到本地曲库，保留作者、许可证和来源页；下载后断网也能播，上限 512MB |
| 下载队列 | Musicdl / MusicFree | 侧边栏「下载队列」支持 1–3 路并发、`{artist} - {title}` 命名模板、进度 / 暂停 / 继续 / 重试 / 移除；桌面版保存到磁盘并内嵌封面 / 歌词，可自动同步 WebDAV |
| AI 播放器控制接口 | Musicdl / 自建 | 桌面端本地 HTTP + SSE，只监听 `127.0.0.1`，Bearer token 保护；支持状态、播放 / 暂停、切歌、seek、音量、搜索、入队与多客户端实时事件 |
| Windows 任务栏缩略图按钮 | MusicPlayer2 / Musicdl | 悬停任务栏缩略图即可上一首、播放 / 暂停、下一首，与托盘、全局媒体键共用播放状态 |
| 逐字歌词 | MusicPlayer2 | LRC 支持 `<mm:ss.xx>` 词级时间轴，主歌词页与桌面歌词窗按字符逐个点亮；内置 10 首曲目已附带逐字示例 |
| 歌词偏移校准 | MusicPlayer2 / foobar2000 | 沉浸页按 0.5s 增减、一键归零，修正 LRC 与音频的时间差；桌面歌词窗同步生效 |
| 睡眠定时 | museeks / MusicPlayer2 | 15 / 30 / 60 分钟或「播完当前歌」暂停，最后 15 秒音量渐弱；到点自动停，不打断手动调音量 |
| 随机不重复 | LX Music / foobar2000 | 随机播放改为洗牌池：一轮内每首只出现一次，播完再重新洗牌，避免连续抽到同一首 |
| A-B 循环 | museeks / foobar2000 | 沉浸页按当前时间设 A、B 两点，循环播放这一小段；再点一次关闭 |
| 音源插件加载器 | MusicFree | 自带插件运行时（`liuli.registerSource`），插件以本地 JS 文件安装、可启停删除 |
| 开源网络音频源 | MusicFree / Wikimedia Commons | 内置「开源音频源」一键安装：搜索 Wikimedia Commons 的自由许可音频，带作者与许可信息，无需 API Key，不在本地转发或缓存音频 |
| 在线歌词匹配 | YesPlayMusic / MusicFree | 一键从 LRCLIB 搜索同步 LRC，按标题、歌手与时长打分，只采用带时间轴的结果；写入曲目并即时刷新沉浸歌词页 |
| 自动封面 / 元数据 | YesPlayMusic / MusicFree | 右键「补封面 / 专辑」从 iTunes Search API 匹配封面、专辑与年份，封面转 data URL 存进曲库，离线也能显示 |
| 检查更新 | — | 顶部工具栏刷新按钮读取 GitHub 最新 Release 并比较版本；桌面端由主进程请求，网页端直接请求 GitHub API，有新版本时可打开发布页 |
| 智能歌单 | MusicFree / museeks | 保存关键词与「只含我喜欢」规则，曲库增删后自动重算；单曲可从智能歌单排除而不影响原文件 |
| ReplayGain 音量标准化 | MusicPlayer2 / foobar2000 | 读取 MP3 TXXX 与 FLAC Vorbis Comment 的 `REPLAYGAIN_TRACK_GAIN` / `ALBUM_GAIN`，在均衡器弹层里开关，按曲目增益自动校正音量 |
| WebDAV 云备份 | museeks / 自建 | 在「备份 / 恢复」里填自己的 WebDAV 地址、远端文件名和账号，直接上传 / 拉取同一份曲库索引；桌面版由主进程请求，避开浏览器跨域限制 |
| 递归文件夹监听 | MusicPlayer2 / museeks | Windows / macOS 使用系统递归监听；Linux 为每个子目录单独挂 watcher，新建目录后自动补挂，停止监听时统一释放句柄 |
| 音源插件市场 / 一行订阅 | MusicFree | 「音源插件」弹窗内置开源音频源、全球电台、SomaFM、公共电台精选、示例音源五张卡片，一键下载安装；顶部「一行导入」支持插件地址、订阅 JSON 或多个链接，一次装齐多个音源，安装前二次确认 |
| SomaFM 电台全集 | MusicFree / SomaFM | 内置 51 个 SomaFM 公开频道，氛围、电子、独立、爵士、金属、复古等；直接连官方 128k MP3 流，不需要 API Key |
| 公共电台精选 | MusicFree / Radio Paradise | 收录 Radio Paradise 五种混音、KEXP、WFMU 共 7 条公开流，适合当背景声或发现歌单 |
| 内容指纹去重 | MusicPlayer2 / foobar2000 | 对音频首尾各 64KB 加文件大小、时长做 SHA-256，能找出改过标签的同一份副本；结果写回曲库，清理时同步修正歌单、队列与洗牌池 |
| 手机 / 局域网入口 | — | 「手机 / 局域网」列出本机所有 IPv4 地址与端口，复制到手机浏览器即可打开同一套 Web 界面；桌面端保持运行，防火墙需放行端口 |
| 全平台 + PWA + 响应式 | — | 纯 Web 技术栈，可安装到桌面与手机；Service Worker 缓存外壳，断网也能打开 |
| 开箱即听的内置曲目 | — | 10 首原创器乐（程序合成，无第三方录音），首次启动自动入库，离线可播；升级后只补新增曲目 |
| 听歌报告与分享卡片 | MusicPlayer2 / 网易云年度报告 | 记录累计时长、每日时长、播放次数、连续天数、最常播放的歌曲与歌手、时段分布；可生成 1080×1440 的毛玻璃分享图，全部只保存在本机 |
| 几千首级别的大曲库 | MusicPlayer2 / museeks | 超过 200 首自动切虚拟列表，只渲染视口附近的行，滚动与点击仍按真实曲目索引 |

## 内置音乐

第一次打开（曲库为空，或库里只有旧版合成示例）时，会自动放入 10 首内置曲目：琉璃夜色、雨后玻璃、夜航、玻璃海、晨雾电台、星尘回声、雨巷来信、潮汐明信片、霓虹走廊、松间风。它们都是 **48 秒的原创器乐**，由 `tools/make-builtin-music.mjs` 用振荡器、噪声和程序化混音合成，不含任何第三方录音或采样，随项目以 MIT 许可分发。

- 0.6 → 0.7 升级时只补新增的 4 首，不会重复添加你已经有的内置曲目，也不会覆盖你改过的标签。
- 音频、LRC 歌词、封面分别在 `assets/audio/`、`assets/covers/`，Service Worker 会预缓存，断网也能播。
- 不想自动载入时，设置项 `builtinLoaded` 记住状态；也可以在控制台执行 `liuli.loadDemo()`，或用 `?demo=1&autoplay=1` 直接试听。
- 音乐只是演示链路：频谱、逐字歌词、桌面歌词、均衡器、断点续播都能直接拿它们试。

## 开源音频源

侧边栏「在线音源」里可以一键安装 **开源音频源**：它从 Wikimedia Commons 检索自由许可 / 公共领域的音频，不需要注册 API Key，也不经过本项目的服务器。

- 默认按音乐、钢琴、爵士拉取一批可播放曲目；顶部搜索框会直接搜 Commons，例如 `piano`、`jazz`、`Kevin MacLeod`。
- 每条结果显示作者、许可证和格式；右侧地球按钮打开 Commons 原页面，可查看完整署名要求和文件说明。
- 只接受浏览器能直接播放的 MP3 / OGG / WAV / FLAC / M4A 等直链，过滤 MIDI、语音访谈和过短的音效片段。
- 音频由 `upload.wikimedia.org` 直链提供，支持 Range 拖动；本项目不下载、不转存，也不把在线曲目写进本地曲库。

![开源音频源](docs/preview-open-audio.png)

在线流走独立的 `<audio>` 元素，所以均衡器和频谱只对本地文件生效，这是浏览器跨域音频的限制。

## 歌单搬家（M3U）

- 在音乐库、我喜欢、最近播放、播放队列或任意歌单里点 **导出 M3U**，会把当前视图按顺序写成 UTF-8 `.m3u8`，文件落到浏览器/系统的下载目录。手机端顶部工具栏也有同样的导出按钮。
- 侧边栏 **导入 M3U 歌单** 或直接把 `.m3u/.m3u8` 拖进窗口：先按完整相对路径匹配，再按文件名、歌手+标题匹配，匹配不到的曲目会提示数量，不会静默丢掉。
- 导出的条目是库内相对路径（如 `builtin/琉璃夜色.mp3`）或导入时的文件名，不是绝对路径；换机后要先把同名音频导入曲库，再导入歌单。

![M3U 歌单](docs/preview-m3u.png)

## 标签编辑

- 桌面端在曲目上 **右键**，或打开沉浸歌词页点 **编辑标签**，可以改标题、歌手、专辑、年份。
- 保存后立即写回 IndexedDB，列表、搜索、排序、正在播放标题和 M3U 导出都会用新标签。
- 桌面端且曲目带绝对路径时，弹窗会多出一个 **「同时写回 MP3 / FLAC 文件」** 勾选项；勾上后会真正改磁盘标签，写前在同目录生成 `原文件名.liuli-bak` 备份。
- MP3 统一重写为 ID3v2.3，保留封面（APIC）和标题/歌手/专辑/年份等文本帧；FLAC 重写 Vorbis Comment，保留 STREAMINFO、封面块和音频数据。浏览器版拿不到路径，只改曲库。
- 写回失败不会丢曲库修改：先更新索引并提示错误，原文件保持不动。

![编辑标签](docs/preview-tags.png)

## 第一档体验增强

- **歌词偏移**：沉浸歌词页右上角的 `− / +` 每次把当前曲目的歌词提前或延后 0.5 秒，点中间数值归零，范围 ±10 秒。偏移按曲目保存，桌面歌词窗、逐字染色和点击歌词跳转都使用同一份校准值；它只影响歌词时间轴，不改 LRC 文件。
- **睡眠定时**：底部播放栏的月亮按钮循环切换 `15 分钟 → 30 分钟 → 60 分钟 → 播完当前歌 → 关闭`。定时结束前 15 秒音量平滑渐弱，到点暂停；「播完当前歌」会停在本轮最后一首的结尾，不自动切下一首。手动关闭定时会立刻恢复原音量。
- **队列拖拽排序**：在播放队列里直接拖动曲目到目标行的上/下缘，即可调整顺序；手机端或拖动不方便时，右键菜单里有「上移一位 / 下移一位」。当前播放曲目的索引会跟随移动，不会因为排序而跳歌。
- **随机不重复**：随机模式使用洗牌池，一轮内不会重复；队列增删、切歌后池子会自动修正，一轮播完再洗牌。
- **A-B 循环**：沉浸播放页的 `A-B` 按钮第一次点击记下 A 点，第二次点击记下 B 点并开始循环；再点一次关闭。当前曲目切歌后会自动清除，避免把上一首的区间带到下一首。

![播放队列拖动排序](docs/preview-queue.png)

## 第二档：曲库管理与播放体验

- **专辑 / 歌手 / 文件夹**：侧边栏「专辑 · 歌手」进入浏览总览，按标签或相对目录聚合成卡片；点卡片进入详情，支持播放全部、随机、导出 M3U 和返回浏览。文件夹视图会显示音频所在的相对目录，不改动原文件位置。
- **批量与清理**：侧边栏「批量与清理」打开批量工具。勾选曲目后可一次修改标题、歌手、专辑，留空的字段不覆盖原值；重复检测按「同歌手 + 同标题 + 同专辑」分组，默认保留时长最长的一首，清理时同步修正歌单、队列和洗牌池。
- **M3U 缺失重定位**：导入歌单时匹配不到的条目不再静默丢弃，而是记在歌单的缺失列表里；详情页出现「重定位缺失 N」按钮，选一个文件夹即可按文件名或去掉扩展名的文件名重新接回。
- **曲库备份 / 恢复**：侧边栏「备份 / 恢复」把曲库索引、标签、歌单与播放统计导出为 JSON。音频本身不打包；恢复后重新导入同名音频，导入器会自动把文件补到原有条目上。
- **切歌淡入淡出**：底部月亮按钮右侧的淡入淡出按钮可开关。开启后切歌先渐隐 180ms，再以 320ms 渐入，移动端和桌面端都生效；只作用于本地音源。

![专辑 / 歌手 / 文件夹浏览](docs/preview-browse.png)

![批量标签与重复清理](docs/preview-batch.png)

## 第三档：文件、在线与自动化

- **真正写回标签**：上面的「同时写回 MP3 / FLAC 文件」是可选项，默认不碰原文件。桌面端会用自写解析器重写 MP3 的 ID3v2.3（兼容读入 2.2/2.3/2.4）和 FLAC 的 Vorbis Comment；只保留音频数据与封面，写临时文件成功后再替换，避免中途损坏。
- **文件夹监听**：侧边栏「监听文件夹 · 自动入库」选一个目录，桌面端会持续监听（Windows/macOS 递归监听，Linux 监听根目录）。往目录里新增或替换音频，约 1 秒后自动解析并入库；已存在同路径文件不会重复。再次点击该按钮可停止监听。
- **多源聚合搜索**：在线音源页顶部「聚合搜索」会在已启用音源之间并行查询，按音频 URL 去重，最多合并 80 条；某个源超时或报错只提示失败数量，其余结果照常显示。聚合开关会记住。
- **在线音频离线缓存**：在线列表每行新增下载按钮。下载后生成独立本地曲目，路径记为 `在线缓存/<文件名>`，保留 `sourceName / license / licenseUrl / pageUrl`，断网可播；同名同大小视为已下载。直播流或无法确定扩展名的 URL 会拒绝下载，单文件上限 512MB。
- **第三方音源直链**：离线缓存和聚合只处理插件返回的直链；版权与许可仍以原站点为准，下载前请确认该音频允许保存。

![开源音频源](docs/preview-open-audio.png)

## 0.3.0 新增：在线歌词、自动封面、智能歌单

- **在线歌词**：沉浸歌词页右上角的「在线歌词」会拿当前曲目的标题、歌手和时长去 LRCLIB 搜索同步歌词，按匹配度打分后写入曲目；成功后会立刻替换当前歌词页，并在曲目上记住来源（如 `LRCLIB · The Beatles`）。右键菜单也能对任意曲目触发。
- **自动封面 / 专辑**：右键「补封面 / 专辑」通过 iTunes Search API 找同名歌曲，自动补上空缺的专辑和年份，并把 600×600 封面转成 data URL 存进 IndexedDB；失败时保留远程封面地址，不覆盖已有封面。
- **检查更新**：顶部工具栏的刷新按钮会读取 GitHub 最新 Release，弹窗显示当前版本与最新版本；有新版本时提供「打开发布页」。桌面端通过主进程请求，网页端直接请求 GitHub API。
- **智能歌单**：侧边栏「我的歌单」右侧的均衡器图标新建智能歌单，保存关键词和「只包含我喜欢的曲目」规则。曲库导入、删除或收藏变化后会自动重算，不需要手动加歌；在智能歌单里点垃圾桶只会把这首排除出该歌单，不会删除曲库文件。
- **测试链路**：LRCLIB 与 iTunes 均支持跨域，网页版和桌面版都能用；MusicBrainz 本次不稳定，未作为主路径。

![在线歌词匹配](docs/preview-online-lyrics.png)

## 0.4.0 新增：ReplayGain、WebDAV 与递归监听

- **ReplayGain 音量标准化**：导入时解析 MP3 的 `TXXX` 帧和 FLAC 的 Vorbis Comment，读取 `REPLAYGAIN_TRACK_GAIN` / `REPLAYGAIN_ALBUM_GAIN`（以及 `TRACK_PEAK`）。均衡器弹层里新增开关，开启后按当前曲目的增益换算线性倍数并乘进音量；没有标签的曲目按 0 dB 处理，不影响原有音量。
- **WebDAV 云备份**：「备份 / 恢复」弹窗新增 WebDAV 区块，可填服务器地址、远端文件名、用户名和密码。「上传」把曲库索引 JSON `PUT` 到自己的网盘，「恢复」拉取远端 JSON 并走与本地恢复相同的合并流程；桌面版通过主进程发请求，网页版保留直接 fetch 但可能被跨域拦截。
- **Linux 递归监听**：Linux 不再只监听根目录，改为给每个子目录单独挂 `fs.watch`；目录内新增子目录时自动补挂 watcher，删除目录时关闭旧句柄。Windows / macOS 继续用系统的递归监听。
- **未完成项**：Last.fm 需要 API Key 与 OAuth 授权，当前版本未接入；真正零间隙的 gapless 需要双解码器/音频缓冲队列，目前仍是 180ms 渐出 + 320ms 渐入的切歌方式。

![WebDAV 云备份](docs/preview-webdav.png)

> 0.4.0 的 Windows / macOS / Linux 包仍未做代码签名，首次运行可能触发 SmartScreen / Gatekeeper 提示；校验值随 Release 的 `SHA256SUMS.txt` 一起提供。

## 0.5.0 新增：插件市场、内容指纹与局域网入口

- **插件市场**：「音源插件」弹窗顶部列出官方卡片（0.6 起为五张）——开源音频源、全球电台、SomaFM、公共电台精选、示例音源，显示版本、作者与说明。点「安装」会从随包 `plugins/` 目录或当前站点下载对应 JS，安装后立即注册音源并自动跳到在线页；已安装的卡片按钮变灰。下方还可粘贴 `http(s)` 插件地址安装第三方插件，安装前会提示远程代码以完整页面权限执行。
- **全球电台**：基于 Radio Browser 公开 API，按点击量拉取热门电台；搜索时先按台名查，没有再按风格 / 国家查。每条结果显示国家与 tags，标注「公开电台」许可，可直接播放或离线缓存。无需 API Key，CORS 开放。
- **内容指纹去重**：「批量与清理」新增「计算指纹」。对本地音频取首尾各 64KB，加上文件大小与时长做 SHA-256，得到一个与标签无关的指纹；同一份音频即使改了标题、歌手或专辑也会落进同一组。扫描完成后可按内容清理副本，保留时长最长的一首，并同步修正歌单、队列和洗牌池。指纹会写回曲库，下次扫描直接复用。
- **手机 / 局域网入口**：侧边栏新增「手机 / 局域网」，列出本机所有非回环 IPv4 地址（如 `http://192.168.x.x:5180/`），一键复制。手机与电脑连同一 Wi-Fi，用手机浏览器打开即可使用同一套界面；桌面端内置只读 HTTP 服务已支持 Range 拖动。注意：曲库按浏览器 origin 分开保存，手机端需要自己导入音频或安装音源插件，不会自动同步电脑的 IndexedDB。
- **仍未做**：Capacitor 打包 Android / iOS 需要 Android SDK 与 Xcode 构建环境，本仓库只提供 PWA 安装方式；跨设备同步曲库（而不只是打开界面）需要额外的账号 / 同步服务，当前只提供 WebDAV 索引备份作为折中。

![插件市场](docs/preview-market.png)

![内容指纹去重](docs/preview-fingerprint.png)

## 0.6.0 新增：SomaFM 51 台与公共电台精选

- **SomaFM 电台全集**：新增 `plugins/soma-radio.js`，内置 SomaFM 官方 51 个频道，覆盖氛围、缓拍、电子、独立、爵士、金属、复古、圣诞等。每个频道直接连 `ice1.somafm.com` 的 128k MP3 流，不需要 API Key；标题、简介和封面来自官方 `channels.json`，播放时按频道页可回到原站。
- **公共电台精选**：新增 `plugins/public-radio.js`，收录 Radio Paradise 的 Main / Global / Rock / Mellow / Eclectic 五种混音，以及 KEXP 90.3 FM、WFMU Freeform，共 7 条公开流。Radio Paradise 为 192k MP3，KEXP / WFMU 为 128k MP3，都已实测可播。
- **示例音源瘦身**：`demo-radio.js` 只保留 3 条离线合成音轨，SomaFM 频道全部迁到独立插件，避免同时安装时出现重复的 SomaFM 源。
- **插件市场**：安装卡片从 3 张扩到 5 张；SomaFM 与公共电台精选都支持搜索频道名、风格或国家，安装后自动跳到在线页。
- **验证**：开发版实测 SomaFM 51 条列表全部返回，Beat Blender 流 `readyState=4`、`currentTime` 正常推进；公共电台 `stream.radioparadise.com/mp3-192` 同样可播，无脚本异常。

![SomaFM 51 个频道](docs/preview-soma.png)

## 0.7.0 新增：听歌报告、10 首内置曲目与细节完善

- **听歌报告**：侧边栏「听歌报告」打开一份完全本地的统计页。累计聆听时长、播放次数、曲库曲目、收藏数、连续天数都在顶部；下面有近 7 天柱状图、最近 5 周热力图、最常播放的 5 首歌与 5 位歌手，以及清晨 / 白天 / 傍晚 / 深夜的时段分布。
- **分享卡片**：报告右下角「生成分享卡片」会按当前封面主色画一张 1080×1440 的毛玻璃长图，包含累计时长、7 天柱状图和 Top 3，保存为 PNG，可以直接发到社交平台。图片在本机生成，不上传。
- **统计口径**：只有真正开始播放才计一次播放，暂停/继续不会重复计数；播放中每 10 秒累计一次时长，页面隐藏或退出前会补写一次。直播流按实际收听时长计入总时长，歌曲排名按条目标题累计。
- **内置曲目扩到 10 首**：新增「雨巷来信」「潮汐明信片」「霓虹走廊」「松间风」四首 48 秒原创器乐，配上四张液态玻璃封面。0.6 → 0.7 升级只补这 4 首，不会重复添加已有内置曲目。
- **修复睡眠按钮空白**：睡眠定时的月亮图标之前引用了不存在的 `#i-moon`，现在补上图标，按钮可见可点。
- **播放次数更准确**：播放次数改为播放真正开始后计数，加载失败或只是选中不播放不再增加次数；`按播放次数` 排序、最近播放和报告里的排名都使用同一份数据。
- **示例音源说明同步**：插件市场里的「示例音源」版本改为 1.2，描述改成 3 条离线合成音轨，不再宣称包含 SomaFM。

![听歌报告](docs/preview-report.png)

![分享卡片](docs/preview-share.png)

![10 首内置曲目](docs/preview-070-main.png)

## 0.9.0 新增：AI 控制接口、任务栏按钮与逐字歌词、下载队列

- **AI 播放器控制接口**：桌面端启动后监听 `127.0.0.1`（默认端口 4789，被占用时自动换端口），所有 `/v1` 接口除健康检查外都要 Bearer token。侧边栏「AI 控制接口」可查看地址、在线客户端数、复制 / 重置 token 和示例 curl；也支持用 `?token=` 给 SSE 客户端鉴权。
- **接口范围**：`GET /v1/state` 当前曲目与进度、`GET /v1/events` SSE 实时状态、`POST /v1/play|pause|resume|toggle|next|prev|seek|volume|search|enqueue|command`，以及 `GET|POST /v1/queue`、`GET /v1/lyrics`。请求通过主进程转发给播放器，多个 AI / 脚本客户端可以同时连接。
- **Windows 任务栏缩略图按钮**：Windows 下窗口缩略图悬停时显示上一首、播放 / 暂停、下一首三个按钮，状态与托盘菜单、系统媒体键、页面播放器同步。
- **逐字歌词**：LRC 解析器支持 `<mm:ss.xx>` 词级时间轴，当前行按字符着色；主歌词页、桌面歌词窗都能逐字点亮。普通按行 LRC 仍然兼容，不影响旧歌词。
- **下载队列**：在线音源每行下载按钮改为入队，顶部「下载全部」可批量加入；队列弹窗可设置下载目录、命名模板、1–3 路并发、内嵌封面 / 歌词和完成后同步 WebDAV，支持暂停、继续、重试、清除完成与打开目录。
- **内嵌与 WebDAV**：桌面端保存时把封面写入 MP3 `APIC` / FLAC Picture、歌词写入 `USLT` / `LYRICS`，无标签 MP3 也能补写；无法内嵌的格式会保存同名封面和 `.lrc`。WebDAV 复用「备份 / 恢复」里的服务器与账号，自动建 `liuli-music` 目录并用二进制 PUT 上传。

![下载队列](docs/preview-downloads.png)

![AI 控制接口](docs/preview-ai-api.png)

![逐字歌词](docs/preview-karaoke.png)

## 0.8.1 新增：一行插件导入聚合音源

- **一行导入**：插件管理顶部新增「一行导入」输入框，粘贴一个插件地址、一个订阅 JSON 地址、或用空格 / 换行分开的多个地址，即可一次安装多个音源。
- **订阅格式**：订阅是一个 JSON 文件，`plugins` 数组里每项包含 `name` 和 `url`；`url` 支持相对路径。示例见 `plugins/subscription.json`，一行导入 `plugins/subscription.json` 可一次装齐 4 个开源源。
- **一键示例**：弹窗里提供「琉璃开源聚合源（4 个）」按钮，点一下就会导入开源音频源、Radio Browser、SomaFM、公共电台精选。
- **去重与进度**：按插件地址去重，重复导入会自动跳过；完成后提示新增 / 跳过 / 失败数量。
- **兼容范围**：当前运行时不支持 MusicFree / LX 的插件代码格式，遇到这类插件会明确提示，不会静默安装失败。

![一行导入音源](docs/preview-plugins.png)

## 0.8.0 新增：自建音乐服务器与系统托盘

- **音乐服务器**：侧边栏「音乐服务器」可连接 Navidrome、Airsonic、Gonic、Ampache 等 Subsonic / OpenSubsonic 服务。填服务器地址、用户名、密码，先「测试连接」再保存；连接后以独立音源出现在「在线音源」，列出最近添加的 12 张专辑（最多 120 首），顶部搜索框会调用 `search3` 搜全库。
- **多服务器**：每台服务器单独命名、单独保存，可随时编辑或移除；配置只写入本机 IndexedDB，应用不会上传。桌面版由主进程发请求，绕开浏览器 CORS；网页 / PWA 版需要服务器允许跨域。
- **流播放与封面**：曲目走 Subsonic `stream` 接口，封面走 `getCoverArt`，保留专辑、年份、时长和格式；在线列表可以直接播放，也可以下载到本地曲库。
- **系统托盘**：Windows / macOS / Linux 桌面端常驻托盘图标，关闭主窗口会收进托盘而不是退出；右键菜单提供显示主窗口、播放 / 暂停、上一首、下一首、退出；双击图标回到主窗口，托盘提示随当前歌曲更新。
- **全局媒体键**：注册 `MediaPlayPause`、`MediaNextTrack`、`MediaPreviousTrack`，键盘媒体键可直接控制播放；与页面内快捷键、MediaSession 共用同一套播放状态。
- **在线列表播放态修复**：点击在线曲目后当前行会正确高亮，不再只在首次渲染时判断。

![音乐服务器](docs/preview-server.png)

## 性能与离线

- **导入 3 路并发**：读标签、解码时长、封面取色同时跑 3 个文件，一批只写一次 IndexedDB，进度文案实时更新；串行改并发后大批量导入明显更快。
- **桌面端流式播放**：Electron 内置服务对音频返回 `Accept-Ranges`，支持 `Range` 分片（206/416），大文件拖动进度不再整文件读入内存。
- **长列表虚拟化**：曲目超过 200 首时只给视口附近的约 20–40 行建 DOM，其余用容器高度撑起滚动条，滚动时按 `requestAnimationFrame` 换窗口。3000 首实测首屏渲染 3ms、实际 DOM 18 行；移动端按 58px 行高通算。少于此阈值仍一次性渲染，保留原来的列表行为。
- **断点续播**：每首本地歌曲单独记播放位置，暂停、切歌、切到后台、关页面时写入；下次点开从上次停下的地方接着放（接近结尾或不到 3 秒则从头开始）。曲目封面底部有一条细进度条，未播完的曲目能一眼看出听到哪儿了。
- **视图滚动记忆**：从音乐库滚到中间再点进歌单、切回来时回到原来的位置，不用重新往下翻。
- **首屏不等插件**：启动时先渲染曲库，再异步激活音源插件；插件多或某个插件较慢也不会拖住首屏。
- **频谱按需绘制**：只在歌词页可见时以 30fps 画，渐变对象按画布尺寸与主色缓存；不看歌词就不占 CPU。
- **离线壳**：`sw.js` 网络优先、失败回落缓存，服务停掉或断网时界面仍能打开（已缓存过的资源可用）；补了 PNG 192/512 图标，桌面和手机都能"安装"。
- **启动器单实例**：重复双击 `琉璃音乐.exe` 不会再起第二个托盘，只会把已有页面唤到前台。

## 跑起来

> **必须通过 http 打开**。直接双击 `index.html` 会因为 `file://` 限制导致 ES 模块无法加载、IndexedDB 不可用。

## 各平台怎么用

| 平台 | 推荐入口 | 产物 |
| --- | --- | --- |
| Windows | 双击 `琉璃音乐.exe`（轻量启动器，不依赖 Node/Python） | 托盘常驻，关窗继续播 |
| Windows / macOS / Linux | Electron 桌面版 | `npm run desktop`，或安装打包产物 |
| macOS | 双击 `启动.command`；或 `打包-macOS.command` 生成 `.app` | 也可用 CI 产出的 `.dmg` |
| Linux | `sh 启动.sh`；`bash install-linux.sh` 写入应用菜单 | 也可用 CI 产出的 `.AppImage` / `.deb` |
| 手机 / 平板 | 浏览器访问后"添加到主屏幕" | PWA；用 GitHub Pages 的 HTTPS 地址才能真正离线安装 |

**Windows · 轻量启动器（已验证）**：双击 `琉璃音乐.exe`。它把静态服务、托盘图标和「打开琉璃音乐」按钮打包在一起，**不依赖 Node 也不依赖 Python**；关窗口只是收进托盘继续播放，点「退出」才停服务。

![Windows 启动器](docs/preview-launcher.png)

也可以双击 `启动.bat`（纯命令行方式，按 Node → Python 3 → PowerShell 三档回落）。

**Electron 桌面版（三平台同一套壳）**：

```bash
npm install
npm run desktop        # 开发模式直接开桌面窗口
npm run smoke          # 无交互自检：截图主窗与桌面歌词窗后退出
```

外壳内置只读 HTTP 服务，固定监听 `127.0.0.1:5180`（`LIULI_PORT` 可改），并用单实例锁避免二次启动；固定端口是为了让 IndexedDB 曲库和 Service Worker 每次都能落在同一个 origin 上。桌面歌词是独立的透明置顶窗，`Ctrl+Alt+L` 切换鼠标穿透。

**打包安装包**：

```bash
npm run pack:dir       # 当前平台免安装目录（dist/*-unpacked）
npm run pack:win       # Windows：NSIS 安装包 + 便携版
npm run pack:mac       # macOS：dmg + zip（x64 / arm64）
npm run pack:linux     # Linux：AppImage + deb
```

macOS 的 dmg 必须在 macOS 上打；Linux 包同理。仓库带了 `.github/workflows/build.yml`，推一个 `v*` tag（或在 Actions 里手动运行 `build-desktop`），会分别在三台 GitHub 托管的机器上构建，产物在 workflow 的 Artifacts 里下载。国内网络如果卡在 Electron 下载，先设 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 再执行。当前构建未做代码签名：Windows SmartScreen、macOS Gatekeeper 会提示，需要自行右键打开或配置证书。

手机端的 HTTPS 版本用 `.github/workflows/pages.yml`（`deploy-web`）发布到 GitHub Pages；在仓库 Settings → Pages 把 Source 选为 GitHub Actions 即可。

**纯浏览器 / 局域网（不装桌面版）**：

```bash
npm start                       # node serve.mjs，零依赖，支持 Range 拖动进度
node serve.mjs --host 0.0.0.0   # 让手机通过局域网访问
```

**重建 Windows 启动器**（改了界面或图标之后）：`powershell -ExecutionPolicy Bypass -File build-launcher.ps1`。源码在 `launcher/Launcher.cs`，用系统自带 csc 编译，不需要 Visual Studio；exe 未签名，SmartScreen 首次可能提示。

**手机 / 平板**：电脑上执行 `node serve.mjs --host 0.0.0.0`，手机在同一 Wi-Fi 访问 `http://<电脑IP>:5173`，可"添加到主屏幕"当快捷方式；但 Service Worker 需要 HTTPS，想真正离线安装，把仓库推到 GitHub、在 Settings → Pages 里把 Source 选成 GitHub Actions，`deploy-web` 工作流会发布一个 HTTPS 站点，手机用它打开再添加到主屏幕即可。

**第一次打开**：把音频文件或整个文件夹拖进窗口；没有歌可以先点"载入示例（离线合成）"看完整效果——三段氛围音是 Web Audio 现场合成的，不联网、无版权素材。

## 音源插件

侧边栏底部「音源插件」进入管理面板，可以安装本地 `.js` 插件、启用/停用、删除。顶部「插件市场」有 5 张官方卡片：

- **开源音频源**：Wikimedia Commons 自由许可音频，可搜索，不需要 Key；
- **全球电台**：Radio Browser 公开电台，按台名 / 国家 / 风格搜索；
- **SomaFM 全集**：51 个公开频道，直接连官方 128k MP3 流；
- **公共电台精选**：Radio Paradise 五种混音 + KEXP + WFMU；
- **示例音源**：3 条现场合成的离线音轨，用来验证插件链路。

插件就是一个普通 JS 文件，跑在页面里，向运行时注册音源：

```js
liuli.meta({ name: '示例音源', version: '1.2', author: '琉璃音乐' });

liuli.registerSource({
  id: 'synth',                       // 全局唯一
  name: '本地合成音源',
  desc: '离线可用',

  async list() {                     // 也可以按分类/分页返回
    return [{
      id: 'pad',
      title: '低频垫音',
      artist: '琉璃合成器',
      album: '插件合成',
      url: 'https://…/a.mp3',        // 直链，或 blob:/data: URL
      cover: 'https://…/a.jpg',      // 可选
      duration: 8,                   // 可选，不填就按流未知处理
      format: 'WAV'
    }];
  },

  async search(q) { /* 可选 */ }
});
```

完整协议见 `plugins/README.md`。入口与限制：

- **一行导入**：插件管理顶部输入框可以粘贴插件地址、订阅 JSON 地址，或用空格 / 换行分开的多个地址。订阅格式如下，`url` 支持相对路径：

  ```json
  {
    "name": "我的聚合音源",
    "plugins": [
      { "name": "开源音频源", "url": "https://example.com/open-audio.js" },
      { "name": "我的电台", "url": "https://example.com/radio.js" }
    ]
  }
  ```

  随包示例 `plugins/subscription.json` 一次装齐 4 个开源源；弹窗里的「琉璃开源聚合源（4 个）」按钮就是导入它。重复地址会跳过，完成后显示新增 / 跳过 / 失败数量。

- 插件装进 IndexedDB（`plugins` 表），启动时自动激活已启用的插件；停用会立刻从侧边栏与搜索中移除。
- 执行方式是 `new Function`，**不是安全沙箱**，只装你信任的文件；插件能读页面里的 IndexedDB 和网络。
- 远程音频走独立的 `<audio>` 元素，不受 `createMediaElementSource` 的 CORS 静音限制；代价是均衡器与频谱**只对本地文件生效**，远程流显示静默波形。
- 示例里的 SomaFM 是公开电台，能否播放取决于你的网络环境；播不动就换本地合成音源那条。

## 桌面歌词

点歌词页右上角的「桌面歌词」按钮，会打开一个独立的窄条窗口：

![桌面歌词](docs/preview-lyrics-win.png)

- **浏览器**：`window.open` 一个小窗口，可以拖到副屏，靠 `BroadcastChannel('liuli-lyrics')` 与主窗口同步歌名、进度、逐字染色、主题色与封面（封面转 data URL 传递，避开 blob 跨标签失效）。
- **Electron**：真正的无边框透明置顶窗，`alwaysOnTop: 'screen-saver'`、不占任务栏、可跨工作区；窗口内可直接上一首 / 暂停 / 下一首，也可拖动任意位置。
- 按 `Ctrl + Alt + L`（Electron 全局快捷键）切换**鼠标穿透**：锁定后点击会穿到下面的窗口，适合边工作边看歌词；窗口里也有锁定按钮。
- 主窗口关掉歌词窗会收到 `closed` 事件并复位按钮状态；换歌、暂停、seek 都是实时推送（约 240ms 一次）。
- **外观自定义**：歌词页右上角「外观」可调字号（20–64px）、透明度（35%–100%）、颜色（跟随封面 / 月白 / 暖金 / 薄荷 / 雾玫）和行数（三行 / 双行 / 单行）。设置存在 `liuli-lyrics-style`，主窗与歌词窗通过 BroadcastChannel 即时同步；精调字号与透明度后，桌面歌词可以只保留当前行，适合窄条副屏。

![桌面歌词外观设置](docs/preview-lyrics-style.png)

![桌面歌词窄条](docs/preview-lyrics-win-style.png)

## 均衡器

`nowbar` 最右侧的推子图标打开均衡器：

![均衡器](docs/preview-eq.png)

- 8 段：62 / 125 / 250 / 500 / 1k / 2k / 4k / 8k Hz，每段 ±12dB，拖动即时生效。
- 预设：平直、流行、摇滚、电子、人声、深夜、低音增强；点预设直接套用曲线。
- 开关与增益存进 `settings`（`eqGains` / `eqPreset` / `eqEnabled`），下次打开自动恢复；关闭时增益归零而不是断开音频图。
- 只作用于本地音源（Web Audio 图内）；远程插件流不经过这条链。

## 快捷键

| 键 | 作用 |
| --- | --- |
| `Space` | 播放 / 暂停 |
| `←` / `→` | 后退 / 前进 5 秒 |
| `Ctrl + ←` / `Ctrl + →` | 上一首 / 下一首 |
| `↑` / `↓` | 音量 |
| `M` | 静音 |
| `F` | 收藏当前曲目 |
| `L` | 打开 / 关闭歌词页 |
| `Esc` | 关闭歌词页、均衡器面板、收起侧边栏 |
| `Ctrl + Alt + L` | 桌面歌词鼠标穿透（仅 Electron） |

系统媒体键（键盘上的播放/上一首/下一首、耳机线控、锁屏控制）通过 MediaSession 生效。

## 目录结构

```
B1/
├── index.html                 # 主页面
├── lyrics-win.html            # 桌面歌词独立窗
├── manifest.webmanifest       # PWA
├── sw.js                      # Service Worker（网络优先 + 离线回落）
├── assets/
│   ├── icon.svg
│   ├── icon-192.png / icon-512.png / apple-touch-icon.png
│   ├── audio/                 # 10 首内置原创曲目（MP3 + LRC）
│   ├── covers/                # 内置曲目封面
│   ├── css/
│   │   ├── style.css          # 主题变量、玻璃质感、均衡器、响应式
│   │   └── lyrics-win.css     # 桌面歌词窗
│   └── js/
│       ├── core.js            # 标签解析、LRC、取色、IndexedDB（纯逻辑）
│       ├── demo.js            # 内置曲目清单与入库
│       ├── lyrics-win.js      # 桌面歌词窗逻辑
│       └── app.js             # 播放引擎 + 插件运行时 + 界面编排
├── tools/
│   └── make-builtin-music.mjs # 重新合成内置曲目（需 ffmpeg）
├── plugins/
│   ├── demo-radio.js          # 示例音源插件
│   └── README.md              # 插件协议
├── electron/
│   ├── main.cjs               # 桌面外壳（内置本地静态服务、歌词窗、全局快捷键）
│   └── preload.cjs            # 暴露 liuliDesktop（openLyrics / setLyricsLock）
├── serve.mjs                  # 零依赖静态服务（Node，Range / 自动开浏览器）
├── serve.ps1                  # 同一套服务的 PowerShell 兜底版（无 Node/Python 时用）
├── 琉璃音乐.exe                # Windows 启动器（内嵌服务 + 托盘，已编译好）
├── launcher/Launcher.cs       # 启动器源码
├── build-launcher.ps1         # 重新编译启动器（用系统自带 csc）
├── 启动.bat / 启动.sh          # 纯命令行启动（Node → Python 3 → PowerShell）
├── 启动.command               # macOS 双击启动
├── 打包-macOS.command          # 生成 dist/琉璃音乐.app
├── install-linux.sh           # 写入 Linux 应用菜单
└── docs/                      # 预览图
```

## 数据与隐私

- 全部数据在浏览器 **IndexedDB**（库名 `liuli-music`，四个表：`tracks` / `playlists` / `settings` / `plugins`）。
- 你导入的音频文件**不会被复制**：库里保存的是 `File` 引用，播放时用 `URL.createObjectURL` 直接读原文件。移动或删除源文件后，条目会提示失效。
- 内置曲目是随包的静态文件（约 9.4MB），首次启动会复制成 Blob 存入 IndexedDB，清除站点数据后会重新载入。
- 不联网、无埋点、无账号——**除非你主动安装并播放网络音源插件**，那时才会向插件里写的地址发请求。
- 清除站点数据等于清空音乐库和已装插件。

## 关于在线音源

LX Music、YesPlayMusic、AlgerMusicPlayer 这类项目本质都绕不开第三方平台接口，靠"仅供学习"的免责声明兜底，实际处于版权灰区，插件源随时会失效。这个项目不内置任何平台接口，只提供**装载能力**：音源由你自己写或自己找，播放器负责播放、队列、歌词、桌面歌词这些"壳"的部分。

示例插件用的是公开电台和程序合成的音频，不涉及版权录音制品。

## 已知限制

- `m4a` / `aac` 的内嵌标签未解析，用文件名兜底（`歌手 - 歌名` 会自动拆分）。
- 不支持 WMA；FLAC 与 MP3 的播放能力取决于浏览器。
- 歌词只支持标准 LRC，不解析 KRC / QRC 逐字格式。
- 批量导入以 3 路并发解析（读标签 + 解码时长 + 取色），约每首 0.2~0.6 秒；几千首仍需要等待。批量标签弹窗一次最多列出全部曲目，超大曲库建议先用筛选缩小范围。
- 远程音源不参与均衡器与频谱；封面、歌词取不到时显示占位。
- Electron 安装包已接入 `.github/workflows/build.yml` 三平台构建；本机已生成 Windows 的 NSIS 安装包与便携版（便携版实跑通过，安装包未做静默安装测试），macOS / Linux 产物需在对应系统或 CI 上生成，且全部未签名。

## Roadmap

- [x] 音源插件加载器（本地 JS 适配器）
- [x] 桌面歌词独立窗口（Electron 透明置顶窗 + 浏览器独立窗）
- [x] 均衡器（8 段 BiquadFilter + 预设）
- [x] 专辑 / 歌手 / 文件夹浏览、批量标签、重复清理、M3U 重定位、曲库备份、切歌淡入淡出
- [x] 播放统计与听歌报告（累计时长、7 天柱状图、5 周热力图、Top 歌曲 / 歌手、时段分布、分享卡片）
- [ ] 歌词逐字（KRC）解析
- [x] GitHub Actions 打包三平台安装包

## 许可

MIT。示例音源为程序合成或公开网络电台，不含任何第三方录音制品。




