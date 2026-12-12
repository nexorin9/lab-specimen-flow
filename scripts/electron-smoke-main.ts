/**
 * Electron 真机冒烟（主进程侧）。
 *
 * 这个脚本**跑在真的 Electron 里**：真的 `app.requestSingleInstanceLock()`、
 * 真的 `BrowserWindow`、真的 `Tray`、真的定时器、真的 IPC 推送。
 * 它验的是「桌面常驻」这四件事在真环境下成不成立：
 *
 * 1. **托盘常驻** —— 托盘建起来、角标报出待人工处理条数；
 * 2. **关窗不退出** —— 关掉主窗口后窗口隐藏、进程还活着；
 * 3. **定时巡检** —— 每隔配置的间隔自己跑一轮，刷新四个数字并推给界面；
 * 4. **角标提醒** —— 待人工处理条数从 0 涨到 >0 时弹一次，之后不重复弹；
 * 5. **单实例** —— 第二个进程启动后**直接退出**，第一个进程收到「第二实例」事件；
 * 6. **推送真的到界面** —— 界面上「卡住」那一格跟着角标一起变。
 *
 * 用法：`node scripts/electron-smoke.mjs`（它负责起静态服务、跑本脚本、收结果）。
 */
import { BrowserWindow, app, ipcMain } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { computeDeskStats } from '../src/core/desk-stats.ts';
import { nodeProbe } from '../src/config/doctor-node.ts';
import { RunStore } from '../src/engine/store.ts';
import { buildConfigBundle } from '../src/ui/config-source.ts';
import { DesktopApp } from '../src/main/app-core.ts';
import { ElectronPlatform } from '../src/main/electron-platform.ts';
import { resolveInspectInterval } from '../src/main/inspect.ts';
import { buildSnapshot, registerIpcHandlers } from '../src/main/ipc.ts';
import { resolveProjectRoot } from '../src/main/paths.ts';
import { IPC } from '../src/main/protocol.ts';
import type {
  DesktopPlatform,
  TimerHandle,
  TrayHandle,
  TrayMenuEntry,
  WindowHandle,
} from '../src/main/platform.ts';

/** 一项检查的结果 */
interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** 全部检查结果 */
interface SmokeReport {
  role: 'primary' | 'secondary';
  ok: boolean;
  checks: Check[];
  badge: number;
  rounds: number;
  error?: string;
}

const profileDir = resolve(process.env.LAB_SMOKE_PROFILE_DIR ?? join(process.cwd(), 'data', 'smoke-profile'));
const dataDir = resolve(process.env.LAB_SMOKE_DATA_DIR ?? join(process.cwd(), 'data', 'smoke-data'));
const resultPath = resolve(process.env.LAB_SMOKE_RESULT ?? join(process.cwd(), 'data', 'smoke-result.json'));
const role = (process.env.LAB_SMOKE_ROLE ?? 'primary') as 'primary' | 'secondary';

/** 第二实例的落地标记 */
const secondaryMarker = resolve(
  process.env.LAB_SMOKE_SECONDARY_MARKER ?? join(process.cwd(), 'data', 'smoke-secondary.json'),
);

const checks: Check[] = [];

/** 项目根目录（preload、渲染产物、第二实例脚本都按它拼） */
const projectRoot = resolveProjectRoot();

/** 记一项检查 */
function check(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
  console.log(`${ok ? '[通过]' : '[不通过]'} ${name}：${detail}`);
}

/** 等一小会儿（等真事件循环转起来） */
function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** 等到条件成立或超时 */
async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  stepMs = 100,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

/**
 * 记录型平台装饰器：把真实 Electron 平台包一层，记下角标与推送次数。
 *
 * 角标在不同操作系统上的表现不一样（macOS 是 Dock 角标，Windows/Linux 落到托盘标题），
 * 所以**记一份**调用值，两边都能断言；macOS 上再额外断言 `app.getBadgeCount()`。
 */
