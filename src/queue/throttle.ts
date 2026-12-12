import { THROTTLE_ERROR_CODES, type ThrottleErrorCode } from '../core/codes.ts';
import type { NewRunEvent } from '../engine/store.ts';
import { CONCURRENCY_ERROR_CODES, type KeyOccupancy } from './concurrency.ts';

/**
 * 队列流控 · 按仪器限速（throttle）。
 *
 * 院内场景：**同一台仪器每分钟最多往 LIS 回传多少条结果。**
 *
 * 为什么限速与限并发是两件事：
 * - **限并发**（`concurrency.ts`）管的是「同时在途多少条」—— 关心的是 LIS 网关
 *   扛不扛得住瞬时压力，解除条件是**在途的那条跑完**（事件驱动）。
 * - **限速**（本文件）管的是「每分钟最多发多少条」—— 关心的是 LIS 网关的
 *   **持续吞吐**是否被打爆（比如前置机在做批处理、或 LIS 侧正在跑日结），
 *   解除条件是**窗口翻页**（墙钟驱动）。
 *
 * 现场长这样：BC-6800 一轮出 300 条结果，08:00–11:00 又是收样高峰，
 * 队列里挤着好几台机器的结果。如果不管速率，BC-6800 的 300 条会在 20 秒内
 * 全部压到 LIS 上，前置机开始丢包，组长看到的现象是「有的机器通了、有的机器
 * 一直超时」—— 现场根本分不清是 LIS 慢还是自己压太狠。
 * 限速就是把「一台机器一分钟能推多少条」钉死：**慢的那台只压那台**，
 * 队列变成一条平滑的河，而不是一波一波的浪。
 *
 * 源产品侧的对应能力是队列的**限速（throttle）**：
 * 源 `pkg/execution/queue/throttle.go`（见 `spec.md` → `## 开源对照`
 * 「队列流控（限并发 / 优先级 / 去抖 / 限速）」一行）。
 * 医院侧把它落成：**限速键 = 仪器号**，每台仪器每分钟（可配窗口）最多回传 N 条，
 * 超出的标本**进等待队列，不丢弃**。
 *
 * 四条硬纪律：
 *
 * 1. **超限不丢标本**：额度用完只是「等下一个窗口」，标本进等待队列，
 *    带着入队时刻 —— 等待时长直接进界面「等待时长」列，
 *    组长能看出「这台机器排了 3 分钟」而不是「这条卡住了」。
 * 2. **窗口滚动，不按固定分桶**：按**最近 windowMs 内的实际发出条数**算额度。
 *    固定分桶会在分界处放行两倍额度（一分钟末尾 + 下一分钟开头各一批），
 *    那一下正好打在 LIS 最脆弱的时候。
 * 3. **限速不越权**：限速只决定「什么时候能发」，**不决定「能不能发」** ——
 *    审核态没过、危急值没双人签字的标本，额度再多也不发（那是判定内核的闸门）。
 * 4. **与限并发叠加时两道闸门都生效、互不覆盖**：两者单位不同（条/分钟 vs 条在途），
 *    不能直接比大小，因此「更严者」= **当前真正挡住放行的那一道**；
 *    两道都挡住时两条都列出来，报更严的那条（限速是墙钟约束，更难自行解除）。
 *
 * 本模块是纯 TS，不 import electron，也不绑存储：留痕走 `sink`，
 * 需要进 append-only 事件流时用 `toStoreEvent()` 转成仓储事件。
 */

/** 默认限速：每台仪器每分钟最多回传 60 条（持续速率约每秒 1 条） */
export const DEFAULT_THROTTLE_LIMIT = 60;

/** 默认限速窗口：1 分钟 */
export const DEFAULT_THROTTLE_WINDOW_MS = 60 * 1000;

/** 限速异常：带错误码，异常清单可按码聚合 */
export class ThrottleError extends Error {
  readonly error_code: ThrottleErrorCode;

