#!/usr/bin/env node
/**
 * 组装 fpk 打包目录并调用 fnpack
 *
 * 用法：
 *   node scripts/build-fpk.js            # 仅组装 fpk/app/server
 *   node scripts/build-fpk.js --pack     # 组装后调用 fnpack build
 *   node scripts/build-fpk.js --nosign   # 组装后调用 fnpack build --nosign（本地调试）
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fpkDir = path.join(root, 'fpk');
const serverDir = path.join(fpkDir, 'app', 'server');

function copy(src, dest) {
  fs.cpSync(src, dest, { recursive: true });
}

function clean(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('[build] 组装 app/server ...');
clean(serverDir);
for (const item of ['src', 'runtime', 'public', 'db']) {
  copy(path.join(root, item), path.join(serverDir, item));
}
fs.copyFileSync(path.join(root, 'server.js'), path.join(serverDir, 'server.js'));
fs.copyFileSync(path.join(root, 'scripts', 'start.sh'), path.join(serverDir, 'start.sh'));
fs.copyFileSync(path.join(root, 'package.json'), path.join(serverDir, 'package.json'));
console.log(`[build] 已写入 ${serverDir}`);

const args = process.argv.slice(2);
if (args.includes('--pack') || args.includes('--nosign')) {
  const extra = args.includes('--nosign') ? ['--nosign'] : [];
  console.log('[build] 调用 fnpack build ...');
  execFileSync('fnpack', ['build', ...extra, '--directory', fpkDir], {
    stdio: 'inherit',
    cwd: root,
  });
  console.log('[build] 完成');
}
