import { readFile, writeFile } from 'node:fs/promises';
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
