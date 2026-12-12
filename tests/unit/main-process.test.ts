/**
 * 桌面常驻（主进程）单测。
 *
 * 这一层验的是**装配逻辑**：单实例、关窗不退出、托盘角标与提醒策略、
 * 巡检间隔与不重叠、推送快照。
 *
 * 平台能力用假实现注入 —— 真 Electron 的那条路由
 * `npm run app:smoke`（真机冒烟）覆盖，两边验的是同一套装配代码
 * （`src/main/app-core.ts`）。
 */
import { describe, expect, it } from 'vitest';
import { DesktopApp } from '../../src/main/app-core.ts';
import { Inspector, resolveInspectInterval } from '../../src/main/inspect.ts';
import { IPC } from '../../src/main/protocol.ts';
import { TRAY_MENU_IDS, TrayController, buildTrayMenu, trayTooltip } from '../../src/main/tray.ts';
import type {
  DesktopPlatform,
  MainWindowOptions,
  TimerHandle,
  TrayHandle,
  TrayMenuEntry,
  WindowHandle,
} from '../../src/main/platform.ts';
import type { DeskStats } from '../../src/core/desk-stats.ts';
import { computeDeskStats } from '../../src/core/desk-stats.ts';
import type { RunRecord } from '../../src/core/types.ts';

/** 记录调用的假平台 */
class FakePlatform implements DesktopPlatform {
  lockGranted = true;
  quitCalled = 0;
  logs: string[] = [];
  timers = new Map<number, { handler: () => void; intervalMs: number }>();
  private timerSeq = 0;

  secondInstanceHandlers: Array<() => void> = [];
  windowOptions: MainWindowOptions | null = null;
  windowsCreated = 0;
  windowShown = 0;
  windowFocused = 0;
  windowHidden = 0;
  trayOptions: { tooltip: string; menu: TrayMenuEntry[] } | null = null;
  traySelectHandler: ((id: string) => void) | null = null;

  requestSingleInstanceLock(): boolean {
    return this.lockGranted;
  }

  onSecondInstance(handler: () => void): void {
    this.secondInstanceHandlers.push(handler);
  }

  createMainWindow(options: MainWindowOptions): WindowHandle {
    this.windowsCreated += 1;
    this.windowOptions = options;
    return {
      show: () => {
        this.windowShown += 1;
      },
      focus: () => {
        this.windowFocused += 1;
      },
      hide: () => {
        this.windowHidden += 1;
      },
      isVisible: () => true,
      isDestroyed: () => false,
      send: () => undefined,
    };
  }

  createTray(options: {
    tooltip: string;
    menu: TrayMenuEntry[];
    onSelect: (id: string) => void;
  }): TrayHandle {
    this.trayOptions = { tooltip: options.tooltip, menu: options.menu };
    this.traySelectHandler = options.onSelect;
    return {
      setBadge: () => undefined,
      setTooltip: () => undefined,
      setMenu: () => undefined,
      notify: () => undefined,
      destroy: () => undefined,
    };
  }

  setInterval(handler: () => void, intervalMs: number): TimerHandle {
    const id = ++this.timerSeq;
    this.timers.set(id, { handler, intervalMs });
    return { id };
  }

  clearInterval(handle: TimerHandle): void {
    this.timers.delete(handle.id as number);
  }

  quit(): void {
    this.quitCalled += 1;
  }

  log(level: 'info' | 'warn' | 'error', message: string): void {
    this.logs.push(`${level}:${message}`);
  }

  /** 手动触发一次定时巡检 */
  fireTimer(): void {
    for (const timer of this.timers.values()) timer.handler();
  }
}

/** 记录托盘调用的假托盘 */
class FakeTray implements TrayHandle {
  badge = 0;
  tooltip = '';
  menus: TrayMenuEntry[][] = [];
  notifications: Array<{ title: string; body: string }> = [];
  destroyed = 0;

  setBadge(count: number): void {
    this.badge = count;
  }

  setTooltip(text: string): void {
    this.tooltip = text;
  }

  setMenu(entries: TrayMenuEntry[]): void {
    this.menus.push(entries);
  }

  notify(options: { title: string; body: string }): void {
    this.notifications.push(options);
  }

  destroy(): void {
    this.destroyed += 1;
  }
}

/** 四个关键数字的快捷构造 */
function stats(overrides: Partial<DeskStats> = {}): DeskStats {
  return {
    pending: 0,
    stuck: 0,
    longestWaitingMs: null,
    pendingConfirm: 0,
    ...overrides,
  };
}

