import { PRIORITY_ERROR_CODES, type PriorityErrorCode } from '../core/codes.ts';
import type { Verdict } from '../core/types.ts';
import type { NewRunEvent } from '../engine/store.ts';

/**
 * 队列流控 · 优先级插队（危急值标本优先放行）。
 *
 * 院内场景：**同一批结果里，危急值的那条必须先回传**。
 *
 * 为什么危急值要插队：危急值结果的价值随时间衰减 —— 晚十分钟到临床，
 * 可能就赶不上抢救窗口。国卫医发〔2018〕8 号第十四条（二）1 要求
 * 「确保危急值信息准确，**传递及时**，信息传递各环节无缝衔接且可追溯」。
 * 而回传队列上午 08:00–11:00 正是高峰，几百条普通结果排在前面，
 * 危急值那条只能排在队尾等 —— 队列越堵，危急值越晚到。
 *
 * 源产品侧的对应能力是**优先级因子把可放行时刻提前**：
 * 源侧 `pkg/execution/queue/item.go:467` 的 `GetPriorityFactor`
 * 不是一个独立的排序键，而是**把条目的起始时刻按因子往前挪** ——
 * 提前量越大，越早具备放行条件。
 * 医院侧沿用这个语义：**危急值标本的有效放行时刻 = 入队时刻 − 提前量**。
 *
 * 三条硬纪律：
 *
 * 1. **优先级只决定「谁先走」，绝不决定「能不能走」**。
 *    审核态没过、危急值还没双人签字的标本，优先级再高也不放行 ——
 *    业务规则由判定内核说了算，队列不越权（`RELEASE_BLOCKED`）。
 * 2. **闸门未过的标本不丢**：它留在队列里等人签字，人签完字就能走；
 *    同时它**不挡住**后面的标本 —— 一个等签字的危急值不该把整条队列拖住。
 * 3. **普通标本不会被饿死**：提前量是**有上界的**（默认 5 分钟），
 *    危急值最多把普通标本往后压一个提前量窗口，之后按入队先后 FIFO 放行。
 *    同优先级内部严格 FIFO，不插队。
 *
 * 队列流控三兄弟的分工：
 * - **限并发**（`concurrency.ts`）：一台机器同时只允许 N 条回传在途；
 * - **限速**（`throttle.ts`，任务 22）：一台机器每分钟最多回传多少条；
 * - **优先级**（本文件）：这几条里**谁先走**。
 *
 * 本模块是纯 TS，不 import electron，也不绑存储：留痕走 `sink`，
 * 需要进 append-only 事件流时用 `toStoreEvent()` 转成仓储事件。
 */

/** 优先级等级：危急值 > 普通 */
export type PriorityLevel = 'critical' | 'normal';

/** 受控优先级取值（不在表内即报错，不静默按普通标本处理） */
export const PRIORITY_LEVELS: readonly PriorityLevel[] = ['critical', 'normal'];

/**
 * 优先级因子（源侧语义：因子决定提前量）。
 *
 * 危急值 = 1、普通 = 0 —— 提前量 = 因子 × 提前窗口。
 * 之所以不直接给「危急值 = 100、普通 = 0」这种排序权重，
 * 是因为源侧的优先级本来就是**时间提前量**，不是排序权重：
 * 提前量有上界，普通标本最多被压一个窗口，不会被无限插队挤到后面。
 */
export const PRIORITY_FACTORS: Record<PriorityLevel, number> = {
  critical: 1,
  normal: 0,
};

/** 危急值标本的默认提前量：5 分钟（提前量上界 = 普通标本的最大插队等待） */
export const DEFAULT_CRITICAL_ADVANCE_MS = 5 * 60 * 1000;

/** 提升原因（进事件流与异常清单；危急值插队的依据写清楚） */
export const PRIORITY_REASONS = {
  /** 危急值标本插队 */
  CRITICAL: '命中院内危急值清单，危急值标本优先放行（国卫医发〔2018〕8 号 第十四条（二）1「传递及时」）',
  /** 普通标本不插队 */
  NORMAL: '普通标本按入队先后放行，不插队',
} as const;