class RecordingPlatform implements DesktopPlatform {
  badge = 0;
  pushes = 0;
  badgeCalls: number[] = [];
  notifications: Array<{ title: string; body: string }> = [];
  /** 主窗口的 preload 路径（冒烟要核对它真的存在） */
  windowPreloadPath: string | null = null;

  constructor(private readonly inner: ElectronPlatform) {}

  requestSingleInstanceLock(): boolean {
    return this.inner.requestSingleInstanceLock();
  }

  onSecondInstance(handler: () => void): void {
    this.inner.onSecondInstance(handler);
  }

  createMainWindow(options: Parameters<DesktopPlatform['createMainWindow']>[0]): WindowHandle {
    this.windowPreloadPath = options.preloadPath;
    return this.inner.createMainWindow(options);
  }

  createTray(options: {
    tooltip: string;
    menu: TrayMenuEntry[];
    onSelect: (id: string) => void;
  }): TrayHandle {
    const handle = this.inner.createTray(options);
    const inner = handle;
    return {
      setBadge: (count: number) => {
        this.badge = count;
        this.badgeCalls.push(count);
        inner.setBadge(count);
      },
      setTooltip: (text: string) => inner.setTooltip(text),
      setMenu: (entries: TrayMenuEntry[]) => inner.setMenu(entries),
      notify: (note) => {
        this.notifications.push(note);
        inner.notify(note);
      },
      destroy: () => inner.destroy(),
    };
  }

  setInterval(handler: () => void, intervalMs: number): TimerHandle {
    return this.inner.setInterval(handler, intervalMs);
  }

  clearInterval(handle: TimerHandle): void {
    this.inner.clearInterval(handle);
  }

  quit(): void {
    this.inner.quit();
  }

  log(level: 'info' | 'warn' | 'error', message: string): void {
    this.inner.log(level, message);
  }
}

/** 播一条「待人工处理」的标本（走产品自己的落盘路径） */
function seedPending(store: RunStore, runId: string, specimenNo: string, analyzerId: string): void {
  const at = new Date().toISOString();
  store.append({
    run_id: runId,
    type: 'run.created',
    at,
    payload: {
      specimen_no: specimenNo,
      order_no: `ORD${specimenNo.slice(-4)}`,
      analyzer_id: analyzerId,
      test_code: 'K',
      test_name: '血钾',
      result_value: '6.8',
      unit: 'mmol/L',
      ref_range: '3.9-6.1',
      abnormal_flag: 'H',
      result_status: 'F',
      result_version: 'v1',
      state: '已登记',
      source: {
        source_kind: 'filedrop',
        source_ref: 'au6800-02-export.csv',
        source_line_ref: 12,
      },
      timestamps: { queued_at: at, started_at: at, ended_at: null },
    },
  });
  store.append({
    run_id: runId,
    type: 'run.state_changed',
    at,
    payload: {
      from: '结果已产出',
      to: '待人工处理',
      actor: 'program',
      reason: '写回重试超次',
      error_code: 'OUTBOUND_RETRY_EXHAUSTED',
    },
  });
}

