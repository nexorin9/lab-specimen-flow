import type { CriticalChain } from '../critical/trace.ts';
import { OUTBOUND_ERROR_CODES, type OutboundErrorClass } from '../core/codes.ts';
import type { RunState } from '../core/types.ts';
import { canNotifyCritical } from '../engine/pause.ts';
import { STEP_NAMES } from '../engine/steps.ts';
import type { RunRecord, RunRepository } from '../engine/store.ts';
import { OutboundClient, type OutboundAttempt } from './client.ts';
import { extractReceiptNo, safeEvidence } from './results.ts';

/**
 * 出站写回（其二）：危急值通知。
 *
 * 这条写回与结果写回（`src/outbound/results.ts`）的最大不同是
 * **它前面有一道人工闸门**：
 *
 * 1. **无双人核对签字记录时，`/critical-values` 一次都不会被调用** ——
 *    不是「发了被拒」，是**根本没发**。这是结构性的：闸门在出站层最前面，
 *    问不过就 return，根本走不到 `client.postJson`。
 * 2. **回执语义与 `/results` 一致**：响应必须带 `receipt_no` 才算通知成功，
 *    缺回执号一律判失败，**绝不本地标成功**。
 * 3. **幂等键 = `{specimen_no}:{notice_seq}`**：同一份标本的同一次通知
 *    无论投递几次、LIS 收到几次，本地只认一次回执。
 *
 * **依据**：国卫医发〔2018〕8 号《医疗质量安全核心制度要点》
 * 第十四条（二）3「出现危急值时，出具检查、检验结果报告的部门报出前，
 * 应当双人核对并签字确认，夜间或紧急情况下可单人双次核对。」
 * —— 签字是**报出前**的动作，所以没有签字就不该有报出。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：源产品的写出只有
 * 「函数被调完」，**无回执、无幂等键、无人工前置闸门**，本模块为必须新建能力。
 */

/** 危急值通知端点路径 */
export const CRITICAL_VALUES_PATH = '/api/v1/lab/critical-values';

/** 危急值通知步骤名（与运行引擎的五个具名步骤一致，见 `src/engine/steps.ts`） */
export const STEP_CRITICAL_NOTICE = STEP_NAMES.CRITICAL_NOTICE;

/** 默认通知序号：同一份标本的第 1 次危急值通知 */
export const DEFAULT_NOTICE_SEQ = 1;

/**
 * 通知请求体的字段规范。
 *
 * **只有这 12 个字段**进请求体 —— 尤其**没有** `order_no` 与 `patient_ref`：
 * 危急值通知是「报危急值这件事」，不是「把患者资料再传一遍」；
 * 患者标识只在本机内存里做三元绑定用，不出本机。
 */
export const CRITICAL_BODY_FIELDS = [
  'specimen_no',
  'notice_seq',
  'test_code',
  'result_value',
  'unit',
  'threshold_source',
  'confirmed_by',
  'signed_at',
  'channel',
  'received_by',
  'received_at',
  'final_state',
] as const;

export type CriticalBodyField = (typeof CRITICAL_BODY_FIELDS)[number];

/** 危急值通知请求体 */
export interface CriticalNoticeBody {
  specimen_no: string;
  notice_seq: number;
  test_code: string;
  result_value: string | null;
  unit: string | null;
  /** 院内危急值清单版本行 —— 事后回溯「当时按哪一版清单判的」 */
  threshold_source: string;
  /** 双人核对确认人 */
  confirmed_by: string[];
  /** 签字时刻 */
  signed_at: string;
  /** 通知渠道（电话 / 短信 / 系统推送……） */
  channel: string | null;
  /** 接报人 */
  received_by: string | null;
  /** 接报时刻 */
  received_at: string | null;
  /** 最终状态 */
  final_state: string | null;
}