/** 一条「待人工处理」的运行记录 */
function pendingRun(runId: string): RunRecord {
  const at = '2026-12-09T09:00:00.000Z';
  return {
    run_id: runId,
    specimen_no: 'LAB202612090301',
    order_no: 'ORD0301',
    analyzer_id: 'AU6800-02',
    test_code: 'K',
    test_name: '血钾',
    result_value: '6.8',
    unit: 'mmol/L',
    ref_range: '3.9-6.1',
    abnormal_flag: 'H',
    result_status: 'F',
    result_version: 'v1',
    state: '待人工处理',
    attempts: 3,
    steps: [],
    receipt: null,
    pending_writeback: null,
    critical_notice: null,
    source: { source_kind: 'filedrop', source_ref: 'a.csv', source_line_ref: 3 },
    event_count: 3,
    first_event_at: at,
    last_event_at: at,
    archived: false,
    duration_ms: null,
    last_error: null,
    pause: null,
    completed_steps: [],
    idempotency_key: 'LAB202612090301:v1',
    duplicate_count: 0,
    duplicate_sources: [],
    adjudication: null,
  };
}

describe('托盘（src/main/tray.ts）', () => {
  it('菜单固定三项且顺序不变，「退出」在最后', () => {
    const menu = buildTrayMenu();
    expect(menu.map((item) => item.id)).toEqual([
      TRAY_MENU_IDS.OPEN,
      TRAY_MENU_IDS.EXPORT,
      TRAY_MENU_IDS.QUIT,
    ]);
    expect(menu[menu.length - 1].label).toBe('退出');
  });

  it('角标数字 = 待人工处理条数', () => {
    const tray = new FakeTray();
    const controller = new TrayController(tray);
    const update = controller.apply(stats({ pending: 7, stuck: 3 }));
    expect(update.badge).toBe(3);
    expect(tray.badge).toBe(3);
  });

  it('悬浮提示带上待回传与待人工处理两个数', () => {
    expect(trayTooltip(stats({ pending: 7, stuck: 3 }))).toContain('待回传 7');
    expect(trayTooltip(stats({ pending: 7, stuck: 3 }))).toContain('待人工处理 3');
  });

  it('待人工处理从 0 变 >0 时弹一次提醒，之后不重复弹', () => {
    const tray = new FakeTray();
    const controller = new TrayController(tray);

    expect(controller.apply(stats({ stuck: 0 })).notified).toBe(false);
    expect(tray.notifications.length).toBe(0);

    expect(controller.apply(stats({ stuck: 1 })).notified).toBe(true);
    expect(tray.notifications.length).toBe(1);

    // 条数继续涨：不重复打扰
    expect(controller.apply(stats({ stuck: 5 })).notified).toBe(false);
    expect(controller.apply(stats({ stuck: 9 })).notified).toBe(false);
    expect(tray.notifications.length).toBe(1);
  });

  it('回到 0 之后再涨起来算新的一波，会再提醒一次', () => {
    const tray = new FakeTray();
    const controller = new TrayController(tray);

    controller.apply(stats({ stuck: 2 }));
    controller.apply(stats({ stuck: 0 }));
    expect(controller.apply(stats({ stuck: 1 })).notified).toBe(true);
    expect(tray.notifications.length).toBe(2);
  });

  it('提醒文案说清有几条待人工处理', () => {
    const tray = new FakeTray();
    const controller = new TrayController(tray);
    controller.apply(stats({ stuck: 4 }));
    expect(tray.notifications[0].body).toContain('4 条标本待人工处理');
  });
});

describe('巡检间隔（src/main/inspect.ts）', () => {
  it('没配就用默认 60 秒', () => {
    expect(resolveInspectInterval(undefined).intervalMs).toBe(60_000);
    expect(resolveInspectInterval('').intervalMs).toBe(60_000);
    expect(resolveInspectInterval(undefined).source).toBe('default');
  });

  it('配了合法值就用配置值', () => {
    const resolution = resolveInspectInterval('15000');
    expect(resolution.intervalMs).toBe(15000);
    expect(resolution.source).toBe('env');
    expect(resolution.warning).toBeNull();
  });

  it('配了非法值就回落默认值并说明原因，不猜一个数', () => {
    const resolution = resolveInspectInterval('abc');
    expect(resolution.intervalMs).toBe(60_000);
    expect(resolution.warning).toContain('不是正整数毫秒');
  });

  it('小于下限时抬到下限并说明', () => {
    const resolution = resolveInspectInterval('10');
    expect(resolution.intervalMs).toBe(1_000);
    expect(resolution.warning).toContain('小于下限');
  });
});

