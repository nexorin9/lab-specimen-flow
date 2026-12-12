import type { Receipt, RunState, SpecimenRun } from '../core/types.ts';
import { idempotencyKey } from '../core/ids.ts';
import {
  OUTBOUND_ERROR_CODES,
  failureBucketOf,
  type FailureBucketKey,
  type OutboundErrorClass,
} from '../core/codes.ts';
import { assertNoPatientIdentifiers } from '../core/allowlist.ts';
import { advanceState, StateTransitionError } from '../engine/state-machine.ts';
import { STEP_NAMES } from '../engine/steps.ts';
import type { RunRepository } from '../engine/store.ts';
import type { RunLogger } from '../engine/logger.ts';
import { OutboundClient, type OutboundAttempt } from './client.ts';

/**
 * 出站写回：把一条已审核的检验结果写回 LIS。
 *
 * 这一步是本产品**唯一**真正改变院内业务状态的动作 ——
 * 结果不进 LIS，临床就看不到；反过来，本地标了「已回传」而 LIS 里没有，
 * 就是一条假回执，比不回传更危险。所以这里的语义只有两条：
 *
 * 1. **拿到 LIS 回执号才算写回成功**（`receipt_no` 缺失一律判失败）；
 * 2. **失败绝不本地标成功**：重试超次转「待人工处理」，原始响应体脱敏后留存。
 *
 * 幂等：键 = `{specimen_no}:{result_version}`（见 `src/core/ids.ts`）。
 * 同一份标本的同一版结果无论投递几次、LIS 收到几次，本地只认一次回执。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：源产品的写出只有「函数被调完」，
 * **无回执、无幂等键、无错误分级**，本模块为必须新建能力。
 */

/** 回传步骤名（与运行引擎的五个具名步骤一致，见 `src/engine/steps.ts`） */
export const STEP_WRITEBACK = STEP_NAMES.SEND_BACK;

/** 结果写回端点路径 */
export const RESULTS_PATH = '/api/v1/lab/results';

/**
 * 写回请求体的字段规范。
 *
 * **只有这 12 个字段**进请求体 —— 尤其**没有** `patient_ref`：
 * 患者标识只在内存里做三元绑定用，不出本机。
 */
export const RESULT_BODY_FIELDS = [
  'specimen_no',
  'order_no',
  'test_code',
  'result_value',
  'unit',
  'ref_range',
  'abnormal_flag',
  'result_status',
  'sampled_at',
  'reported_at',
  'analyzer_id',
  'result_version',
] as const;

export type ResultBodyField = (typeof RESULT_BODY_FIELDS)[number];

/** 写回请求体 */
export type LabResultBody = Record<ResultBodyField, string | null>;

/**
 * 由运行记录构造写回请求体。
 *
 * 逐字段挑，不做对象展开 —— 展开会把 `patient_ref` 之类的字段顺手带出去。
 */
export function buildResultBody(run: SpecimenRun): LabResultBody {
  return {
    specimen_no: run.specimen_no,
    order_no: run.order_no,
    test_code: run.test_code,
    result_value: run.result_value,
    unit: run.unit,
    ref_range: run.ref_range,
    abnormal_flag: run.abnormal_flag,
    result_status: run.result_status,
    sampled_at: run.sampled_at,
    reported_at: run.reported_at,
    analyzer_id: run.analyzer_id,
    result_version: run.result_version,
  };
}

/**
 * 幂等台账：记住「哪些幂等键已经成功写回过」。
 *
 * 用途是**重放同批不产生第二次写回**。台账背后可以是内存（单次运行内），
 * 也可以是事件流仓储（跨进程重启仍然有效）。
 */
export interface WritebackLedger {
  /** 该幂等键是否已成功写回过 */
  has(key: string): boolean;
  /** 取回该幂等键对应的回执 */
  get(key: string): Receipt | null;
  /** 记下一次成功写回 */
  put(runId: string, receipt: Receipt): void;
}

/** 内存台账：单次进程内有效 */
export class MemoryWritebackLedger implements WritebackLedger {
  private readonly receipts = new Map<string, Receipt>();

  has(key: string): boolean {
    return this.receipts.has(key);
  }

  get(key: string): Receipt | null {
    return this.receipts.get(key) ?? null;
  }

  put(_runId: string, receipt: Receipt): void {
    this.receipts.set(receipt.idempotency_key, receipt);
  }
}

