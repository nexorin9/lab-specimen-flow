#!/usr/bin/env node
/**
 * 用真实 Chromium 渲染**骨架预览页**，采集「实测证据」截图。
 *
 * 为什么要脚本化：截图是实测证据，必须能被别人重跑出来，不能靠一次性手工命令。
 * 渲染的是本仓库真实的 React 渲染进程 + design-system/tokens.css，
 * 不是手绘稿、不是设计稿。
 *
 * 截的是 `?preview=1` 预览页：同一套组件与令牌，喂确定性样例数据，
 * 用来评审七态（满数据 / 加载 / 空 / 错）与满负荷清单（240 行 → 分页）。
 * 产品界面（接真实运行数据）的截图由 `capture-ui-main.mjs` 负责。
 *
 * 流程：vite build → 本机静态服务器 → headless Chromium 截图 → 关服务器。
 * 找不到 Chromium 时明确报错退出，不静默跳过。
 *
 * 用法：
 *   node scripts/capture-ui-skeleton.mjs            # 采 1440 与 1024 两档
 *   node scripts/capture-ui-skeleton.mjs --width 1440
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureScreenshot, findChrome } from './lib/chrome.mjs';
import { serveStatic } from './lib/static-server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'docs', 'screenshots');
const DIST_DIR = join(ROOT, 'dist');

const widthArg = process.argv.indexOf('--width');
const widths = widthArg > -1 ? [Number(process.argv[widthArg + 1])] : [1440, 1024];

const chrome = findChrome();
if (!chrome) {
  console.error('找不到 Chromium 实现：设 CHROME_PATH，或安装 Playwright Chromium。');
  process.exit(1);
}

// 1. 构建渲染进程（与 npm run dev 同一份源码与同一套令牌）
execFileSync(
  process.execPath,
  [join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'],
  { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] },
);
if (!existsSync(join(DIST_DIR, 'index.html'))) {
  console.error(`构建产物缺失：${join(DIST_DIR, 'index.html')}`);
  process.exit(1);
}

// 2. 起本机静态服务器（ES module 需要 http，不能用 file://）
const server = await serveStatic(DIST_DIR, 4173);
mkdirSync(OUT_DIR, { recursive: true });

try {
  for (const width of widths) {
    const out = join(OUT_DIR, `ui-skeleton-${width}.png`);
    await captureScreenshot(chrome, `${server.url}?preview=1`, out, width, 900);
    console.log(`已采集 ${out}（${width}x900，真实 Chromium 渲染骨架预览页）`);
  }
} finally {
  await server.close();
}
