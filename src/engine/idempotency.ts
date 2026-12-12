import type { DuplicateSource, SourceRef } from '../core/types.ts';
import { idempotencyKey } from '../core/ids.ts';
import type { RunRecord, RunRepository } from './store.ts';

/**
 * 幂等保护：同一份标本的同一版结果，全生命周期只写回 LIS 一次。
 *
 * 院内场景（为什么这条不能靠运气）：
 *
 * - **同一批次被重复导出**：仪器导出表经常被反复导（导错了重导、换台电脑再导一次），
 *   同一个批次号的文件在投递目录里出现两份；
 * - **同一份标本从两条路同时推来**：HL7 前置机推一遍，仪器导出表也来一遍；
 * - **进程崩了又重启**：崩溃前已经把结果交给 LIS 了，重启后事件流重放，
 *   不认幂等键就会再写一次 —— LIS 里就多一条结果，临床看到两条一样的报告。
 *
 * 幂等键 = `{specimen_no}:{result_version}`（见 `src/core/ids.ts`）：
 * 同一份标本的**同一版**结果算一次；仪器复测出不同的值 → 版本不同 → 算新的一版，
 * 本来就该再写一次。
 *
 * 三条硬纪律：
 *
 * 1. **占位失败即复用，不新建**：后来的投递**挂到既有运行上**，
 *    不另起一条运行 —— 两条运行各写回一次，就是 LIS 里两条结果。
 * 2. **不静默吞掉**：重复到达要记一次「重复投递」事件，次数与来源进异常清单元信息
 *    （质控岗据此看是哪台机器在反复推同一批），但**不产生第二次出站写回**。
 * 3. **幂等保护不随进程退出而失效**：占位落进 append-only 事件流，
 *    重启后由事件流重建已用键集合（`rebuildIdempotencyIndex`）。
 *
 * 源产品侧的对应能力：源在收到 SDK 回执时按 `RequestId` 写缓冲，
 * 重复写被识别为 `state.ErrResponseAlreadyBuffered`，只计一个 `duplicate` 指标
 * （源 `pkg/connect/gateway.go:1318` 的 `bufferOutcome = "duplicate"`）——
 * **重复不报错、不覆盖、不产生第二次副作用**，只留一个计数。
 * 医院侧把它落成：**同一幂等键只落一条运行**，重复到达挂到既有运行上并留痕，
 * 次数与来源进《标本流转异常清单》供质控岗查重复来源。
 */

/** 幂等保护错误码 */
export const IDEMPOTENCY_ERROR_CODES = {
  /** 幂等键占不了位：标本号 / 结果版本 / 运行 ID 缺一不可 */
  INVALID_KEY: 'IDEMPOTENCY_INVALID_KEY',
  /** 幂等键已被占位：本次不新建运行，复用既有运行 */
  KEY_TAKEN: 'IDEMPOTENCY_KEY_TAKEN',
  /** 运行冲突：同一幂等键指向了另一条运行（仍复用既有运行，但记一条冲突） */
  RUN_CONFLICT: 'IDEMPOTENCY_RUN_CONFLICT',
} as const;

export type IdempotencyErrorCode = (typeof IDEMPOTENCY_ERROR_CODES)[keyof typeof IDEMPOTENCY_ERROR_CODES];

/** 幂等保护异常：带错误码，异常清单可按码聚合 */
export class IdempotencyError extends Error {
  readonly error_code: IdempotencyErrorCode;

  constructor(error_code: IdempotencyErrorCode, message: string) {
    super(message);
    this.name = 'IdempotencyError';
    this.error_code = error_code;
  }
}

/** 一条已占位的幂等键 */
export interface IdempotencyEntry {
  /** 幂等键：{specimen_no}:{result_version} */
  idempotency_key: string;
  /** 占住这个键的运行 ID */
  run_id: string;
  specimen_no: string;
  result_version: string;
  /** 占位时刻 */
  claimed_at: string;
  /** 重复投递次数 */
  duplicate_count: number;
  /** 每次重复到达的出处 */
  duplicate_sources: DuplicateSource[];
}

/** 占位请求 */
export interface ClaimRequest {
  /** 标本号 */
  specimen_no: string;
  /** 结果版本（由结果内容推导，见 `src/core/ids.ts`） */
  result_version: string;
  /** 要占位的运行 ID（由调用方按 `runId()` 推导） */
  run_id: string;
  /** 来源标记；重复投递时记进异常清单元信息 */
  source?: SourceRef;
}

