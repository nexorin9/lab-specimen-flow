import { createHash } from 'node:crypto';

import { DEBOUNCE_ERROR_CODES, type DebounceErrorCode } from '../core/codes.ts';
import type { SourceRef } from '../core/types.ts';
import type { NewRunEvent } from '../engine/store.ts';

/**
 * 队列流控 · 同批次重复投递去抖合并。
 *
 * 院内场景：**同一批次被反复投递，是回传高峰最常见的噪声来源。**
 *
 * 现场长这样：仪器把同一批结果导出来，导错了重导一次、换台电脑再导一次；
 * 前置机推了一遍，仪器导出表又来一遍；同一条结果在两台机器的导出表里都出现。
 * 这些重复投递如果不拦，会一路走到写回 —— 幂等保护（`src/engine/idempotency.ts`）
 * 能保证**只写回一次**，但标本仍然被**反复处理**：反复进队列、反复占并发槽位、
 * 反复进异常清单统计，组长看着「今天处理了 3000 条」，实际只有 800 条标本。
 *
 * 所以在幂等保护**之前**加一层去抖：**合并窗口内的同批次重复投递只处理一次**。
 *
 * 源产品侧的对应能力是队列的**去抖（debounce）**：同一运行在去抖窗口内的重复触发
 * 合并成一次（源 `pkg/execution/debounce/debounce.go`，见 `spec.md` → `## 开源对照`
 * 「队列流控（限并发 / 优先级 / 去抖 / 限速）」一行）。
 * 医院侧把它落成：**批次号 + 幂等键**为合并判定键，窗口默认 5 秒，
 * 窗口内的重复投递挂到首次投递上，只处理一次。
 *
 * 四条硬纪律：
 *
 * 1. **合并只处理一次，不新建运行**：窗口内的重复投递挂到首次投递上，
 *    记一次「合并」事件（`queue.debounce_merged`），**不新建运行、不进回传队列**。
 * 2. **跨批次不合并**：同一份标本出现在两个不同批次的导出表里，是**两次独立投递**
 *    （质控岗要看的就是这个 —— 标本被扫了两遍），分别留痕、分别计数；
 *    但**写回仍由幂等保护兜住**，只写一次。去抖管「处理几次」，幂等管「写回几次」。
 * 3. **合并不吞数据**：窗口内重复到达的行若**内容与首条不同**，不静默合并，
 *    标「内容不一致待人工核对」进《标本流转异常清单》，
 *    两次投递的**原始出处都留着**（文件名 + 行号），人能追回原始行去核对。
 * 4. **窗口自首次到达起算，不滑动**：否则持续重复投递会把窗口无限延长，
 *    那条标本永远处理不了。窗口过了就按新一轮投递处理（仍由幂等保护去重）。
 *
 * 边界：同一幂等键出现**两个不同结果**（窗口外），本模块**不重复定性** ——
 * 那是判定内核「结果不唯一」那条规则的职责（`src/adjudicate/verdict.ts`，
 * `RESULT_NOT_UNIQUE`）。本模块只管「同一批次同一份内容投递了 5 次」。
 *
 * 本模块是纯 TS，不 import electron，也不绑存储：留痕走 `sink`，
 * 需要进 append-only 事件流时用 `toStoreEvent()` 转成仓储事件。
 */

/** 默认合并窗口：5 秒 */
export const DEFAULT_DEBOUNCE_WINDOW_MS = 5 * 1000;

/**
 * 合并判定键：**批次号 + 幂等键**。
 *
 * 幂等键本身是 `{specimen_no}:{result_version}`（见 `src/core/ids.ts`），
 * 键相同即「同一份标本的同一版结果」；再拼上批次号，
 * 是为了把「同一批次里重复投递了 5 次」与「这条标本出现在两个批次里」分成两件事。
 */
export function debounceMergeKey(batchNo: string, idempotencyKey: string): string {
  return `${batchNo}|${idempotencyKey}`;
}

/** 内容指纹：对参与比对的字段做稳定哈希（键排序后拼接） */
export function contentFingerprint(content: Record<string, string>): string {
  const raw = Object.keys(content)
    .sort()
    .map((key) => `${key}=${content[key] ?? ''}`)
    .join('\n');
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
}