/** 优先级队列错误码（真源在 `src/core/codes.ts`） */
export class PriorityError extends Error {
  readonly error_code: PriorityErrorCode;

  constructor(error_code: PriorityErrorCode, message: string) {
    super(message);
    this.name = 'PriorityError';
    this.error_code = error_code;
  }
}

/** 队列里的一条待回传标本 */
export interface PriorityItem {
  /** 运行 ID */
  run_id: string;
  /** 标本号 */
  specimen_no: string;
  /** 优先级等级 */
  priority: PriorityLevel;
  /** 优先级因子（源侧语义） */
  priority_factor: number;
  /** 提前量（毫秒）：普通标本为 0 */
  advance_ms: number;
  /** 提前后的有效放行时刻 —— 排序键的第一项 */
  effective_at: string;
  /** 入队时刻 —— 排序键的第二项（同刻时靠它保 FIFO） */
  queued_at: string;
  /** 入队序号：同优先级内 FIFO 的最终依据 */
  seq: number;
  /**
   * 业务闸门结果：是否允许回传。
   *
   * 由判定内核给（审核态 / 三元绑定 / 危急值双人签字）——
   * **优先级不越过这个闸门**。
   */
  release_allowed: boolean;
  /** 闸门未过时的原因（进异常清单） */
  blocked_reason: string | null;
  /** 闸门未过时对应的错误码 */
  blocked_error_code: string | null;
  /** 插队 / 不插队的原因 */
  promotion_reason: string;
  /** 已等待时长（毫秒）；缺时刻为 null（未知，不按 0 计） */
  waited_ms: number | null;
}

/** 入队参数 */
export interface PriorityEnqueueInput {
  /** 运行 ID（必填） */
  run_id: string;
  /** 标本号 */
  specimen_no?: string;
  /** 优先级等级（必填；不在受控枚举内即报错） */
  priority: PriorityLevel;
  /** 入队时刻；不传用当前时钟 */
  queued_at?: string;
  /** 业务闸门结果：是否允许回传 */
  release_allowed: boolean;
  /** 闸门未过时的原因 */
  blocked_reason?: string | null;
  /** 闸门未过时对应的错误码 */
  blocked_error_code?: string | null;
  /** 插队 / 不插队的原因；不传用默认口径 */
  promotion_reason?: string | null;
}

/** 放行决策阶段 */
export type PriorityPhase = 'applied' | 'released' | 'skipped';

/** 优先级决策留痕事件（进事件流 / 审计链） */
export interface PriorityTraceEvent {
  type: 'queue.priority_applied' | 'queue.priority_released' | 'queue.priority_skipped' | 'queue.priority_removed';
  /** 决策阶段 */
  phase: PriorityPhase;
  run_id: string;
  specimen_no: string;
  /** 事件时刻 */
  at: string;
  /** 优先级等级（优先级值） */
  priority: PriorityLevel;
  /** 优先级因子 */
  priority_factor: number;
  /** 提前量（毫秒） */
  advance_ms: number;
  /** 提前后的有效放行时刻 */
  effective_at: string;
  /** 入队时刻 */
  queued_at: string;
  /** 已等待时长（毫秒） */
  waited_ms: number | null;
  /** 提升原因 / 跳过原因 */
  reason: string;
  /** 业务闸门结果 */
  release_allowed: boolean;
}

/** 留痕落点（事件流 / 日志由调用方决定，本模块不绑存储） */
export interface PriorityTraceSink {
  record(event: PriorityTraceEvent): void;
}

/** 队列概览（界面「卡住」数字与清单的来源） */
export interface PriorityStats {
  /** 队列里一共几条 */
  total: number;
  /** 危急值标本条数 */
  critical: number;
  /** 普通标本条数 */
  normal: number;
  /** 当前可放行条数（闸门已过） */
  releasable: number;
  /** 闸门未过、等人处理的条数 */
  blocked: number;
  /** 等得最久的一条已等待时长（毫秒） */
  max_waited_ms: number | null;
  /** 危急值标本里等得最久的一条已等待时长（毫秒） */
  critical_max_waited_ms: number | null;
  /** 危急值标本的提前量上界（毫秒） */
  critical_advance_ms: number;
}

