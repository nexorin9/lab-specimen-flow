/**
 * 队列流控 · 限并发（concurrency key = 仪器号）。
 *
 * 院内场景：**同一台仪器同一时刻只允许 N 条回传在途**。
 *
 * 为什么按仪器限并发：检验科的高峰是「回传集中 + 仪器集中」——
 * 08:00–11:00 采血集中进仪器，BC-6800 一次出几百条结果，回传时如果一股脑压到 LIS，
 * 前置机与 LIS 网关会先被打满，整台机器的结果全部卡住，
 * 组长只能盯着屏幕看哪台机器慢、慢在哪。
 * 按仪器限并发 = 把回传压力摊平到各台机器，
 * 哪台机器慢就只压那台，不影响别的仪器。
 *
 * 源产品侧的对应能力是「按 key 计数 + 到上限就排队」
 * （源 `pkg/execution/concurrency/concurrency.go` 的 `ErrAtConcurrencyLimit`，
 * 按 key 维护并发计数；上限为 0 时清除上限 ——
 * 见摘录 `github_ref/inngest/pkg/connect/gateway.go:1271-1286`
 * `SetWorkerTotalCapacity(envID, instanceID, maxConcurrency)` 与
 * `github_ref/inngest/pkg/cqrs/connect_history.go:35` 的 `MaxWorkerConcurrency int64`）。
 * 医院侧把它落成：**并发键 = 仪器号**，上限默认每台 2 条在途，
 * 到上限的标本进等待队列（**不丢**），释放后按先进先出补位。
 *
 * 三条硬纪律：
 *
 * 1. **不丢标本**：到上限只是排队等待，不是失败；等待队列里每条都带着入队时刻，
 *    等待时长进界面「等待时长」列。
 * 2. **释放即补位**：一条回传结束（成功，**或**转「待人工处理」）就释放占用，
 *    等待队列按先进先出补位 —— 不让后面的标本饿死。
 * 3. **占用可见**：任何时刻都能按仪器查到「在途数 / 上限 / 等待条数」，
 *    界面的「卡住」数字直接由它算出，不用另外维护一份计数。
 */

/** 并发层错误码 */
export const CONCURRENCY_ERROR_CODES = {
  /** 该仪器在途数已达上限，标本需排队等待 */
  CONCURRENCY_LIMIT_REACHED: 'CONCURRENCY_LIMIT_REACHED',
  /** 并发键为空（仪器号缺失） */
  INVALID_KEY: 'INVALID_KEY',
  /** 并发上限配置非法（负数 / 非整数） */
  INVALID_LIMIT: 'INVALID_LIMIT',
  /** 这条运行已经在途，不重复占位 */
  ALREADY_IN_FLIGHT: 'ALREADY_IN_FLIGHT',
  /** 这条运行已经在等待队列里，不重复入队 */
  ALREADY_WAITING: 'ALREADY_WAITING',
  /** 释放时找不到这条在途运行 */
  RUN_NOT_IN_FLIGHT: 'RUN_NOT_IN_FLIGHT',
} as const;

export type ConcurrencyErrorCode = (typeof CONCURRENCY_ERROR_CODES)[keyof typeof CONCURRENCY_ERROR_CODES];

/** 并发层异常：带错误码，异常清单可按码聚合 */
export class ConcurrencyError extends Error {
  readonly error_code: ConcurrencyErrorCode;

  constructor(error_code: ConcurrencyErrorCode, message: string) {
    super(message);
    this.name = 'ConcurrencyError';
    this.error_code = error_code;
  }
}

/** 占位凭证：拿到它就说明这条标本占住了这台仪器的一个在途名额 */
export interface AcquireTicket {
  /** 并发键 = 仪器号 */
  key: string;
  /** 运行 ID */
  run_id: string;
  /** 占位时刻 */
  at: string;
}

/** 等待队列条目 */
export interface WaitTicket extends AcquireTicket {
  /** 入队序号：先进先出的依据 */
  seq: number;
  /** 入队时刻（等待时长从这里算起） */
  queued_at: string;
}

/** 在途明细 */
export interface InFlightEntry {
  run_id: string;
  /** 占位时刻 */
  at: string;
}

