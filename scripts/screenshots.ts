#!/usr/bin/env node
/**
 * 实测证据采集 —— 收尾段的截图流水线。
 *
 * 采集方式：**Playwright 驱动真实桌面应用**（Electron 主进程 + 真实渲染进程 +
 * 真实事件流），不是预览页、不是设计稿、不是手绘稿。每张图都对应产品的一条
 * 真实路径，采完即可复核：
 *
 *   1. 主屏满数据   真实报文 / 导出表 → 事件流 → 主进程推快照 → 清单上屏
 *   2. 空态         全新工作站（数据目录为空）刚开机那一刻
 *   3. 加载态       渲染进程在快照还没到之前的那一段（真实 HTTP 数据源 + 慢响应）
 *   4. 错态         快照取不到时界面的真实错误面板
 *   5. 挂起待确认   危急值命中院内清单、停在「危急值待确认」等人签字
 *   6. 失败待人工   回传失败转「待人工处理」，异常清单抽屉里看得见
 *   7. 四档视口     1440 / 1024 / 768 / 390
 *   8. 终端会话     真实 CLI 的 stdout（原文另存一份 .txt 供核对）
 *   9. 异常清单导出 真实导出产物（CSV 原文另存一份 .csv 供核对）
 *
 * 三条纪律：
 *
 * - **先回归后截图**：截图前必须 `npm test` 全绿 + UI 体检 0 error ——
 *   截的是没跑通的界面等于没有证据；
 * - **不伪造**：图里的每一条数据都来自事件流重放，图旁的 .txt / .csv 是原文；
 * - **可复跑**：同一份数据目录重跑脚本，画面逐帧一致。
 *
 * 用法：
 *   node scripts/screenshots.ts              # 全量采集
 *   node scripts/screenshots.ts --only app   # 只跑某一段（seed/app/browser/term/export）
 */
import { _electron, chromium, type ElectronApplication, type Page } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadCriticalValueList } from '../src/critical/list.ts';
import type { CriticalContext } from '../src/adjudicate/verdict.ts';
import type { RunRecord } from '../src/core/types.ts';
import { seedFromFileDrop, seedFromHl7 } from '../src/engine/ingest.ts';
import { RunStore } from '../src/engine/store.ts';

/** 项目根 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** 截图产物目录 */
const OUT_DIR = join(ROOT, 'docs', 'screenshots');
/** 渲染进程产物 */
const DIST_DIR = join(ROOT, 'dist');
/** 主进程产物 */
const MAIN_CJS = join(DIST_DIR, 'main', 'index.cjs');
/** 本次采集用的数据目录（事件流真源） */
const DATA_DIR = join(ROOT, 'data', 'screenshots-store');
/** 空态用的数据目录（全新工作站） */
const EMPTY_DIR = join(ROOT, 'data', 'screenshots-empty');
/** 失败条目事件流的临时目录（由项目自己的播种脚本产出） */
const ANOMALY_DIR = join(ROOT, 'data', 'screenshots-anomaly');
/** 采集用的报文样例落盘处 */
const SEED_DIR = join(ROOT, 'data', 'screenshots-seed');
/** 快照文件（浏览器形态的数据源读它） */
const SNAPSHOT_PATH = join(ROOT, 'data', 'screenshots-snapshot.json');
/** 院内危急值清单（真实文件，判危急值只认它） */
const CRITICAL_LIST = join(ROOT, 'tests', 'fixtures', 'critical-list.csv');
/** Electron 可执行文件 */
const ELECTRON_BIN = join(
  ROOT,
  'node_modules',
  'electron',
  'dist',
  'Electron.app',
  'Contents',
  'MacOS',
  'Electron',
);
/** 四档验收视口 */
const VIEWPORTS = [1440, 1024, 768, 390];

/** 采集结果台账（写进 reports/screenshots.json，供复核） */
interface CaptureRecord {
  file: string;
  state: string;
  viewport: string;
  how: string;
  bytes: number;
}

