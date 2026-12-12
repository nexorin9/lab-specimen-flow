/**
 * Electron 平台实现 —— `platform.ts` 那套接口的真身。
 *
 * **这是整个项目里唯一 import electron 的地方**（连 preload 也不算业务模块）。
 * 好处很直接：运行引擎 / 队列 / 时间轴 / 判定这些纯 TS 模块不碰 Electron，
 * 单测不需要窗口服务器，打包时也不会因为某个模块 import 了 electron 而炸。
 *
 * 三处产品硬约束在这里落地：
 * - **单实例**：`app.requestSingleInstanceLock()`；第二份启动时这一份立刻退出；
 * - **关窗不退出**：`window-all-closed` 不退出 + 窗口 `close` 事件被拦下改成隐藏；
 * - **托盘常驻**：托盘图标是应用的退出入口（菜单里的「退出」）。
 */
import { BrowserWindow, Menu, Notification as ElectronNotification, Tray, app, nativeImage } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import type {
  DesktopPlatform,
  MainWindowOptions,
  TimerHandle,
  TrayHandle,
  TrayMenuEntry,
  WindowHandle,
} from './platform.ts';

/** 把内部窗口句柄包成平台接口要的样子 */
class ElectronWindowHandle implements WindowHandle {
  constructor(private readonly win: BrowserWindow) {}

  show(): void {
    if (this.win.isDestroyed()) return;
    this.win.show();
  }

  focus(): void {
    if (this.win.isDestroyed()) return;
    this.win.focus();
  }

  hide(): void {
    if (this.win.isDestroyed()) return;
    this.win.hide();
  }

  isVisible(): boolean {
    return !this.win.isDestroyed() && this.win.isVisible();
  }

  isDestroyed(): boolean {
    return this.win.isDestroyed();
  }

  send(channel: string, payload: unknown): void {
    if (this.win.isDestroyed()) return;
    this.win.webContents.send(channel, payload);
  }
}

/** 把 Electron 的 Tray / Menu 包成平台接口要的样子 */
class ElectronTrayHandle implements TrayHandle {
  private entries: TrayMenuEntry[] = [];

  constructor(private readonly tray: Tray) {}

  /**
   * 角标。
   *
   * macOS 走 `app.setBadgeCount`（Dock 角标），Windows / Linux 没有这个 API，
   * 退到托盘标题上 —— 两种平台都能看见「有几条待人工处理」。
   */
  setBadge(count: number): void {
    const safe = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    if (typeof app.setBadgeCount === 'function') {
      app.setBadgeCount(safe);
    }
    // 托盘标题只在有角标时显示，避免空标题占位
    this.tray.setTitle(safe > 0 ? String(safe) : '');
  }

  setTooltip(text: string): void {
    this.tray.setToolTip(text);
  }

  setMenu(entries: TrayMenuEntry[]): void {
    this.entries = entries;
    const template: MenuItemConstructorOptions[] = entries.map((entry) => ({
      label: entry.label,
      enabled: entry.enabled,
      click: () => {
        this.onSelect?.(entry.id);
      },
    }));
    this.tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  notify(options: { title: string; body: string }): void {
    if (typeof ElectronNotification === 'undefined') return;
    // 系统通知在部分环境（无通知中心的 Linux）不可用，失败不抛 ——
    // 提醒只是锦上添花，角标才是必须到的。
    try {
      const notification = new ElectronNotification({
        title: options.title,
        body: options.body,
      });
      notification.show();
    } catch {
      /* 系统通知不可用时静默降级：角标仍然报数 */
    }
  }

  destroy(): void {
    this.tray.destroy();
  }

  /** 菜单点击回调（由 createTray 注入） */
  onSelect: ((id: string) => void) | null = null;
}

/**
 * Electron 平台。
 *
 * 注意 `Notification` 是全局对象（不是 electron 模块的具名导出），
 * 这里用 `typeof Notification` 判存在再 new。
 */
export class ElectronPlatform implements DesktopPlatform {
  requestSingleInstanceLock(): boolean {
    return app.requestSingleInstanceLock();
  }

  onSecondInstance(handler: () => void): void {
    app.on('second-instance', () => handler());
  }

  createMainWindow(options: MainWindowOptions): WindowHandle {
    const win = new BrowserWindow({
      width: options.width,
      height: options.height,
      title: options.title,
      show: false,
      backgroundColor: '#0f1115',
      webPreferences: {
        preload: options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });

    win.once('ready-to-show', () => win.show());

    if (options.devServerUrl) {
      void win.loadURL(options.devServerUrl);
    } else if (options.rendererFile) {
      void win.loadFile(options.rendererFile);
    }

    // 关窗不退出：拦下 close，交给上层决定（返回 false = 只隐藏）
    win.on('close', (event) => {
      const allow = options.onClose?.() ?? false;
      if (!allow) event.preventDefault();
    });

    return new ElectronWindowHandle(win);
  }

  createTray(options: {
    tooltip: string;
    menu: TrayMenuEntry[];
    onSelect: (id: string) => void;
  }): TrayHandle {
    const icon = nativeImage.createFromPath(this.trayIconPath());
    const tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
    tray.setToolTip(options.tooltip);

    const handle = new ElectronTrayHandle(tray);
    handle.onSelect = options.onSelect;
    handle.setMenu(options.menu);
    return handle;
  }

  setInterval(handler: () => void, intervalMs: number): TimerHandle {
    const id = setInterval(handler, intervalMs);
    // 定时巡检不该拖着进程不让退出
    if (typeof id.unref === 'function') id.unref();
    return { id };
  }

  clearInterval(handle: TimerHandle): void {
    clearInterval(handle.id as NodeJS.Timeout);
  }

  quit(): void {
    app.quit();
  }

  log(level: 'info' | 'warn' | 'error', message: string): void {
    const line = `[${level}] ${message}`;
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  }

  /** 托盘图标路径（打包后放在 resources 下；开发态从项目目录取） */
  private trayIconPath(): string {
    const candidates = [
      process.env.LAB_TRAY_ICON,
      // 打包后：extraResources 复制出来的 resources/tray-icon.png
      `${process.resourcesPath ?? ''}/tray-icon.png`,
      // 打包后：resources/app.asar 内
      `${process.resourcesPath ?? ''}/app.asar/assets/tray-icon.png`,
      // 开发态：项目内 assets/
      `${process.cwd()}/assets/tray-icon.png`,
    ].filter((item): item is string => typeof item === 'string' && item.length > 0);

    for (const candidate of candidates) {
      try {
        if (nativeImage.createFromPath(candidate).isEmpty() === false) return candidate;
      } catch {
        /* 路径不存在就试下一个 */
      }
    }
    return candidates[candidates.length - 1] ?? '';
  }
}