/** 占位结果 */
export interface ClaimOutcome {
  /** 是否新建（true）还是复用既有运行（false） */
  claimed: boolean;
  /** 本次落到的运行 ID */
  run_id: string;
  /** 复用时既有运行的 ID；新建时为 null */
  existing_run_id: string | null;
  /** 本次使用的幂等键 */
  idempotency_key: string;
  /** 该键累计的重复投递次数 */
  duplicate_count: number;
  /** 错误码；占位成功为 null */
  error_code: IdempotencyErrorCode | null;
  /** 中文说明，直接进异常清单 */
  message: string;
}

/**
 * 幂等守卫：记住「哪些幂等键已经占过位」。
 *
 * **原子性口径**：占位这一步是**同步**的，中途没有 `await` ——
 * Node 的事件循环在一段同步代码里不会切走，
 * 因此同一进程内两个并发提交不可能都占位成功。
 * 桌面常驻产品是单进程（Electron 主进程承载运行引擎），
 * 进程内的并发来自「HL7 监听 / 投递目录 watcher / HIS 轮询同时把同一份标本推来」，
 * 这一层同步占位就够。
 *
 * **跨进程重启**由事件流兜底：占位随 `run.created` 落盘，
 * 重启后用 `rebuildIdempotencyIndex(store)` 重建已用键集合。
 */
export class IdempotencyGuard {
  private readonly index = new Map<string, IdempotencyEntry>();
  private readonly clock: () => string;