export interface PriorityQueueOptions {
  /** 危急值标本的提前量（毫秒，默认 5 分钟；> 0 且为整数） */
  criticalAdvanceMs?: number;
  /** 可注入时钟（测试用固定时钟，等待时长可复现） */
  clock?: () => string;
  /** 决策留痕落点 */
  sink?: PriorityTraceSink;
}

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 回传队列的优先级裁决器。
 *
 * 排序键 = （有效放行时刻 ↑，入队序号 ↑）：
 * 危急值标本的有效放行时刻被提前量往前挪，因此先于普通标本出队；
 * 同一有效放行时刻按入队序号 —— 同优先级严格 FIFO。
 */
export class PriorityQueue {
  private readonly criticalAdvanceMs: number;
  private readonly clock: () => string;
  private readonly sink: PriorityTraceSink | undefined;
  /** 队列内容，保持按 (effective_at, seq) 有序 */
  private items: PriorityItem[] = [];
  /** 入队序号 */
  private seq = 0;
  /** 已经留过「被闸门拦下」痕的运行 ID（同一状态不重复留痕） */
  private readonly skipped = new Set<string>();

  constructor(options: PriorityQueueOptions = {}) {
    const advance = options.criticalAdvanceMs ?? DEFAULT_CRITICAL_ADVANCE_MS;
    if (!Number.isInteger(advance) || advance <= 0) {
      throw new PriorityError(
        PRIORITY_ERROR_CODES.INVALID_ITEM,
        `危急值提前量必须是 > 0 的整数毫秒：${advance}`,
      );
    }
    this.criticalAdvanceMs = advance;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.sink = options.sink;
  }

  /** 危急值标本的提前量上界（毫秒） */
  get advanceMs(): number {
    return this.criticalAdvanceMs;
  }

  /** 队列里的条数 */
  get size(): number {
    return this.items.length;
  }

  /**
   * 入队一条待回传标本。
   *
   * 同一条运行重复入队**幂等**：返回既有条目，不重复排队、不改它的优先级。
   * 优先级取值不在受控枚举内 → 抛错，**不静默按普通标本处理**
   * （把危急值降级成普通是最危险的一种静默）。
   */
  enqueue(input: PriorityEnqueueInput): PriorityItem {
    if (!input.run_id || !input.run_id.trim()) {
      throw new PriorityError(PRIORITY_ERROR_CODES.INVALID_ITEM, '入队条目缺运行 ID');
    }
    const level = (input.priority ?? '').trim() as PriorityLevel;
    if (!PRIORITY_LEVELS.includes(level)) {
      throw new PriorityError(
        PRIORITY_ERROR_CODES.INVALID_PRIORITY,
        `优先级取值「${input.priority}」不在受控枚举内（${PRIORITY_LEVELS.join(' / ')}），不静默按普通标本处理`,
      );
    }

    const existing = this.items.find((item) => item.run_id === input.run_id);
    if (existing) return existing;

    const now = this.clock();
    const queuedAt = input.queued_at ?? now;
    const queuedMs = parseMs(queuedAt) ?? parseMs(now) ?? 0;
    const factor = PRIORITY_FACTORS[level];
    const advance = factor * this.criticalAdvanceMs;
    const effectiveMs = queuedMs - advance;

    this.seq += 1;
    const item: PriorityItem = {
      run_id: input.run_id,
      specimen_no: input.specimen_no ?? '',
      priority: level,
      priority_factor: factor,
      advance_ms: advance,
      effective_at: new Date(effectiveMs).toISOString(),
      queued_at: queuedAt,
      seq: this.seq,
      release_allowed: input.release_allowed === true,
      blocked_reason: input.blocked_reason ?? null,
      blocked_error_code: input.blocked_error_code ?? null,
      promotion_reason:
        input.promotion_reason ?? (level === 'critical' ? PRIORITY_REASONS.CRITICAL : PRIORITY_REASONS.NORMAL),
      waited_ms: null,
    };

    this.insert(item);
    this.trace('queue.priority_applied', 'applied', item, item.promotion_reason);
    return item;
  }