/**
 * 危急值通知的幂等键：`{specimen_no}:{notice_seq}`。
 *
 * **同一版结果的重试必须复用同一个 `notice_seq`** —— 幂等键一变，
 * LIS 那边就当成两次通知，临床上会收到两条一样的危急值。
 */
export function criticalNoticeKey(specimenNo: string, noticeSeq: number): string {
  return `${specimenNo}:${noticeSeq}`;
}

/**
 * 由运行记录与传递链构造通知请求体。
 *
 * 逐字段挑，不做对象展开 —— 展开会把 `patient_ref` 之类的字段顺手带出去。
 */
export function buildCriticalBody(
  record: RunRecord,
  noticeSeq: number,
  chain?: CriticalChain | null,
): CriticalNoticeBody {
  const pause = record.pause;
  return {
    specimen_no: record.specimen_no,
    notice_seq: noticeSeq,
    test_code: record.test_code,
    result_value: record.result_value || null,
    unit: record.unit || null,
    threshold_source: pause?.threshold_source ?? '',
    confirmed_by: [...(pause?.confirmed_by ?? [])],
    signed_at: pause?.signed_at ?? '',
    channel: chain?.channel ?? null,
    received_by: chain?.received_by ?? null,
    received_at: chain?.received_at ?? null,
    final_state: chain?.final_state ?? null,
  };
}

/**
 * 危急值通知回执记录。
 *
 * 与结果写回回执（`Receipt`）分开存 —— 两条是两件事，
 * 事后追「这条标本的回执号」时不能把通知回执与结果回执搞混。
 */
export interface CriticalNoticeRecord {
  /** LIS 侧通知回执号 */
  receipt_no: string;
  /** 幂等键：{specimen_no}:{notice_seq} */
  idempotency_key: string;
  /** 通知序号 */
  notice_seq: number;
  /** 回执时刻 */
  at: string;
  /** 标本号 */
  specimen_no: string;
  /** 依据的院内危急值清单版本行 */
  threshold_source: string;
  /** 签字时刻 */
  signed_at: string;
  /** 双人核对确认人 */
  confirmed_by: string[];
}

/**
 * 危急值通知幂等台账。
 *
 * 用途：**重放同一次通知不产生第二次外发**。
 * 台账背后可以是内存（单次运行内），也可以是事件流仓储（跨进程重启仍有效）。
 */
export interface CriticalNoticeLedger {
  /** 该幂等键是否已成功通知过 */
  has(key: string): boolean;
  /** 取回该幂等键对应的通知回执 */
  get(key: string): CriticalNoticeRecord | null;
  /** 记下一次成功的危急值通知 */
  put(runId: string, record: CriticalNoticeRecord): void;
}

/** 内存台账：单次进程内有效 */
export class MemoryCriticalNoticeLedger implements CriticalNoticeLedger {
  private readonly receipts = new Map<string, CriticalNoticeRecord>();

  has(key: string): boolean {
    return this.receipts.has(key);
  }

  get(key: string): CriticalNoticeRecord | null {
    return this.receipts.get(key) ?? null;
  }

  put(_runId: string, record: CriticalNoticeRecord): void {
    this.receipts.set(record.idempotency_key, record);
  }
}

/**
 * 事件流台账：通知回执落 `critical.notice` 事件，进程重启后仍能查到。
 *
 * 这样「这条危急值到底发出去没有、发了几次」在崩溃恢复后依然说得清 ——
 * 幂等保护不随进程退出而失效。
 */