  constructor(error_code: ThrottleErrorCode, message: string) {
    super(message);
    this.name = 'ThrottleError';
    this.error_code = error_code;
  }
}

/**
 * 哪一道闸门在挡。
 *
 * - `throttle`：本窗口额度用完了（墙钟约束，等窗口翻页）；
 * - `concurrency`：在途数达上限了（事件约束，等在途那条跑完）。
 */
export type FlowBinding = 'throttle' | 'concurrency';

/** 一台仪器的限速状态（界面「限速」查询与异常清单的来源） */
export interface ThrottleState {
  /** 限速键 = 仪器号 */
  key: string;
  /** 每窗口条数上限；null 表示不限（上限配 0 = 清除限制） */
  limit: number | null;
  /** 当前窗口内已发出的条数 */
  sent: number;
  /** 本窗口剩余名额；null 表示不限 */
  remaining: number | null;
  /** 窗口长度（毫秒） */
  window_ms: number;
  /** 下一个名额腾出的时刻；null 表示现在就能发 */
  next_free_at: string | null;
  /** 该仪器当前等待条数 */
  waiting: number;
}

/** 等待队列里的一条（超限标本：不丢，带入队时刻） */
export interface ThrottleWaitItem {
  /** 仪器号 */
  analyzer_id: string;
  /** 运行 ID */
  run_id: string;
  /** 标本号 */
  specimen_no: string;
  /** 入队时刻（等待时长从这里算起） */
  queued_at: string;
  /** 入队序号：先进先出的依据 */
  seq: number;
  /** 已等待时长（毫秒）；缺时刻为 null（未知，不按 0 计） */
  waited_ms: number | null;
  /** 当前被哪一道闸门挡住 */
  binding: FlowBinding;
  /** 挡住时的错误码 */
  error_code: string | null;
  /** 中文说明，直接进异常清单 */
  reason: string;
}

/** 消耗名额的结果 */
export interface ThrottleConsumeResult {
  /** 是否真的消耗了一个名额 */
  consumed: boolean;
  /** 未消耗时的错误码 */
  error_code: ThrottleErrorCode | null;
  /** 中文说明 */
  message: string;
  /** 消耗后的限速状态 */
  state: ThrottleState;
  /** 下一个名额腾出的时刻；null 表示现在就能发 */
  next_free_at: string | null;
}

/** 限速留痕事件类型 */
export type ThrottleTraceType = 'queue.throttle_allowed' | 'queue.throttle_waiting' | 'queue.throttle_promoted';

/** 限速留痕事件 */
export interface ThrottleTraceEvent {
  type: ThrottleTraceType;
  /** 事件时刻 */
  at: string;
  /** 仪器号 */
  analyzer_id: string;
  /** 运行 ID */
  run_id: string;
  /** 标本号 */
  specimen_no: string;
  /** 每窗口上限；null 表示不限 */
  limit: number | null;
  /** 当前窗口已发条数 */
  sent: number;
  /** 本窗口剩余名额；null 表示不限 */
  remaining: number | null;
  /** 窗口长度（毫秒） */
  window_ms: number;
  /** 下一个名额腾出的时刻 */
  next_free_at: string | null;
  /** 已等待时长（毫秒） */
  waited_ms: number | null;
  /** 挡住放行的闸门 */
  binding: FlowBinding;
  /** 错误码 */
  error_code: string | null;
  /** 中文说明 */
  reason: string;
}

/** 留痕落点（事件流 / 日志由调用方决定，本模块不绑存储） */
export interface ThrottleTraceSink {
  record(event: ThrottleTraceEvent): void;
}

export interface ThrottleOptions {
  /** 默认每台仪器每窗口条数上限（默认 60；0 表示不限） */
  defaultLimit?: number;
  /** 按仪器覆盖上限；值 0 表示不限 */
  limits?: Record<string, number>;
  /** 限速窗口（毫秒，默认 60000） */
  windowMs?: number;
  /** 可注入时钟（测试用固定时钟，窗口判定可复现） */
  clock?: () => string;
  /** 留痕落点 */
  sink?: ThrottleTraceSink;
}