/** 一条投递（待去抖的原始行） */
export interface DebounceDelivery {
  /** 批次号（导出批次 / 投递批次）：不同批次不合并 */
  batch_no: string;
  /** 幂等键 `{specimen_no}:{result_version}` */
  idempotency_key: string;
  /** 标本号 */
  specimen_no: string;
  /** 结果版本 */
  result_version: string;
  /** 运行 ID（由调用方按 `runId()` 推导） */
  run_id: string;
  /**
   * 参与内容比对的字段。
   *
   * 典型放：结果值 / 单位 / 参考区间 / 异常标志 / 结果状态 / 观察时刻。
   * 内容不一致时按这些字段逐项列出差异（差在哪个字段要说得出来，
   * 不能只说「不一样」）。
   */
  content?: Record<string, string>;
  /** 内容指纹；不给则由 `content` 推导 */
  content_fingerprint?: string;
  /** 来源标记：合并后也能点回原始行 */
  source?: SourceRef;
  /** 到达时刻；不传用时钟 */
  at?: string;
}

/**
 * 内容不一致的冲突记录（《标本流转异常清单》的一条）。
 *
 * 两次投递的**原始出处都在**（文件名 + 行号）—— 人能追回原始行去核对，
 * 而不是只看到一个「重复了」的计数。
 */
export interface DebounceConflict {
  /** 错误码：`DEBOUNCE_CONTENT_MISMATCH` */
  error_code: DebounceErrorCode;
  /** 幂等键 */
  idempotency_key: string;
  /** 标本号 */
  specimen_no: string;
  /** 批次号 */
  batch_no: string;
  /** 首次投递的来源标记 */
  first_source: SourceRef | null;
  /** 本次冲突投递的来源标记 */
  conflict_source: SourceRef | null;
  /** 差异字段名（升序） */
  differing_fields: string[];
  /** 首次投递各字段的值 */
  first_values: Record<string, string>;
  /** 本次投递各字段的值 */
  conflict_values: Record<string, string>;
  /** 冲突时刻 */
  at: string;
  /** 中文说明，直接进异常清单 */
  reason: string;
}

/** 去抖留痕事件类型 */
export type DebounceTraceType =
  | 'queue.debounce_accepted'
  | 'queue.debounce_merged'
  | 'queue.debounce_conflict';

/** 去抖留痕事件 */
export interface DebounceTraceEvent {
  type: DebounceTraceType;
  /** 事件时刻 */
  at: string;
  /** 落到哪条运行 */
  run_id: string;
  /** 标本号 */
  specimen_no: string;
  /** 批次号 */
  batch_no: string;
  /** 幂等键 */
  idempotency_key: string;
  /** 该键累计被合并次数（含本次） */
  merged_count: number;
  /** 内容指纹 */
  content_fingerprint: string;
  /** 来源标记 */
  source: SourceRef | null;
  /**
   * 首次投递的来源标记（**冲突事件才有**）。
   *
   * 冲突要把**两次**投递的出处都留着 —— 只留冲突那条，
   * 事后追不到「原来那条长什么样」，核对就无从谈起。
   */
  first_source: SourceRef | null;
  /** 差异字段名（冲突事件才有） */
  differing_fields: string[];
  /** 是否已过合并窗口（窗口外到达） */
  window_expired: boolean;
  /** 中文说明 */
  reason: string;
}

/** 留痕落点（事件流 / 日志由调用方决定，本模块不绑存储） */
export interface DebounceTraceSink {
  record(event: DebounceTraceEvent): void;
}

/** 去抖裁决结果 */
export interface DebounceOutcome {
  /** 是否被合并（true = 并入首次投递，本次不再处理） */
  merged: boolean;
  /** 是否首次到达（此前从没见过这个「批次 + 幂等键」） */
  first_delivery: boolean;
  /** 落到哪条运行（合并时是首次投递那条） */
  run_id: string;
  /** 幂等键 */
  idempotency_key: string;
  /** 批次号 */
  batch_no: string;
  /** 该键累计被合并次数（含本次） */
  merged_count: number;
  /** 是否已过合并窗口（窗口外到达：不再合并，交给幂等保护） */
  window_expired: boolean;
  /** 内容不一致时的冲突详情（进异常清单） */
  conflict: DebounceConflict | null;
  /** 错误码；正常合并为 null */
  error_code: DebounceErrorCode | null;
  /** 中文说明，直接进日志与清单 */
  message: string;
}

/** 去抖异常：带错误码，异常清单可按码聚合 */
export class DebounceError extends Error {
  readonly error_code: DebounceErrorCode;

  constructor(error_code: DebounceErrorCode, message: string) {
    super(message);
    this.name = 'DebounceError';
    this.error_code = error_code;
  }
}