export function storeCriticalNoticeLedger(store: RunRepository): CriticalNoticeLedger {
  return {
    has(key: string): boolean {
      return store.list().some((record) => record.critical_notice?.idempotency_key === key);
    },
    get(key: string): CriticalNoticeRecord | null {
      for (const record of store.list()) {
        const notice = record.critical_notice;
        if (notice?.idempotency_key !== key) continue;
        return {
          receipt_no: notice.receipt_no,
          idempotency_key: notice.idempotency_key,
          notice_seq: notice.notice_seq,
          at: notice.at,
          specimen_no: record.specimen_no,
          threshold_source: record.pause?.threshold_source ?? '',
          signed_at: record.pause?.signed_at ?? '',
          confirmed_by: [...(record.pause?.confirmed_by ?? [])],
        };
      }
      return null;
    },
    put(runId: string, notice: CriticalNoticeRecord): void {
      store.append({
        run_id: runId,
        type: 'critical.notice',
        payload: {
          result: 'sent',
          specimen_no: notice.specimen_no,
          notice_seq: notice.notice_seq,
          idempotency_key: notice.idempotency_key,
          receipt_no: notice.receipt_no,
          at: notice.at,
          threshold_source: notice.threshold_source,
          signed_at: notice.signed_at,
          confirmed_by: notice.confirmed_by,
        },
      });
    },
  };
}

/**
 * 下一条**新**通知的序号。
 *
 * 口径：已成功发出多少条危急值通知（按标本号计），加一。
 * 失败的**不计数** —— 所以同一次通知重试时拿到的序号不变，
 * 幂等键不变，拦得住重复通知。
 */
export function nextCriticalNoticeSeq(store: RunRepository, specimenNo: string): number {
  const sent = store
    .list()
    .filter((record) => record.specimen_no === specimenNo && record.critical_notice).length;
  return sent + 1;
}

/** 通知参数 */
export interface CriticalNotifyOptions {
  /** 出站客户端 */
  client: OutboundClient;
  /** 要通知的运行记录（含挂起记录里的双人核对签字凭据） */
  record: RunRecord;
  /** 传递链六环节（通知渠道 / 接报人 / 接报时刻 / 最终状态） */
  chain?: CriticalChain | null;
  /** 通知序号；不传取 1 */
  notice_seq?: number;
  /** 幂等台账；不传则不拦截重放（测试与一次性调用用） */
  ledger?: CriticalNoticeLedger;
  /** 事件流仓储；不传则不落事件 */
  store?: RunRepository;
  /** 可注入的时钟 */
  clock?: () => string;
}

/** 通知结果 */
export interface CriticalNotifyOutcome {
  /** 本次是否**真的发起了外发**（闸门不过 / 幂等拦下时为 false） */
  sent: boolean;
  /** 前置闸门是否放行（无双人核对签字时为 false） */
  gate_passed: boolean;
  /** 闸门错误码（未放行时） */
  gate_error_code: string | null;
  /** 闸门中文说明 */
  gate_message: string | null;
  /** 是否通知成功（拿到回执号才算） */
  success: boolean;
  /** 是否被幂等拦下：同一幂等键已通知过，本次**未发起**外发 */
  skipped: boolean;
  /** 通知回执；未成功为 null */
  receipt: CriticalNoticeRecord | null;
  /** 通知回执号（异常清单元信息的来源） */
  receipt_no: string | null;
  /** 本次使用的幂等键 */
  idempotency_key: string;
  /** 本次通知序号 */
  notice_seq: number;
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
  /** 运行状态（危急值通知**不推进**状态，这里如实回报当前状态） */
  state: RunState;
}

/**
 * 发一条危急值通知。
 *
 * 三段顺序是硬要求：**先问闸门 → 再查幂等 → 最后才发**。
 * 前两段任何一段不过，都**不发起外发**（`sent` 为 false，调用次数为 0）。
 */