/**
 * 事件流台账：回执落 `receipt.recorded` 事件，进程重启后仍能查到。
 *
 * 这样「这条标本到底进没进 LIS」在崩溃恢复后依然说得清 ——
 * 幂等保护不随进程退出而失效。
 */
export function storeWritebackLedger(store: RunRepository): WritebackLedger {
  return {
    has(key: string): boolean {
      return store.list().some((record) => record.receipt?.idempotency_key === key);
    },
    get(key: string): Receipt | null {
      for (const record of store.list()) {
        if (record.receipt?.idempotency_key === key) return record.receipt;
      }
      return null;
    },
    put(runId: string, receipt: Receipt): void {
      store.append({
        run_id: runId,
        type: 'receipt.recorded',
        payload: {
          receipt_no: receipt.receipt_no,
          idempotency_key: receipt.idempotency_key,
          at: receipt.at,
        },
      });
    },
  };
}

/** 写回结果 */
export interface WritebackOutcome {
  /** 是否写回成功（拿到回执号才算） */
  success: boolean;
  /** 是否被幂等拦下：同一幂等键已写回过，本次**未发起**外发 */
  skipped: boolean;
  /** 回执；未成功为 null */
  receipt: Receipt | null;
  /** 回执号（异常清单元信息的来源） */
  receipt_no: string | null;
  /** 本次使用的幂等键 */
  idempotency_key: string;
  /** 每次尝试的留痕 */
  attempts: OutboundAttempt[];
  /** 最终错误码；成功为 null */
  error_code: string | null;
  /** 最终失败归类；成功为 null */
  error_class: OutboundErrorClass | null;
  /** 失败证据句；成功为 null */
  evidence_span: string | null;
  /** 原始响应体（脱敏后）；超次时留存供人核对 */
  raw_body: string | null;
  /** 写回后的运行状态 */
  state: RunState;
  /** 状态迁移被拒时的错误码（迁移不成不影响「回执是否拿到」这一事实） */
  state_error_code: string | null;
}

/** 写回参数 */
export interface WritebackOptions {
  /** 出站客户端 */
  client: OutboundClient;
  /** 要写回的运行记录 */
  run: SpecimenRun;
  /** 幂等台账；不传则不拦截重放（测试与一次性调用用） */
  ledger?: WritebackLedger;
  /** 事件流仓储；不传则不落事件 */
  store?: RunRepository;
  /** 结构化运行日志；给了就把原始响应体落进运行日志 */
  logger?: RunLogger;
  /** 可注入的时钟 */
  clock?: () => string;
}

/** 原始响应体落盘前的最大长度（超了截断并标注） */
export const RAW_BODY_MAX_LEN = 2000;

/** 原始响应体里混进患者标识时的替身文案 */
export const RAW_BODY_WITHHELD = '（原始响应体含患者标识，未留存）';

/**
 * 原始响应体落盘前的最后一道闸：**截断 + 患者标识检查**。
 *
 * 客户端已经把 API Key 从响应体里抹掉了（`redactSecret`），但响应体是
 * LIS 回的任意文本，里面**可能带患者信息**（有的网关会把整个上下文回显出来）。
 * 落盘前再查一遍：命中就把原文换掉，**并明确标出「未留存」**——
 * 静默丢掉等于让人以为原始凭据还在，回头找厂商时对不上话。
 */
export function safeRawBody(
  raw: string | null | undefined,
  max = RAW_BODY_MAX_LEN,
): { text: string | null; withheld: boolean; truncated: boolean } {
  if (raw === null || raw === undefined) return { text: null, withheld: false, truncated: false };
  const flat = raw.replace(/\s+/g, ' ').trim();
  const truncated = flat.length > max;
  const clipped = truncated ? `${flat.slice(0, max)}…（已截断）` : flat;
  try {
    assertNoPatientIdentifiers({ raw_body: clipped });
  } catch {
    return { text: RAW_BODY_WITHHELD, withheld: true, truncated };
  }
  return { text: clipped, withheld: false, truncated };
}

/**
 * 证据句落盘前的同一道闸。
 *
 * 证据句是响应体的一段摘录，同样可能带患者标识。
 * 命中就换成「未留存」占位 —— 宁可少一句证据，也不能让带患者明细的句子落盘，
 * 更不能因为它让整条写回流程崩掉（失败路径最怕的就是「记录失败本身又失败」）。
 */