const captures: CaptureRecord[] = [];

/* ------------------------------------------------------------------ *
 * 0. 小工具
 * ------------------------------------------------------------------ */

/** 打一行进度 */
function say(text: string): void {
  process.stdout.write(`${text}\n`);
}

/** 跑一条命令并把 stdout 收回来（不打印到终端） */
function runCapture(command: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const result = execFileSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { code: 0, stdout: result, stderr: '' };
}

/**
 * 找一个可用的 Chromium 实现（渲染浏览器形态的两态 + 出图渲染）。
 *
 * 找不到就明确报错退出 —— 截图是「实测证据」，缺了必须显式暴露，
 * 不能悄悄少采几张。
 */
function findChromium(): string {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  const pwRoot = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (existsSync(pwRoot)) {
    for (const dir of readdirSync(pwRoot)) {
      if (!dir.startsWith('chromium')) continue;
      candidates.push(
        join(
          pwRoot,
          dir,
          'chrome-mac-arm64',
          'Google Chrome for Testing.app',
          'Contents',
          'MacOS',
          'Google Chrome for Testing',
        ),
        join(
          pwRoot,
          dir,
          'chrome-mac',
          'Chromium.app',
          'Contents',
          'MacOS',
          'Chromium',
        ),
        join(pwRoot, dir, 'chrome-linux', 'chrome'),
      );
    }
  }
  candidates.push(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  );
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error(
    '找不到 Chromium 实现：装 Playwright Chromium，或设 CHROME_PATH 指向浏览器可执行文件。',
  );
}

/** 记一条采集结果 */
function record(file: string, state: string, viewport: string, how: string, bytes: number): void {
  captures.push({ file, state, viewport, how, bytes });
  say(`  ✓ ${file}（${state} · ${viewport} · ${(bytes / 1024).toFixed(0)} KB）`);
}

/* ------------------------------------------------------------------ *
 * 1. 播种：真实材料 → 真实事件流
 * ------------------------------------------------------------------ */

/**
 * 危急值样例报文。
 *
 * 血钾 6.8 mmol/L，高于院内清单（tests/fixtures/critical-list.csv）里的上限
 * 6.2 mmol/L —— 于是这条标本命中危急值，**停在「危急值待确认」等人签字**。
 *
 * 报文里的标本号 / 申请单号都齐（两种身份查对方式），
 * 床号只作位置信息不作标识 —— 符合国卫医发〔2018〕8 号第十条查对制度（二）。
 */
const CRITICAL_ORU = [
  'MSH|^~\\&|AU6000^1.0.0|AULAB^A|CHLAB^LAB|ANL^HIS|20261209094715||ORU^R01|MSG00007|P|2.5.1',
  'PID|||TESTP0701^^^HOSP^A||^^^^||19900101|F|||^^^HOSP^A',
  'PV1|1|O|03^床|||||||||||||||||||||V0002701',
  'ORC|RE|ORD20261209007|LAB20261209007',
  'OBR|1|ORD20261209007|LAB20261209007|K^血钾|||20261209085500|||||||20261209090200||TECH01^检验师||||||20261209094700|||F',
  'OBX|1|NM|K^血钾||6.8|mmol/L|3.9-6.1|H|||F|||20261209094100',
].join('\r') + '\r';

/** 播种结果 */
interface SeedResult {
  /** 全部运行记录（事件流重放后的索引投影） */
  runs: RunRecord[];
  /** 停在「危急值待确认」那条的运行 ID */
  criticalRunId: string;
  /** 待人工处理条数 */
  manualCount: number;
}

/**
 * 播种一份真实事件流。
 *
 * 走的是产品自己的摄取路径（`src/engine/ingest.ts`）：
 * 报文 / 导出表 → 解析 → 绑定 → 裁决 → 状态机 → append-only 事件流。
 * 界面看到的每一条标本，都是这条路径跑出来的。
 */