export async function notifyCriticalValue(
  options: CriticalNotifyOptions,
): Promise<CriticalNotifyOutcome> {
  const { client, record } = options;
  const clock = options.clock ?? (() => new Date().toISOString());
  const noticeSeq = options.notice_seq ?? DEFAULT_NOTICE_SEQ;
  const key = criticalNoticeKey(record.specimen_no, noticeSeq);

  // ---- 第 1 段：前置闸门（无双人核对签字就一次都不发）--------------------
  const gate = canNotifyCritical(record);
  if (!gate.ok) {
    appendNoticeEvent(options, {
      result: 'blocked',
      specimen_no: record.specimen_no,
      notice_seq: noticeSeq,
      idempotency_key: key,
      error_code: gate.error_code,
      reason: gate.message,
    });
    return {
      sent: false,
      gate_passed: false,
      gate_error_code: gate.error_code,
      gate_message: gate.message,
      success: false,
      skipped: false,
      receipt: null,
      receipt_no: null,
      idempotency_key: key,
      notice_seq: noticeSeq,
      attempts: [],
      error_code: null,
      error_class: null,
      evidence_span: null,
      raw_body: null,
      state: record.state,
    };
  }

  // 通知体必须带清单版本行：没有它，事后说清「当时按哪一版清单判的」就断了
  const thresholdSource = record.pause?.threshold_source?.trim() ?? '';
  if (!thresholdSource) {
    const message = '阈值来源缺失：危急值通知须带院内危急值清单版本行';
    appendNoticeEvent(options, {
      result: 'blocked',
      specimen_no: record.specimen_no,
      notice_seq: noticeSeq,
      idempotency_key: key,
      error_code: 'THRESHOLD_SOURCE_MISSING',
      reason: message,
    });
    return {
      sent: false,
      gate_passed: false,
      gate_error_code: 'THRESHOLD_SOURCE_MISSING',
      gate_message: message,
      success: false,
      skipped: false,
      receipt: null,
      receipt_no: null,
      idempotency_key: key,
      notice_seq: noticeSeq,
      attempts: [],
      error_code: null,
      error_class: null,
      evidence_span: null,
      raw_body: null,
      state: record.state,
    };
  }

  // ---- 第 2 段：幂等拦截（同一幂等键已通知过，不再发第二次）---------------
  if (options.ledger?.has(key)) {
    const existing = options.ledger.get(key);
    return {
      sent: false,
      gate_passed: true,
      gate_error_code: null,
      gate_message: null,
      success: true,
      skipped: true,
      receipt: existing,
      receipt_no: existing?.receipt_no ?? null,
      idempotency_key: key,
      notice_seq: noticeSeq,
      attempts: [],
      error_code: null,
      error_class: null,
      evidence_span: null,
      raw_body: null,
      state: record.state,
    };
  }

  // ---- 第 3 段：真的发出去 -----------------------------------------------
  const body = buildCriticalBody(record, noticeSeq, options.chain);
  const response = await client.postJson(CRITICAL_VALUES_PATH, body, key);

  // 每次失败的尝试都留痕（轮次 / 错误码 / 退避时长）
  recordRetries(options.store, record.run_id, response.attempts);

  if (response.ok) {
    const receiptNo = extractReceiptNo(response.json);
    if (!receiptNo) {
      // LIS 回了，但没给回执号 —— 不算通知成功，绝不本地标成功
      const evidence = response.evidence_span ?? truncateBody(response.raw_body);
      appendNoticeEvent(options, {
        result: 'failed',
        specimen_no: record.specimen_no,
        notice_seq: noticeSeq,
        idempotency_key: key,
        error_code: OUTBOUND_ERROR_CODES.RECEIPT_MISSING,
        error_class: 'receipt',
        evidence_span: safeEvidence(evidence).text,
        retries: response.attempts.length,
      });
      return {
        sent: true,
        gate_passed: true,
        gate_error_code: null,
        gate_message: null,
        success: false,
        skipped: false,
        receipt: null,
        receipt_no: null,
        idempotency_key: key,
        notice_seq: noticeSeq,
        attempts: response.attempts,
        error_code: OUTBOUND_ERROR_CODES.RECEIPT_MISSING,
        error_class: 'receipt',
        evidence_span: evidence,
        raw_body: response.raw_body,
        state: record.state,
      };
    }

    const notice: CriticalNoticeRecord = {
      receipt_no: receiptNo,
      idempotency_key: key,
      notice_seq: noticeSeq,
      at: clock(),
      specimen_no: record.specimen_no,
      threshold_source: thresholdSource,
      signed_at: body.signed_at,
      confirmed_by: body.confirmed_by,
    };
    options.ledger?.put(record.run_id, notice);
    if (options.store && !options.ledger) {
      options.store.append({
        run_id: record.run_id,
        type: 'critical.notice',
        payload: {
          result: 'sent',
          specimen_no: notice.specimen_no,
          notice_seq: notice.notice_seq,
          idempotency_key: notice.idempotency_key,
          receipt_no: notice.receipt_no,
          at: notice.at,
          threshold_source: notice.threshold_source,
          signed_at: notice.signed_at,
          confirmed_by: notice.confirmed_by,
        },
      });
    }

    return {
      sent: true,
      gate_passed: true,
      gate_error_code: null,
      gate_message: null,
      success: true,
      skipped: false,
      receipt: notice,
      receipt_no: receiptNo,
      idempotency_key: key,
      notice_seq: noticeSeq,
      attempts: response.attempts,
      error_code: null,
      error_class: null,
      evidence_span: null,
      raw_body: response.raw_body,
      state: record.state,
    };
  }

  // ---- 失败：按「值不值得重试」定最终错误码 ------------------------------
  const exhausted = response.retryable && response.attempts.length >= client.maxAttempts;
  const errorCode = exhausted
    ? OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED
    : (response.error_code ?? OUTBOUND_ERROR_CODES.NETWORK_ERROR);
  const evidence = response.evidence_span ?? truncateBody(response.raw_body);

  appendNoticeEvent(options, {
    result: 'failed',
    specimen_no: record.specimen_no,
    notice_seq: noticeSeq,
    idempotency_key: key,
    error_code: errorCode,
    error_class: response.error_class ?? 'server',
    evidence_span: safeEvidence(evidence).text,
    retries: response.attempts.length,
  });

  return {
    sent: true,
    gate_passed: true,
    gate_error_code: null,
    gate_message: null,
    success: false,
    skipped: false,
    receipt: null,
    receipt_no: null,
    idempotency_key: key,
    notice_seq: noticeSeq,
    attempts: response.attempts,
    error_code: errorCode,
    error_class: response.error_class ?? 'server',
    evidence_span: evidence,
    raw_body: response.raw_body,
    state: record.state,
  };
}