/** 窗口内的一次发送记录 */
interface WindowSlot {
  run_id: string;
  /** 发出时刻（毫秒） */
  at_ms: number;
}

/** 进入等待队列时的附加信息 */
export interface ThrottleHoldMeta {
  /** 被哪一道闸门挡住 */
  binding: FlowBinding;
  /** 错误码 */
  error_code?: string | null;
  /** 中文说明 */
  reason: string;
  /** 标本号 */
  specimen_no?: string;
}

function assertLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new ThrottleError(
      THROTTLE_ERROR_CODES.INVALID_LIMIT,
      `限速上限必须是 ≥ 0 的整数（0 表示不限）：${limit}`,
    );
  }
}

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 按仪器限速的额度管理器。
 *
 * 纯 TS 模块，不依赖 electron，也不依赖任何存储 —— 额度与等待队列都在内存里，
 * 额度变化通过 `sink` 留痕。崩溃重启后由恢复层重新登记在途标本
 * （任务 7 的恢复入口）并按事件流重放限速决策。
 */
export class Throttler {
  private readonly defaultLimit: number;
  private readonly limits = new Map<string, number>();
  private readonly windowMs: number;
  private readonly clock: () => string;
  private readonly sink: ThrottleTraceSink | undefined;
  /** 仪器号 → 窗口内已发出的记录 */
  private readonly slots = new Map<string, WindowSlot[]>();
  /** 仪器号 → 等待队列 */
  private readonly waiting = new Map<string, ThrottleWaitItem[]>();
  private seq = 0;

  constructor(options: ThrottleOptions = {}) {
    const limit = options.defaultLimit ?? DEFAULT_THROTTLE_LIMIT;
    assertLimit(limit);
    this.defaultLimit = limit;
    for (const [key, value] of Object.entries(options.limits ?? {})) {
      assertLimit(value);
      this.limits.set(key, value);
    }
    const windowMs = options.windowMs ?? DEFAULT_THROTTLE_WINDOW_MS;
    if (!Number.isInteger(windowMs) || windowMs <= 0) {
      throw new ThrottleError(
        THROTTLE_ERROR_CODES.INVALID_WINDOW,
        `限速窗口必须是 > 0 的整数毫秒：${windowMs}`,
      );
    }
    this.windowMs = windowMs;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.sink = options.sink;
  }

  /** 限速窗口（毫秒） */
  get window(): number {
    return this.windowMs;
  }

  /** 某台仪器的每窗口上限；null 表示不限 */
  limitOf(analyzerId: string): number | null {
    const limit = this.limits.has(analyzerId) ? (this.limits.get(analyzerId) as number) : this.defaultLimit;
    return limit > 0 ? limit : null;
  }

  /** 设置某台仪器的每窗口上限（0 = 清除限制，不限） */
  setLimit(analyzerId: string, limit: number): void {
    if (!analyzerId) {
      throw new ThrottleError(THROTTLE_ERROR_CODES.INVALID_ITEM, '限速键（仪器号）不能为空');
    }
    assertLimit(limit);
    this.limits.set(analyzerId, limit);
  }

  /** 现在还能不能发（还有名额） */
  canSend(analyzerId: string): boolean {
    const state = this.stateOf(analyzerId);
    return state.remaining === null ? true : state.remaining > 0;
  }