/** 去抖器构造参数 */
export interface DebounceOptions {
  /** 合并窗口（毫秒，默认 5000；必须为 > 0 的整数） */
  windowMs?: number;
  /** 可注入时钟（测试用固定时钟，窗口判定可复现） */
  clock?: () => string;
  /** 留痕落点 */
  sink?: DebounceTraceSink;
}

/** 窗口内记住的一条首次投递 */
interface MergeEntry {
  merge_key: string;
  idempotency_key: string;
  batch_no: string;
  specimen_no: string;
  run_id: string;
  /** 首次到达时刻 */
  first_at: string;
  /** 首次到达时刻（毫秒） */
  first_at_ms: number;
  /** 内容指纹 */
  content_fingerprint: string;
  /** 参与比对的字段 */
  content: Record<string, string>;
  /** 首次投递的来源标记 */
  source: SourceRef | null;
  /** 累计被合并次数 */
  merged_count: number;
  /** 内容不一致次数 */
  conflict_count: number;
}

/**
 * 去抖合并器。
 *
 * 一句话：**同一批次、同一幂等键、同一份内容**，在合并窗口内只处理一次。
 */
export class Debouncer {
  private readonly windowMs: number;
  private readonly clock: () => string;
  private readonly sink: DebounceTraceSink | undefined;
  /** 合并判定键 → 首次投递 */
  private readonly entries = new Map<string, MergeEntry>();
  /** 内容不一致的冲突记录（异常清单的来源） */
  private readonly conflicts: DebounceConflict[] = [];

  constructor(options: DebounceOptions = {}) {
    const window = options.windowMs ?? DEFAULT_DEBOUNCE_WINDOW_MS;
    if (!Number.isInteger(window) || window <= 0) {
      throw new DebounceError(
        DEBOUNCE_ERROR_CODES.INVALID_WINDOW,
        `合并窗口必须是 > 0 的整数毫秒：${window}`,
      );
    }
    this.windowMs = window;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.sink = options.sink;
  }

  /** 合并窗口（毫秒） */
  get window(): number {
    return this.windowMs;
  }

  /** 当前记住的首次投递条数 */
  get size(): number {
    return this.entries.size;
  }

