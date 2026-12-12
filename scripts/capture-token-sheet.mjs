#!/usr/bin/env node
/**
 * 用真实 Chromium 渲染 design-system/preview.html，产出令牌自检截图。
 *
 * 为什么要脚本化：截图是「实测证据」，必须能被别人重跑出来，不能靠一次性的
 * 手工命令。渲染的是仓库里真实的 tokens.css，不是手绘稿。
 *
 * 用法：
 *   node scripts/capture-token-sheet.mjs                 # 采 1440 与 1024 两档
 *   node scripts/capture-token-sheet.mjs --width 1440    # 只采一档
 *   CHROME_PATH=/path/to/chrome node scripts/capture-token-sheet.mjs
 *
 * 浏览器查找顺序：CHROME_PATH 环境变量 → Playwright 缓存里的 Chromium →
 * 系统安装的 Chrome / Chromium。找不到就报错退出，不静默跳过。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome } from './lib/chrome.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PREVIEW = join(ROOT, 'design-system', 'preview.html');
const OUT_DIR = join(ROOT, 'docs', 'screenshots');

const widthArg = process.argv.indexOf('--width');
const widths =
  widthArg > -1 ? [Number(process.argv[widthArg + 1])] : [1440, 1024];

const chrome = findChrome();
if (!chrome) {
  console.error('找不到 Chromium 实现：设 CHROME_PATH，或安装 Playwright Chromium。');
  process.exit(1);
}
if (!existsSync(PREVIEW)) {
  console.error(`找不到 ${PREVIEW}`);
  process.exit(1);
}

mkdirSync(OUT_DIR, { recursive: true });

for (const width of widths) {
  const out = join(OUT_DIR, `token-sheet-${width}.png`);
  // 1440 档内容高约 1340，1024 档两列栅格更高，给足高度避免截断
  const height = width >= 1440 ? 1340 : 1560;
  execFileSync(
    chrome,
    [
      '--headless',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      `--window-size=${width},${height}`,
      `--screenshot=${out}`,
      `file://${PREVIEW}`,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] }
  );
  console.log(`已采集 ${out}（${width}x${height}，真实 Chromium 渲染 design-system/preview.html）`);
}