  /**
   * 某台仪器当前的限速状态。
   *
   * 窗口是**滚动的**：先把「距今超过一个窗口」的发送记录剔掉，
   * 再数窗口内还剩几条 —— 这样额度是「最近一分钟实际发了多少条」，
   * 不会在分界处放出两倍额度。
   */
  stateOf(analyzerId: string, at?: string): ThrottleState {
    const nowMs = this.nowMs(at);
    const list = this.slots.get(analyzerId) ?? [];
    const live = list.filter((slot) => nowMs - slot.at_ms < this.windowMs);
    if (live.length !== list.length) this.slots.set(analyzerId, live);

    const limit = this.limitOf(analyzerId);
    const sent = live.length;
    const remaining = limit === null ? null : Math.max(0, limit - sent);
    const oldest = live.length > 0 ? live[0].at_ms : null;
    const nextFreeAt =
      limit !== null && remaining === 0 && oldest !== null ? new Date(oldest + this.windowMs).toISOString() : null;

    return {
      key: analyzerId,
      limit,
      sent,
      remaining,
      window_ms: this.windowMs,
      next_free_at: nextFreeAt,
      waiting: (this.waiting.get(analyzerId) ?? []).length,
    };
  }

  /**
   * 消耗一个回传名额。
   *
   * 额度用完时**不抛异常**（到顶是正常流程状态，不是错误）：
   * 返回 `consumed = false` 且 `error_code = THROTTLE_RATE_LIMIT_REACHED`，
   * 由调用方决定是进等待队列还是转人工处理。
   */
  consume(
    analyzerId: string,
    runId: string,
    extra: { specimen_no?: string; at?: string } = {},
  ): ThrottleConsumeResult {
    if (!analyzerId) {
      throw new ThrottleError(THROTTLE_ERROR_CODES.INVALID_ITEM, '限速键（仪器号）不能为空');
    }
    if (!runId) {
      throw new ThrottleError(THROTTLE_ERROR_CODES.INVALID_ITEM, '消耗限速名额缺运行 ID');
    }
    const at = extra.at ?? this.clock();
    const before = this.stateOf(analyzerId, at);
    if (before.remaining !== null && before.remaining <= 0) {
      return {
        consumed: false,
        error_code: THROTTLE_ERROR_CODES.RATE_LIMIT_REACHED,
        message: `仪器 ${analyzerId} 本窗口已回传 ${before.sent}/${before.limit} 条，本条转等待`,
        state: before,
        next_free_at: before.next_free_at,
      };
    }

    const list = this.slots.get(analyzerId) ?? [];
    list.push({ run_id: runId, at_ms: this.nowMs(at) });
    this.slots.set(analyzerId, list);
    const after = this.stateOf(analyzerId, at);
    this.trace({
      type: 'queue.throttle_allowed',
      at,
      analyzer_id: analyzerId,
      run_id: runId,
      specimen_no: extra.specimen_no ?? '',
      limit: after.limit,
      sent: after.sent,
      remaining: after.remaining,
      window_ms: after.window_ms,
      next_free_at: after.next_free_at,
      waited_ms: null,
      binding: 'throttle',
      error_code: null,
      reason: `仪器 ${analyzerId} 本窗口额度 ${after.sent}/${after.limit ?? '不限'}，本条占用一个名额`,
    });
    return {
      consumed: true,
      error_code: null,
      message: `仪器 ${analyzerId} 已占用一个回传名额（本窗口 ${after.sent}/${after.limit ?? '不限'}）`,
      state: after,
      next_free_at: after.next_free_at,
    };
  }

