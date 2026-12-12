/**
 * 托盘（纯 TS，不 import electron）。
 *
 * 这一层只回答三个问题：
 *
 * 1. **托盘上显示什么** —— 角标数字（待人工处理条数）、悬浮提示、菜单三项；
 * 2. **什么时候打扰人** —— 待人工处理条数从 0 变成 >0 时**弹一次**提醒，
 *    之后条数继续涨**不重复弹**（上午回传高峰可能一次冒出十几条，
 *    每条弹一次能把检验科的工作站弹到崩溃）；
 * 3. **菜单点下去做什么** —— 打开主窗口 / 导出异常清单 / 退出。
 *
 * 真正的 Electron `Tray` / `Menu` 在 `src/main/electron-platform.ts` 里；
 * 这里只算「该显示什么」，所以单测不需要窗口服务器。
 */
import type { DeskStats } from '../core/desk-stats.ts';
import type { TrayHandle, TrayMenuEntry } from './platform.ts';

/** 托盘菜单项标识 */
export const TRAY_MENU_IDS = {
  OPEN: 'open',
  EXPORT: 'export',
  QUIT: 'quit',
} as const;

export type TrayMenuId = (typeof TRAY_MENU_IDS)[keyof typeof TRAY_MENU_IDS];

/** 托盘默认提示语（跟院内说法一致，不用工程黑话） */
export const TRAY_TOOLTIP_PREFIX = '检验标本流转与回传';

/**
 * 托盘菜单：固定三项，顺序固定。
 *
 * 「退出」放最后 —— 误点一次就把常驻程序关了，是最不该发生的事。
 */
export function buildTrayMenu(): TrayMenuEntry[] {
  return [
    { id: TRAY_MENU_IDS.OPEN, label: '打开主窗口', enabled: true },
    { id: TRAY_MENU_IDS.EXPORT, label: '导出异常清单', enabled: true },
    { id: TRAY_MENU_IDS.QUIT, label: '退出', enabled: true },
  ];
}

/** 悬浮提示：待回传与待人工处理两个数，技术组长一眼能判断要不要开窗 */
export function trayTooltip(stats: DeskStats): string {
  return `${TRAY_TOOLTIP_PREFIX} · 待回传 ${stats.pending} · 待人工处理 ${stats.stuck}`;
}

/** 提醒文案（系统通知正文） */
export function trayAlertBody(stats: DeskStats): string {
  return `有 ${stats.stuck} 条标本待人工处理，打开「异常清单」看是哪台机器、哪种错。`;
}

/** 一轮托盘刷新的结果（给调用方与测试看） */
export interface TrayUpdate {
  /** 角标数字（待人工处理条数） */
  badge: number;
  /** 悬浮提示 */
  tooltip: string;
  /** 这一轮是否弹了提醒 */
  notified: boolean;
}

/**
 * 托盘控制器：把四个关键数字翻译成托盘上的角标、提示与提醒。
 *
 * 「不连续打扰」的规矩落在 `apply` 里：
 * 待人工处理条数**从 0 变成 >0** 才提醒一次；条数继续涨不提醒；
 * 回到 0 之后再次涨起来，算新的一波，再提醒一次。
 */
export class TrayController {
  private readonly handle: TrayHandle;

  /** 上一轮的待人工处理条数 */
  private lastStuck = 0;

  constructor(handle: TrayHandle) {
    this.handle = handle;
  }

  /**
   * 应用一轮巡检结果。
   *
   * 返回这一轮做了什么（角标多少、弹没弹提醒），
   * 让「弹没弹」这件事可核对 —— 而不是只能盯着屏幕看。
   */
  apply(stats: DeskStats): TrayUpdate {
    const badge = stats.stuck;
    const tooltip = trayTooltip(stats);

    this.handle.setBadge(badge);
    this.handle.setTooltip(tooltip);
    this.handle.setMenu(buildTrayMenu());

    const newlyBroken = this.lastStuck === 0 && badge > 0;
    if (newlyBroken) {
      this.handle.notify({
        title: '有标本待人工处理',
        body: trayAlertBody(stats),
      });
    }
    this.lastStuck = badge;

    return { badge, tooltip, notified: newlyBroken };
  }

  /** 当前已知的待人工处理条数（供主进程组装自检输出） */
  get currentBadge(): number {
    return this.lastStuck;
  }
}
