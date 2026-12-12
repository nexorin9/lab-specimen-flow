import {
  FAILURE_BUCKET_META,
  REPLAY_ERROR_CODES,
  failureBucketOf,
  type FailureBucketKey,
} from '../core/codes.ts';
import type { RunState, SpecimenRun } from '../core/types.ts';
import { advanceState, StateTransitionError } from '../engine/state-machine.ts';
import type { PendingWriteback, RunRecord, RunRepository } from '../engine/store.ts';
import type { RunLogger } from '../engine/logger.ts';
import { OutboundClient, type OutboundAttempt } from './client.ts';
import {
  storeWritebackLedger,
  writebackResult,
  type WritebackLedger,
} from './results.ts';

/**
 * 写回失败的人工处理队列 + 单条重放。
 *
 * 这一层回答的是组长在上午回传高峰真正会问的三句话：
 *
 * 1. **「哪几条卡住了？」** —— 队列按仪器 / 错误码筛，条目就是待人工处理的那几条；
 * 2. **「为什么卡住、该找谁？」** —— 每条带分色（4xx 配置错 / 5xx 服务异常 /
 *    网络错 / 待人工核对）与处置建议，分色不同，处置的人不同；
 * 3. **「我能自己重发一次吗？」** —— 单条重放，**按当初失败的那份请求原样重发**，
 *    而且**绝不产生第二次写回**（幂等台账兜底）。
 *
 * 三条纪律：
 *
 * - **失败绝不本地标成功**：没有回执号就是没写进去，重放也一样；
 * - **重放发出去的必须是当初失败的那一份**（请求体留存在事件流里），
 *   不是事后重建的一份 —— 重建的那份可能已经变了，对不上就说不清「重放的是哪一次」；
 * - **重放前先过状态机门禁**：不是「待人工处理」态的条目不重放，
 *   审核态不通过的不重放 —— 人工放行也不能越过业务规则。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：源产品的写出只有
 * 「函数被调完」，没有回执、没有幂等键、没有失败留证、更没有重放入口，
 * **本模块为必须新建能力**。
 */

/** 人工处理队列的一行 */
export interface ManualQueueItem {
  /** 运行 ID */
  run_id: string;
  /** 标本号 */
  specimen_no: string;
  /** 申请单号 */
  order_no: string;
  /** 仪器号（队列按它筛） */
  analyzer_id: string;
  /** 项目代码 */
  test_code: string;
  /** 幂等键：{标本号}:{结果版本}（重放按它认位） */
  idempotency_key: string;
  /** 当前状态 */
  state: RunState;
  /** 失败错误码（队列按它筛） */
  error_code: string;
  /** 失败归类 */
  error_class: string;
  /** 失败分色（清单按它上色） */
  error_bucket: FailureBucketKey;
  /** 分色中文名 */
  error_bucket_label: string;
  /** 分色色值令牌名（界面按它取色，不在代码里写死颜色） */
  error_bucket_token: string;
  /** 是否值得重试 */
  retryable: boolean;
  /** 处置方 */
  owner: string;
  /** 处置建议（一句话） */
  hint: string;
  /** 已尝试次数 */
  attempts: number;
  /** 失败证据句 */
  evidence_span: string | null;
  /** 原始响应体（脱敏后） */
  raw_body: string | null;
  /** 失败时刻 */
  failed_at: string;
  /** 是否可重放（有留存的写回请求体才可重放） */
  replayable: boolean;
}

/** 队列筛选条件：三项都可为空，空 = 不筛 */
export interface ManualQueueFilter {
  /** 按仪器号筛 */
  analyzer_id?: string | null;
  /** 按失败错误码筛 */
  error_code?: string | null;
  /** 按分色筛 */
  error_bucket?: string | null;
}

/**
 * 取出待人工处理队列。
 *
 * 队列成员 = **写回失败过、还等着人工处理**的条目
 * （`pending_writeback` 有值的运行）。判据不是状态名而是「有没有留存的失败请求」，
 * 因为拒判类的「待人工处理」不可重放，混进来只会让人点了个寂寞。
 *
 * 排序按失败时刻**从早到晚**：卡得最久的排最前，组长先处理它。
 */