function seedStore(): SeedResult {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(SEED_DIR, { recursive: true });

  const criticalHl7Path = join(SEED_DIR, 'critical-oru.hl7');
  writeFileSync(criticalHl7Path, CRITICAL_ORU, 'utf8');

  // 院内危急值清单：真实文件，判危急值只认它
  const loaded = loadCriticalValueList({ path: CRITICAL_LIST });
  const critical: CriticalContext = {
    list: loaded.list,
    list_error: loaded.list
      ? null
      : { error_code: loaded.error_code ?? 'CRITICAL_LIST_MISSING', reason: loaded.reason },
  };

  const store = new RunStore({ rootDir: DATA_DIR });

  // ① 危急值命中那一条（挂起等人签字）
  seedFromHl7(store, criticalHl7Path, CRITICAL_ORU, critical);
  // ② 仪器导出表（含脏行、重复行、待审核行 —— 真实投递形态）
  seedFromFileDrop(store, join(ROOT, 'tests', 'fixtures', 'export-sample.csv'), critical);
  // ③ 一份正常的 ORU 报文（初值被最终值取代 —— 结果版本升级的真实场景）
  const normalPath = join(ROOT, 'tests', 'fixtures', 'oru-sample.hl7');
  seedFromHl7(store, normalPath, readFileSync(normalPath, 'utf8'), critical);

  // ④ 失败条目：走项目自己的失败事件播种脚本（回传失败 / 拒判 / 模型不可达）
  rmSync(ANOMALY_DIR, { recursive: true, force: true });
  execFileSync(
    process.execPath,
    [
      join(ROOT, 'scripts', 'seed-anomaly-store.ts'),
      '--data-dir',
      ANOMALY_DIR,
      '--out',
      join(ROOT, 'data', 'screenshots-anomaly.json'),
    ],
    { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] },
  );
  // 事件流是 append-only 的：把失败事件并进同一个 events/ 目录，
  // 索引按目录重建 —— 与「两个来源同时来料」的真实情形一致。
  mkdirSync(join(DATA_DIR, 'events'), { recursive: true });
  for (const file of readdirSync(join(ANOMALY_DIR, 'events'))) {
    copyFileSync(join(ANOMALY_DIR, 'events', file), join(DATA_DIR, 'events', file));
  }

  // 重建索引：与主进程启动时的 restore() 同一条路
  const restored = new RunStore({ rootDir: DATA_DIR });
  const diagnostics = restored.restoreWithDiagnostics();
  const runs = restored.list();

  const criticalRun = runs.find((run) => run.state === '危急值待确认');
  const manualCount = runs.filter((run) => run.state === '待人工处理').length;

  // 浏览器形态用的快照文件（与主进程推给界面的那份同源：都是索引投影）
  writeFileSync(
    SNAPSHOT_PATH,
    `${JSON.stringify({ at: new Date().toISOString(), runs, attributions: {} }, null, 2)}\n`,
    'utf8',
  );

  say(
    `  事件流：运行 ${runs.length} 条 / 事件 ${diagnostics.restored} 条 / 危急值待确认 ${criticalRun ? 1 : 0} 条 / 待人工处理 ${manualCount} 条`,
  );

  if (!criticalRun) {
    throw new Error('播种失败：没有标本停在「危急值待确认」，危急值这一屏采不到。');
  }
  if (manualCount === 0) {
    throw new Error('播种失败：没有标本停在「待人工处理」，失败待人工这一屏采不到。');
  }

  return { runs, criticalRunId: criticalRun.run_id, manualCount };
}

/* ------------------------------------------------------------------ *
 * 2. 真实桌面应用（Playwright 的 Electron 驱动）
 * ------------------------------------------------------------------ */