describe('巡检器（src/main/inspect.ts）', () => {
  it('定时器按配置的间隔注册', () => {
    const platform = new FakePlatform();
    const inspector = new Inspector({ platform, intervalMs: 1234, run: () => undefined });
    inspector.start();
    expect([...platform.timers.values()][0].intervalMs).toBe(1234);
    expect(inspector.isRunning).toBe(true);
  });

  it('跑一轮就记一轮', () => {
    const platform = new FakePlatform();
    let calls = 0;
    const inspector = new Inspector({ platform, intervalMs: 1000, run: () => { calls += 1; } });
    expect(inspector.trigger()).toBe(true);
    expect(calls).toBe(1);
    expect(inspector.rounds).toBe(1);
  });

  it('上一轮没跑完就跳过这一轮，不叠加', () => {
    const platform = new FakePlatform();
    let inside = false;
    const inspector = new Inspector({
      platform,
      intervalMs: 1000,
      run: () => {
        inside = true;
        expect(inspector.trigger()).toBe(false);
        inside = false;
      },
    });
    expect(inside).toBe(false);
    inspector.trigger();
    expect(inspector.skipped).toBe(1);
  });

  it('巡检出错不影响下一轮，也不静默吞掉', () => {
    const platform = new FakePlatform();
    const errors: unknown[] = [];
    let shouldThrow = true;
    const inspector = new Inspector({
      platform,
      intervalMs: 1000,
      run: () => {
        if (shouldThrow) throw new Error('读索引失败');
      },
      onError: (error) => errors.push(error),
    });
    expect(inspector.trigger()).toBe(false);
    expect(errors.length).toBe(1);
    shouldThrow = false;
    expect(inspector.trigger()).toBe(true);
  });

  it('停掉之后不再跑', () => {
    const platform = new FakePlatform();
    const inspector = new Inspector({ platform, intervalMs: 1000, run: () => undefined });
    inspector.start();
    inspector.stop();
    expect(inspector.isRunning).toBe(false);
    expect(platform.timers.size).toBe(0);
  });
});

