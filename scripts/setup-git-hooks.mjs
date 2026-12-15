#!/usr/bin/env node
// 把本地钩子目录指向 .githooks（由 package.json 的 prepare 脚本在 npm ci / npm install 后触发）。
// 非 Git 环境（如打包、解压后的副本）静默跳过，不影响安装与 CI。
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

if (!existsSync(resolve(repoRoot, '.git'))) {
  process.exit(0);
}

try {
  execFileSync('git', ['rev-parse', '--git-dir'], { cwd: repoRoot, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
    cwd: repoRoot,
    stdio: 'ignore',
  });
  console.log('[setup-git-hooks] 已启用 .githooks/pre-commit');
} catch {
  console.warn('[setup-git-hooks] 未检测到可用的 git，跳过本地钩子安装');
}
