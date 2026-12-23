'use strict';
/**
 * 打包后裁剪 Electron 运行时里的“可删项”，在签名之前执行。
 * 只删对琉音这类「网页 UI + <audio> 播放」用不到的文件，删完不影响启动、播放与老系统兜底。
 */
const fs = require('fs');
const path = require('path');

// 精确文件名：跨平台都要看的
const DROP_NAMES = new Set([
  'dxcompiler.dll', // Dawn / WebGPU 的 DirectX 着色器编译器，24.6 MB；琉音不用 WebGPU
  'libdxcompiler.so', // Linux 上的同一组件
  'libdxcompiler.dylib', // macOS 上的同一组件（旧版运行时没有此文件，删不到就跳过）
  'LICENSES.chromium.html', // Chromium 第三方许可全文，5.5 MB，非运行时依赖
  'default_app.asar', // 只有未打包应用才会被用到的兜底
  'electron_wer.dll', // Windows 错误上报插件，崩溃日志仍走 crashpad
]);

// 目录级：只保留这几个语言包
const KEEP_LOCALES = new Set(['zh-CN.pak', 'en-US.pak']);

function walk(dir, out, depth = 0) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < 8) walk(full, out, depth + 1);
    } else if (e.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function fmt(bytes) {
  return (bytes / 1048576).toFixed(1) + ' MB';
}

exports.default = async function pruneRuntime(context) {
  if (process.env.LIULI_SKIP_PRUNE === '1') {
    console.log('[prune] skipped');
    return;
  }
  const appOutDir = context.appOutDir;
  const files = walk(appOutDir, []);
  let saved = 0;
  const removed = [];

  for (const f of files) {
    const base = path.basename(f);
    const inLocales = path.basename(path.dirname(f)) === 'locales';
    const drop = inLocales ? !KEEP_LOCALES.has(base) : DROP_NAMES.has(base);
    if (!drop) continue;
    try {
      const size = fs.statSync(f).size;
      fs.unlinkSync(f);
      saved += size;
      removed.push(base + ' (' + fmt(size) + ')');
    } catch (err) {
      console.log('[prune] skip ' + f + ': ' + err.message);
    }
  }

  // Linux AppImage / deb 里 libvk_swiftshader 保留：老显卡没有 D3D11 时靠它软件渲染
  console.log('[prune] ' + path.basename(appOutDir) + ' 裁掉 ' + removed.length + ' 个文件，共省 ' + fmt(saved));
  for (const r of removed.slice(0, 12)) console.log('[prune]   - ' + r);
  if (removed.length > 12) console.log('[prune]   …其余 ' + (removed.length - 12) + ' 个语言包');
};
