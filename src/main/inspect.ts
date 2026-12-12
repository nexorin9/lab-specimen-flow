/**
 * 后台巡检（纯 TS，不 import electron）。
 *
 * 桌面常驻小工具的「常驻」体现在这里：**程序挂在托盘上，每隔一段时间自己跑一轮**，
 * 把四个关键数字刷新一次、给托盘角标报一次数。
 *
 * 间隔默认 60 秒，可用环境变量 `LAB_INSPECT_INTERVAL_MS` 改；
 * 填了非法值就**回落默认值并说明**，不猜一个数出来。
 */
import type { DesktopPlatform, TimerHandle } from './platform.ts';

/** 默认巡检间隔（毫秒） */
export const DEFAULT_INSPECT_INTERVAL_MS = 60_000;

/** 巡检间隔下限（毫秒）：再密也没有意义，白白耗电 */
export const MIN_INSPECT_INTERVAL_MS = 1_000;

/** 巡检间隔的环境变量位 */
export const INSPECT_INTERVAL_ENV = 'LAB_INSPECT_INTERVAL_MS';

/** 巡检间隔的解析结果 */
export interface InspectIntervalResolution {
  /** 实际生效的间隔（毫秒） */
  intervalMs: number;
  /** 取值来源：环境变量 / 默认值 */
  source: 'env' | 'default';
  /** 回落原因（填了非法值时才有） */
  warning: string | null;
}

/**
 * 解析巡检间隔。
 *
 * 非法值 → 回落默认值 + 说明原因（**不静默改数**）。
 * 小于下限 → 抬到下限并说明。
 */
export function resolveInspectInterval(raw: string | undefined | null): InspectIntervalResolution {
  if (raw === undefined || raw === null || raw.trim() === '') {
    return {
      intervalMs: DEFAULT_INSPECT_INTERVAL_MS,
      source: 'default',
      warning: null,
    };
  }

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    return {
      intervalMs: DEFAULT_INSPECT_INTERVAL_MS,
      source: 'default',
      warning: `${INSPECT_INTERVAL_ENV}=${raw} 不是正整数毫秒，已回落默认 ${DEFAULT_INSPECT_INTERVAL_MS}ms`,
    };
  }
  if (parsed < MIN_INSPECT_INTERVAL_MS) {
    return {
      intervalMs: MIN_INSPECT_INTERVAL_MS,
      source: 'env',
      warning: `${INSPECT_INTERVAL_ENV}=${parsed} 小于下限，已抬到 ${MIN_INSPECT_INTERVAL_MS}ms`,
    };
  }
  return { intervalMs: parsed, source: 'env', warning: null };
}

/**
 * 巡检器：定时跑一轮回调。
 *
 * **不重叠**：上一轮没跑完，下一轮直接跳过 —— 巡检读的是事件流索引，
 * 慢的时候宁可少跑一轮，也不要几轮叠在一起把内存顶起来。
 */
export class Inspector {
  private readonly platform: DesktopPlatform;
  private readonly run: () => void;
  private readonly onError: (error: unknown) => void;

  /** 生效的巡检间隔 */
  readonly intervalMs: number;

  private timer: TimerHandle | null = null;
  private running = false;

  /** 已完成的巡检轮数 */
  private roundCount = 0;

  /** 因上一轮未结束而跳过的轮数 */
  private skippedCount = 0;

  constructor(options: {
    platform: DesktopPlatform;
    intervalMs: number;
    run: () => void;
    onError?: (error: unknown) => void;
  }) {
    this.platform = options.platform;
    this.intervalMs = options.intervalMs;
    this.run = options.run;
    this.onError = options.onError ?? (() => undefined);
  }

  /** 开始定时巡检 */
  start(): void {
    if (this.timer) return;
    this.timer = this.platform.setInterval(() => this.trigger(), this.intervalMs);
  }

  /** 停止定时巡检 */
  stop(): void {
    if (!this.timer) return;
    this.platform.clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 跑一轮巡检（定时器触发，或主进程手动触发）。
   *
   * 上一轮还在跑就**跳过这一轮**，并记一次跳过 —— 不排队、不叠加。
   */
  trigger(): boolean {
    if (this.running) {
      this.skippedCount += 1;
      return false;
    }
    this.running = true;
    try {
      this.run();
      this.roundCount += 1;
      return true;
    } catch (error) {
      this.onError(error);
      return false;
    } finally {
      this.running = false;
    }
  }

  /** 已完成的巡检轮数 */
  get rounds(): number {
    return this.roundCount;
  }

  /** 被跳过的巡检轮数 */
  get skipped(): number {
    return this.skippedCount;
  }

  /** 巡检是否在跑 */
  get isRunning(): boolean {
    return this.timer !== null;
  }
}