  /**
   * 提交一条投递。
   *
   * - 首次到达 → 放行处理（`merged = false`），记一次「接收」留痕；
   * - 窗口内同键同内容 → 合并（`merged = true`），记一次「合并」留痕，**不新建运行**；
   * - 窗口内同键**内容不同** → 不合并，标「内容不一致待人工核对」进异常清单；
   * - 跨批次 / 不同标本号 / 不同结果版本 → 键不同，天然不合并；
   * - 窗口已过 → 不合并，按新一轮投递处理（写回仍由幂等保护去重）。
   *
   * 入参缺关键字段 → 抛 `DebounceError`（错误码 `DEBOUNCE_INVALID_ITEM`），
   * **不静默合并**：缺字段的投递宁可报错，也不糊进某条既有运行。
   */
  submit(delivery: DebounceDelivery): DebounceOutcome {
    const {
      batch_no: batchNo,
      idempotency_key: key,
      specimen_no: specimenNo,
      result_version: resultVersion,
      run_id: runId,
    } = delivery;

    if (!batchNo || !batchNo.trim()) {
      throw new DebounceError(DEBOUNCE_ERROR_CODES.INVALID_ITEM, '投递缺批次号，无法判定合并');
    }
    if (!key || !key.trim()) {
      throw new DebounceError(DEBOUNCE_ERROR_CODES.INVALID_ITEM, '投递缺幂等键，无法判定合并');
    }
    if (!specimenNo || !specimenNo.trim()) {
      throw new DebounceError(DEBOUNCE_ERROR_CODES.INVALID_ITEM, '投递缺标本号，无法判定合并');
    }
    if (!resultVersion || !resultVersion.trim()) {
      throw new DebounceError(DEBOUNCE_ERROR_CODES.INVALID_ITEM, '投递缺结果版本，无法判定合并');
    }
    if (!runId || !runId.trim()) {
      throw new DebounceError(DEBOUNCE_ERROR_CODES.INVALID_ITEM, '投递缺运行 ID，无法判定合并');
    }

    const at = delivery.at ?? this.clock();
    const atMs = Date.parse(at);
    const content = { ...(delivery.content ?? {}) };
    const fingerprint = delivery.content_fingerprint ?? contentFingerprint(content);
    const mergeKey = debounceMergeKey(batchNo, key);
    const entry = this.entries.get(mergeKey);

    // ---- 首次到达：放行处理 --------------------------------------------
    if (!entry) {
      this.entries.set(mergeKey, {
        merge_key: mergeKey,
        idempotency_key: key,
        batch_no: batchNo,
        specimen_no: specimenNo,
        run_id: runId,
        first_at: at,
        first_at_ms: Number.isFinite(atMs) ? atMs : 0,
        content_fingerprint: fingerprint,
        content,
        source: delivery.source ?? null,
        merged_count: 0,
        conflict_count: 0,
      });
      this.trace({
        type: 'queue.debounce_accepted',
        at,
        run_id: runId,
        specimen_no: specimenNo,
        batch_no: batchNo,
        idempotency_key: key,
        merged_count: 0,
        content_fingerprint: fingerprint,
        source: delivery.source ?? null,
        first_source: null,
        differing_fields: [],
        window_expired: false,
        reason: '首次到达，本批次该标本的处理由此条开始',
      });
      return {
        merged: false,
        first_delivery: true,
        run_id: runId,
        idempotency_key: key,
        batch_no: batchNo,
        merged_count: 0,
        window_expired: false,
        conflict: null,
        error_code: null,
        message: `首次到达（批次 ${batchNo}），本次处理该标本`,
      };
    }

    // ---- 窗口已过：按新一轮投递处理（幂等保护负责写回去重）------------
    const elapsedMs = Number.isFinite(atMs) ? atMs - entry.first_at_ms : Number.NaN;
    if (!Number.isFinite(elapsedMs) || elapsedMs > this.windowMs) {
      const previousMerged = entry.merged_count;
      entry.first_at = at;
      entry.first_at_ms = Number.isFinite(atMs) ? atMs : 0;
      entry.content_fingerprint = fingerprint;
      entry.content = content;
      entry.source = delivery.source ?? null;
      entry.merged_count = 0;
      entry.conflict_count = 0;
      this.trace({
        type: 'queue.debounce_accepted',
        at,
        run_id: runId,
        specimen_no: specimenNo,
        batch_no: batchNo,
        idempotency_key: key,
        merged_count: 0,
        content_fingerprint: fingerprint,
        source: delivery.source ?? null,
        first_source: null,
        differing_fields: [],
        window_expired: true,
        reason: `合并窗口（${this.windowMs}ms）已过，按新一轮投递处理（此前窗口内合并 ${previousMerged} 次）`,
      });
      return {
        merged: false,
        first_delivery: false,
        run_id: runId,
        idempotency_key: key,
        batch_no: batchNo,
        merged_count: 0,
        window_expired: true,
        conflict: null,
        error_code: null,
        message: `合并窗口已过，按新一轮投递处理（写回仍由幂等保护去重）`,
      };
    }

    // ---- 窗口内：比对内容 ----------------------------------------------
    const sameContent = entry.content_fingerprint === fingerprint;
    if (sameContent) {
      entry.merged_count += 1;
      this.trace({
        type: 'queue.debounce_merged',
        at,
        run_id: entry.run_id,
        specimen_no: specimenNo,
        batch_no: batchNo,
        idempotency_key: key,
        merged_count: entry.merged_count,
        content_fingerprint: fingerprint,
        source: delivery.source ?? null,
        first_source: null,
        differing_fields: [],
        window_expired: false,
        reason: `同批次（${batchNo}）重复投递，第 ${entry.merged_count} 次并入首次投递，只处理一次`,
      });
      return {
        merged: true,
        first_delivery: false,
        run_id: entry.run_id,
        idempotency_key: key,
        batch_no: batchNo,
        merged_count: entry.merged_count,
        window_expired: false,
        conflict: null,
        error_code: null,
        message: `并入首次投递（累计合并 ${entry.merged_count} 次），本次不再处理`,
      };
    }

    // ---- 窗口内但内容不同：不合并，标「内容不一致待人工核对」----------
    const differing = differingFields(entry.content, content);
    const conflict: DebounceConflict = {
      error_code: DEBOUNCE_ERROR_CODES.CONTENT_MISMATCH,
      idempotency_key: key,
      specimen_no: specimenNo,
      batch_no: batchNo,
      first_source: entry.source,
      conflict_source: delivery.source ?? null,
      differing_fields: differing,
      first_values: { ...entry.content },
      conflict_values: { ...content },
      at,
      reason: `同批次（${batchNo}）重复投递但内容不一致（${differing.join('、') || '字段集合不同'}），待人工核对，不合并`,
    };
    entry.conflict_count += 1;
    this.conflicts.push(conflict);
    this.trace({
      type: 'queue.debounce_conflict',
      at,
      run_id: entry.run_id,
      specimen_no: specimenNo,
      batch_no: batchNo,
      idempotency_key: key,
      merged_count: entry.merged_count,
      content_fingerprint: fingerprint,
      source: delivery.source ?? null,
      first_source: entry.source,
      differing_fields: differing,
      window_expired: false,
      reason: conflict.reason,
    });
    return {
      merged: false,
      first_delivery: false,
      run_id: entry.run_id,
      idempotency_key: key,
      batch_no: batchNo,
      merged_count: entry.merged_count,
      window_expired: false,
      conflict,
      error_code: DEBOUNCE_ERROR_CODES.CONTENT_MISMATCH,
      message: conflict.reason,
    };
  }

