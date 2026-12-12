import { readFile, writeFile } from 'node:fs/promises';
import { minify } from 'terser';

const src = new URL('../assets/js/app.js', import.meta.url);
const out = new URL('../assets/js/app.min.js', import.meta.url);
const code = await readFile(src, 'utf8');
const result = await minify(code, {
  module: true,
  compress: { passes: 2, drop_debugger: true },
  mangle: true,
  format: { comments: false }
});
if (!result.code) throw new Error('terser 没有产出代码');
await writeFile(out, `/* 琉璃音乐 · 由 assets/js/app.js 生成，请修改源文件后运行 npm run build:ui */\n${result.code}\n`);
console.log(`app.min.js ${(Buffer.byteLength(result.code) / 1024).toFixed(1)} KB`);