  /**
   * 放行下一条标本。
   *
   * 按（有效放行时刻 ↑，入队序号 ↑）取出**第一条业务闸门已过**的标本：
   * 危急值标本因为有效放行时刻被提前，所以先于普通标本出队。
   *
   * 闸门未过的标本**跳过但不出队** —— 它留在队列里等人签字，
   * 也不挡住后面的标本（一个等签字的危急值不该把整条队列拖住）。
   *
   * 队列空或全部被闸门拦下时返回 null。
   */
  release(): PriorityItem | null {
    for (const item of this.items) {
      if (!item.release_allowed) {
        // 闸门未过：留痕一次（同一状态不重复留痕），标本留在队列里
        if (!this.skipped.has(item.run_id)) {
          this.skipped.add(item.run_id);
          this.trace(
            'queue.priority_skipped',
            'skipped',
            item,
            item.blocked_reason ?? '业务闸门未过，留在队列里等人工确认',
          );
        }
        continue;
      }
      this.items = this.items.filter((entry) => entry.run_id !== item.run_id);
      this.skipped.delete(item.run_id);
      item.waited_ms = this.waitedMs(item);
      this.trace('queue.priority_released', 'released', item, '按优先级放行');
      return item;
    }
    return null;
  }

  /** 下一条可放行标本（不取出） */
  peek(): PriorityItem | null {
    for (const item of this.items) {
      if (item.release_allowed) return item;
    }
    return null;
  }

  /** 队首（不管闸门过没过） */
  head(): PriorityItem | null {
    return this.items[0] ?? null;
  }

  /** 移除一条（标本转待人工处理 / 取消时用）；返回是否真移掉了 */
  remove(runId: string, reason = '标本已从回传队列移除'): boolean {
    const found = this.items.find((item) => item.run_id === runId);
    if (!found) return false;
    this.items = this.items.filter((item) => item.run_id !== runId);
    this.skipped.delete(runId);
    this.trace('queue.priority_removed', 'skipped', found, reason);
    return true;
  }

  /** 队列内容（按放行顺序） */
  list(): PriorityItem[] {
    return this.items.map((item) => ({ ...item, waited_ms: this.waitedMs(item) }));
  }

  /** 某条标本是否还在队列里 */
  has(runId: string): boolean {
    return this.items.some((item) => item.run_id === runId);
  }

  /** 闸门未过、等人处理的条数 */
  blockedCount(): number {
    return this.items.filter((item) => !item.release_allowed).length;
  }

  /** 危急值标本条数 */
  criticalCount(): number {
    return this.items.filter((item) => item.priority === 'critical').length;
  }

  /** 队列概览 */
  stats(): PriorityStats {
    const waited = this.items.map((item) => this.waitedMs(item)).filter((value): value is number => value !== null);
    const criticalWaited = this.items
      .filter((item) => item.priority === 'critical')
      .map((item) => this.waitedMs(item))
      .filter((value): value is number => value !== null);
    return {
      total: this.items.length,
      critical: this.criticalCount(),
      normal: this.items.filter((item) => item.priority === 'normal').length,
      releasable: this.items.filter((item) => item.release_allowed).length,
      blocked: this.blockedCount(),
      max_waited_ms: waited.length > 0 ? Math.max(...waited) : null,
      critical_max_waited_ms: criticalWaited.length > 0 ? Math.max(...criticalWaited) : null,
      critical_advance_ms: this.criticalAdvanceMs,
    };
  }