  /**
   * 退还一个已消耗的名额。
   *
   * 用在「限速放行了、但另一道闸门（限并发）随后拒绝」的场合 ——
   * 名额不能白占，否则这台仪器的额度会被慢慢吃光。
   */
  refund(analyzerId: string, runId: string): boolean {
    const list = this.slots.get(analyzerId) ?? [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].run_id === runId) {
        list.splice(i, 1);
        this.slots.set(analyzerId, list);
        return true;
      }
    }
    return false;
  }

  /**
   * 超限标本进入等待队列（**不丢**）。
   *
   * 同一条运行重复入队**幂等**：保留最初的入队时刻（等待时长继续累加），
   * 只更新挡住它的闸门与原因。
   */
  hold(analyzerId: string, runId: string, meta: ThrottleHoldMeta): ThrottleWaitItem {
    if (!analyzerId) {
      throw new ThrottleError(THROTTLE_ERROR_CODES.INVALID_ITEM, '限速键（仪器号）不能为空');
    }
    if (!runId) {
      throw new ThrottleError(THROTTLE_ERROR_CODES.INVALID_ITEM, '等待条目缺运行 ID');
    }
    const queue = this.waiting.get(analyzerId) ?? [];
    const existing = queue.find((item) => item.run_id === runId);
    if (existing) {
      existing.binding = meta.binding;
      existing.error_code = meta.error_code ?? existing.error_code;
      existing.reason = meta.reason;
      existing.waited_ms = this.waitedMs(existing);
      this.waiting.set(analyzerId, queue);
      return { ...existing };
    }

    this.seq += 1;
    const now = this.clock();
    const item: ThrottleWaitItem = {
      analyzer_id: analyzerId,
      run_id: runId,
      specimen_no: meta.specimen_no ?? '',
      queued_at: now,
      seq: this.seq,
      waited_ms: null,
      binding: meta.binding,
      error_code: meta.error_code ?? null,
      reason: meta.reason,
    };
    item.waited_ms = this.waitedMs(item);
    queue.push(item);
    this.waiting.set(analyzerId, queue);

    const state = this.stateOf(analyzerId);
    this.trace({
      type: 'queue.throttle_waiting',
      at: now,
      analyzer_id: analyzerId,
      run_id: runId,
      specimen_no: item.specimen_no,
      limit: state.limit,
      sent: state.sent,
      remaining: state.remaining,
      window_ms: state.window_ms,
      next_free_at: state.next_free_at,
      waited_ms: item.waited_ms,
      binding: item.binding,
      error_code: item.error_code,
      reason: item.reason,
    });
    return { ...item };
  }

  /** 某台仪器的等待队列（先进先出顺序，带实时等待时长） */
  waitingFor(analyzerId: string): ThrottleWaitItem[] {
    return (this.waiting.get(analyzerId) ?? []).map((item) => ({ ...item, waited_ms: this.waitedMs(item) }));
  }

  /** 从等待队列取出一条（放行时用）；取不到返回 null */
  takeWaiting(analyzerId: string, runId: string): ThrottleWaitItem | null {
    const queue = this.waiting.get(analyzerId) ?? [];
    const index = queue.findIndex((item) => item.run_id === runId);
    if (index < 0) return null;
    const [item] = queue.splice(index, 1);
    this.waiting.set(analyzerId, queue);
    return { ...item, waited_ms: this.waitedMs(item) };
  }

  /** 等待条数合计（界面「卡住」数字的一部分） */
  stuckCount(): number {
    let total = 0;
    for (const queue of this.waiting.values()) total += queue.length;
    return total;
  }

  /** 等得最久的一条已等待时长（毫秒） */
  maxWaitedMs(): number | null {
    const values = [...this.waiting.values()]
      .flat()
      .map((item) => this.waitedMs(item))
      .filter((value): value is number => value !== null);
    return values.length > 0 ? Math.max(...values) : null;
  }

  /**
   * 窗口腾出名额后，把等待队列里能走的按**先进先出**放行。
   *
   * `canGo` 是额外的闸门回调（组合闸门用它把「限并发」也一并检查上）：
   * 返回 false 时**不取出**任何条目 —— 队首走不了，后面的也不走。
   */
  promoteReady(analyzerId: string, canGo?: (analyzerId: string) => boolean): ThrottleWaitItem[] {
    const queue = this.waiting.get(analyzerId) ?? [];
    const promoted: ThrottleWaitItem[] = [];
    while (queue.length > 0) {
      if (!this.canSend(analyzerId)) break;
      if (canGo && !canGo(analyzerId)) break;
      const head = queue.shift() as ThrottleWaitItem;
      const consumed = this.consume(analyzerId, head.run_id, { specimen_no: head.specimen_no });
      if (!consumed.consumed) break;
      const item = { ...head, waited_ms: this.waitedMs(head) };
      promoted.push(item);
      this.trace({
        type: 'queue.throttle_promoted',
        at: this.clock(),
        analyzer_id: analyzerId,
        run_id: head.run_id,
        specimen_no: head.specimen_no,
        limit: consumed.state.limit,
        sent: consumed.state.sent,
        remaining: consumed.state.remaining,
        window_ms: consumed.state.window_ms,
        next_free_at: consumed.next_free_at,
        waited_ms: item.waited_ms,
        binding: head.binding,
        error_code: null,
        reason: `仪器 ${analyzerId} 额度腾出，等待 ${head.run_id} 放行（已等待 ${item.waited_ms ?? '未知'}ms）`,
      });
    }
    this.waiting.set(analyzerId, queue);
    return promoted;
  }

  /** 清掉某台仪器的额度与等待队列（该仪器下线时用） */
  reset(analyzerId: string): void {
    this.slots.delete(analyzerId);
    this.waiting.delete(analyzerId);
  }

  /** 已等待时长（毫秒）；时刻缺失返回 null（未知，不按 0 计） */
  private waitedMs(item: ThrottleWaitItem): number | null {
    const now = parseMs(this.clock());
    const queued = parseMs(item.queued_at);
    if (now === null || queued === null) return null;
    return Math.max(0, now - queued);
  }

  /** 当前时刻（毫秒）；时刻不可解析时退回系统时钟 */
  private nowMs(at?: string): number {
    const parsed = parseMs(at ?? this.clock());
    return parsed ?? Date.now();
  }

  private trace(event: ThrottleTraceEvent): void {
    if (!this.sink) return;
    this.sink.record(event);
  }
}

