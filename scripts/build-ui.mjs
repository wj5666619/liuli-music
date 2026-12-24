import { readFile, writeFile, readdir } from 'node:fs/promises';
import { minify } from 'terser';
import { transform } from 'esbuild';

/* 语法降级目标：es2019 ≈ Chrome 58 / Safari 12 / Firefox 60 / Edge 18。
 * 源文件里 491 处 `?.`、72 处 `??`、151 处 class field，这些要到 Chrome 80 / Safari 14.1
 * 才齐活；Android 7 的原厂 WebView 只要没跟着 Chrome 更新，就会因为语法错误整页白屏。
 * 这里只把 ES2020 之后的语法糖（可选链、空值合并、逻辑赋值、类字段）降级，
 * async/await 与生成器保留，体积代价约 0.5%，换来 WebView 61+（有模块支持）全都能跑。
 * 更老的 WebView 由 index.html 的兜底提示接管，不再白屏。
 * 注：不写 safari13/14 单目标，esbuild 会尝试降级解构并直接报错（不支持），
 * es2019 已经足够覆盖 Safari 12。 */
const TARGET = 'es2019';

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
  let code = await readFile(new URL(srcPath, root), 'utf8');
  if (srcPath === 'assets/js/app.js') {
    const appVersion = code.match(/const APP_VERSION = '([^']+)'/)?.[1];
    if (appVersion !== pkg.version) {
      throw new Error(`APP_VERSION ${appVersion || '(缺失)'} 与 package.json ${pkg.version} 不一致，请先同步版本号`);
    }
  }
  const downgraded = await transform(code, { target: TARGET, format: 'esm', loader: 'js', legalComments: 'none' });
  code = downgraded.code;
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

/* ---------- CSS 压缩 ----------
 * 以前只压 JS，style.css 一直以 189KB 原样上线。这里做保守压缩：
 * 去掉注释、折叠空白、清掉 `{` `}` `;` `,` 两侧的空格。
 * 不碰字符串、url() 和括号内部（calc 的 + - 必须有空格），所以不会改变语义。 */
function minifyCss(src) {
  const ws = c => c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f';
  const tight = c => c === '{' || c === '}' || c === ';' || c === ',';
  let out = '';
  let pending = false;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      pending = true;
      continue;
    }
    if (ws(c)) { pending = true; i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === c) { j++; break; }
        j++;
      }
      if (pending && out && !tight(out[out.length - 1]) && !tight(src[i])) out += ' ';
      pending = false;
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if ((c === 'u' || c === 'U') && /^url\(/i.test(src.slice(i, i + 4))) {
      if (pending && out && !tight(out[out.length - 1])) out += ' ';
      pending = false;
      let j = i + 4;
      let depth = 1;
      while (j < src.length && depth > 0) {
        if (src[j] === '(') depth++;
        else if (src[j] === ')') depth--;
        j++;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if (pending) {
      const prev = out[out.length - 1] || '';
      if (!tight(prev) && !tight(c)) out += ' ';
      pending = false;
    }
    if (c === '}' && out.endsWith(';')) out = out.slice(0, -1);
    out += c;
    i++;
  }
  return out.trim();
}

/* esbuild 的 CSS 压缩比手写的那版激进得多（合并简写、去重、去掉多余单位），
 * 老浏览器兼容由 TARGET_CSS 兜着；万一 esbuild 抛错就退回保守压缩，保证能出包。 */
const TARGET_CSS = ['chrome61', 'safari11', 'firefox60', 'edge18'];
async function minifyCssSafe(src, outPath) {
  try {
    const res = await transform(src, { loader: 'css', minify: true, target: TARGET_CSS, legalComments: 'none' });
    const out = res.code.trim();
    if (/[{]/.test(out) && (!src.includes('@media') || out.includes('@media'))) return out;
    console.warn(`[build-ui] esbuild CSS 结果异常，回退保守压缩：${outPath}`);
  } catch (e) {
    console.warn(`[build-ui] esbuild CSS 失败，回退保守压缩：${outPath} · ${e.message}`);
  }
  return minifyCss(src);
}

const cssJobs = [
  ['assets/css/style.css', 'assets/css/style.min.css'],
  ['assets/css/lyrics-win.css', 'assets/css/lyrics-win.min.css']
];
for (const [srcPath, outPath] of cssJobs) {
  const css = await readFile(new URL(srcPath, root), 'utf8');
  const out = await minifyCssSafe(css, outPath);
  if (!/[{]/.test(out)) throw new Error(`CSS 压缩后结构异常：${outPath}`);
  if (!out.includes('@media') && css.includes('@media')) throw new Error(`CSS 压缩丢了 @media：${outPath}`);
  await writeFile(new URL(outPath, root), `/* 琉音 · 由 ${srcPath} 生成，请修改源文件后运行 npm run build:ui */\n${out}\n`);
  console.log(`${outPath} ${(Buffer.byteLength(css) / 1024).toFixed(1)} KB → ${(Buffer.byteLength(out) / 1024).toFixed(1)} KB`);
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
  './assets/css/style.min.css',
  './assets/css/lyrics-win.min.css',
  ...minFiles.map(name => `./assets/js/${name}`),
  './assets/js/pinyin-init.js',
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
