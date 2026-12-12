/**
 * 桌面常驻的装配核心（纯 TS，不 import electron）。
 *
 * 四条硬规矩都在这里落地：
 *
 * 1. **单实例**：第二份启动时**这一份立刻退出**，不建第二个窗口、不建第二个托盘 ——
 *    两个托盘图标 = 两份巡检 = 两份写回，写回还是幂等的，但主任会以为程序在发疯。
 * 2. **关窗不退出**：关掉主窗口只是隐藏，应用继续在托盘上跑着；
 * 真正退出只有托盘菜单里的「退出」这一条路。
 * 3. **定时巡检**：默认 60 秒一轮，刷新四个关键数字与托盘角标，并把新快照推给界面。
 * 4. **不连续打扰**：待人工处理条数从 0 变成 >0 才弹一次提醒（见 `tray.ts`）。
 *
 * 这一层不碰 Electron API —— 平台能力从 `platform.ts` 的接口注入，
 * 所以同一套装配代码既能跑在真 Electron 上，也能在单测里跑。
 */
import type { DeskStats } from '../core/desk-stats.ts';
import { Inspector } from './inspect.ts';
import { IPC } from './protocol.ts';
import type { SnapshotPush } from './protocol.ts';
import { TRAY_MENU_IDS, TrayController } from './tray.ts';
import type { DesktopPlatform, MainWindowOptions, WindowHandle } from './platform.ts';

/** 一轮巡检的产出 */
export interface InspectionResult {
  /** 四个关键数字 */
  stats: DeskStats;
  /** 要推给渲染进程的快照 */
  snapshot: SnapshotPush;
}

/** 装配参数 */
export interface DesktopAppOptions {
  /** 平台能力（真 Electron 或测试替身） */
  platform: DesktopPlatform;
  /** 主窗口创建参数 */
  window: MainWindowOptions;
  /** 一轮巡检做什么 */
  inspect: () => InspectionResult;
  /** 巡检间隔（毫秒） */
  inspectIntervalMs: number;
}

/**
 * 桌面常驻应用。
 *
 * `bootstrap()` 返回**这份进程是不是主实例**：
 * `false` = 已经有实例在跑，本进程已经退出（调用方不要再建任何东西）。
 */
export class DesktopApp {
  private readonly options: DesktopAppOptions;
  private readonly platform: DesktopPlatform;

  private window: WindowHandle | null = null;
  private tray: TrayController | null = null;
  private inspector: Inspector | null = null;

  /** 是否正在退出：退出过程中允许窗口真的关掉 */
  private quitting = false;

  /** 已完成的巡检轮数（自检输出用） */
  private inspectionRounds = 0;

  constructor(options: DesktopAppOptions) {
    this.options = options;
    this.platform = options.platform;
  }

  /**
   * 启动：拿单实例锁 → 建窗口 → 建托盘 → 起巡检。
   *
   * 拿不到单实例锁就**到此为止**：不建窗口、不建托盘、不起巡检，直接退出。
   */
  bootstrap(): boolean {
    if (!this.platform.requestSingleInstanceLock()) {
      this.platform.log('info', '检测到已有实例在运行，本进程直接退出（不建第二个窗口与托盘）');
      this.platform.quit();
      return false;
    }

    this.platform.onSecondInstance(() => {
      this.platform.log('info', '第二个实例启动，聚焦已有窗口');
      this.showMainWindow();
    });

    this.window = this.platform.createMainWindow({
      ...this.options.window,
      onClose: () => this.onWindowClose(),
    });

    const trayHandle = this.platform.createTray({
      tooltip: '检验标本流转与回传',
      menu: [],
      onSelect: (id) => this.onTraySelect(id),
    });
    this.tray = new TrayController(trayHandle);

    this.inspector = new Inspector({
      platform: this.platform,
      intervalMs: this.options.inspectIntervalMs,
      run: () => this.runInspection(),
      onError: (error) =>
        this.platform.log('error', `巡检出错：${error instanceof Error ? error.message : String(error)}`),
    });
    this.inspector.start();

    // 启动即跑一轮：托盘一出现就该有真实的角标数字，而不是等一个周期
    this.runInspection();
    return true;
  }

  /**
   * 主窗口被关闭。
   *
   * 返回 `false` = **不要真的关掉**：窗口只是隐藏，应用继续在托盘上跑。
   * 只有托盘菜单里的「退出」才会让返回值为真。
   */
  onWindowClose(): boolean {
    if (this.quitting) return true;
    this.window?.hide();
    this.platform.log('info', '主窗口已关闭，程序继续在托盘常驻');
    return false;
  }

  /** 显示并聚焦主窗口 */
  showMainWindow(): void {
    if (!this.window || this.window.isDestroyed()) return;
    this.window.show();
    this.window.focus();
  }

  /** 托盘菜单点击 */
  onTraySelect(id: string): void {
    switch (id) {
      case TRAY_MENU_IDS.OPEN:
        this.showMainWindow();
        break;
      case TRAY_MENU_IDS.EXPORT:
        // 导出走界面里的《标本流转异常清单》抽屉（那里能按仪器与失败类别筛），
        // 所以先把窗口亮出来，再让渲染进程打开那个抽屉。
        this.showMainWindow();
        this.window?.send(IPC.OPEN_ANOMALY, {});
        break;
      case TRAY_MENU_IDS.QUIT:
        this.quit();
        break;
      default:
        this.platform.log('warn', `未知的托盘菜单项：${id}`);
    }
  }

  /** 真退出（托盘菜单「退出」） */
  quit(): void {
    this.quitting = true;
    this.inspector?.stop();
    this.platform.log('info', '收到退出指令，停止巡检并退出');
    this.platform.quit();
  }

  /**
   * 跑一轮巡检：算四个数字 → 刷托盘 → 把新快照推给界面。
   *
   * 巡检失败**不静默**：错误走平台日志，界面保留上一份快照（不推空快照）。
   */
  runInspection(): InspectionResult {
    const result = this.options.inspect();
    this.inspectionRounds += 1;

    this.tray?.apply(result.stats);
    this.window?.send(IPC.REFRESH, result.snapshot);
    return result;
  }

  /** 已完成的巡检轮数 */
  get rounds(): number {
    return this.inspectionRounds;
  }

  /** 当前托盘角标数字 */
  get badge(): number {
    return this.tray?.currentBadge ?? 0;
  }
}
