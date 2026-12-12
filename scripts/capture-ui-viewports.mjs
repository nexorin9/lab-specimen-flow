#!/usr/bin/env node
/**
 * 四视口实测截图：1440 / 1024 / 768 / 390。
 *
 * 为什么单独一个脚本：`capture-ui-main.mjs` 采的是「主屏满数据」两档，
 * 而本任务的验收口径是**四档宽度下主屏都不塌** ——
 * 窄屏下详情面板要移到清单下方、表格要按列优先级收起、抽屉要改全宽。
 * 这些只有真跑一遍 Chromium 看渲染结果才算数，看代码不算。
 *
 * 采集内容（全部是真实渲染进程 + 真实令牌 + 真实运行数据）：
 *   1. 产品主屏（真实事件流快照）四档宽度；
 *   2. 骨架预览页的三态（加载 / 空 / 错）各一档 1440 —— 三态的可触发路径；
 *   3. 异常清单抽屉的错态一档 —— 抽屉自己的三态。
 *
 * 流程：真实播种事件流 → 导出快照 → vite build → 快照放进 dist → 本机静态服务器
 *       → headless Chromium 截图 → 关服务器。找不到 Chromium 时明确报错退出。
 *
 * 用法：
 *   node scripts/capture-ui-viewports.mjs
 *   node scripts/capture-ui-viewports.mjs --width 768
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

/** 四档验收视口 */
const VIEWPORTS = [1440, 1024, 768, 390];

const widthArg = process.argv.indexOf('--width');
const widths = widthArg > -1 ? [Number(process.argv[widthArg + 1])] : VIEWPORTS;

/** 三态截图（骨架预览页，深链直接落到那一态） */
const STATE_SHOTS = [
  { name: 'ui-states-loading-1440.png', query: '?preview=1&state=loading', height: 900 },
  { name: 'ui-states-empty-1440.png', query: '?preview=1&state=empty', height: 900 },
  { name: 'ui-states-error-1440.png', query: '?preview=1&state=error', height: 900 },
  {
    name: 'ui-anomaly-error-1440.png',
    query: '?preview=1&drawer=1&drawerState=error',
    height: 900,
  },
];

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
const server = await serveStatic(DIST_DIR, 4175);
mkdirSync(OUT_DIR, { recursive: true });

try {
  for (const width of widths) {
    const out = join(OUT_DIR, `ui-main-${width}.png`);
    await captureScreenshot(chrome, server.url, out, width, 900);
    console.log(`已采集 ${out}（${width}x900，真实 Chromium 渲染产品主屏 + 真实事件流数据）`);
  }

  for (const shot of STATE_SHOTS) {
    const out = join(OUT_DIR, shot.name);
    await captureScreenshot(chrome, `${server.url}${shot.query}`, out, 1440, shot.height);
    console.log(`已采集 ${out}（1440x${shot.height}，骨架预览页三态：${shot.query}）`);
  }
} finally {
  await server.close();
}
