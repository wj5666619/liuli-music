/* ============================================================
 * 琉音 · plugin-catalog.js
 * MusicFree 音源目录：国内主流平台 + 海外公开音源 + 可选扩展。
 *
 * 远程插件只保存地址与元数据，不随包分发录音；Audius / Apple 目录 /
 * 全球电台这三个是琉音内置公开接口插件，随包分发。插件都在本机
 * IndexedDB 中执行，请只安装你信任的来源。
 * ============================================================ */

export const PLUGIN_CATALOG_VERSION = 6;

const GH = 'hebijunge/musicfree-plugins';
const FILE_ROOT = {
  jsdelivr: `https://cdn.jsdelivr.net/gh/${GH}@master/plugins/`,
  fastly: `https://fastly.jsdelivr.net/gh/${GH}@master/plugins/`,
  pages: `https://hebijunge.github.io/musicfree-plugins/plugins/`
};

const entry = (id, name, version, file, badge, desc, extended = false, region = 'cn') => ({
  id, name, version, file, badge, desc, extended, region,
  author: 'MusicFree 社区',
  mirrors: [
    FILE_ROOT.jsdelivr + file,
    FILE_ROOT.fastly + file,
    FILE_ROOT.pages + file
  ]
});

/* MusicFree 官方插件（Gitee 发布产物）。 */
const GITEE_ROOT = 'https://gitee.com/maotoumao/MusicFreePlugins/raw/v0.1/dist/';
const official = (id, name, version, path, badge, desc, extended = false, region = 'cn') => ({
  id, name, version, file: path, badge, desc, extended, region,
  author: 'MusicFree 官方插件',
  mirrors: [GITEE_ROOT + path]
});

/* 琉音随包内置的公开接口插件：不需要账号，不绕过会员 / DRM。 */
const builtin = (id, name, version, file, badge, desc, region = 'global') => ({
  id, name, version, file, badge, desc, extended: true, region,
  author: '琉音内置',
  mirrors: [file]
});