  /**
   * 闸门结果变了（人签完字 / 审核态复核通过）时更新队列里的这一条。
   *
   * 更新后标本**保持原来的入队时刻与优先级** —— 签字只是解锁放行，
   * 不重新排队，也不因此获得插队特权。
   */
  updateGate(
    runId: string,
    update: { release_allowed: boolean; blocked_reason?: string | null; blocked_error_code?: string | null },
  ): PriorityItem | null {
    const item = this.items.find((entry) => entry.run_id === runId);
    if (!item) return null;
    item.release_allowed = update.release_allowed === true;
    item.blocked_reason = update.blocked_reason ?? null;
    item.blocked_error_code = update.blocked_error_code ?? null;
    if (item.release_allowed) this.skipped.delete(runId);
    return item;
  }

  /** 按（有效放行时刻 ↑，入队序号 ↑）插入，保持队列有序 */
  private insert(item: PriorityItem): void {
    const effectiveMs = parseMs(item.effective_at) ?? 0;
    let low = 0;
    let high = this.items.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const other = this.items[mid];
      const otherMs = parseMs(other.effective_at) ?? 0;
      const before = otherMs < effectiveMs || (otherMs === effectiveMs && other.seq < item.seq);
      if (before) low = mid + 1;
      else high = mid;
    }
    this.items.splice(low, 0, item);
  }

  /** 已等待时长（毫秒）；时刻缺失返回 null（未知，不按 0 计） */
  private waitedMs(item: PriorityItem): number | null {
    const now = parseMs(this.clock());
    const queued = parseMs(item.queued_at);
    if (now === null || queued === null) return null;
    return Math.max(0, now - queued);
  }

  private trace(
    type: PriorityTraceEvent['type'],
    phase: PriorityPhase,
    item: PriorityItem,
    reason: string,
  ): void {
    if (!this.sink) return;
    this.sink.record({
      type,
      phase,
      run_id: item.run_id,
      specimen_no: item.specimen_no,
      at: this.clock(),
      priority: item.priority,
      priority_factor: item.priority_factor,
      advance_ms: item.advance_ms,
      effective_at: item.effective_at,
      queued_at: item.queued_at,
      waited_ms: this.waitedMs(item),
      reason,
      release_allowed: item.release_allowed,
    });
  }
}

/**
 * 裁决结论 → 回传闸门。
 *
 * 优先级**永远不越过**这个闸门：
 * - `accept`（放行）→ 可回传；
 * - `hold`（挂起等人工确认）→ 不可回传；
 * - `reject`（拒判）→ 不可回传。
 */
export function releaseGateFromVerdict(verdict: Pick<Verdict, 'verdict' | 'reason' | 'error_code'>): {
  release_allowed: boolean;
  blocked_reason: string | null;
  blocked_error_code: string | null;
} {
  if (verdict.verdict === 'accept') {
    return { release_allowed: true, blocked_reason: null, blocked_error_code: null };
  }
  const prefix = verdict.verdict === 'hold' ? '挂起等人工确认' : '已拒判';
  return {
    release_allowed: false,
    blocked_reason: `${prefix}：${verdict.reason}`,
    blocked_error_code: verdict.error_code ?? PRIORITY_ERROR_CODES.RELEASE_BLOCKED,
  };
}

/** 危急值命中与否 → 优先级等级 */
export function priorityLevelForCriticalHit(hit: boolean): PriorityLevel {
  return hit ? 'critical' : 'normal';
}

/**
 * 把优先级决策留痕转成仓储事件（append-only 事件流）。
 *
 * 载荷字段与仓储白名单逐字对齐：优先级值、因子、提前量、有效放行时刻、
 * 入队时刻、提升原因、闸门结果、决策阶段。
 */
export function toStoreEvent(trace: PriorityTraceEvent): NewRunEvent {
  return {
    run_id: trace.run_id,
    type: 'queue.priority_applied',
    payload: {
      specimen_no: trace.specimen_no,
      priority: trace.priority,
      priority_factor: trace.priority_factor,
      advance_ms: trace.advance_ms,
      effective_at: trace.effective_at,
      queued_at: trace.queued_at,
      reason: trace.reason,
      release_allowed: trace.release_allowed,
      phase: trace.phase,
    },
  };
}