/** 等待明细 */
export interface WaitingEntry {
  run_id: string;
  /** 入队时刻 */
  queued_at: string;
  /** 已等待时长（毫秒）；缺时刻为 null（未知，不按 0 计） */
  waited_ms: number | null;
}

/** 一台仪器的占用情况（界面「卡住」数字与异常清单的来源） */
export interface KeyOccupancy {
  /** 并发键 = 仪器号 */
  key: string;
  /** 在途上限；null 表示不限（上限配 0 = 清除限制） */
  limit: number | null;
  /** 当前在途条数 */
  in_flight: number;
  /** 当前等待条数 */
  waiting: number;
  /** 是否已达上限 */
  at_limit: boolean;
  /** 在途明细（按占位先后） */
  in_flight_entries: InFlightEntry[];
  /** 等待明细（按入队先后，先进先出） */
  waiting_entries: WaitingEntry[];
}

/** 取占用名额的结果 */
export interface AcquireResult {
  /** 是否取到名额 */
  acquired: boolean;
  /** 占位凭证（未取到时为 null） */
  ticket: AcquireTicket | null;
  /** 未取到时的错误码 */
  error_code: ConcurrencyErrorCode | null;
  /** 中文说明，直接进异常清单 */
  message: string;
  /** 取名额那一刻的占用快照 */
  occupancy: KeyOccupancy;
}

/** 释放名额的结果 */
export interface ReleaseResult {
  /** 是否确实释放了一个在途名额 */
  released: boolean;
  /** 未释放时的错误码 */
  error_code: ConcurrencyErrorCode | null;
  /** 被补位放行的等待条目（null 表示无人补位） */
  promoted: WaitTicket | null;
  /** 释放后的占用快照 */
  occupancy: KeyOccupancy;
}

/** 占用变化留痕事件（界面与审计链用） */
export interface QueueTraceEvent {
  type: 'queue.acquired' | 'queue.waiting' | 'queue.released' | 'queue.promoted' | 'queue.cancelled';
  /** 并发键 = 仪器号 */
  key: string;
  run_id: string;
  /** 事件时刻 */
  at: string;
  /** 事件后的在途数 */
  in_flight: number;
  /** 事件后的等待条数 */
  waiting: number;
  /** 事件后的上限；null 表示不限 */
  limit: number | null;
  /** 附加说明（如释放原因：成功 / 转待人工处理） */
  detail: string;
}

/** 占用变化留痕的落点（事件流 / 日志由调用方决定，本模块不绑存储） */
export interface QueueTraceSink {
  record(event: QueueTraceEvent): void;
}

/** 释放原因 */
export type ReleaseReason = 'success' | 'manual' | 'cancelled';

export interface ConcurrencyOptions {
  /** 默认每台仪器的在途上限（默认 2） */
  defaultLimit?: number;
  /** 按仪器覆盖上限；值 ≤ 0 表示不限（对齐源侧「上限 0 = 清除限制」的语义） */
  limits?: Record<string, number>;
  /** 可注入时钟（测试用固定时钟，保证等待时长可复现） */
  clock?: () => string;
  /** 占用变化留痕落点 */
  sink?: QueueTraceSink;
}

/** 默认每台仪器的在途上限 */
export const DEFAULT_CONCURRENCY_LIMIT = 2;

function assertLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new ConcurrencyError(
      CONCURRENCY_ERROR_CODES.INVALID_LIMIT,
      `并发上限必须是 ≥ 0 的整数（0 表示不限）：${limit}`,
    );
  }
}