/* 默认安装：国内主流音乐 + 有声平台。启动时只保证这一组可用。 */
export const PLUGIN_CATALOG = [
  entry('netease', '网易云音乐', '1.9.72', 'netease-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、歌词、评论与多档音质；部分 VIP / 版权曲目会失败或只给试听。'),
  entry('qq', 'QQ 音乐', '1.9.59', 'qq-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜、歌词与评论；支持多档音质与登录态。'),
  entry('kugou', '酷狗音乐', '1.9.63', 'kugou-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜、歌词与评论；VIP / 下架曲目可能无法取链。'),
  entry('kuwo', '酷我音乐', '1.9.49', 'kuwo-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜、歌词与评论；支持常用音质档位。'),
  entry('migu', '咪咕音乐', '1.9.42', 'migu-source.plugin.js', '音乐 · 热歌',
    '搜索、歌单、排行榜与歌词；部分版权曲目需要会员。'),
  entry('qishui', '汽水音乐', '1.9.66', 'qishui-source.plugin.js', '音乐 · 热歌',
    '抖音系曲库，搜索、歌单与歌词；部分内容受版权限制。'),
  entry('qianqian', '千千音乐', '1.1.2', 'qianqian-source.plugin.js', '音乐',
    '搜索、专辑、排行榜与歌单；当前平台曲库接口不稳定，搜索结果可能为空。'),
  entry('huawei', '华为音乐', '1.0.4', 'hwmusic-source.plugin.js', '音乐',
    '搜索、歌单、排行榜与歌词；部分曲目取链依赖平台接口。'),
  entry('5sing', '5sing 原创音乐', '1.0.2', '5sing-source.plugin.js', '原创音乐',
    '原创音乐与翻唱曲库，搜索、歌单与歌词；部分曲目直链会校验失败。'),
  entry('bilibili', 'B 站音频', '1.1.16', 'bilibili-source.plugin.js', '视频音频',
    '搜索视频音频、合集与链接解析；适合现场、MV、翻唱与合集。'),
  entry('ximalaya', '喜马拉雅', '1.2.6', 'ximalaya-source.plugin.js', '有声',
    '有声书、播客与电台搜索；付费 / DRM 内容无法播放。'),
  entry('qingting', '蜻蜓 FM', '1.1.0', 'qingting-source.plugin.js', '有声',
    '电台、新闻与有声内容；部分节目直链带校验。'),
  entry('lizhi', '荔枝 FM', '1.0.3', 'lizhi-source.plugin.js', '有声',
    '播客、电台与语音内容；部分节目取链会失败。'),
  entry('fanqie', '番茄畅听', '1.4.0', 'fanqie-source.plugin.js', '有声',
    '小说、评书与有声内容；版权曲目 / 付费章节会受限。'),
  entry('missevan', '猫耳 FM', '1.2.0', 'missevan-source.plugin.js', '有声',
    '广播剧、有声漫画与配音内容；DRM 内容无法播放。'),
  official('kuaishou', '快手', '0.0.2', 'kuaishou/index.js', '音乐 · 短视频',
    '快手短视频热门音乐、翻唱与片段搜索；部分作品只提供视频音轨。', true),
  official('yinyuetai', '音悦台', '0.0.1', 'yinyuetai/index.js', '音乐 · MV',
    'MV、现场与华语歌曲目录；老接口稳定性有限，部分曲目可能失效。', true),

  /* 可选扩展：不随默认启动安装，用户自己按需点。 */
  entry('1ting', '一听音乐', '1.1.0', '1ting-source.plugin.js', '扩展 · 音乐',
    '老牌音乐站，搜索、歌单与榜单；部分老歌直链已失效。', true),
  entry('streetvoice', '街声', '1.1.1', 'streetvoice-source.plugin.js', '扩展 · 独立音乐',
    '独立音乐与原创作品，搜索、歌单与榜单；曲库偏小众。', true),
  entry('kuaiyin', '快音', '1.0.4', 'kuaiyin-source.plugin.js', '扩展 · 短视频音频',
    '短视频热门音频与伴奏搜索；部分内容版权受限。', true),
  entry('apple', 'Apple Music', '1.0.4', 'apple-music.plugin.js', '扩展 · 音乐',
    '苹果音乐目录与试听预览；无登录态时通常只能拿到试听片段。', true, 'global'),
  entry('jamendo', 'Jamendo', '1.0.4', 'jamendo-source.plugin.js', '扩展 · CC 音乐',
    'CC 授权独立音乐，免登录；曲库与华语流行差异较大。', true, 'global'),
  entry('ytmusic', 'YouTube Music', '0.1.0', 'ytmusic-source.plugin.js', '扩展 · 海外音乐',
    'YouTube Music 搜索、播放与歌词；0.1.0 早期版本，部分地区需要代理，版权曲目可能只给片段。', true, 'global'),
  entry('subsonic', '自建音乐库 Subsonic', '1.0.0', 'subsonic-source.plugin.js', '扩展 · 自建库',
    '接自己的 Navidrome / Subsonic 服务器，填地址与账号后即可播放整库；不经过第三方版权内容。', true, 'global'),
  entry('agg', '聚合音源', '1.9.23', 'agg-source.plugin.js', '扩展 · 聚合',
    '聚合多个平台的搜索结果与取链；单个平台失败时会尝试其他源。', true),
  entry('joox', 'JOOX 音乐', '1.1.8', 'joox-source.plugin.js', '扩展 · 音乐',
    '东南亚曲库，搜索与歌单；部分版权曲目需要登录或会员。', true, 'global'),
  entry('htqyy', '好听轻音乐', '1.2.4', 'htqyy-source.plugin.js', '扩展 · 轻音乐',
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
    '相声、评书与曲艺专辑；适合单独作为听书源。', true),

  // DJ / 电音 / 串烧站点：全部是社区公开插件，免费搜索，不绕过付费下载。
  entry('djcsj', 'DJ 串烧集', '1.0.1', 'djcsj-source.plugin.js', '扩展 · DJ',
    '长时间 DJ 串烧合集，适合派对与健身；单曲时长通常较长。', true),
  entry('pgdjz', '皮狗 DJ', '1.2.0', 'pgdjz-source.plugin.js', '扩展 · DJ',
    'DJ 舞曲与慢摇；免费搜索，站点广告较多但不影响取链。', true),
  entry('djkk', 'DJKK', '1.2.0', 'djkk-source.plugin.js', '扩展 · DJ',
    'DJ 舞曲、串烧与remix；公开曲目可试听。', true),
  entry('ddddj', '清风 DJ', '1.3.1', 'ddddj-source.plugin.js', '扩展 · DJ',
    '清风 DJ 舞曲库；免费公开曲目，适合车载与派对。', true),
  entry('qqdjs', 'QQDJ', '1.2.3', 'qqdjs-source.plugin.js', '扩展 · DJ',
    'QQDJ 舞曲与串烧；站点免费试听，部分曲目需登录。', true),
  entry('36dj', '36DJ', '1.3.1', '36dj-source.plugin.js', '扩展 · DJ',
    '36DJ 电音舞曲；免费公开曲目可直接播放。', true),
  entry('172mix', '172Mix', '1.3.1', '172mix-source.plugin.js', '扩展 · DJ',
    '172Mix 混音与串烧；免费公开曲目。', true),
  entry('djyyy', 'DJ 耶耶耶', '1.1.3', 'djyyy-source.plugin.js', '扩展 · DJ',
    'DJ 耶耶耶舞曲库；免费搜索与试听。', true),
  entry('54dj', '我是 DJ', '1.2.0', '54dj-source.plugin.js', '扩展 · DJ',
    '我是 DJ 舞曲社区；免费试听，部分资源为外链。', true),
  entry('dianyinge', '电音阁', '1.2.0', 'dianyinge-source.plugin.js', '扩展 · DJ',
    '电音阁中文电音与 DJ 舞曲；免费公开曲目。', true),
  entry('mixdj', 'MixDJ', '1.1.1', 'mixdj-source.plugin.js', '扩展 · DJ',
    'MixDJ 混音与串烧；免费公开曲目。', true),
  entry('bobidj', '波比 DJ', '1.1.1', 'bobidj-source.plugin.js', '扩展 · DJ',
    '波比 DJ 舞曲与 remix；免费公开曲目。', true),
  entry('djmei', '魅力 DJ', '1.0.4', 'djmei-source.plugin.js', '扩展 · DJ',
    '魅力 DJ 舞曲库；免费试听。', true),
  entry('djyule', 'DJ 娱乐', '1.3.1', 'djyule-source.plugin.js', '扩展 · DJ',
    'DJ 娱乐舞曲与串烧；免费公开曲目。', true),
  entry('djduoduo', 'DJ多多', '1.1.0', 'djduoduo-source.plugin.js', '扩展 · DJ',
    'DJ多多舞曲与慢摇；免费公开曲目，站点广告偏多。', true),
  entry('y2002', 'Y2002电音', '1.1.1', 'y2002-source.plugin.js', '扩展 · DJ',
    'Y2002 中文电音与舞曲；免费试听，部分曲目需跳转站点。', true),
  entry('huolongdj', '火龙DJ', '1.0.5', 'huolongdj-source.plugin.js', '扩展 · DJ',
    '火龙DJ 舞曲库；免费公开曲目。', true),
  entry('djshow', 'DJ秀', '1.0.6', 'djshow.plugin.js', '扩展 · DJ',
    'DJ秀 舞曲与串烧；免费公开曲目。', true),
  entry('djuu', 'djuu DJ', '1.2.1', 'djuu-source.plugin.js', '扩展 · DJ',
    'djuu 电音与舞曲；免费公开曲目。', true),
  entry('dj766', 'DJ766', '1.4.4', 'dj766-source.plugin.js', '扩展 · DJ',
    'DJ766 舞曲与串烧；免费试听，部分资源为外链。', true),
  entry('82dj', '82DJ', '1.2.4', '82dj-source.plugin.js', '扩展 · DJ',
    '82DJ 舞曲库；免费公开曲目。', true),
  entry('bibdj', '宝贝DJ', '1.3.1', 'bibdj-source.plugin.js', '扩展 · DJ',
    '宝贝DJ 舞曲与慢摇；免费公开曲目。', true),
  entry('hy57', '黑色音频', '1.2.0', 'hy57-source.plugin.js', '扩展 · DJ',
    '黑色音频电音与舞曲；免费公开曲目。', true),
  entry('spacedj', 'SpaceDJ', '1.1.2', 'spacedj-source.plugin.js', '扩展 · DJ',
    'SpaceDJ 电音舞曲；免费公开曲目。', true),
  entry('dj6', 'DJ6', '1.1.0', 'dj6-source.plugin.js', '扩展 · DJ',
    'DJ6 舞曲与串烧；免费公开曲目。', true),
  entry('73dj', '73DJ', '1.1.0', '73dj-source.plugin.js', '扩展 · DJ',
    '73DJ 舞曲库；免费公开曲目。', true),
  entry('xxedm', '小熊电音', '1.0.4', 'xxedm-source.plugin.js', '扩展 · DJ',
    '小熊电音中文电音与舞曲；免费公开曲目。', true),

  // 海外公开音源：内置的是官方公开接口，不破解会员 / DRM。
  builtin('audius', 'Audius', '0.1.0', 'assets/plugins/audius.plugin.js', '海外 · 完整曲目',
    '去中心化独立音乐平台，公开 API，可直接播放完整曲目；华语流行较少。'),
  builtin('itunes', 'Apple Music 目录', '0.1.0', 'assets/plugins/itunes.plugin.js', '海外 · 官方试听',
    'iTunes 公开目录，搜索全球曲库；只播放官方 30 秒试听，不绕过会员。'),
  builtin('radio-browser', '全球网络电台', '0.1.0', 'assets/plugins/radio-browser.plugin.js', '海外 · 电台',
    '全球公开电台直播流，按名称搜索；没有固定时长，适合背景收听。'),
  official('audiomack', 'Audiomack', '0.0.2', 'audiomack/index.js', '海外 · 独立音乐',
    '非洲与全球独立音乐、Mixtape 与排行；公开曲目可直接播放。', true, 'global'),
  official('youtube', 'YouTube', '0.0.1', 'youtube/index.js', '海外 · 视频音频',
    'YouTube 视频与音乐搜索；部分地区需要代理，版权视频可能只给片段。', true, 'global')
];

/* 随包分发的国内音源：只有酷我这一个（约 480KB）。
 * 目的不是把整套音源塞进安装包，而是保证「第一次打开、网络又不通」时
 * 至少有一个能搜能播的源，不至于在线页空空如也。
 * 版本必须和下面目录里的 version 一致，否则宁可走远程，避免把旧代码
 * 当成新版本装进去。 */
export const BUNDLED_PLUGINS = {
  kuwo: { file: 'assets/plugins/kuwo-source.plugin.js', version: '1.9.49' }
};

export function pluginMirrors(item) {
  const list = item?.mirrors?.length ? item.mirrors.slice() : [];
  const bundled = item?.id ? BUNDLED_PLUGINS[item.id] : null;
  if (bundled && item.version === bundled.version) list.unshift(bundled.file);
  return list;
}