export function buildManualQueue(
  store: RunRepository,
  filter: ManualQueueFilter = {},
): ManualQueueItem[] {
  const items: ManualQueueItem[] = [];

  for (const record of store.list()) {
    const pending = record.pending_writeback;
    if (!pending) continue;

    const bucket = failureBucketOf(pending.error_code, pending.error_class);
    const meta = FAILURE_BUCKET_META[bucket];

    items.push({
      run_id: record.run_id,
      specimen_no: record.specimen_no,
      order_no: record.order_no,
      analyzer_id: record.analyzer_id,
      test_code: record.test_code,
      idempotency_key: pending.idempotency_key || record.idempotency_key,
      state: record.state,
      error_code: pending.error_code,
      error_class: pending.error_class,
      error_bucket: bucket,
      error_bucket_label: meta.label,
      error_bucket_token: meta.token,
      retryable: meta.retryable,
      owner: meta.owner,
      hint: meta.hint,
      attempts: pending.attempts,
      evidence_span: pending.evidence_span,
      raw_body: pending.raw_body,
      failed_at: pending.failed_at || record.last_event_at,
      replayable: Boolean(pending.request_body && pending.idempotency_key),
    });
  }

  const filtered = items.filter((item) => {
    if (filter.analyzer_id && item.analyzer_id !== filter.analyzer_id) return false;
    if (filter.error_code && item.error_code !== filter.error_code) return false;
    if (filter.error_bucket && item.error_bucket !== filter.error_bucket) return false;
    return true;
  });

  return filtered.sort(
    (a, b) => a.failed_at.localeCompare(b.failed_at) || a.run_id.localeCompare(b.run_id),
  );
}

/** 按幂等键在索引里找运行 */
export function findByIdempotencyKey(
  store: RunRepository,
  idempotencyKey: string,
): RunRecord | undefined {
  return store.list().find((record) => record.idempotency_key === idempotencyKey);
}

/** 重放参数 */
export interface ReplayOptions {
  /** 出站客户端 */
  client: OutboundClient;
  /** 事件流仓储 */
  store: RunRepository;
  /** 幂等台账；不传则用事件流台账（跨进程重启仍有效） */
  ledger?: WritebackLedger;
  /** 结构化运行日志 */
  logger?: RunLogger;
  /** 重放发起人（工号 / 姓名），进事件流留痕 */
  replayed_by?: string;
  /** 可注入的时钟 */
  clock?: () => string;
}

/** 重放结果 */
export interface ReplayOutcome {
  /** 是否真的重放了（发出了一次外发） */
  replayed: boolean;
  /** 是否被幂等拦下：这条已经成功写回过，本次**未发起外发** */
  skipped: boolean;
  /** 是否写回成功（拿到回执号才算） */
  success: boolean;
  /** 回执号 */
  receipt_no: string | null;
  /** 失败错误码 */
  error_code: string | null;
  /** 失败分色 */
  error_bucket: FailureBucketKey | null;
  /** 每次尝试的留痕 */
  attempts: OutboundAttempt[];
  /** 重放后的运行状态 */
  state: RunState;
  /** 重放未执行的原因（前置条件不满足） */
  blocked_reason: string | null;
  /** 重放未执行的错误码 */
  blocked_error_code: string | null;
}

/**
 * 单条重放。
 *
 * **幂等是这一层的底线**：同一条标本的同一版结果，无论重放几次、
 * 进程重启与否，写回 LIS 的次数都只能是 1 次。台账里有的键直接跳过，
 * 连外发都不发起 —— 「重放」不是「再写一遍」。
 */
