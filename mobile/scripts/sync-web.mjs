import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const out = path.resolve(here, '..', 'www');

await fs.rm(out, { recursive: true, force: true });
await fs.mkdir(out, { recursive: true });

const copy = async (rel) => {
  const src = path.join(root, rel);
  const dst = path.join(out, rel);
  await fs.mkdir(path.dirname(dst), { recursive: true });
  await fs.cp(src, dst, { recursive: true });
};

for (const file of ['index.html', 'manifest.webmanifest', 'sw.js', 'LICENSE']) {
  await copy(file);
}

for (const file of [
  'assets/css/style.min.css',
  'assets/css/lyrics-win.min.css',
  'assets/icon.svg',
  'assets/icon-192.png',
  'assets/icon-512.png',
  'assets/apple-touch-icon.png'
]) {
  await copy(file);
}

for (const dir of ['assets/js', 'assets/vendor', 'assets/backdrops', 'assets/plugins']) {
  const names = await fs.readdir(path.join(root, dir));
  for (const name of names) {
    if (name === 'README.md') continue;
    if (dir === 'assets/js' && !name.endsWith('.min.js')) continue;
    await copy(path.join(dir, name));
  }
}

const files = [];
async function walk(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full);
    else files.push(full);
  }
}
await walk(out);

const total = (await Promise.all(files.map(async f => (await fs.stat(f)).size))).reduce((a, b) => a + b, 0);
console.log(`mobile web payload: ${files.length} files, ${(total / 1024 / 1024).toFixed(2)} MB`);