describe('桌面装配（src/main/app-core.ts）', () => {
  /** 建一个装配好的应用（平台可注入） */
  function buildApp(
    platform: FakePlatform,
    inspectResult: () => { stats: DeskStats; snapshot: { at: string; runs: unknown[]; attributions: Record<string, unknown> } },
  ) {
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const app = new DesktopApp({
      platform: {
        requestSingleInstanceLock: () => platform.requestSingleInstanceLock(),
        onSecondInstance: (handler) => platform.onSecondInstance(handler),
        createTray: (options) => platform.createTray(options),
        setInterval: (handler, ms) => platform.setInterval(handler, ms),
        clearInterval: (handle) => platform.clearInterval(handle),
        quit: () => platform.quit(),
        log: (level, message) => platform.log(level, message),
        createMainWindow: (options) => {
          const handle = platform.createMainWindow(options);
          return {
            show: () => handle.show(),
            focus: () => handle.focus(),
            hide: () => handle.hide(),
            isVisible: () => handle.isVisible(),
            isDestroyed: () => handle.isDestroyed(),
            send: (channel, payload) => {
              sent.push({ channel, payload });
            },
          };
        },
      },
      inspectIntervalMs: 1000,
      window: {
        preloadPath: '/tmp/preload.cjs',
        title: '检验标本流转与回传',
        width: 1440,
        height: 900,
      },
      inspect: inspectResult,
    });
    return { app, sent };
  }

  it('第二个实例拿不到锁就直接退出，不建窗口也不建托盘', () => {
    const platform = new FakePlatform();
    platform.lockGranted = false;
    const { app } = buildApp(platform, () => ({ stats: stats(), snapshot: { at: '', runs: [], attributions: {} } }));

    expect(app.bootstrap()).toBe(false);
    expect(platform.quitCalled).toBe(1);
    expect(platform.windowsCreated).toBe(0);
    expect(platform.trayOptions).toBeNull();
  });

  it('主实例建窗口、建托盘、起巡检', () => {
    const platform = new FakePlatform();
    const { app } = buildApp(platform, () => ({ stats: stats(), snapshot: { at: '', runs: [], attributions: {} } }));

    expect(app.bootstrap()).toBe(true);
    expect(platform.windowsCreated).toBe(1);
    expect(platform.trayOptions).not.toBeNull();
    expect(platform.timers.size).toBe(1);
  });

  it('关窗不退出：窗口被隐藏，应用继续在托盘上跑', () => {
    const platform = new FakePlatform();
    const { app } = buildApp(platform, () => ({ stats: stats(), snapshot: { at: '', runs: [], attributions: {} } }));
    app.bootstrap();

    expect(app.onWindowClose()).toBe(false);
    expect(platform.quitCalled).toBe(0);
    expect(platform.timers.size).toBe(1);
  });

  it('托盘「退出」才是真退出', () => {
    const platform = new FakePlatform();
    const { app } = buildApp(platform, () => ({ stats: stats(), snapshot: { at: '', runs: [], attributions: {} } }));
    app.bootstrap();

    platform.traySelectHandler?.(TRAY_MENU_IDS.QUIT);
    expect(platform.quitCalled).toBe(1);
    // 退出前先停巡检
    expect(platform.timers.size).toBe(0);
  });

  it('托盘「打开主窗口」把窗口亮出来并聚焦', () => {
    const platform = new FakePlatform();
    const { app } = buildApp(platform, () => ({ stats: stats(), snapshot: { at: '', runs: [], attributions: {} } }));
    app.bootstrap();

    platform.traySelectHandler?.(TRAY_MENU_IDS.OPEN);
    expect(platform.windowShown).toBe(1);
    expect(platform.windowFocused).toBe(1);
    expect(platform.quitCalled).toBe(0);
  });

  it('托盘「导出异常清单」让界面打开异常清单抽屉', () => {
    const platform = new FakePlatform();
    const { app, sent } = buildApp(platform, () => ({ stats: stats(), snapshot: { at: '', runs: [], attributions: {} } }));
    app.bootstrap();

    platform.traySelectHandler?.(TRAY_MENU_IDS.EXPORT);
    expect(sent.some((item) => item.channel === IPC.OPEN_ANOMALY)).toBe(true);
  });

  it('第二实例启动时聚焦已有窗口，不新建窗口', () => {
    const platform = new FakePlatform();
    const { app } = buildApp(platform, () => ({ stats: stats(), snapshot: { at: '', runs: [], attributions: {} } }));
    app.bootstrap();

    platform.secondInstanceHandlers.forEach((handler) => handler());
    expect(platform.windowsCreated).toBe(1);
  });

  it('启动即巡检一轮，托盘角标立刻有数字', () => {
    const platform = new FakePlatform();
    const runs = [pendingRun('run-1')];
    const { app } = buildApp(platform, () => ({
      stats: computeDeskStats(runs, Date.now()),
      snapshot: { at: '2026-12-09T09:00:00.000Z', runs: runs as unknown[], attributions: {} },
    }));

    app.bootstrap();
    expect(app.rounds).toBe(1);
    expect(app.badge).toBe(1);
  });

  it('巡检把新快照推给界面', () => {
    const platform = new FakePlatform();
    const { app, sent } = buildApp(platform, () => ({
      stats: stats({ stuck: 2 }),
      snapshot: { at: '2026-12-09T09:00:00.000Z', runs: [], attributions: {} },
    }));

    app.bootstrap();
    const refresh = sent.filter((item) => item.channel === IPC.REFRESH);
    expect(refresh.length).toBe(1);
  });

  it('定时巡检按间隔自己跑，轮数往上走', () => {
    const platform = new FakePlatform();
    const { app } = buildApp(platform, () => ({ stats: stats(), snapshot: { at: '', runs: [], attributions: {} } }));
    app.bootstrap();

    platform.fireTimer();
    platform.fireTimer();
    expect(app.rounds).toBe(3);
  });
});

describe('四个关键数字口径对拍', () => {
  it('主进程算的与界面算的逐字段相等', async () => {
    const { computeSpecimenStats, toSpecimenRows } = await import('../../src/ui/specimen-list.ts');
    const now = '2026-12-09T09:30:00.000Z';
    const nowMs = Date.parse(now);

    const runs = [pendingRun('run-1')];
    const fromRuns = computeDeskStats(runs, nowMs);
    const fromRows = computeSpecimenStats(toSpecimenRows(runs, now));

    expect(fromRuns.pending).toBe(fromRows.pending);
    expect(fromRuns.stuck).toBe(fromRows.stuck);
    expect(fromRuns.longestWaitingMs).toBe(fromRows.longestWaitingMs);
    expect(fromRuns.pendingConfirm).toBe(fromRows.pendingConfirm);
  });
});