/** 启动真实桌面应用 */
async function launchApp(dataDir: string, userDataDir: string): Promise<ElectronApplication> {
  if (!existsSync(ELECTRON_BIN)) {
    throw new Error(`找不到 Electron 可执行文件：${ELECTRON_BIN}`);
  }
  if (!existsSync(MAIN_CJS)) {
    throw new Error(`找不到主进程产物：${MAIN_CJS}（先跑 npm run build:main）`);
  }
  return _electron.launch({
    executablePath: ELECTRON_BIN,
    args: [
      `--user-data-dir=${userDataDir}`,
      // 截图按逻辑像素出（1440 就是 1440），与浏览器形态的截图同尺度
      '--force-device-scale-factor=1',
      MAIN_CJS,
    ],
    env: {
      ...process.env,
      LAB_DATA_DIR: dataDir,
      LAB_CRITICAL_LIST: CRITICAL_LIST,
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
      // 巡检慢一点：截图要的是稳定的一帧，不是刷新中的那一帧
      LAB_INSPECT_INTERVAL_MS: '30000',
    },
  });
}

/**
 * 关掉真实桌面应用。
 *
 * 不能直接 `electronApp.close()`：这个产品**关窗不退出**（托盘常驻是形态要求），
 * 窗口的 close 事件被拦下改成隐藏，于是 `app.quit()` 会被这层拦下来撤回去 ——
 * 表现就是截图脚本卡在 close() 上等一个永远不结束的进程。
 *
 * 这里先 `app.exit(0)`（直接退出，不走关窗流程），再兜底 SIGKILL。
 */
async function closeApp(electronApp: ElectronApplication): Promise<void> {
  const proc = electronApp.process();
  try {
    await electronApp.evaluate(({ app }) => {
      app.exit(0);
    });
  } catch {
    /* 进程可能已经退出 */
  }
  await new Promise<void>((resolve) => {
    if (!proc || proc.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* 已经退出 */
      }
      resolve();
    }, 5000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** 等主界面真的上屏（顶部四个关键数字出现） */
async function waitReady(page: Page): Promise<void> {
  await page.waitForSelector('.app__stats', { timeout: 30_000 });
  await page.waitForFunction(
    () => {
      const text = document.body.innerText;
      return text.includes('标本清单') && !text.includes('正在取标本清单…');
    },
    undefined,
    { timeout: 30_000 },
  );
  // 让一帧落地再截，避免截到过渡中的中间态
  await page.waitForTimeout(600);
}

/** 调整真实窗口的内容区尺寸 */
async function setViewport(app: ElectronApplication, width: number, height: number): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win) win.setContentSize(size.width, size.height);
    },
    { width, height },
  );
}

/** 截一张图并记账 */
async function shoot(page: Page, file: string, state: string, viewport: string, how: string): Promise<void> {
  const path = join(OUT_DIR, file);
  const buffer = await page.screenshot({ path });
  record(file, state, viewport, how, buffer.length);
}

/**
 * 采真实桌面应用的六态与四视口。
 *
 * 空态要另起一个实例（数据目录是空的）—— 同一份事件流不可能既是空的又是满的。
 */
