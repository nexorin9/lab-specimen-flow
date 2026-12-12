#!/usr/bin/env node
/**
 * 用真实 Chromium 渲染**异常清单抽屉**（接真实失败事件流），采集「实测证据」截图。
 *
 * 与 `capture-ui-main.mjs` / `capture-ui-critical.mjs` 的区别：
 *   - 主屏脚本截的是清单 + 详情面板；
 *   - 危急值脚本截的是双人核对签字抽屉；
 *   - 本脚本截的是**异常清单抽屉**：按仪器 × 失败类别两维聚合的矩阵 + 明细表，
 *     里面能看到「未归因（模型不可达）」与各类失败的条数与占比。
 *
 * 流程：播种真实失败事件流（RunStore → append-only 事件流 → 索引投影）
 *       → vite build → 快照放进 dist → 本机静态服务器 → headless Chromium 截图
 *       → 关服务器。找不到 Chromium 时明确报错退出。
 *
 * 用法：
 *   node scripts/capture-ui-anomaly.mjs
 *   node scripts/capture-ui-anomaly.mjs --width 1440
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureScreenshot, findChrome } from './lib/chrome.mjs';
import { serveStatic } from './lib/static-server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'docs', 'screenshots');
const DIST_DIR = join(ROOT, 'dist');
const DATA_DIR = join(ROOT, 'data', 'anomaly-store');
const SNAPSHOT = join(ROOT, 'data', 'anomaly-snapshot.json');

const widthArg = process.argv.indexOf('--width');
const widths = widthArg > -1 ? [Number(process.argv[widthArg + 1])] : [1440, 1024];

const chrome = findChrome();
if (!chrome) {
  console.error('找不到 Chromium 实现：设 CHROME_PATH，或安装 Playwright Chromium。');
  process.exit(1);
}

// 1. 真实数据：播一批失败标本（真实事件流）→ 导出快照
execFileSync(
  process.execPath,
  [
    join(ROOT, 'scripts', 'seed-anomaly-store.ts'),
    '--data-dir',
    DATA_DIR,
    '--out',
    SNAPSHOT,
  ],
  { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] },
);

// 2. 构建渲染进程（与 npm run dev 同一份源码与同一套令牌）
execFileSync(
  process.execPath,
  [join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'],
  { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] },
);
if (!existsSync(join(DIST_DIR, 'index.html'))) {
  console.error(`构建产物缺失：${join(DIST_DIR, 'index.html')}`);
  process.exit(1);
}

// 3. 快照跟着界面一起发出去（相对页面地址 ./lab-snapshot.json）
copyFileSync(SNAPSHOT, join(DIST_DIR, 'lab-snapshot.json'));

// 4. 起本机静态服务器（ES module 需要 http，不能用 file://）
const server = await serveStatic(DIST_DIR, 4176);
mkdirSync(OUT_DIR, { recursive: true });

try {
  for (const width of widths) {
    const out = join(OUT_DIR, `ui-anomaly-${width}.png`);
    // ?anomaly=1 直接把异常清单抽屉打开（深链，与 ?critical=1 同一用途）
    await captureScreenshot(chrome, `${server.url}?anomaly=1`, out, width, 1100);
    console.log(
      `已采集 ${out}（${width}x1100，真实 Chromium 渲染异常清单抽屉 + 真实失败事件流数据）`,
    );
  }
} finally {
  await server.close();
}
