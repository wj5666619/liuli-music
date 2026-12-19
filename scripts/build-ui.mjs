import { readFile, writeFile, readdir } from 'node:fs/promises';
import { minify } from 'terser';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
const jobs = [
  ['assets/js/app.js', 'assets/js/app.min.js', { rewrite: true }],
  ['assets/js/core.js', 'assets/js/core.min.js', { rewrite: true }],
  ['assets/js/qrc.js', 'assets/js/qrc.min.js', {}],
  ['assets/js/hot.js', 'assets/js/hot.min.js', {}],
  ['assets/js/plugin-catalog.js', 'assets/js/plugin-catalog.min.js', {}],
  ['assets/js/lyrics-win.js', 'assets/js/lyrics-win.min.js', {}],
  ['assets/js/quick-win.js', 'assets/js/quick-win.min.js', {}]
];
const opts = {
  module: true,
  compress: { passes: 3, drop_debugger: true, unsafe: true, pure_getters: true },
  mangle: true,
  format: { comments: false }
};
for (const [srcPath, outPath, cfg] of jobs) {
  const code = await readFile(new URL(srcPath, root), 'utf8');
  if (srcPath === 'assets/js/app.js') {
    const appVersion = code.match(/const APP_VERSION = '([^']+)'/)?.[1];
    if (appVersion !== pkg.version) {
      throw new Error(`APP_VERSION ${appVersion || '(缺失)'} 与 package.json ${pkg.version} 不一致，请先同步版本号`);
    }
  }
  const result = await minify(code, opts);
  if (!result.code) throw new Error(`terser 没有产出 ${outPath}`);
  let out = result.code;
  if (cfg.rewrite) {
    out = out
      .replace(/\.\/core\.js/g, './core.min.js')
      .replace(/\.\/qrc\.js/g, './qrc.min.js')
      .replace(/\.\/hot\.js/g, './hot.min.js')
      .replace(/\.\/plugin-catalog\.js/g, './plugin-catalog.min.js');
  }
  await writeFile(new URL(outPath, root), `/* 琉音 · 由 ${srcPath} 生成，请修改源文件后运行 npm run build:ui */\n${out}\n`);
  console.log(`${outPath} ${(Buffer.byteLength(out) / 1024).toFixed(1)} KB`);
}

/* ---------- sw.js 的缓存清单跟着真实产物生成 ----------
 * 以前这张表是手写的：新增一个 min 文件忘了加、版本号忘了改，就会出现
 * 「更新后还是旧界面」或者「断网少一个模块」。现在按目录真实内容和版本号重写。 */
const jsDir = new URL('assets/js/', root);
const minFiles = (await readdir(jsDir))
  .filter(name => name.endsWith('.min.js'))
  .sort();

const core = [
  './',
  './index.html',
  './lyrics-win.html',
  './manifest.webmanifest',
  './assets/css/style.css',
  './assets/css/lyrics-win.css',
  ...minFiles.map(name => `./assets/js/${name}`),
  './assets/vendor/big-integer.min.js',
  './assets/vendor/qs.min.js',
  // he / dayjs / crypto-js 只在 MusicFree 插件真要时按需加载，
  // 但仍然放进预缓存：断网时装插件不至于缺依赖。
  './assets/vendor/he.min.js',
  './assets/vendor/dayjs.min.js',
  './assets/vendor/crypto-js.min.js',
  './assets/vendor/qrcode-generator.js',
  './assets/icon.svg',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/apple-touch-icon.png'
  // 动态壁纸（assets/backdrops/*.webp）不再预缓存：默认主题不用图，
  // 用户真的切主题时由 fetch 处理器顺手缓存，首次安装少下 180 KB。
];

const swPath = new URL('sw.js', root);
let sw = await readFile(swPath, 'utf8');
sw = sw.replace(/const CACHE = '[^']*';/, `const CACHE = 'liuli-shell-${pkg.version}';`);
sw = sw.replace(/const CORE = \[[\s\S]*?\];/, `const CORE = [\n${core.map(f => `  '${f}'`).join(',\n')}\n];`);
await writeFile(swPath, sw);
console.log(`sw.js → liuli-shell-${pkg.version} · ${core.length} 个预缓存文件`);