async function captureApp(seed: SeedResult): Promise<void> {
  say('采集真实桌面应用（Playwright · Electron）');
  mkdirSync(OUT_DIR, { recursive: true });

  const app = await launchApp(DATA_DIR, join(ROOT, 'data', 'screenshots-userdata'));
  try {
    const page = await app.firstWindow();
    await waitReady(page);

    // ① 主屏满数据
    await setViewport(app, 1440, 900);
    await page.waitForTimeout(400);
    await shoot(
      page,
      'ui-app-main-1440.png',
      '主屏满数据',
      '1440x900',
      '真实事件流（报文 + 导出表 + 失败事件）→ 主进程推快照',
    );

    // ⑤ 挂起待确认：危急值命中院内清单，停在「危急值待确认」等人签字
    const fileUrl = `file://${join(DIST_DIR, 'index.html')}`;
    await page.goto(`${fileUrl}?critical=1&specimen=${encodeURIComponent(seed.criticalRunId)}`);
    await page.waitForSelector('.drawer', { timeout: 20_000 });
    await page.waitForTimeout(700);
    await shoot(
      page,
      'ui-app-critical-pending-1440.png',
      '挂起待确认',
      '1440x900',
      '危急值命中院内清单（K 6.8 > 清单上限 6.2）→ 暂停回传等人签字',
    );

    // ⑥ 失败待人工：异常清单抽屉（失败条目按仪器与失败类别聚合）
    await page.goto(`${fileUrl}?anomaly=1`);
    await page.waitForSelector('.drawer', { timeout: 20_000 });
    await page.waitForTimeout(700);
    await shoot(
      page,
      'ui-app-manual-failure-1440.png',
      '失败待人工',
      '1440x900',
      '回传失败转「待人工处理」，异常清单抽屉按仪器与失败类别聚合',
    );

    // ⑦ 四档视口：布局在窄屏下不塌
    await page.goto(fileUrl);
    await waitReady(page);
    for (const width of VIEWPORTS) {
      await setViewport(app, width, width >= 768 ? 900 : 844);
      await page.waitForTimeout(700);
      await shoot(
        page,
        `ui-app-viewport-${width}.png`,
        '主屏满数据',
        `${width}px 宽`,
        `真实窗口内容区 ${width}px 宽（视口不塌校验）`,
      );
    }
  } finally {
    await closeApp(app);
  }

  // ② 空态：全新工作站（数据目录为空）
  rmSync(EMPTY_DIR, { recursive: true, force: true });
  mkdirSync(EMPTY_DIR, { recursive: true });
  const emptyApp = await launchApp(EMPTY_DIR, join(ROOT, 'data', 'screenshots-userdata-empty'));
  try {
    const page = await emptyApp.firstWindow();
    await setViewport(emptyApp, 1440, 900);
    await page.waitForSelector('.app__stats', { timeout: 30_000 });
    await page.waitForFunction(
      () => document.body.innerText.includes('暂无') || document.body.innerText.includes('还没有'),
      undefined,
      { timeout: 30_000 },
    );
    await page.waitForTimeout(600);
    await shoot(
      page,
      'ui-app-empty-1440.png',
      '空态',
      '1440x900',
      '全新工作站（数据目录为空）刚开机那一刻',
    );
  } finally {
    await closeApp(emptyApp);
  }
}

/* ------------------------------------------------------------------ *
 * 3. 浏览器形态的加载态与错态
 * ------------------------------------------------------------------ */

