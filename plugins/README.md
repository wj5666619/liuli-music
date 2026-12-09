# 音源插件目录

放这里的 `.js` 文件不会自动加载，需要在应用里手动安装（侧边栏「音源插件」→ 安装 .js），或者点「安装示例」直接装 `demo-radio.js`。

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
- 在线条目不会写进本地音乐库，关掉插件就消失。
- 插件代码在主页面里直接执行，**没有沙箱**。只装你自己写的或信任来源的文件。

## 注意

- 在线流通过独立的 `<audio>` 元素播放，不经过 Web Audio，所以频谱和均衡器对在线流不生效。
- 跨域限制：如果是普通的 mp3/m4a 直链而不是流，服务器需要允许跨域，否则可能播不出声。
- 不要用插件去抓有版权限制的音乐平台接口 —— 这是这类项目最容易踩的坑，本项目不提供任何内置音源，也是这个原因。
