/* ============================================================
 * 琉璃音乐 · plugin-catalog.js
 * 国内主流音乐 / 音频平台音源目录。
 *
 * 这里只保存插件地址与元数据，不保存插件代码，也不随包分发
 * 任何录音。插件由 MusicFree 社区维护，安装后下载到本地
 * IndexedDB；所有代码都在本机执行，请只安装你信任的来源。
 * ============================================================ */

export const PLUGIN_CATALOG_VERSION = 1;

const GH = 'hebijunge/musicfree-plugins';
const FILE_ROOT = {
  jsdelivr: `https://cdn.jsdelivr.net/gh/${GH}@master/plugins/`,
  fastly: `https://fastly.jsdelivr.net/gh/${GH}@master/plugins/`,
  pages: `https://hebijunge.github.io/musicfree-plugins/plugins/`
};

const entry = (id, name, version, file, badge, desc) => ({
  id, name, version, file, badge, desc,
  author: 'MusicFree 社区',
  mirrors: [
    FILE_ROOT.jsdelivr + file,
    FILE_ROOT.fastly + file,
    FILE_ROOT.pages + file
  ]
});

export const PLUGIN_CATALOG = [
  entry('netease', '网易云音乐', '1.9.63', 'netease-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、歌词、评论与多档音质；部分 VIP / 版权曲目会失败或只给试听。'),
  entry('qq', 'QQ 音乐', '1.9.51', 'qq-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜、歌词与评论；支持多档音质与登录态。'),
  entry('kugou', '酷狗音乐', '1.9.59', 'kugou-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜、歌词与评论；VIP / 下架曲目可能无法取链。'),
  entry('kuwo', '酷我音乐', '1.9.45', 'kuwo-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜、歌词与评论；支持常用音质档位。'),
  entry('migu', '咪咕音乐', '1.9.38', 'migu-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜与歌词；部分版权曲目需要会员。'),
  entry('qishui', '汽水音乐', '1.9.53', 'qishui-source.plugin.js', '音乐 · 热歌',
    '抖音系曲库，搜索、歌单与歌词；部分内容受版权限制。'),
  entry('qianqian', '千千音乐', '1.1.2', 'qianqian-source.plugin.js', '音乐',
    '搜索、专辑、排行榜与歌单；当前平台曲库接口不稳定，搜索结果可能为空。'),
  entry('huawei', '华为音乐', '1.0.4', 'hwmusic-source.plugin.js', '音乐',
    '搜索、歌单、排行榜与歌词；部分曲目取链依赖平台接口。'),
  entry('5sing', '5sing 原创音乐', '1.0.2', '5sing-source.plugin.js', '原创音乐',
    '原创音乐与翻唱曲库，搜索、歌单与歌词；部分曲目直链会校验失败。'),
  entry('bilibili', 'B 站音频', '1.1.15', 'bilibili-source.plugin.js', '视频音频',
    '搜索视频音频、合集与链接解析；适合现场、MV、翻唱与合集。'),
  entry('ximalaya', '喜马拉雅', '1.2.5', 'ximalaya-source.plugin.js', '有声',
    '有声书、播客与电台搜索；付费 / DRM 内容无法播放。'),
  entry('qingting', '蜻蜓 FM', '1.0.4', 'qingting-source.plugin.js', '有声',
    '电台、新闻与有声内容；部分节目直链带校验。'),
  entry('lizhi', '荔枝 FM', '1.0.3', 'lizhi-source.plugin.js', '有声',
    '播客、电台与语音内容；部分节目取链会失败。'),
  entry('fanqie', '番茄畅听', '1.3.3', 'fanqie-source.plugin.js', '有声',
    '小说、评书与有声内容；版权曲目 / 付费章节会受限。'),
  entry('missevan', '猫耳 FM', '1.1.0', 'missevan-source.plugin.js', '有声',
    '广播剧、有声漫画与配音内容；DRM 内容无法播放。')
];

export function pluginMirrors(item) {
  return item?.mirrors?.length ? item.mirrors : [];
}

