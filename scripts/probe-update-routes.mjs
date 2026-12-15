#!/usr/bin/env node
/* 更新线路体检：并发拉取每个线路的前 N MB，输出 HTTP 状态与实测速度。
 * 用法：
 *   node scripts/probe-update-routes.mjs --tag v0.38.5 --mb 4
 *   node scripts/probe-update-routes.mjs --tag v0.38.5 --mb 4 --proxy http://127.0.0.1:10808
 *   node scripts/probe-update-routes.mjs --tag v0.38.5 --mb 4 --direct
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const argv = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const tag = arg('tag', 'v0.38.5');
const mb = Math.max(1, Number(arg('mb', '4')) || 4);
const proxy = arg('proxy', '');
const direct = argv.includes('--direct');
const bytes = mb * 1024 * 1024;

const release = await fetch(`https://api.github.com/repos/wj5666619/liuli-music/releases/tags/${tag}`, {
  headers: {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'LiuliMusic-route-check',
    ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {})
  }
}).then(r => {
  if (!r.ok) throw new Error(`GitHub API HTTP ${r.status}`);
  return r.json();
});
const asset = (release.assets || []).find(a => /win-x64-setup\.exe$/i.test(a.name))
  || (release.assets || []).find(a => /\.exe$/i.test(a.name));
if (!asset) throw new Error('这个 Release 没有可测的安装包');

let hints = [];
try {
  const map = JSON.parse(fs.readFileSync(path.join(root, 'update-routes.json'), 'utf8'));
  hints = map.assets?.[asset.name] || [];
} catch (e) {}

const routes = [
  ...hints.map(h => ({ label: h.label || 'CDN', url: h.url })),
  { label: 'GitHub 直连', url: asset.browser_download_url },
  { label: 'ghfast', url: `https://ghfast.top/${asset.browser_download_url}` },
  { label: 'gh-proxy.com', url: `https://gh-proxy.com/${asset.browser_download_url}` },
  { label: 'gh-proxy.org', url: `https://gh-proxy.org/${asset.browser_download_url}` }
];

function probe(route, index) {
  return new Promise(resolve => {
    const out = path.join(os.tmpdir(), `liuli-route-${process.pid}-${index}.bin`);
    const args = [
      '-L', '--fail', '--silent', '--show-error',
      '--connect-timeout', '8', '--max-time', '25',
      '--range', `0-${bytes - 1}`,
      '-o', out,
      '-w', '%{http_code} %{size_download} %{time_total}',
      '-A', 'LiuliMusic-route-check',
      ...(direct || !proxy ? ['--noproxy', '*'] : ['--proxy', proxy]),
      route.url
    ];
    const child = spawn('curl', args);
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', () => {
      const [code, size, time] = stdout.trim().split(/\s+/).map(Number);
      const speed = size > 0 && time > 0 ? size / time : 0;
      try { fs.unlinkSync(out); } catch (e) {}
      resolve({
        label: route.label,
        http: code || 0,
        mb: +(size / 1048576).toFixed(1),
        seconds: +(time || 0).toFixed(2),
        mbps: +(speed / 1048576).toFixed(2),
        error: code === 0 ? stderr.trim().slice(0, 120) : ''
      });
    });
  });
}

console.log(`测试 ${asset.name} · 每条 ${mb} MB · ${direct || !proxy ? '直连' : `代理 ${proxy}`}`);
const results = (await Promise.all(routes.map(probe))).sort((a, b) => b.mbps - a.mbps);
for (const r of results) {
  console.log(`${r.label.padEnd(14)} HTTP ${String(r.http).padEnd(3)} ${String(r.mb).padStart(5)}MB ${String(r.seconds).padStart(5)}s ${String(r.mbps).padStart(6)}MB/s ${r.error}`);
}
