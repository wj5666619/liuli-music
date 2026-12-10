# 音源插件目录

放这里的 `.js` 文件不会自动加载，需要在应用里手动安装（侧边栏「音源插件」→「一行导入」粘贴地址），或者在「在线音源」页点内置入口一键安装。

目前仓里带五个可一键安装的内置音源：

- `demo-radio.js`：离线合成音源，演示插件协议与现场合成。
- `open-audio.js`：Wikimedia Commons 自由许可音频，支持搜索，不需要 API Key。
- `radio-browser.js`：Radio Browser 全球公开电台，按台名 / 风格 / 国家搜索，不需要 API Key。
- `soma-radio.js`：SomaFM 51 个公开频道，氛围、电子、独立、爵士、金属等。
- `public-radio.js`：Radio Paradise 五种混音 + KEXP + WFMU，7 条精选公开流。

侧边栏「音源插件」里的 **插件市场** 会直接列出这些文件，点安装即可；弹窗顶部的 **一行导入** 支持插件地址、订阅 JSON、多个用空格 / 换行分开的地址。示例订阅 `subscription.json` 一次装齐上面 4 个开源源（不含离线示例）：

```json
{
  "name": "琉璃开源聚合音源",
  "plugins": [
    { "name": "开源音频源", "url": "./open-audio.js" },
    { "name": "全球电台", "url": "./radio-browser.js" }
  ]
}
```

`url` 可以是相对路径，也可以是 `https://` 绝对地址；重复地址会被跳过。

## 协议

```js
liuli.meta({ name, version, author, desc });   // 可选

liuli.registerSource({
  id: 'my-source',            // 必填，同一插件内唯一
  name: '我的音源',            // 显示名
  desc: '一句话说明',          // 可选

  async list() {              // 返回条目数组
    return [{
      id: 'track-1',
      title: '歌名',
      artist: '歌手',
      album: '专辑',           // 可选
      url: 'https://example.com/a.mp3',
      cover: 'https://example.com/a.jpg',  // 可选，网络图片
      duration: 213,           // 可选，秒
      format: 'MP3',           // 可选
      variants: [              // 可选：同一首的多音质直链，下载时按设置自动挑
        { quality: 'lossless', url: 'https://example.com/a.flac', format: 'FLAC' },
        { quality: 'high',     url: 'https://example.com/a-320.mp3', format: 'MP3' },
        { quality: 'medium',   url: 'https://example.com/a-128.mp3', format: 'MP3' }
      ],
      license: 'CC BY 4.0',    // 可选，许可证名称
      licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
      pageUrl: 'https://commons.wikimedia.org/wiki/File:...', // 可选，来源页
      lrc: '[00:12.00]第一句歌词\n...'      // 可选
    }];
  },

  async search(q) {           // 可选
    return this.list().then(all =>
      all.filter(t => (t.title + t.artist).includes(q)));
  }
});
```

- 只要 `list` 或 `search` 有一个就能用；两个都提供时，搜索框会调用 `search`。
- 条目必须有 `url`（直链，浏览器能直接播的音频/流），否则会被过滤掉。支持 `https://`、`blob:`、`data:` —— 插件可以现场合成音频再用 blob URL 播放，示例插件里的「本地合成音源」就是这么做的。
- `variants` 用于下载音质选择：`quality` 识别 `lossless/flac`、`high/320`、`medium/128`、`low`。用户选「无损优先」但没有无损时，会选最高可用音质并在下载队列里提示；没有 `variants` 时沿用 `url`。
- 在线条目不会写进本地音乐库，关掉插件就消失。
- 插件代码在主页面里直接执行，**没有沙箱**。只装你自己写的或信任来源的文件。

## MusicFree 单文件插件

0.12.0 起也能直接安装 MusicFree 的插件。典型的 MusicFree 插件长这样：

```js
module.exports = {
  platform: 'example',
  version: '1.0',
  search: async (q, page, type) => [/* items */],
  getMediaSource: async (item, quality) => ({ url: 'https://...' }),
  getLyric: async (item) => '[00:00.00]...',
  importMusicSheet: async (url) => [/* items */],
  getMusicComments: async (item) => [/* comments */]
};
```

安装时选 `.js` 文件或粘贴内容，应用会自动识别并注册为在线音源。运行时内置：

| 依赖 | 实现 |
| --- | --- |
| `axios` | fetch / Electron `net:fetch-text`，支持 GET / POST、params、headers、超时 |
| `cheerio` | 基于 DOMParser 的常用选择器、text / html / attr / find / map / each |
| `crypto-js` | 页面全局 CryptoJS |
| `dayjs` | 页面全局 dayjs |
| `he` | 页面全局 he |
| `webdav` | 不支持，会提示改用琉璃内置 WebDAV |

播放时会自动解析 `getMediaSource`。如果地址需要 Referer / User-Agent，桌面版会包成 `127.0.0.1:5180/__liuli_proxy?...`，支持 Range 拖动；Web 版没有代理，可能被防盗链挡住。插件代码同样在本地执行，没有沙箱，装之前会二次确认。

## 注意

- 在线流通过独立的 `<audio>` 元素播放，不经过 Web Audio，所以频谱和均衡器对在线流不生效。
- 跨域限制：如果是普通的 mp3/m4a 直链而不是流，服务器需要允许跨域，否则可能播不出声。
- 不要用插件去抓有版权限制的音乐平台接口 —— 这是这类项目最容易踩的坑。本项目只附带 **自由许可 / 公共领域** 的 Wikimedia Commons 示例源，不内置商业平台接口。