export async function replayFailedWriteback(
  options: ReplayOptions,
  idempotencyKey: string,
): Promise<ReplayOutcome> {
  const clock = options.clock ?? (() => new Date().toISOString());
  const ledger = options.ledger ?? storeWritebackLedger(options.store);

  if (!idempotencyKey || idempotencyKey.trim() === '') {
    return blocked(options, '', REPLAY_ERROR_CODES.KEY_MISSING, '缺幂等键：无法认位这一条');
  }

  const record = findByIdempotencyKey(options.store, idempotencyKey);

  // ---- 幂等兜底：这条已经成功写回过，不发起第二次外发 ----
  if (ledger.has(idempotencyKey)) {
    const receipt = ledger.get(idempotencyKey);
    recordReplay(options, {
      runId: record?.run_id ?? '',
      idempotencyKey,
      specimenNo: record?.specimen_no ?? '',
      analyzerId: record?.analyzer_id ?? '',
      result: 'skipped',
      receiptNo: receipt?.receipt_no ?? null,
      errorCode: null,
      errorClass: null,
      errorBucket: null,
      evidenceSpan: null,
      attempts: 0,
      at: clock(),
    });
    return {
      replayed: false,
      skipped: true,
      success: true,
      receipt_no: receipt?.receipt_no ?? null,
      error_code: null,
      error_bucket: null,
      attempts: [],
      state: record?.state ?? '已回传',
      blocked_reason: null,
      blocked_error_code: null,
    };
  }

  if (!record) {
    return blocked(
      options,
      idempotencyKey,
      REPLAY_ERROR_CODES.NOT_FOUND,
      '按幂等键找不到这一条',
    );
  }
  if (record.state !== '待人工处理') {
    return blocked(
      options,
      idempotencyKey,
      REPLAY_ERROR_CODES.STATE_INVALID,
      `该条当前是「${record.state}」，只有「待人工处理」的条目才可重放`,
      record.run_id,
      record.state,
    );
  }
  const pending = record.pending_writeback;
  if (!pending || !pending.request_body || !pending.idempotency_key) {
    return blocked(
      options,
      idempotencyKey,
      REPLAY_ERROR_CODES.NO_PENDING_REQUEST,
      '这条没有留存的写回请求体，无从重放',
      record.run_id,
      record.state,
    );
  }

  const run = runFromPending(record, pending);

  // ---- 人工放行：待人工处理 → 回传中（门禁照旧，程序不得越过业务规则）----
  try {
    advanceState(run, '回传中', {
      actor: 'human',
      result_status: run.result_status,
      binding: 'confirmed',
      reason: '人工处理完，重放写回',
    });
  } catch (error) {
    if (error instanceof StateTransitionError) {
      return blocked(
        options,
        idempotencyKey,
        REPLAY_ERROR_CODES.BLOCKED,
        `人工放行被拒：${error.message}`,
        record.run_id,
        record.state,
        error.error_code,
      );
    }
    throw error;
  }

  options.store.append({
    run_id: run.run_id,
    type: 'run.state_changed',
    payload: {
      from: '待人工处理',
      to: '回传中',
      actor: 'human',
      reason: '人工处理完，重放写回',
      error_code: '',
    },
  });

  const outcome = await writebackResult({
    client: options.client,
    run,
    ledger,
    store: options.store,
    logger: options.logger,
    clock,
  });

  const bucket = outcome.error_code
    ? failureBucketOf(outcome.error_code, outcome.error_class)
    : null;

  recordReplay(options, {
    runId: run.run_id,
    idempotencyKey,
    specimenNo: run.specimen_no,
    analyzerId: run.analyzer_id,
    result: outcome.success ? 'sent' : 'failed',
    receiptNo: outcome.receipt_no,
    errorCode: outcome.error_code,
    errorClass: outcome.error_class,
    errorBucket: bucket,
    evidenceSpan: outcome.evidence_span,
    attempts: outcome.attempts.length,
    at: clock(),
  });

  return {
    replayed: true,
    skipped: false,
    success: outcome.success,
    receipt_no: outcome.receipt_no,
    error_code: outcome.error_code,
    error_bucket: bucket,
    attempts: outcome.attempts,
    state: outcome.state,
    blocked_reason: null,
    blocked_error_code: null,
  };
}