export function safeEvidence(
  text: string | null | undefined,
  max = 200,
): { text: string | null; withheld: boolean } {
  if (!text) return { text: null, withheld: false };
  const flat = text.replace(/\s+/g, ' ').trim();
  const clipped = flat.length > max ? `${flat.slice(0, max)}…` : flat;
  try {
    assertNoPatientIdentifiers({ evidence_span: clipped });
  } catch {
    return { text: RAW_BODY_WITHHELD, withheld: true };
  }
  return { text: clipped, withheld: false };
}

/**
 * 从响应体里取回执号。
 *
 * 只认 `receipt_no` 一个字段名 —— 字段名对不上就是协议不匹配，
 * 按「缺回执号」处理（判失败），**不**去猜 `receiptNo` / `id` 之类的别名。
 */
export function extractReceiptNo(json: unknown): string | null {
  if (typeof json !== 'object' || json === null) return null;
  const record = json as Record<string, unknown>;
  const value = record.receipt_no;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * 写回一条检验结果。
 *
 * 返回的 `success` 只由**回执号**决定，不由 HTTP 状态码决定：
 * LIS 回了 200 但没给回执号，结果就是「没写进去」。
 */
export async function writebackResult(options: WritebackOptions): Promise<WritebackOutcome> {
  const { client, run } = options;
  const clock = options.clock ?? (() => new Date().toISOString());
  const key = idempotencyKey(run.specimen_no, run.result_version);

  // ---- 幂等拦截：同一幂等键已成功写回过，不再发第二次 ----
  if (options.ledger?.has(key)) {
    const receipt = options.ledger.get(key);
    return {
      success: true,
      skipped: true,
      receipt,
      receipt_no: receipt?.receipt_no ?? null,
      idempotency_key: key,
      attempts: [],
      error_code: null,
      error_class: null,
      evidence_span: null,
      raw_body: null,
      state: run.state,
      state_error_code: null,
    };
  }

  const body = buildResultBody(run);
  const response = await client.postJson(RESULTS_PATH, body, key);

  // 每次失败的尝试都留痕（轮次 / 错误码 / 退避时长）
  recordRetries(options.store, run.run_id, response.attempts);

  if (response.ok) {
    const receiptNo = extractReceiptNo(response.json);
    if (!receiptNo) {
      // LIS 回了，但没给回执号 —— 不算写回成功，本地绝不标「已回传」
      const evidence = response.evidence_span ?? truncateBody(response.raw_body);
      recordFailure(
        options.store,
        run.run_id,
        OUTBOUND_ERROR_CODES.RECEIPT_MISSING,
        'receipt',
        evidence,
        clock(),
      );
      recordWritebackFailure({
        store: options.store,
        logger: options.logger,
        run,
        body,
        idempotency_key: key,
        error_code: OUTBOUND_ERROR_CODES.RECEIPT_MISSING,
        error_class: 'receipt',
        evidence_span: evidence,
        raw_body: response.raw_body,
        attempts: response.attempts.length,
        at: clock(),
      });
      const state = moveToManualHandling(run, OUTBOUND_ERROR_CODES.RECEIPT_MISSING, evidence, options.store);
      return {
        success: false,
        skipped: false,
        receipt: null,
        receipt_no: null,
        idempotency_key: key,
        attempts: response.attempts,
        error_code: OUTBOUND_ERROR_CODES.RECEIPT_MISSING,
        error_class: 'receipt',
        evidence_span: evidence,
        raw_body: response.raw_body,
        state,
        state_error_code: null,
      };
    }

    const receipt: Receipt = {
      receipt_no: receiptNo,
      idempotency_key: key,
      at: clock(),
    };
    options.ledger?.put(run.run_id, receipt);
    if (options.store && !options.ledger) {
      options.store.append({
        run_id: run.run_id,
        type: 'receipt.recorded',
        payload: {
          receipt_no: receipt.receipt_no,
          idempotency_key: receipt.idempotency_key,
          at: receipt.at,
        },
      });
    }

    const { state, stateError } = moveToTransmitted(run, receiptNo, options.store);
    return {
      success: true,
      skipped: false,
      receipt,
      receipt_no: receiptNo,
      idempotency_key: key,
      attempts: response.attempts,
      error_code: null,
      error_class: null,
      evidence_span: null,
      raw_body: response.raw_body,
      state,
      state_error_code: stateError,
    };
  }

  // ---- 失败：按「值不值得重试」定最终错误码 ----
  const exhausted = response.retryable && response.attempts.length >= client.maxAttempts;
  const errorCode = exhausted
    ? OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED
    : (response.error_code ?? OUTBOUND_ERROR_CODES.NETWORK_ERROR);
  const errorClass = response.error_class ?? 'server';
  const evidence = response.evidence_span ?? truncateBody(response.raw_body);

  recordFailure(options.store, run.run_id, errorCode, errorClass, evidence, clock());
  recordWritebackFailure({
    store: options.store,
    logger: options.logger,
    run,
    body,
    idempotency_key: key,
    error_code: errorCode,
    error_class: errorClass,
    evidence_span: evidence,
    raw_body: response.raw_body,
    attempts: response.attempts.length,
    at: clock(),
  });
  const state = moveToManualHandling(run, errorCode, evidence, options.store);

  return {
    success: false,
    skipped: false,
    receipt: null,
    receipt_no: null,
    idempotency_key: key,
    attempts: response.attempts,
    error_code: errorCode,
    error_class: response.error_class ?? 'server',
    evidence_span: evidence,
    raw_body: response.raw_body,
    state,
    state_error_code: null,
  };
}

function truncateBody(raw: string | null): string | null {
  if (!raw) return null;
  const flat = raw.replace(/\s+/g, ' ').trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}

/** 写回失败留证的入参 */
export interface WritebackFailureRecord {
  /** 事件流仓储 */
  store?: RunRepository;
  /** 结构化运行日志（原始响应体落这里） */
  logger?: RunLogger;
  /** 出站的运行记录 */
  run: SpecimenRun;
  /** 当初发出的写回请求体（重放要原样重发这一份） */
  body: LabResultBody;
  /** 幂等键 */
  idempotency_key: string;
  /** 失败错误码 */
  error_code: string;
  /** 失败归类 */
  error_class: string;
  /** 失败证据句 */
  evidence_span: string | null;
  /** 原始响应体（客户端已抹掉 API Key） */
  raw_body: string | null;
  /** 已尝试次数 */
  attempts: number;
  /** 失败时刻 */
  at: string;
}

/**
 * 写回失败留证：**留请求体 + 留原始响应体 + 留分色**。
 *
 * 三样缺一不可：
 *
 * - **请求体**：重放要原样重发这一份，不是事后重建的一份；
 * - **原始响应体**：厂商工程师要的就是这份（网关错误页、回执缺失的响应），
 *   落在结构化运行日志里，异常清单一行就能点回；
 * - **分色**：4xx / 5xx / 网络错三类处置动作不同，清单按色分给不同的人。
 *
 * 原始响应体在落盘前还要过一遍患者标识检查（见 `safeRawBody`）——
 * 客户端只抹了 API Key，响应体里别的患者字段它管不了。
 */
export function recordWritebackFailure(record: WritebackFailureRecord): FailureBucketKey {
  const bucket = failureBucketOf(record.error_code, record.error_class);
  const safe = safeRawBody(record.raw_body);
  const evidence = safeEvidence(record.evidence_span);

  record.store?.append({
    run_id: record.run.run_id,
    type: 'outbound.failed',
    // 患者标识值在落盘前隐去：LIS 的错误页 / 响应体里可能把它回显出来，
    // 那段原文要留给厂商工程师，但不能带着患者标识落盘。
    patient_values: record.run.patient_ref ? [record.run.patient_ref] : [],
    payload: {
      specimen_no: record.run.specimen_no,
      order_no: record.run.order_no,
      analyzer_id: record.run.analyzer_id,
      test_code: record.run.test_code,
      idempotency_key: record.idempotency_key,
      request_body: { ...record.body },
      error_code: record.error_code,
      error_class: record.error_class,
      error_bucket: bucket,
      evidence_span: evidence.text,
      raw_body: safe.text,
      attempts: record.attempts,
      failed_at: record.at,
      reason: '写回失败，待人工处理',
    },
  });

  record.logger?.error({
    event: 'outbound.failed',
    at: record.at,
    run_id: record.run.run_id,
    specimen_no: record.run.specimen_no,
    step_name: STEP_WRITEBACK,
    error_code: record.error_code,
    error_class: record.error_class,
    evidence_span: evidence.text ?? undefined,
    raw_body: safe.text ?? undefined,
    message:
      safe.withheld || evidence.withheld
        ? `写回失败（${bucket}）：原始响应体含患者标识，未留存`
        : `写回失败（${bucket}）：已尝试 ${record.attempts} 次，待人工处理`,
  });

  return bucket;
}

/** 每次失败重试在事件流留痕（轮次 / 错误码 / 退避时长） */
function recordRetries(store: RunRepository | undefined, runId: string, attempts: OutboundAttempt[]): void {
  if (!store) return;
  for (const attempt of attempts) {
    if (!attempt.error_code) continue;
    store.append({
      run_id: runId,
      type: 'run.retried',
      payload: {
        step_name: STEP_WRITEBACK,
        attempt: attempt.attempt,
        error_code: attempt.error_code,
        error_class: attempt.error_class,
        // 证据句是响应体的摘录，可能带患者标识：落盘前过同一道闸
        evidence_span: safeEvidence(attempt.evidence_span).text,
        waited_ms: attempt.waited_ms,
        backoff_ms: attempt.backoff_ms,
      },
    });
  }
}

/** 终态失败留痕：步骤失败 + 错误码 + 原始响应体（已在客户端脱敏） */
function recordFailure(
  store: RunRepository | undefined,
  runId: string,
  errorCode: string,
  errorClass: string,
  evidence: string | null,
  endedAt: string,
): void {
  if (!store) return;
  store.append({
    run_id: runId,
    type: 'step.finished',
    payload: {
      step_name: STEP_WRITEBACK,
      step_status: 'failed',
      // 失败这一步**也有结束时刻**：没有它，异常清单的「等待时长」列
      // 对写回失败件只能显示「—」—— 而「这条卡了多久」恰恰是技术组长
      // 交班时最想先看的一个数。留空等于把最要紧的一列丢给估的。
      ended_at: endedAt,
      error_code: errorCode,
      error_class: errorClass,
      evidence_span: safeEvidence(evidence).text,
    },
  });
}

/**
 * 写回失败 → 转「待人工处理」。
 *
 * 只有当前状态是「回传中」才转；迁移被拒不抛（迁移不成不该掩盖
 * 「回执没拿到」这个更主要的事实），而是把错误码带回 outcome。
 */
function moveToManualHandling(
  run: SpecimenRun,
  errorCode: string,
  evidence: string | null,
  store: RunRepository | undefined,
): RunState {
  if (run.state !== '回传中') return run.state;
  const from = run.state;
  try {
    advanceState(run, '待人工处理', {
      actor: 'program',
      error_code: errorCode,
      evidence_span: evidence,
      reason: '写回失败，转待人工处理',
    });
    recordStateChange(store, run.run_id, from, run.state, '写回失败，转待人工处理', errorCode);
  } catch (error) {
    if (error instanceof StateTransitionError) {
      recordStateChange(store, run.run_id, from, run.state, '转待人工处理被拒', error.error_code);
    }
  }
  return run.state;
}

/** 写回成功 → 「回传中」→「已回传」（门禁：必须带回执号） */
function moveToTransmitted(
  run: SpecimenRun,
  receiptNo: string,
  store: RunRepository | undefined,
): { state: RunState; stateError: string | null } {
  if (run.state !== '回传中') return { state: run.state, stateError: null };
  const from = run.state;
  try {
    advanceState(run, '已回传', {
      actor: 'program',
      receipt_no: receiptNo,
      reason: '收到 LIS 回执号',
    });
    recordStateChange(store, run.run_id, from, run.state, '收到 LIS 回执号', null);
    return { state: run.state, stateError: null };
  } catch (error) {
    if (error instanceof StateTransitionError) {
      recordStateChange(store, run.run_id, from, run.state, '迁移到已回传被拒', error.error_code);
      return { state: run.state, stateError: error.error_code };
    }
    return { state: run.state, stateError: 'ILLEGAL_TRANSITION' };
  }
}

/** 状态变更进事件流（供事后逐条回放「谁在什么时候把这条标本推到哪一步」） */
function recordStateChange(
  store: RunRepository | undefined,
  runId: string,
  from: RunState,
  to: RunState,
  reason: string,
  errorCode: string | null,
): void {
  if (!store) return;
  store.append({
    run_id: runId,
    type: 'run.state_changed',
    payload: { from, to, actor: 'program', reason, error_code: errorCode },
  });
}