  constructor(options: { clock?: () => string } = {}) {
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  /**
   * 原子占位。
   *
   * 占位成功 → 返回 `claimed = true`，调用方据此建运行；
   * 占位失败 → 返回 `claimed = false` 与**既有运行的 ID**，调用方据此复用，
   * **不新建运行**，同时把重复来源记在既有运行上。
   */
  claim(request: ClaimRequest): ClaimOutcome {
    const { specimen_no, result_version, run_id } = request;
    if (!specimen_no || !result_version || !run_id) {
      return {
        claimed: false,
        run_id: run_id ?? '',
        existing_run_id: null,
        idempotency_key: '',
        duplicate_count: 0,
        error_code: IDEMPOTENCY_ERROR_CODES.INVALID_KEY,
        message: '标本号 / 结果版本 / 运行 ID 缺一不可，幂等键占不了位',
      };
    }

    const key = idempotencyKey(specimen_no, result_version);
    const existing = this.index.get(key);

    if (!existing) {
      // 原子占位：同步段内没有 await，事件循环不会切走 ——
      // 并发提交里只有一个能走到这里。
      this.index.set(key, {
        idempotency_key: key,
        run_id,
        specimen_no,
        result_version,
        claimed_at: this.clock(),
        duplicate_count: 0,
        duplicate_sources: [],
      });
      return {
        claimed: true,
        run_id,
        existing_run_id: null,
        idempotency_key: key,
        duplicate_count: 0,
        error_code: null,
        message: `已占位幂等键 ${key}（运行 ${run_id}）`,
      };
    }

    // 已被占位：挂到既有运行上，不新建运行
    existing.duplicate_count += 1;
    if (request.source) {
      existing.duplicate_sources.push({
        at: this.clock(),
        source_kind: request.source.source_kind,
        source_ref: request.source.source_ref,
        source_line_ref: request.source.source_line_ref,
      });
    }

    const conflict = existing.run_id !== run_id;
    return {
      claimed: false,
      run_id: existing.run_id,
      existing_run_id: existing.run_id,
      idempotency_key: key,
      duplicate_count: existing.duplicate_count,
      error_code: conflict
        ? IDEMPOTENCY_ERROR_CODES.RUN_CONFLICT
        : IDEMPOTENCY_ERROR_CODES.KEY_TAKEN,
      message: conflict
        ? `幂等键 ${key} 已挂在运行 ${existing.run_id} 上，本次请求的运行 ${run_id} 不另建`
        : `幂等键 ${key} 已占位（运行 ${existing.run_id}），本次为第 ${existing.duplicate_count} 次重复投递`,
    };
  }

  /** 该幂等键是否已占位 */
  has(key: string): boolean {
    return this.index.has(key);
  }

  /** 取该幂等键的占位条目 */
  get(key: string): IdempotencyEntry | null {
    const entry = this.index.get(key);
    return entry ? { ...entry, duplicate_sources: [...entry.duplicate_sources] } : null;
  }

  /** 全部已占位的键（按占位先后） */
  entries(): IdempotencyEntry[] {
    return [...this.index.values()].map((entry) => ({
      ...entry,
      duplicate_sources: [...entry.duplicate_sources],
    }));
  }

  /** 已占位的键数 */
  size(): number {
    return this.index.size;
  }

  /**
   * 从事件流重建已用键集合（跨进程重启）。
   *
   * 重建以**事件流**为准：每条运行的 `idempotency_key` 加上重复投递的次数与来源，
   * 逐字段复原崩溃前的占位状态。同一键出现多次时以**先落的那条**为准，
   * 重复次数与来源累加 —— 与运行时的累加口径一致。
   */
  restore(records: readonly RunRecord[]): void {
    for (const record of records) {
      const key =
        record.idempotency_key ||
        (record.specimen_no && record.result_version
          ? idempotencyKey(record.specimen_no, record.result_version)
          : '');
      if (!key) continue;

      const existing = this.index.get(key);
      if (existing) {
        existing.duplicate_count += record.duplicate_count;
        existing.duplicate_sources.push(...record.duplicate_sources);
        continue;
      }

      this.index.set(key, {
        idempotency_key: key,
        run_id: record.run_id,
        specimen_no: record.specimen_no,
        result_version: record.result_version,
        claimed_at: record.first_event_at,
        duplicate_count: record.duplicate_count,
        duplicate_sources: [...record.duplicate_sources],
      });
    }
  }
}

/**
 * 从事件流重建幂等守卫。
 *
 * 崩溃重启后的第一件事：把已用键集合装回来 ——
 * 不然重启一次就等于把幂等保护清零，同一批结果会被再写一次。
 */
export function rebuildIdempotencyIndex(store: RunRepository): IdempotencyGuard {
  const guard = new IdempotencyGuard({ clock: () => store.now() });
  guard.restore(store.list());
  return guard;
}

/** 认领一条标本运行的参数 */
export interface ClaimSpecimenRunOptions {
  /** 幂等守卫 */
  guard: IdempotencyGuard;
  /** 占位请求 */
  request: ClaimRequest;
  /** 事件流仓储；给了就把占位与重复投递落进事件流 */
  store?: RunRepository;
  /** `run.created` 载荷（占位成功时落进事件流） */
  run_payload?: Record<string, unknown>;
}

/**
 * 认领一条标本运行：**占位成功才建运行，占位失败复用既有运行**。
 *
 * 落盘的两件事：
 *
 * - 占位成功 → 追加 `run.created`（带幂等键），这条事件就是**持久的占位凭据**；
 * - 占位失败 → 追加 `run.duplicate_delivered`（带累计次数与来源），
 *   挂到既有运行上，**不新建运行**。
 */
export function claimSpecimenRun(options: ClaimSpecimenRunOptions): ClaimOutcome {
  const { guard, request, store } = options;
  const outcome = guard.claim(request);

  if (!store) return outcome;

  if (outcome.claimed) {
    store.append({
      run_id: outcome.run_id,
      type: 'run.created',
      payload: {
        ...(options.run_payload ?? {}),
        idempotency_key: outcome.idempotency_key,
      },
    });
    return outcome;
  }

  const payload: Record<string, unknown> = {
    idempotency_key: outcome.idempotency_key,
    duplicate_count: outcome.duplicate_count,
  };
  if (request.source) {
    payload.source = {
      source_kind: request.source.source_kind,
      source_ref: request.source.source_ref,
      source_line_ref: request.source.source_line_ref,
    };
  }
  store.append({
    run_id: outcome.run_id,
    type: 'run.duplicate_delivered',
    payload,
  });
  return outcome;
}

/**
 * 重复投递元信息（异常清单元信息的来源）。
 *
 * 质控岗在《标本流转异常清单》上看到「重复 N 次」时，
 * 靠 `duplicate_sources` 判断是哪台机器、哪个投递目录在反复推同一批。
 */
export interface DuplicateMetadata {
  /** 该标本被重复投递的次数 */
  duplicate_count: number;
  /** 每次重复到达的出处 */
  duplicate_sources: DuplicateSource[];
  /** 是否发生过重复投递 */
  has_duplicates: boolean;
}

/** 取一条运行的重复投递元信息 */
export function duplicateMetadata(record: RunRecord): DuplicateMetadata {
  return {
    duplicate_count: record.duplicate_count,
    duplicate_sources: [...record.duplicate_sources],
    has_duplicates: record.duplicate_count > 0,
  };
}