function truncateBody(raw: string | null): string | null {
  if (!raw) return null;
  const flat = raw.replace(/\s+/g, ' ').trim();
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
}

/** 每次失败重试在事件流留痕（轮次 / 错误码 / 退避时长） */
function recordRetries(
  store: RunRepository | undefined,
  runId: string,
  attempts: OutboundAttempt[],
): void {
  if (!store) return;
  for (const attempt of attempts) {
    if (!attempt.error_code) continue;
    store.append({
      run_id: runId,
      type: 'run.retried',
      payload: {
        step_name: STEP_CRITICAL_NOTICE,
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

/** 危急值通知事件（发出 / 失败 / 被闸门挡下，同族事件） */
interface NoticeEventPayload extends Record<string, unknown> {
  result: 'sent' | 'failed' | 'blocked';
  specimen_no: string;
  notice_seq: number;
  idempotency_key: string;
  receipt_no?: string;
  at?: string;
  error_code?: string | null;
  error_class?: string | null;
  evidence_span?: string | null;
  retries?: number;
  threshold_source?: string;
  signed_at?: string;
  confirmed_by?: string[];
  reason?: string;
}

function appendNoticeEvent(
  options: CriticalNotifyOptions,
  payload: NoticeEventPayload,
): void {
  const store = options.store;
  if (!store) return;
  store.append({
    run_id: options.record.run_id,
    type: 'critical.notice',
    payload,
  });
}