  /** 内容不一致的冲突记录（《标本流转异常清单》的一条一条） */
  anomalies(): DebounceConflict[] {
    return this.conflicts.map((conflict) => ({ ...conflict }));
  }

  /** 内容不一致的条数 */
  conflictCount(): number {
    return this.conflicts.length;
  }

  /** 取某条合并判定键的首次投递 */
  get(mergeKey: string): MergeEntry | null {
    const entry = this.entries.get(mergeKey);
    return entry ? { ...entry, content: { ...entry.content } } : null;
  }

  /** 某条标本在本批次被合并的次数 */
  mergedCount(batchNo: string, key: string): number {
    return this.entries.get(debounceMergeKey(batchNo, key))?.merged_count ?? 0;
  }

  /** 全部首次投递（按首次到达先后） */
  list(): MergeEntry[] {
    return [...this.entries.values()].map((entry) => ({ ...entry, content: { ...entry.content } }));
  }

  /**
   * 清掉已过窗口的首次投递，返回清掉的条数。
   *
   * 冲突记录**不清** —— 它们是要进异常清单的现场证据，
   * 不能因为窗口过了就消失。
   */
  pruneExpired(at?: string): number {
    const nowMs = Date.parse(at ?? this.clock());
    if (!Number.isFinite(nowMs)) return 0;
    let removed = 0;
    for (const [mergeKey, entry] of [...this.entries.entries()]) {
      if (nowMs - entry.first_at_ms > this.windowMs) {
        this.entries.delete(mergeKey);
        removed += 1;
      }
    }
    return removed;
  }

  private trace(event: DebounceTraceEvent): void {
    if (!this.sink) return;
    this.sink.record(event);
  }
}

/**
 * 内容差异字段（升序）。
 *
 * 两侧都有的字段按值比对；只有一侧有的字段也算差异
 * （「首条有单位、重复行没有单位」同样是内容对不上）。
 */
export function differingFields(
  first: Record<string, string>,
  second: Record<string, string>,
): string[] {
  const keys = new Set([...Object.keys(first), ...Object.keys(second)]);
  const out: string[] = [];
  for (const key of [...keys].sort()) {
    const a = first[key];
    const b = second[key];
    if (a === undefined || b === undefined || a !== b) out.push(key);
  }
  return out;
}

/**
 * 把去抖留痕转成仓储事件（append-only 事件流）。
 *
 * 只有「合并」与「内容不一致」两类进事件流：
 * 「首次到达」那条由 `run.created` 承担（运行本身就是这条投递存在的凭据），
 * 再单独记一条只会把事件流灌成流水账。
 *
 * 返回 null 表示这条留痕不进事件流。
 */
export function toStoreEvent(trace: DebounceTraceEvent): NewRunEvent | null {
  if (trace.type === 'queue.debounce_accepted') return null;

  if (trace.type === 'queue.debounce_merged') {
    return {
      run_id: trace.run_id,
      type: 'queue.debounce_merged',
      payload: {
        idempotency_key: trace.idempotency_key,
        batch_no: trace.batch_no,
        merged_count: trace.merged_count,
        source: trace.source
          ? {
              source_kind: trace.source.source_kind,
              source_ref: trace.source.source_ref,
              source_line_ref: trace.source.source_line_ref,
            }
          : undefined,
        reason: trace.reason,
      },
    };
  }

  return {
    run_id: trace.run_id,
    type: 'queue.debounce_conflict',
    payload: {
      idempotency_key: trace.idempotency_key,
      batch_no: trace.batch_no,
      differing_fields: trace.differing_fields,
      source: trace.source
        ? {
            source_kind: trace.source.source_kind,
            source_ref: trace.source.source_ref,
            source_line_ref: trace.source.source_line_ref,
          }
        : undefined,
      first_source: trace.first_source
        ? {
            source_kind: trace.first_source.source_kind,
            source_ref: trace.first_source.source_ref,
            source_line_ref: trace.first_source.source_line_ref,
          }
        : undefined,
      reason: trace.reason,
    },
  };
}