/**
 * 由留存的失败请求重建一条运行记录。
 *
 * 用的是**当初发出去的那一份请求体**（事件流里留着的），不是事后重建的 ——
 * 重放要保证「发出去的和当初失败的是同一份」。
 * 患者标识不参与：写回请求体里本来就没有它。
 */
export function runFromPending(record: RunRecord, pending: PendingWriteback): SpecimenRun {
  const body = pending.request_body ?? {};
  const pick = (key: string, fallback: string): string => {
    const value = body[key];
    return typeof value === 'string' ? value : fallback;
  };

  return {
    run_id: record.run_id,
    specimen_no: pick('specimen_no', record.specimen_no),
    order_no: pick('order_no', record.order_no),
    patient_ref: '',
    analyzer_id: pick('analyzer_id', record.analyzer_id),
    test_code: pick('test_code', record.test_code),
    result_value: pick('result_value', record.result_value),
    unit: pick('unit', record.unit),
    ref_range: pick('ref_range', record.ref_range),
    abnormal_flag: pick('abnormal_flag', record.abnormal_flag),
    result_status: pick('result_status', record.result_status),
    sampled_at: pick('sampled_at', ''),
    reported_at: pick('reported_at', ''),
    result_version: pick('result_version', record.result_version),
    state: '待人工处理',
    attempts: record.attempts,
    timestamps: { queued_at: null, started_at: null, ended_at: null },
    steps: record.steps,
    source: record.source,
  };
}

/** 重放未执行时的返回 */
function blocked(
  options: ReplayOptions,
  idempotencyKey: string,
  errorCode: string,
  reason: string,
  runId = '',
  state: RunState = '待人工处理',
  detail?: string,
): ReplayOutcome {
  options.logger?.warn({
    event: 'outbound.replayed',
    run_id: runId,
    specimen_no: '',
    step_name: '回传',
    error_code: errorCode,
    error_class: 'replay',
    evidence_span: reason,
    message: `重放未执行：${reason}`,
  });

  if (runId) {
    recordReplay(options, {
      runId,
      idempotencyKey,
      specimenNo: '',
      analyzerId: '',
      result: 'blocked',
      receiptNo: null,
      errorCode,
      errorClass: 'replay',
      errorBucket: null,
      evidenceSpan: reason,
      attempts: 0,
      at: options.clock?.() ?? new Date().toISOString(),
    });
  }

  return {
    replayed: false,
    skipped: false,
    success: false,
    receipt_no: null,
    error_code: null,
    error_bucket: null,
    attempts: [],
    state,
    blocked_reason: detail ? `${reason}（${detail}）` : reason,
    blocked_error_code: errorCode,
  };
}

/** 重放留痕 */
function recordReplay(
  options: ReplayOptions,
  entry: {
    runId: string;
    idempotencyKey: string;
    specimenNo: string;
    analyzerId: string;
    result: 'sent' | 'skipped' | 'failed' | 'blocked';
    receiptNo: string | null;
    errorCode: string | null;
    errorClass: string | null;
    errorBucket: FailureBucketKey | null;
    evidenceSpan: string | null;
    attempts: number;
    at: string;
  },
): void {
  // 认不出归属运行的事件不落盘：事件流按运行分文件，无归属的事件无处安放。
  if (!entry.runId) return;

  options.store.append({
    run_id: entry.runId,
    type: 'outbound.replayed',
    payload: {
      specimen_no: entry.specimenNo,
      analyzer_id: entry.analyzerId,
      idempotency_key: entry.idempotencyKey,
      result: entry.result,
      receipt_no: entry.receiptNo,
      error_code: entry.errorCode,
      error_class: entry.errorClass,
      error_bucket: entry.errorBucket,
      evidence_span: entry.evidenceSpan,
      attempts: entry.attempts,
      replayed_at: entry.at,
      replayed_by: options.replayed_by ?? '',
      reason:
        entry.result === 'skipped'
          ? '已写回过，幂等拦下'
          : entry.result === 'blocked'
            ? '前置条件不满足，未外发'
            : '人工重放',
    },
  });
}
