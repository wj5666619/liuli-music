/* ============================================================
 * 琉璃音乐 · plugin-catalog.js
 * MusicFree 音源目录：默认国内平台 + 可选扩展音源。
 *
 * 这里只保存插件地址与元数据，不保存插件代码，也不随包分发
 * 任何录音。插件由 MusicFree 社区维护，安装后下载到本地
 * IndexedDB；所有代码都在本机执行，请只安装你信任的来源。
 * ============================================================ */

export const PLUGIN_CATALOG_VERSION = 2;

const GH = 'hebijunge/musicfree-plugins';
const FILE_ROOT = {
  jsdelivr: `https://cdn.jsdelivr.net/gh/${GH}@master/plugins/`,
  fastly: `https://fastly.jsdelivr.net/gh/${GH}@master/plugins/`,
  pages: `https://hebijunge.github.io/musicfree-plugins/plugins/`
};

const entry = (id, name, version, file, badge, desc, extended = false) => ({
  id, name, version, file, badge, desc, extended,
  author: 'MusicFree 社区',
  mirrors: [
    FILE_ROOT.jsdelivr + file,
    FILE_ROOT.fastly + file,
    FILE_ROOT.pages + file
  ]
});

/* 默认安装：国内主流音乐 + 有声平台。启动时只保证这一组可用。 */
export const PLUGIN_CATALOG = [
  entry('netease', '网易云音乐', '1.9.66', 'netease-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、歌词、评论与多档音质；部分 VIP / 版权曲目会失败或只给试听。'),
  entry('qq', 'QQ 音乐', '1.9.51', 'qq-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜、歌词与评论；支持多档音质与登录态。'),
  entry('kugou', '酷狗音乐', '1.9.59', 'kugou-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜、歌词与评论；VIP / 下架曲目可能无法取链。'),
  entry('kuwo', '酷我音乐', '1.9.47', 'kuwo-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜、歌词与评论；支持常用音质档位。'),
  entry('migu', '咪咕音乐', '1.9.39', 'migu-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜与歌词；部分版权曲目需要会员。'),
  entry('qishui', '汽水音乐', '1.9.60', 'qishui-source.plugin.js', '音乐 · 热歌',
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
  entry('qingting', '蜻蜓 FM', '1.1.0', 'qingting-source.plugin.js', '有声',
    '电台、新闻与有声内容；部分节目直链带校验。'),
  entry('lizhi', '荔枝 FM', '1.0.3', 'lizhi-source.plugin.js', '有声',
    '播客、电台与语音内容；部分节目取链会失败。'),
  entry('fanqie', '番茄畅听', '1.4.0', 'fanqie-source.plugin.js', '有声',
    '小说、评书与有声内容；版权曲目 / 付费章节会受限。'),
  entry('missevan', '猫耳 FM', '1.2.0', 'missevan-source.plugin.js', '有声',
    '广播剧、有声漫画与配音内容；DRM 内容无法播放。'),

  /* 可选扩展：不随默认启动安装，用户自己按需点。 */
  entry('1ting', '一听音乐', '1.1.0', '1ting-source.plugin.js', '扩展 · 音乐',
    '老牌音乐站，搜索、歌单与榜单；部分老歌直链已失效。', true),
  entry('streetvoice', '街声', '1.1.1', 'streetvoice-source.plugin.js', '扩展 · 独立音乐',
    '独立音乐与原创作品，搜索、歌单与榜单；曲库偏小众。', true),
  entry('kuaiyin', '快音', '1.0.4', 'kuaiyin-source.plugin.js', '扩展 · 短视频音频',
    '短视频热门音频与伴奏搜索；部分内容版权受限。', true),
  entry('apple', 'Apple Music', '1.0.3', 'apple-music.plugin.js', '扩展 · 音乐',
    '苹果音乐目录与试听预览；无登录态时通常只能拿到试听片段。', true),
  entry('jamendo', 'Jamendo', '1.0.4', 'jamendo-source.plugin.js', '扩展 · CC 音乐',
    'CC 授权独立音乐，免登录；曲库与华语流行差异较大。', true),
  entry('ytmusic', 'YouTube Music', '0.1.0', 'ytmusic-source.plugin.js', '扩展 · 海外音乐',
    'YouTube Music 搜索、播放与歌词；0.1.0 早期版本，部分地区需要代理，版权曲目可能只给片段。', true),
  entry('agg', '聚合音源', '1.9.22', 'agg-source.plugin.js', '扩展 · 聚合',
    '聚合多个平台的搜索结果与取链；单个平台失败时会尝试其他源。', true),
  entry('joox', 'JOOX 音乐', '1.1.6', 'joox-source.plugin.js', '扩展 · 音乐',
    '东南亚曲库，搜索与歌单；部分版权曲目需要登录或会员。', true),
  entry('htqyy', '好听轻音乐', '1.2.3', 'htqyy-source.plugin.js', '扩展 · 轻音乐',
    '轻音乐、纯音乐与放松歌单；适合作为背景音乐补充。', true),
  entry('fanqie-audio', '番茄畅听·有声书', '1.2.0', 'fanqie-audio-source.plugin.js', '扩展 · 有声',
    '番茄畅听的有声书入口；付费章节与 DRM 内容仍受限。', true),
  entry('lrts', '懒人听书', '1.2.0', 'lrts-source.plugin.js', '扩展 · 有声',
    '有声书、评书与电台；部分专辑需要平台会员。', true),
  entry('bokantingshu', '博看听书', '1.0.2', 'bokantingshu-source.plugin.js', '扩展 · 有声',
    '期刊、图书与有声内容；曲库偏出版类。', true),
  entry('neteaseradio', '网易云电台', '1.1.5', 'neteaseradio-source.plugin.js', '扩展 · 电台',
    '网易云电台节目与播客；和网易云音乐主库分开。', true),
  entry('cctv', 'CCTV 听音', '1.0.4', 'cctv-source.plugin.js', '扩展 · 电台',
    '央视节目音频与回听；内容以新闻、纪录片为主。', true),
  entry('xiangsheng', '相声评书', '1.0.3', 'xiangsheng-pingshu-source.plugin.js', '扩展 · 曲艺',
    '相声、评书与曲艺专辑；适合单独作为听书源。', true)
];

export function pluginMirrors(item) {
  return item?.mirrors?.length ? item.mirrors : [];
}
