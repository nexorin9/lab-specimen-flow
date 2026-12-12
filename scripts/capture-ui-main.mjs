#!/usr/bin/env node
/**
 * 用真实 Chromium 渲染**产品主屏**（接真实运行数据），采集「实测证据」截图。
 *
 * 与 `capture-ui-skeleton.mjs` 的区别：
 *   - 骨架脚本截的是 `?preview=1` 预览页（确定性样例数据，用来评审七态与版式）；
 *   - 本脚本截的是**产品界面**：数据来自真实事件流（`npm run snapshot` 导出的快照），
 *     经视图适配层算出行与顶部四个数字后上屏。
 *
 * 流程：真实播种事件流 → 导出快照 → vite build → 快照放进 dist → 本机静态服务器
 *       → headless Chromium 截图 → 关服务器。找不到 Chromium 时明确报错退出。
 *
 * 用法：
 *   node scripts/capture-ui-main.mjs            # 采 1440 与 1024 两档
 *   node scripts/capture-ui-main.mjs --width 1440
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
const DATA_DIR = join(ROOT, 'data', 'store');
const SNAPSHOT = join(ROOT, 'data', 'lab-snapshot.json');

const widthArg = process.argv.indexOf('--width');
const widths = widthArg > -1 ? [Number(process.argv[widthArg + 1])] : [1440, 1024];

/**
 * 可选：指定要展开的标本（运行 ID）。
 *
 * 详情面板支持 `?specimen=<运行 ID>` 深链 —— 截图脚本据此确定性地
 * 截到**指定那条**标本的面板（比如那条卡住的），而不是清单第一行。
 */
const specimenArg = process.argv.indexOf('--specimen');
const specimen = specimenArg > -1 ? process.argv[specimenArg + 1] : null;

const chrome = findChrome();
if (!chrome) {
  console.error('找不到 Chromium 实现：设 CHROME_PATH，或安装 Playwright Chromium。');
  process.exit(1);
}

// 1. 真实数据：报文 → 事件流 → 快照（没有快照就先播种）
if (!existsSync(SNAPSHOT)) {
  execFileSync(
    process.execPath,
    [
      join(ROOT, 'src', 'cli', 'snapshot.ts'),
      '--data-dir',
      DATA_DIR,
      '--out',
      SNAPSHOT,
      '--seed',
      join(ROOT, 'tests', 'fixtures', 'oru-sample.hl7'),
      '--seed-filedrop',
      join(ROOT, 'tests', 'fixtures', 'export-sample.csv'),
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
const server = await serveStatic(DIST_DIR, 4174);
mkdirSync(OUT_DIR, { recursive: true });

try {
  for (const width of widths) {
    const out = join(OUT_DIR, `ui-main-${width}.png`);
    await captureScreenshot(chrome, server.url, out, width, 900);
    console.log(`已采集 ${out}（${width}x900，真实 Chromium 渲染产品主屏 + 真实事件流数据）`);
  }

  if (specimen) {
    // 详情面板比清单高一截（时间轴 + 三态时刻 + 证据 + 绑定 + 危急值五块），
    // 截 1200 高才能把整块面板收进画面 —— 截一半等于没截。
    for (const width of widths) {
      const out = join(OUT_DIR, `ui-detail-${width}.png`);
      const url = `${server.url}?specimen=${encodeURIComponent(specimen)}`;
      await captureScreenshot(chrome, url, out, width, 1200);
      console.log(`已采集 ${out}（${width}x1200，详情面板展开标本 ${specimen}）`);
    }
  }
} finally {
  await server.close();
}