function parseMs(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 按仪器限并发的占用管理器。
 *
 * 纯 TS 模块，不依赖 electron，也不依赖任何存储 —— 状态在内存里，
 * 占用变化通过 `sink` 留痕。崩溃重启后由恢复层重新登记在途标本（任务 7 的恢复入口）。
 */
export class ConcurrencyLimiter {
  private readonly defaultLimit: number;
  private readonly limits = new Map<string, number>();
  private readonly inFlight = new Map<string, InFlightEntry[]>();
  private readonly waiting = new Map<string, WaitTicket[]>();
  private readonly clock: () => string;
  private readonly sink: QueueTraceSink | undefined;
  private seq = 0;

  constructor(options: ConcurrencyOptions = {}) {
    const defaultLimit = options.defaultLimit ?? DEFAULT_CONCURRENCY_LIMIT;
    assertLimit(defaultLimit);
    this.defaultLimit = defaultLimit;
    for (const [key, limit] of Object.entries(options.limits ?? {})) {
      assertLimit(limit);
      this.limits.set(key, limit);
    }
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.sink = options.sink;
  }

  /** 某台仪器的在途上限；null 表示不限 */
  limitOf(key: string): number | null {
    const limit = this.limits.has(key) ? (this.limits.get(key) as number) : this.defaultLimit;
    return limit > 0 ? limit : null;
  }

  /** 设置某台仪器的在途上限（0 = 清除限制，不限） */
  setLimit(key: string, limit: number): void {
    if (!key) {
      throw new ConcurrencyError(CONCURRENCY_ERROR_CODES.INVALID_KEY, '并发键（仪器号）不能为空');
    }
    assertLimit(limit);
    this.limits.set(key, limit);
  }

  /** 某台仪器当前的占用情况 */
  occupancy(key: string): KeyOccupancy {
    const limit = this.limitOf(key);
    const inFlightEntries = [...(this.inFlight.get(key) ?? [])];
    const waitingTickets = [...(this.waiting.get(key) ?? [])];
    const now = parseMs(this.clock());
    return {
      key,
      limit,
      in_flight: inFlightEntries.length,
      waiting: waitingTickets.length,
      at_limit: limit !== null && inFlightEntries.length >= limit,
      in_flight_entries: inFlightEntries,
      waiting_entries: waitingTickets.map((ticket) => ({
        run_id: ticket.run_id,
        queued_at: ticket.queued_at,
        waited_ms: now === null ? null : Math.max(0, now - (parseMs(ticket.queued_at) ?? now)),
      })),
    };
  }

  /** 全部有占用的仪器（按仪器号排序，界面列表用） */
  occupancyAll(): KeyOccupancy[] {
    const keys = new Set<string>([...this.inFlight.keys(), ...this.waiting.keys()]);
    return [...keys].sort().map((key) => this.occupancy(key));
  }

  /** 等待条数合计（界面「卡住」数字） */
  stuckCount(): number {
    let total = 0;
    for (const tickets of this.waiting.values()) total += tickets.length;
    return total;
  }

  /**
   * 取一个在途名额。
   *
   * 到上限时**不抛异常**（到上限是正常流程状态，不是错误）：
   * 返回 `acquired = false` 且 `error_code = CONCURRENCY_LIMIT_REACHED`，
   * 由调用方决定是排队等待还是转人工处理。
   */
  acquire(key: string, runId: string): AcquireResult {
    if (!key) {
      throw new ConcurrencyError(CONCURRENCY_ERROR_CODES.INVALID_KEY, '并发键（仪器号）不能为空');
    }
    const current = this.inFlight.get(key) ?? [];
    if (current.some((entry) => entry.run_id === runId)) {
      return {
        acquired: false,
        ticket: null,
        error_code: CONCURRENCY_ERROR_CODES.ALREADY_IN_FLIGHT,
        message: `该标本已在仪器 ${key} 的在途名单里，不重复占位`,
        occupancy: this.occupancy(key),
      };
    }

    const limit = this.limitOf(key);
    if (limit !== null && current.length >= limit) {
      return {
        acquired: false,
        ticket: null,
        error_code: CONCURRENCY_ERROR_CODES.CONCURRENCY_LIMIT_REACHED,
        message: `仪器 ${key} 在途已达上限 ${limit}，本条转等待队列`,
        occupancy: this.occupancy(key),
      };
    }

    const ticket: AcquireTicket = { key, run_id: runId, at: this.clock() };
    current.push({ run_id: runId, at: ticket.at });
    this.inFlight.set(key, current);
    this.trace('queue.acquired', key, runId, '');
    return {
      acquired: true,
      ticket,
      error_code: null,
      message: `已占用仪器 ${key} 的在途名额`,
      occupancy: this.occupancy(key),
    };
  }

  /**
   * 取名额的严格变体：到上限直接抛错。
   *
   * 给「必须立刻拿到名额，否则这条就不能发」的调用方用 ——
   * 错误码与源侧 `ErrAtConcurrencyLimit` 同义，异常清单可按码聚合。
   */
  mustAcquire(key: string, runId: string): AcquireTicket {
    const result = this.acquire(key, runId);
    if (!result.acquired) {
      throw new ConcurrencyError(
        (result.error_code ?? CONCURRENCY_ERROR_CODES.CONCURRENCY_LIMIT_REACHED) as ConcurrencyErrorCode,
        result.message,
      );
    }
    return result.ticket as AcquireTicket;
  }

  /** 进等待队列（先进先出）；重复入队返回已有条目 */
  enqueue(key: string, runId: string): WaitTicket {
    if (!key) {
      throw new ConcurrencyError(CONCURRENCY_ERROR_CODES.INVALID_KEY, '并发键（仪器号）不能为空');
    }
    const queue = this.waiting.get(key) ?? [];
    const existing = queue.find((ticket) => ticket.run_id === runId);
    if (existing) return existing;
    this.seq += 1;
    const now = this.clock();
    const ticket: WaitTicket = {
      key,
      run_id: runId,
      at: now,
      seq: this.seq,
      queued_at: now,
    };
    queue.push(ticket);
    this.waiting.set(key, queue);
    this.trace('queue.waiting', key, runId, '');
    return ticket;
  }

  /** 等待队列中的条目（先进先出顺序） */
  waitingFor(key: string): WaitTicket[] {
    return [...(this.waiting.get(key) ?? [])];
  }

  /** 在途条目（占位先后顺序） */
  inFlightFor(key: string): InFlightEntry[] {
    return [...(this.inFlight.get(key) ?? [])];
  }

  /**
   * 取消一条等待（标本还没轮到就转「待人工处理」）。
   *
   * 已取消的条目不占名额、不补位；返回是否真的取消掉了。
   */
  cancel(key: string, runId: string): boolean {
    const queue = this.waiting.get(key) ?? [];
    const index = queue.findIndex((ticket) => ticket.run_id === runId);
    if (index < 0) return false;
    queue.splice(index, 1);
    this.waiting.set(key, queue);
    this.trace('queue.cancelled', key, runId, '');
    return true;
  }

  /**
   * 释放一个在途名额（一条回传结束：成功，**或**转「待人工处理」）。
   *
   * 释放后等待队列**按先进先出补位**：队首那条直接占住空出来的名额，
   * 调用方拿 `promoted` 去启动它 —— 补位只解决「谁先走」，不代跑业务。
   */
  release(key: string, runId: string, reason: ReleaseReason = 'success'): ReleaseResult {
    if (!key) {
      throw new ConcurrencyError(CONCURRENCY_ERROR_CODES.INVALID_KEY, '并发键（仪器号）不能为空');
    }
    const current = this.inFlight.get(key) ?? [];
    const index = current.findIndex((entry) => entry.run_id === runId);
    if (index < 0) {
      return {
        released: false,
        error_code: CONCURRENCY_ERROR_CODES.RUN_NOT_IN_FLIGHT,
        promoted: null,
        occupancy: this.occupancy(key),
      };
    }
    current.splice(index, 1);
    this.inFlight.set(key, current);
    this.trace('queue.released', key, runId, reason);

    const promoted = this.promoteNext(key);
    return {
      released: true,
      error_code: null,
      promoted,
      occupancy: this.occupancy(key),
    };
  }

  /** 等待队列队首补位（内部用）；没有可放行的就返回 null */
  private promoteNext(key: string): WaitTicket | null {
    const queue = this.waiting.get(key) ?? [];
    if (queue.length === 0) return null;
    const limit = this.limitOf(key);
    const current = this.inFlight.get(key) ?? [];
    if (limit !== null && current.length >= limit) return null;

    const [head] = queue.splice(0, 1);
    this.waiting.set(key, queue);
    current.push({ run_id: head.run_id, at: this.clock() });
    this.inFlight.set(key, current);
    this.trace('queue.promoted', key, head.run_id, `等待 ${head.run_id} 补位`);
    return head;
  }

  private trace(type: QueueTraceEvent['type'], key: string, runId: string, detail: string): void {
    if (!this.sink) return;
    const snapshot = this.occupancy(key);
    this.sink.record({
      type,
      key,
      run_id: runId,
      at: this.clock(),
      in_flight: snapshot.in_flight,
      waiting: snapshot.waiting,
      limit: snapshot.limit,
      detail,
    });
  }
}