/** 组合闸门的裁决结果 */
export interface FlowGateDecision {
  /** 是否放行 */
  allowed: boolean;
  /** 未放行时的错误码 */
  error_code: string | null;
  /** 更严的那道闸门（挡住放行的那一道） */
  binding: FlowBinding | null;
  /** 当前挡住放行的所有闸门（两道都挡时两条都在，互不覆盖） */
  blocking: FlowBinding[];
  /** 中文说明，直接进异常清单 */
  message: string;
  /** 已等待时长（毫秒）；未进入等待为 null */
  waited_ms: number | null;
  /** 还要等多久能有名额（毫秒）；限并发挡时为 null（等在途那条跑完，时长不可知） */
  retry_after_ms: number | null;
  /** 限速状态快照 */
  throttle: ThrottleState;
  /** 并发占用快照 */
  concurrency: KeyOccupancy;
  /** 进入等待队列后的条目；未进入等待为 null */
  item: ThrottleWaitItem | null;
}

/** 组合闸门的状态（界面「限速」查询用） */
export interface FlowGateStatus {
  analyzer_id: string;
  /** 限速状态 */
  throttle: ThrottleState;
  /** 并发占用 */
  concurrency: KeyOccupancy;
  /** 更严的那道闸门；都没挡为 null */
  binding: FlowBinding | null;
  /** 当前挡住放行的所有闸门 */
  blocking: FlowBinding[];
  /** 该仪器等待条数 */
  waiting: number;
}

export interface FlowGateOptions {
  /** 限并发管理器 */
  concurrency: {
    occupancy(key: string): KeyOccupancy;
    acquire(key: string, runId: string): { acquired: boolean; error_code: string | null; message: string; occupancy: KeyOccupancy };
  };
  /** 限速管理器 */
  throttler: Throttler;
  /** 可注入时钟 */
  clock?: () => string;
  /** 留痕落点 */
  sink?: ThrottleTraceSink;
}

/**
 * 限速 + 限并发 的组合闸门。
 *
 * 两道闸门**单位不同**（条/分钟 vs 条在途），不能直接比大小取小；
 * 因此这里的「取更严者」落成一条明确口径：
 *
 * - 两道闸门**都要过**才能放行（互不覆盖：谁也不替谁放宽）；
 * - 报告时给出**当前真正挡住放行的那一道**（`binding`）；
 * - 两道都挡时 `blocking` 把两道都列出来，`binding` 取**限速** ——
 *   限并发只要在途那条跑完就解，限速要等窗口翻页，是更难自行解除的那一道。
 */