/** 写结果文件 */
function writeReport(report: SmokeReport): void {
  mkdirSync(resolve(resultPath, '..'), { recursive: true });
  writeFileSync(resultPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

async function runSmoke(): Promise<void> {
  // 单实例锁按 userData 目录认 —— 两个进程必须用同一个目录
  app.setPath('userData', profileDir);

  if (role === 'secondary') {
    // 第二实例：只验「拿不到锁 → 不建窗口 → 直接退出」。
    // **不能动 profile 目录** —— 那是第一实例的锁所在，删了锁就失效了。
    rmSync(dataDir, { recursive: true, force: true });
    mkdirSync(dataDir, { recursive: true });
    const store = new RunStore({ rootDir: dataDir });
    const platform = new RecordingPlatform(new ElectronPlatform());
    let windowsCreated = 0;
    // 显式逐个转发（不能展开类实例：展开只带字段、不带原型方法）
    const counting: DesktopPlatform = {
      requestSingleInstanceLock: () => platform.requestSingleInstanceLock(),
      onSecondInstance: (handler) => platform.onSecondInstance(handler),
      createMainWindow: (options) => {
        windowsCreated += 1;
        return platform.createMainWindow(options);
      },
      createTray: (options) => platform.createTray(options),
      setInterval: (handler, ms) => platform.setInterval(handler, ms),
      clearInterval: (handle) => platform.clearInterval(handle),
      quit: () => platform.quit(),
      log: (level, message) => platform.log(level, message),
    };

    const desktop = new DesktopApp({
      platform: counting,
      inspectIntervalMs: 60_000,
      window: {
        preloadPath: join(projectRoot, 'dist', 'main', 'preload.cjs'),
        devServerUrl: process.env.LAB_DEV_SERVER_URL ?? null,
        rendererFile: join(projectRoot, 'dist', 'index.html'),
        title: '冒烟（第二实例）',
        width: 800,
        height: 600,
      },
      inspect: () => ({ stats: computeDeskStats(store.list(), Date.now()), snapshot: { at: new Date().toISOString(), runs: [], attributions: {} } }),
    });

    const isPrimary = desktop.bootstrap();
    writeReport({
      role: 'secondary',
      ok: isPrimary === false && windowsCreated === 0,
      checks: [
        {
          name: '第二实例不建窗口',
          ok: windowsCreated === 0,
          detail: `bootstrap 返回 primary=${String(isPrimary)}，建窗口次数 ${windowsCreated}`,
        },
      ],
      badge: 0,
      rounds: 0,
    });
    app.exit(isPrimary === false && windowsCreated === 0 ? 0 : 1);
    return;
  }

  // ---- 主实例 ----
  rmSync(profileDir, { recursive: true, force: true });
  mkdirSync(profileDir, { recursive: true });
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  const store = new RunStore({ rootDir: dataDir });
  const platform = new RecordingPlatform(new ElectronPlatform());

  let secondInstanceSeen = 0;
  const inner = platform;
  const wrapped: DesktopPlatform = {
    requestSingleInstanceLock: () => inner.requestSingleInstanceLock(),
    onSecondInstance: (handler) => {
      inner.onSecondInstance(() => {
        secondInstanceSeen += 1;
        handler();
      });
    },
    createMainWindow: (options) => inner.createMainWindow(options),
    createTray: (options) => inner.createTray(options),
    setInterval: (handler, ms) => inner.setInterval(handler, ms),
    clearInterval: (handle) => inner.clearInterval(handle),
    quit: () => inner.quit(),
    log: (level, message) => inner.log(level, message),
  };

  let pushes = 0;
  const pushCounting: DesktopPlatform = {
    requestSingleInstanceLock: () => wrapped.requestSingleInstanceLock(),
    onSecondInstance: (handler) => wrapped.onSecondInstance(handler),
    createTray: (options) => wrapped.createTray(options),
    setInterval: (handler, ms) => wrapped.setInterval(handler, ms),
    clearInterval: (handle) => wrapped.clearInterval(handle),
    quit: () => wrapped.quit(),
    log: (level, message) => wrapped.log(level, message),
    createMainWindow: (options) => {
      const handle = wrapped.createMainWindow(options);
      return {
        show: () => handle.show(),
        focus: () => handle.focus(),
        hide: () => handle.hide(),
        isVisible: () => handle.isVisible(),
        isDestroyed: () => handle.isDestroyed(),
        send: (channel, payload) => {
          if (channel === IPC.REFRESH) pushes += 1;
          handle.send(channel, payload);
        },
      };
    },
  };

  // IPC：与正式应用登记同一套通道（渲染进程要靠它取快照）
  registerIpcHandlers(ipcMain, {
    store,
    configBundle: () =>
      buildConfigBundle(process.env, nodeProbe(), new Date().toISOString()),
  });

  const interval = resolveInspectInterval(process.env.LAB_INSPECT_INTERVAL_MS);
  const desktop = new DesktopApp({
    platform: pushCounting,
    inspectIntervalMs: interval.intervalMs,
    window: {
      preloadPath: join(projectRoot, 'dist', 'main', 'preload.cjs'),
      devServerUrl: process.env.LAB_DEV_SERVER_URL ?? null,
      rendererFile: join(projectRoot, 'dist', 'index.html'),
      title: '检验标本流转与回传',
      width: 1440,
      height: 900,
    },
    inspect: () => ({
      stats: computeDeskStats(store.list(), Date.now()),
      snapshot: buildSnapshot(store.list() as unknown[], new Date().toISOString()),
    }),
  });

  const isPrimary = desktop.bootstrap();
  check('单实例锁拿到', isPrimary === true, `bootstrap 返回 primary=${String(isPrimary)}`);

  // 1. 托盘常驻 + 角标
  seedPending(store, 'run-smoke-01', 'LAB202612090301', 'AU6800-02');
  await waitFor(() => platform.badge > 0, 8000);
  check(
    '托盘角标报出待人工处理条数',
    platform.badge === 1,
    `角标 = ${platform.badge}（期望 1 条待人工处理）`,
  );
  if (process.platform === 'darwin') {
    const osBadge = app.getBadgeCount();
    check('系统 Dock 角标同步', osBadge === platform.badge, `app.getBadgeCount() = ${osBadge}`);
  }

  // 2. 关窗不退出
  const win = BrowserWindow.getAllWindows()[0];
  check('主窗口已建立', Boolean(win), `窗口数 = ${BrowserWindow.getAllWindows().length}`);
  if (win) {
    const preloadPath = platform.windowPreloadPath ?? '';
    check(
      'preload 脚本存在',
      preloadPath !== '' && existsSync(preloadPath),
      `${preloadPath}`,
    );
    win.webContents.on('preload-error', (_event, path, error) => {
      console.log(`[preload 错误] ${path}：${error.message}`);
    });
    win.close();
    await sleep(400);
    check(
      '关闭窗口只是隐藏',
      win.isVisible() === false && win.isDestroyed() === false,
      `可见 = ${String(win.isVisible())}，已销毁 = ${String(win.isDestroyed())}`,
    );
    check('进程仍然活着（没有退出）', app.isReady() === true, '应用仍处于就绪状态');
    // 重新亮出来（模拟组长再点一次托盘）
    win.show();
    await sleep(200);
    check('可以再把窗口亮出来', win.isVisible() === true, `可见 = ${String(win.isVisible())}`);
  }

  // 3. 定时巡检
  const roundsBefore = desktop.rounds;
  const grew = await waitFor(() => desktop.rounds >= roundsBefore + 3, 10_000);
  check(
    '定时巡检自己跑起来',
    grew && desktop.rounds >= roundsBefore + 3,
    `巡检轮数 ${roundsBefore} → ${desktop.rounds}（间隔 ${interval.intervalMs}ms）`,
  );
  check('巡检把新快照推给界面', pushes > 0, `已推送 ${pushes} 次`);

  // 4. 角标随异常增加而增加
  seedPending(store, 'run-smoke-02', 'LAB202612090318', 'AU6800-02');
  const badgeGrew = await waitFor(() => platform.badge === 2, 10_000);
  check('新增异常后角标计数增加', badgeGrew, `角标 = ${platform.badge}（期望 2）`);
  check(
    '异常提醒只弹一次（0 → >0 一次，之后不重复弹）',
    platform.notifications.length === 1,
    `提醒次数 = ${platform.notifications.length}`,
  );

  // 5. 第二实例：直接退出，不产生第二个托盘
  rmSync(secondaryMarker, { force: true });
  const secondaryScript = join(projectRoot, 'dist', 'main', 'smoke.cjs');
  const secondary = spawn(process.execPath, [secondaryScript], {
    env: {
      ...process.env,
      LAB_SMOKE_ROLE: 'secondary',
      LAB_SMOKE_PROFILE_DIR: profileDir,
      LAB_SMOKE_DATA_DIR: `${dataDir}-secondary`,
      LAB_SMOKE_RESULT: secondaryMarker,
      LAB_SMOKE_SECONDARY_MARKER: secondaryMarker,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const secondaryExit = await new Promise<number>((done) => {
    secondary.on('exit', (code) => done(code ?? -1));
    setTimeout(() => {
      secondary.kill('SIGKILL');
      done(-2);
    }, 20_000);
  });
  check('第二个进程启动后直接退出', secondaryExit === 0, `第二实例退出码 = ${secondaryExit}`);

  let secondaryPrimary: boolean | null = null;
  try {
    const raw = JSON.parse(
      (await import('node:fs')).readFileSync(secondaryMarker, 'utf8'),
    ) as SmokeReport;
    secondaryPrimary = raw.ok;
  } catch {
    secondaryPrimary = null;
  }
  check('第二实例没有建窗口', secondaryPrimary === true, `第二实例自检 = ${String(secondaryPrimary)}`);
  check(
    '第一实例收到「第二实例启动」事件并聚焦已有窗口',
    secondInstanceSeen === 1,
    `第二实例事件次数 = ${secondInstanceSeen}`,
  );

  // 6. 界面上的数字跟着推送走
  if (win) {
    const hasBridge = await win.webContents
      .executeJavaScript('typeof window.labBridge === "object" && window.labBridge !== null')
      .catch(() => false);
    check('preload 桥已注入渲染进程', hasBridge === true, `window.labBridge 存在 = ${String(hasBridge)}`);

    /**
     * 读界面上「卡住」那一格的数字。
     *
     * 推送 → preload → 界面重取数是异步的，轮询几秒再判定 ——
     * 只查一次会把「还没刷新」误判成「没刷新」。
     */
    const readStuck = async (): Promise<string | null> =>
      win.webContents
        .executeJavaScript(`(() => {
          const cards = Array.from(document.querySelectorAll('.stat'));
          const card = cards.find((el) => el.querySelector('.stat__label')?.textContent?.trim() === '卡住');
          return card?.querySelector('.stat__value')?.textContent?.trim() ?? null;
        })()`)
        .catch(() => null);

    let stuckText: string | null = null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      stuckText = await readStuck();
      if (stuckText === String(platform.badge)) break;
      await sleep(200);
    }
    check(
      '界面「卡住」那一格与角标一致',
      stuckText === String(platform.badge),
      `界面显示「卡住 ${String(stuckText)}」，角标 = ${platform.badge}`,
    );
  }

  const ok = checks.every((item) => item.ok);

  // 7. 截一张真机画面（实测证据，不是设计稿）
  const screenshotPath = process.env.LAB_SMOKE_SCREENSHOT;
  if (screenshotPath && win) {
    try {
      const image = await win.webContents.capturePage();
      mkdirSync(resolve(screenshotPath, '..'), { recursive: true });
      writeFileSync(screenshotPath, image.toPNG());
      check('真机截图落盘', true, screenshotPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      check('真机截图落盘', false, message);
    }
  }

  writeReport({ role: 'primary', ok, checks, badge: platform.badge, rounds: desktop.rounds });
  console.log(`\n冒烟结果：${ok ? '全部通过' : '有不通过项'}（检查 ${checks.length} 项）`);
  app.exit(ok ? 0 : 1);
}

void app
  .whenReady()
  .then(() => runSmoke())
  .catch((error: unknown) => {
    // 冒烟脚本自己出错时也要留下报告，不能悄悄消失
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    console.error(`冒烟脚本异常：${message}`);
    writeReport({
      role,
      ok: false,
      checks: [...checks, { name: '冒烟脚本执行', ok: false, detail: message }],
      badge: 0,
      rounds: 0,
      error: message,
    });
    app.exit(1);
  });