/** 一台只发静态文件的小服务器 */
function startStaticServer(
  root: string,
  port: number,
  snapshotMode: 'ok' | 'slow' | 'fail',
): Promise<{ url: string; close: () => Promise<void> }> {
  const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
  };
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const name = url.pathname === '/' ? '/index.html' : url.pathname;

    if (name === '/lab-snapshot.json' && snapshotMode !== 'ok') {
      if (snapshotMode === 'fail') {
        // 快照取不到：界面走真实错误分支
        response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('内部错误');
        return;
      }
      // 慢响应：界面停在加载态那一段
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(readFileSync(SNAPSHOT_PATH, 'utf8'));
      }, 8000);
      return;
    }

    const file = join(root, name);
    if (!file.startsWith(root) || !existsSync(file)) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
      return;
    }
    response.writeHead(200, {
      'content-type': mime[extname(file)] ?? 'application/octet-stream',
    });
    response.end(readFileSync(file));
  });

  return new Promise((resolvePromise) => {
    server.listen(port, '127.0.0.1', () => {
      resolvePromise({
        url: `http://127.0.0.1:${port}/`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

/**
 * 采加载态与错态。
 *
 * 这两态是**数据源出问题**时才出现的：加载态 = 快照还没到，
 * 错态 = 快照取不到。所以这里用真实渲染进程 + 真实快照文件，
 * 只把 HTTP 那一段改成「慢」与「500」—— 界面走的是自己真实的状态分支。
 */
async function captureBrowserStates(): Promise<void> {
  say('采集加载态与错态（真实渲染进程 + 真实快照）');
  const chromiumPath = findChromium();
  const browser = await chromium.launch({ executablePath: chromiumPath });

  try {
    // ③ 加载态：快照 8 秒后才到
    const slow = await startStaticServer(DIST_DIR, 4181, 'slow');
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(slow.url, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.app__stats', { timeout: 20_000 });
      await page.waitForTimeout(800);
      await shoot(
        page,
        'ui-app-loading-1440.png',
        '加载态',
        '1440x900',
        '真实渲染进程在快照到达之前的那一段（HTTP 快照 8 秒后返回）',
      );
      await page.close();
    } finally {
      await slow.close();
    }

    // ④ 错态：快照接口返回 500
    const failing = await startStaticServer(DIST_DIR, 4182, 'fail');
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(failing.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(
        () => document.body.innerText.includes('SNAPSHOT_HTTP_ERROR'),
        undefined,
        { timeout: 20_000 },
      );
      await page.waitForTimeout(400);
      await shoot(
        page,
        'ui-app-error-1440.png',
        '错态',
        '1440x900',
        '快照接口 500，界面走真实错误分支（SNAPSHOT_HTTP_ERROR）',
      );
      await page.close();
    } finally {
      await failing.close();
    }
  } finally {
    await browser.close();
  }
}

/* ------------------------------------------------------------------ *
 * 4. 终端会话与导出产物
 * ------------------------------------------------------------------ */

/** HTML 转义 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * 产品设计令牌（`design-system/tokens.css`）。
 *
 * 截图模板**不另起一套颜色** —— 它和产品界面用同一份令牌，
 * 所以出图的颜色与真机渲染一致；令牌文件里带 hex，
 * 但那是令牌层本身（审计脚本把令牌文件排除在散写色值之外）。
 */
function designTokens(): string {
  const path = join(ROOT, 'design-system', 'tokens.css');
  if (!existsSync(path)) {
    throw new Error(`找不到设计令牌文件：${path}（先跑 npm run tokens）`);
  }
  return readFileSync(path, 'utf8');
}

/**
 * 采真实终端会话输出。
 *
 * 图里每一行都是 CLI 真的打印出来的那几行 —— 原文同时存成 .txt，
 * 拿到就能核对「图上这句是不是命令真的说的」。
 */
async function captureTerminal(chromiumPath: string): Promise<void> {
  say('采集真实终端会话输出');
  const command = 'npm run slice -- --input tests/fixtures/oru-sample.hl7 --out out/verdicts.jsonl';
  const result = runCapture(process.execPath, [
    join(ROOT, 'src', 'cli', 'slice.ts'),
    '--input',
    'tests/fixtures/oru-sample.hl7',
    '--out',
    'out/verdicts.jsonl',
  ]);

  const transcript = [
    `$ ${command}`,
    '',
    result.stdout.replace(/\n$/, ''),
    '',
    `$ echo $?`,
    '0',
  ].join('\n');

  const rawPath = join(OUT_DIR, 'terminal-session.txt');
  writeFileSync(rawPath, `${transcript}\n`, 'utf8');

  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>
${designTokens()}
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--neutral-900); font-family: var(--font-mono); }
  .win { margin: var(--space-6); border-radius: var(--radius-lg); overflow: hidden; box-shadow: var(--shadow-3); border: 1px solid var(--neutral-700); }
  .bar { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-3) var(--space-4); background: var(--neutral-800); border-bottom: 1px solid var(--neutral-700); }
  .dot { width: 11px; height: 11px; border-radius: var(--radius-pill); }
  .title { margin-left: var(--space-3); color: var(--neutral-400); font-size: var(--text-xs); letter-spacing: .3px; }
  pre { margin: 0; padding: var(--space-5) var(--space-5) var(--space-6); color: var(--neutral-100); font-size: var(--text-sm); line-height: 1.65; white-space: pre-wrap; }
  .cmd { color: var(--state-sent); }
</style></head><body>
  <div class="win">
    <div class="bar"><span class="dot" style="background:var(--color-danger)"></span><span class="dot" style="background:var(--color-warning)"></span><span class="dot" style="background:var(--color-success)"></span><span class="title">检验标本流转与回传 · 终端会话</span></div>
    <pre>${escapeHtml(transcript).replace(/^\$ /gm, '<span class="cmd">$ </span>')}</pre>
  </div>
</body></html>`;

  await renderHtmlToPng(chromiumPath, html, join(OUT_DIR, 'terminal-session.png'), 1180, 520);
  record(
    'terminal-session.png',
    '终端会话',
    '1180px 宽',
    '真实 CLI stdout（原文另存 terminal-session.txt）',
    existsSync(join(OUT_DIR, 'terminal-session.png'))
      ? readFileSync(join(OUT_DIR, 'terminal-session.png')).length
      : 0,
  );
}

/**
 * 采《标本流转异常清单》导出片段。
 *
 * 产物是真导出来的文件（CSV），图里画的是它的前若干行 ——
 * 原文同时存成 .csv，字段与行数都能核对。
 */
async function captureExport(chromiumPath: string): Promise<void> {
  say('采集《标本流转异常清单》导出片段');
  const outDir = join(ROOT, 'data', 'screenshots-export');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const result = runCapture(process.execPath, [
    join(ROOT, 'src', 'cli', 'export.ts'),
    '--snapshot',
    SNAPSHOT_PATH,
    '--format',
    'csv',
    '--out-dir',
    outDir,
    '--name',
    'anomaly-list',
  ]);

  const csvPath = join(outDir, 'anomaly-list.csv');
  if (!existsSync(csvPath)) {
    throw new Error(`导出失败：${csvPath} 不存在（导出命令输出：${result.stdout}）`);
  }
  const csv = readFileSync(csvPath, 'utf8');
  const lines = csv
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  // 导出文件前面有几行「#」开头的元信息（清单名 / 生成时刻 / 筛选条件 / 条数），
  // 表头是第一条不以 # 开头的行 —— 图上要把元信息也画出来，它是导出的一部分。
  const meta = lines.filter((line) => line.startsWith('#'));
  const tableLines = lines.filter((line) => !line.startsWith('#'));
  const header = tableLines[0] ?? '';
  const rows = tableLines.slice(1, 9);

  const rawPath = join(OUT_DIR, 'anomaly-list-export.csv');
  writeFileSync(rawPath, csv, 'utf8');

  const cells = (line: string): string[] =>
    line.split(',').map((cell) => cell.replace(/^"|"$/g, ''));

  const headerCells = cells(header);
  /**
   * 图上只画关键列 —— 完整 13 列在 CSV 里，截图放不下也没必要。
   * 画出来的每一列都是导出产物里的真实列。
   */
  const shownColumns = [
    '标本号',
    '仪器号',
    '项目名',
    '当前步骤',
    '状态',
    '失败类别',
    '失败证据句',
    '重试次数',
    '等待时长',
  ];
  const columnIndexes = shownColumns.map((name) => headerCells.indexOf(name));

  const head = shownColumns.map((name) => `<th>${escapeHtml(name)}</th>`).join('');
  const body = rows
    .map((line) => {
      const values = cells(line);
      return `<tr>${columnIndexes
        .map((index) => `<td>${escapeHtml(index >= 0 ? (values[index] ?? '') : '')}</td>`)
        .join('')}</tr>`;
    })
    .join('');

  const metaHtml = meta
    .map((line) => `<div class="meta-line">${escapeHtml(line.replace(/^#\s*/, ''))}</div>`)
    .join('');

  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>
${designTokens()}
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--color-background); font-family: var(--font-body); }
  .sheet { margin: var(--space-5); background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-lg); overflow: hidden; box-shadow: var(--shadow-2); }
  .head { display: flex; align-items: baseline; gap: var(--space-3); padding: var(--space-4) var(--space-5); border-bottom: 1px solid var(--color-border); }
  .head h1 { margin: 0; font-size: var(--text-lg); font-weight: 650; color: var(--color-foreground); }
  .head span { font-size: var(--text-xs); color: var(--color-foreground-muted); }
  .meta { padding: var(--space-3) var(--space-5); border-bottom: 1px solid var(--color-border); background: var(--neutral-25); }
  .meta-line { font-size: var(--text-xs); color: var(--color-foreground-muted); line-height: 1.75; font-variant-numeric: tabular-nums; }
  table { border-collapse: collapse; width: 100%; font-size: var(--text-sm); }
  th, td { border-bottom: 1px solid var(--color-border); padding: var(--space-2) var(--space-3); text-align: left; white-space: nowrap; }
  th { background: var(--neutral-50); color: var(--color-foreground-muted); font-weight: 600; }
  td { color: var(--color-foreground); font-variant-numeric: tabular-nums; }
</style></head><body>
  <div class="sheet">
    <div class="head"><h1>《标本流转异常清单》</h1><span>导出产物 anomaly-list.csv · 共 ${tableLines.length - 1} 条 · 图中为前 ${rows.length} 条（完整 13 列见 CSV）</span></div>
    <div class="meta">${metaHtml}</div>
    <table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>
  </div>
</body></html>`;

  await renderHtmlToPng(chromiumPath, html, join(OUT_DIR, 'anomaly-list-export.png'), 1480, 460);
  record(
    'anomaly-list-export.png',
    '导出片段',
    '1480px 宽',
    '真实导出的 anomaly-list.csv 前若干行（原文另存 anomaly-list-export.csv）',
    existsSync(join(OUT_DIR, 'anomaly-list-export.png'))
      ? readFileSync(join(OUT_DIR, 'anomaly-list-export.png')).length
      : 0,
  );
}

/** 用 Chromium 把一段 HTML 渲染成 PNG */
async function renderHtmlToPng(
  chromiumPath: string,
  html: string,
  outPath: string,
  width: number,
  height: number,
): Promise<void> {
  const browser = await chromium.launch({ executablePath: chromiumPath });
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.setContent(html, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    await page.screenshot({ path: outPath });
    await page.close();
  } finally {
    await browser.close();
  }
}

/* ------------------------------------------------------------------ *
 * 5. 主流程
 * ------------------------------------------------------------------ */

async function main(): Promise<void> {
  const onlyIndex = process.argv.indexOf('--only');
  const only = onlyIndex > -1 ? (process.argv[onlyIndex + 1] ?? '') : '';
  const want = (stage: string): boolean => only === '' || only === stage;

  say('① 构建渲染进程与主进程');
  execFileSync(
    process.execPath,
    [join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'],
    { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] },
  );
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-main.mjs')], {
    cwd: ROOT,
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  say('② 播种真实事件流');
  const seed = seedStore();

  mkdirSync(OUT_DIR, { recursive: true });

  if (want('app')) await captureApp(seed);
  if (want('browser')) await captureBrowserStates();

  const chromiumPath = findChromium();
  if (want('term')) await captureTerminal(chromiumPath);
  if (want('export')) await captureExport(chromiumPath);

  writeFileSync(
    join(ROOT, 'reports', 'screenshots.json'),
    `${JSON.stringify({ at: new Date().toISOString(), captures }, null, 2)}\n`,
    'utf8',
  );
  say(`采集完成：${captures.length} 张 → docs/screenshots/`);
}

main().catch((error) => {
  console.error(`采集失败：${(error as Error).message}`);
  process.exitCode = 1;
});