export class CombinedFlowGate {
  private readonly concurrency: FlowGateOptions['concurrency'];
  private readonly throttler: Throttler;
  private readonly clock: () => string;
  private readonly sink: ThrottleTraceSink | undefined;

  constructor(options: FlowGateOptions) {
    this.concurrency = options.concurrency;
    this.throttler = options.throttler;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.sink = options.sink;
  }

  /**
   * 试着放行一条标本。
   *
   * 放行时**两道闸门的名额一起占**（限速占窗口额度、限并发占在途名额）；
   * 若限速占成后并发占不成，把限速名额**退还** —— 额度不能白占。
   */
  tryAcquire(
    analyzerId: string,
    runId: string,
    extra: { specimen_no?: string } = {},
  ): FlowGateDecision {
    const throttleState = this.throttler.stateOf(analyzerId);
    const occupancy = this.concurrency.occupancy(analyzerId);
    const throttleOk = throttleState.remaining === null ? true : throttleState.remaining > 0;
    const concurrencyOk = !occupancy.at_limit;

    if (throttleOk && concurrencyOk) {
      const consumed = this.throttler.consume(analyzerId, runId, { specimen_no: extra.specimen_no });
      if (!consumed.consumed) {
        return this.deny(analyzerId, runId, ['throttle'], 'throttle', consumed.error_code, consumed.message, extra);
      }
      const acquired = this.concurrency.acquire(analyzerId, runId);
      if (!acquired.acquired) {
        // 限速名额退回：不能因为并发这一道挡住就把额度白占了
        this.throttler.refund(analyzerId, runId);
        return this.deny(analyzerId, runId, ['concurrency'], 'concurrency', acquired.error_code, acquired.message, extra);
      }
      return {
        allowed: true,
        error_code: null,
        binding: null,
        blocking: [],
        message: `仪器 ${analyzerId} 两道闸门均通过（限速 ${consumed.state.sent}/${consumed.state.limit ?? '不限'}，在途 ${acquired.occupancy.in_flight}/${acquired.occupancy.limit ?? '不限'}）`,
        waited_ms: null,
        retry_after_ms: null,
        throttle: consumed.state,
        concurrency: acquired.occupancy,
        item: null,
      };
    }

    const blocking: FlowBinding[] = [];
    if (!throttleOk) blocking.push('throttle');
    if (!concurrencyOk) blocking.push('concurrency');
    const binding: FlowBinding = !throttleOk ? 'throttle' : 'concurrency';
    const errorCode = !throttleOk
      ? THROTTLE_ERROR_CODES.RATE_LIMIT_REACHED
      : CONCURRENCY_ERROR_CODES.CONCURRENCY_LIMIT_REACHED;
    const message = !throttleOk
      ? `仪器 ${analyzerId} 本窗口回传额度已用完（${throttleState.sent}/${throttleState.limit}），本条转等待`
      : `仪器 ${analyzerId} 在途已达上限（${occupancy.in_flight}/${occupancy.limit}），本条转等待`;
    return this.deny(analyzerId, runId, blocking, binding, errorCode, message, extra);
  }

  /**
   * 放行等待队列里能走的条目（先进先出）。
   *
   * 取出前**两道闸门都再检查一遍** —— 上一轮挡住它的原因可能已经变了。
   */
  promoteReady(analyzerId: string): ThrottleWaitItem[] {
    return this.throttler.promoteReady(analyzerId, (key) => {
      const occupancy = this.concurrency.occupancy(key);
      return !occupancy.at_limit;
    });
  }

