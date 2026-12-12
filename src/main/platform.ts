/**
 * 桌面平台契约（纯 TS，不 import electron）。
 *
 * 主进程要做的事只有四件：**常驻托盘**、**单实例**、**关窗不退出**、**定时巡检**。
 * 这四件都依赖 Electron 的 API，直接写进 `src/main/index.ts` 就没法单测
 * （CI 里没有窗口服务器，托盘也建不起来）。
 *
 * 所以这里把 Electron 抽成一个接口：真实现放在 `src/main/electron-platform.ts`，
 * 测试里换成记录调用的假实现 —— **同一套装配代码**，两条路都跑。
 */

/** 托盘菜单项 */
export interface TrayMenuEntry {
  /** 菜单项标识（open / export / quit） */
  id: string;
  /** 菜单显示文案 */
  label: string;
  /** 是否可选 */
  enabled: boolean;
}

/** 托盘句柄：角标 / 提示 / 菜单 / 通知都从这里出去 */
export interface TrayHandle {
  /** 角标数字（待人工处理条数）；0 = 不显示 */
  setBadge(count: number): void;
  /** 托盘悬浮提示 */
  setTooltip(text: string): void;
  /** 重建菜单 */
  setMenu(entries: TrayMenuEntry[]): void;
  /** 系统通知（macOS 通知中心 / Windows 气泡） */
  notify(options: { title: string; body: string }): void;
  /** 销毁托盘图标 */
  destroy(): void;
}

/** 主窗口句柄 */
export interface WindowHandle {
  show(): void;
  focus(): void;
  hide(): void;
  isVisible(): boolean;
  isDestroyed(): boolean;
  /** 向渲染进程推一个频道 */
  send(channel: string, payload: unknown): void;
}

/** 定时器句柄 */
export interface TimerHandle {
  readonly id: unknown;
}

/** 主窗口创建参数 */
export interface MainWindowOptions {
  /** preload 脚本绝对路径 */
  preloadPath: string;
  /** 开发态渲染进程地址（http://127.0.0.1:5173） */
  devServerUrl?: string | null;
  /** 生产态渲染进程入口文件绝对路径 */
  rendererFile?: string | null;
  title: string;
  width: number;
  height: number;
  /**
   * 主窗口被关闭时回调。
   *
   * 返回 `false` = **别真的关**：窗口隐藏，应用继续在托盘上跑。
   * 这条是「关窗口不退出」这条产品硬约束的唯一落点。
   */
  onClose?: () => boolean;
}

/** 桌面平台：Electron 能力的一个最小切面 */
export interface DesktopPlatform {
  /**
   * 请求单实例锁。
   *
   * 返回 false = 本机上已经有另一个实例在跑 —— 这时**这一份进程要立刻退出**，
   * 不建窗口、不建托盘（不然就是两个托盘图标、两份巡检、两份写回）。
   */
  requestSingleInstanceLock(): boolean;

  /** 第二个实例启动时触发（用来聚焦已有窗口） */
  onSecondInstance(handler: () => void): void;

  /** 建主窗口 */
  createMainWindow(options: MainWindowOptions): WindowHandle;

  /** 建托盘 */
  createTray(options: {
    tooltip: string;
    menu: TrayMenuEntry[];
    onSelect: (id: string) => void;
  }): TrayHandle;

  /** 定时器 */
  setInterval(handler: () => void, intervalMs: number): TimerHandle;
  clearInterval(handle: TimerHandle): void;

  /** 退出应用（真退出，不是关窗） */
  quit(): void;

  /** 日志出口 */
  log(level: 'info' | 'warn' | 'error', message: string): void;
}
