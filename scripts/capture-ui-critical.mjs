#!/usr/bin/env node
/**
 * 用真实 Chromium 渲染**危急值确认抽屉**（接真实运行数据），采集「实测证据」截图。
 *
 * 与 `capture-ui-main.mjs` 的区别：
 *   - 主屏脚本截的是清单 + 详情面板；
 *   - 本脚本截的是**双人核对签字抽屉**：一条真实挂着等人签字的危急值标本，
 *     带结果值、单位、阈值行、清单版本行与两个确认人输入框。
 *
 * 流程：真实播种事件流（含院内危急值清单 → 命中即挂起）→ 导出快照
 *       → vite build → 快照放进 dist → 本机静态服务器 → headless Chromium 截图
 *       → 关服务器。找不到 Chromium 时明确报错退出。
 *
 * 用法：
 *   node scripts/capture-ui-critical.mjs
 *   node scripts/capture-ui-critical.mjs --width 1440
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
const DATA_DIR = join(ROOT, 'data', 'critical-store');
const SNAPSHOT = join(ROOT, 'data', 'critical-snapshot.json');
const CRITICAL_LIST = join(ROOT, 'tests', 'fixtures', 'critical-list.csv');
const SEED = join(ROOT, 'tests', 'fixtures', 'export-critical-sample.csv');

const widthArg = process.argv.indexOf('--width');
const widths = widthArg > -1 ? [Number(process.argv[widthArg + 1])] : [1440, 1024];

const chrome = findChrome();
if (!chrome) {
  console.error('找不到 Chromium 实现：设 CHROME_PATH，或安装 Playwright Chromium。');
  process.exit(1);
}

// 1. 真实数据：导出表 → 事件流 → 挂起等人签字 → 快照
if (!existsSync(SNAPSHOT)) {
  execFileSync(
    process.execPath,
    [
      join(ROOT, 'src', 'cli', 'snapshot.ts'),
      '--data-dir',
      DATA_DIR,
      '--out',
      SNAPSHOT,
      '--seed-filedrop',
      SEED,
      '--critical-list',
      CRITICAL_LIST,
    ],
    { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] },
  );
}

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
const server = await serveStatic(DIST_DIR, 4175);
mkdirSync(OUT_DIR, { recursive: true });

try {
  for (const width of widths) {
    const out = join(OUT_DIR, `ui-critical-${width}.png`);
    // ?critical=1 直接把危急值确认抽屉打开（深链，与 ?specimen= 同一用途）
    await captureScreenshot(chrome, `${server.url}?critical=1`, out, width, 1000);
    console.log(`已采集 ${out}（${width}x1000，真实 Chromium 渲染危急值确认抽屉 + 真实事件流数据）`);
  }
} finally {
  await server.close();
}