  /** 释放一个在途名额（一条回传结束：成功，或转待人工处理） */
  release(analyzerId: string, runId: string, reason: 'success' | 'manual' | 'cancelled' = 'success') {
    const releaseFn = (this.concurrency as { release?: (key: string, runId: string, reason?: string) => unknown }).release;
    if (typeof releaseFn !== 'function') return null;
    return releaseFn.call(this.concurrency, analyzerId, runId, reason);
  }

  /** 组合闸门状态（限速 + 并发 + 当前谁在挡） */
  status(analyzerId: string): FlowGateStatus {
    const throttle = this.throttler.stateOf(analyzerId);
    const concurrency = this.concurrency.occupancy(analyzerId);
    const blocking: FlowBinding[] = [];
    if (throttle.remaining !== null && throttle.remaining <= 0) blocking.push('throttle');
    if (concurrency.at_limit) blocking.push('concurrency');
    const binding: FlowBinding | null = blocking.length === 0 ? null : blocking[0] === 'throttle' ? 'throttle' : 'concurrency';
    return {
      analyzer_id: analyzerId,
      throttle,
      concurrency,
      binding,
      blocking,
      waiting: throttle.waiting,
    };
  }

  /** 某台仪器的等待条目（带实时等待时长） */
  waitingFor(analyzerId: string): ThrottleWaitItem[] {
    return this.throttler.waitingFor(analyzerId);
  }

  /** 等待条数合计 */
  stuckCount(): number {
    return this.throttler.stuckCount();
  }

  /** 挡住时的统一处理：进等待队列 + 留痕 + 返回裁决结果 */
  private deny(
    analyzerId: string,
    runId: string,
    blocking: FlowBinding[],
    binding: FlowBinding,
    errorCode: string | null,
    message: string,
    extra: { specimen_no?: string },
  ): FlowGateDecision {
    const item = this.throttler.hold(analyzerId, runId, {
      binding,
      error_code: errorCode,
      reason: message,
      specimen_no: extra.specimen_no,
    });
    const throttle = this.throttler.stateOf(analyzerId);
    const concurrency = this.concurrency.occupancy(analyzerId);
    const nextFree = throttle.next_free_at ? parseMs(throttle.next_free_at) : null;
    const now = parseMs(this.clock());
    const retryAfterMs = binding === 'throttle' && nextFree !== null && now !== null ? Math.max(0, nextFree - now) : null;
    return {
      allowed: false,
      error_code: errorCode,
      binding,
      blocking,
      message,
      waited_ms: item.waited_ms,
      retry_after_ms: retryAfterMs,
      throttle,
      concurrency,
      item,
    };
  }
}

/**
 * 把限速留痕转成仓储事件（append-only 事件流）。
 *
 * 只有「进等待」与「放行」两类进事件流：
 * 「放行额度」那条每次发送都会发生，进事件流只会把流灌成流水账
 * （一批几百条 → 几百条事件），而它在本地留痕里已经齐了。
 *
 * 返回 null 表示这条留痕不进事件流。
 */
export function toStoreEvent(trace: ThrottleTraceEvent): NewRunEvent | null {
  if (trace.type === 'queue.throttle_allowed') return null;

  if (trace.type === 'queue.throttle_waiting') {
    return {
      run_id: trace.run_id,
      type: 'queue.throttle_waiting',
      payload: {
        analyzer_id: trace.analyzer_id,
        limit: trace.limit,
        sent: trace.sent,
        remaining: trace.remaining,
        window_ms: trace.window_ms,
        next_free_at: trace.next_free_at,
        waited_ms: trace.waited_ms,
        binding: trace.binding,
        error_code: trace.error_code,
        reason: trace.reason,
      },
    };
  }

  return {
    run_id: trace.run_id,
    type: 'queue.throttle_promoted',
    payload: {
      analyzer_id: trace.analyzer_id,
      limit: trace.limit,
      sent: trace.sent,
      remaining: trace.remaining,
      window_ms: trace.window_ms,
      waited_ms: trace.waited_ms,
      binding: trace.binding,
      reason: trace.reason,
    },
  };
}
