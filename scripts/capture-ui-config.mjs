#!/usr/bin/env node
/**
 * 用真实 Chromium 渲染**连接配置页**，采集「实测证据」截图。
 *
 * 与其他截图脚本的区别：
 *   - 主屏脚本截的是清单 + 详情面板；
 *   - 危急值脚本截的是双人核对签字抽屉；
 *   - 异常清单脚本截的是按仪器 × 失败类别的聚合矩阵；
 *   - 本脚本截的是**连接配置页**：生效参数、缺项分级、凭据脱敏与自检结果。
 *
 * 环境变量从哪来：渲染进程读的是 `process.env`，浏览器里没有 `process`。
 * 所以本脚本在构建产物 `index.html` 的 `<head>` 里注入一段
 * `window.process = { env: … }` —— **这是脱敏样例环境变量**，
 * 走的是与生产完全相同的配置层代码路径（`resolveEnv` → `toRuntimeConfig`
 * → `buildConfigView` → `runDoctor`），不是另画一张假界面。
 *
 * 两种画面各截一张：
 *   - 1440：配齐的样子（生效值、凭据末 4 位、自检逐项通过）；
 *   - 1024：缺项的样子（危急值清单与模型名没配 → 红字「不可用」+ 影响说明）。
 *
 * 用法：
 *   node scripts/capture-ui-config.mjs
 *   node scripts/capture-ui-config.mjs --width 1440
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureScreenshot, findChrome } from './lib/chrome.mjs';
import { serveStatic } from './lib/static-server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'docs', 'screenshots');
const DIST_DIR = join(ROOT, 'dist');
const DATA_DIR = join(ROOT, 'data', 'anomaly-store');
const SNAPSHOT = join(ROOT, 'data', 'anomaly-snapshot.json');

/** 配齐的环境变量（脱敏样例） */
const ENV_FULL = {
  LAB_LIS_BASE_URL: 'https://lis.internal.example',
  LAB_LIS_API_KEY: 'demo-lis-key-9876',
  LAB_HIS_BASE_URL: 'https://his.internal.example',
  LAB_HIS_API_KEY: 'demo-his-key-4321',
  LAB_SQL_CONNECT_STRING: 'lab_ro@labdb.internal.example:1521/LAB',
  LAB_SQL_USER: 'lab_ro',
  LAB_SQL_PASSWORD: 'demo-sql-pwd-7777',
  LAB_SQL_VIEW: 'V_LAB_ORDER',
  LAB_SQL_COLUMNS: '{"SPECIMEN_NO":"specimen_no","ORDER_NO":"order_no","PATIENT_ID":"patient_id"}',
  MLLP_BIND_HOST: '127.0.0.1',
  MLLP_BIND_PORT: '5157',
  LAB_DROP_DIR: '/srv/lab/drop',
  LAB_CRITICAL_LIST: '/srv/lab/critical-list.csv',
  MODEL_BASE_URL: 'https://llm-gw.internal.example/v1',
  MODEL_API_KEY: 'demo-model-key-5555',
  MODEL_NAME: 'qwen2.5-instruct',
  MODEL_TIMEOUT_MS: '60000',
  LAB_OUTBOUND_TIMEOUT_MS: '60000',
  LAB_MAX_ATTEMPTS: '3',
  LAB_OUTBOUND_RETRY_BASE_MS: '500',
  LAB_CONCURRENCY_PER_ANALYZER: '2',
};

/** 缺项的环境变量（脱敏样例）：危急值清单与模型名没配 */
const ENV_MISSING = {
  ...ENV_FULL,
  LAB_CRITICAL_LIST: '',
  MODEL_NAME: '',
};

const widthArg = process.argv.indexOf('--width');
const only = widthArg > -1 ? Number(process.argv[widthArg + 1]) : null;

/** 要截的几张：宽度 + 环境变量 + 文件名后缀 */
const shots = [
  { width: 1440, env: ENV_FULL, name: 'ui-config-1440' },
  { width: 1024, env: ENV_MISSING, name: 'ui-config-1024' },
].filter((shot) => only === null || shot.width === only);

const chrome = findChrome();
if (!chrome) {
  console.error('找不到 Chromium 实现：设 CHROME_PATH，或安装 Playwright Chromium。');
  process.exit(1);
}

// 1. 真实数据：播一批标本（真实事件流）→ 导出快照，让抽屉背后的主屏不是空板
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
const indexHtml = join(DIST_DIR, 'index.html');
if (!existsSync(indexHtml)) {
  console.error(`构建产物缺失：${indexHtml}`);
  process.exit(1);
}

// 3. 快照跟着界面一起发出去（相对页面地址 ./lab-snapshot.json）
copyFileSync(SNAPSHOT, join(DIST_DIR, 'lab-snapshot.json'));

const original = readFileSync(indexHtml, 'utf8');
const shimFile = join(DIST_DIR, 'env-shim.js');

// 4. 起本机静态服务器（ES module 需要 http，不能用 file://）
const server = await serveStatic(DIST_DIR, 4177);
mkdirSync(OUT_DIR, { recursive: true });

try {
  for (const shot of shots) {
    // 注入脱敏样例环境变量：渲染进程据此走真实配置层。
    // 走**同源外部脚本**而不是内联脚本 —— 页面有 CSP（default-src 'self'），
    // 内联脚本会被浏览器挡掉；同源脚本文件是允许的。
    writeFileSync(shimFile, `window.process = { env: ${JSON.stringify(shot.env)} };\n`);
    writeFileSync(
      indexHtml,
      original.replace('</head>', '  <script src="./env-shim.js"></script>\n  </head>'),
    );

    const out = join(OUT_DIR, `${shot.name}.png`);
    // ?config=1 直接把连接配置抽屉打开（深链，与 ?anomaly=1 同一用途）
    await captureScreenshot(chrome, `${server.url}?config=1`, out, shot.width, 1200);
    console.log(
      `已采集 ${out}（${shot.width}x1200，真实 Chromium 渲染连接配置页 + 真实配置层解析）`,
    );
  }
} finally {
  writeFileSync(indexHtml, original);
  rmSync(shimFile, { force: true });
  await server.close();
}
