import { CRITICAL_ERROR_CODES } from '../core/codes.ts';
import {
  CRITICAL_CHAIN_FIELDS,
  evaluateCriticalChain,
  evaluateCriticalSignoff,
  type CriticalChain,
  type CriticalChainField,
  type CriticalSignoff,
  type CriticalSignoffEvaluation,
} from './trace.ts';

/**
 * 危急值记录完整链（记录级）。
 *
 * **这个模块补的是哪一截**：`src/critical/trace.ts` 判的是「六环节有没有」，
 * 本模块判的是「**这条危急值记录本身能不能追溯**」——
 * 把命中信息、清单版本行、传递链、双人核对签字、外送送达合成**一条记录**，
 * 逐环节校验后给出两样东西：
 *
 * 1. **要不要挂起**：外送标本命中危急值却没有接报记录 → 挂起不推进（R5）；
 * 2. **要不要进异常清单**：传递链缺环节或时序倒挂 → 记一行（含缺失环节名）。
 *
 * **依据**：国卫医发〔2018〕8 号《医疗质量安全核心制度要点》第十四条 危急值报告制度：
 *
 * - （二）1「确保危急值信息准确，传递及时，信息传递各环节无缝衔接且可追溯。」
 *   → **R4**：判出 / 通知 / 渠道 / 接报时刻 / 接报人 / 最终状态 六环节逐个核。
 * - （二）4「外送的检验标本或检查项目存在危急值项目的，医院应当和相关机构协商危急值的通知方式，
 *   并建立可追溯的危急值报告流程，确保临床科室或患方能够及时接收危急值。」
 *   → **R5**：外送标记 ∧ 危急值命中 → 必须有接报记录，否则挂起不推进。
 *
 * **为什么清单版本行必须写进每条记录**：危急值阈值各院不同、还定期调整
 * （同一条 R6：清单须版本化并定期调整）。事后复盘「这条为什么判成危急」时，
 * 唯一说得清的方式是翻出**当时那一版**清单 —— 记录里没有版本行，这段追溯就断了。
 *
 * **分工**：R3（报出前双人核对签字）的挂起在裁决层判（要拿命中上下文说话），
 * 本模块负责 R4 传递链与 R5 外送送达两条，并承担**记录与异常清单元信息**的产出。
 */

/** 传递链六环节（中文名进异常清单，字段名进程序） */
export const CRITICAL_CHAIN_STEPS = CRITICAL_CHAIN_FIELDS;

/** R5 的依据条款（异常清单元信息里写清楚挂起是按哪条制度挂的） */
export const OUTSEND_BASIS = '国卫医发〔2018〕8 号 第十四条（二）4';

/** R4 的依据条款 */
export const TRACE_BASIS = '国卫医发〔2018〕8 号 第十四条（二）1';

/** 字段位 → 中文名 */
function labelOf(field: CriticalChainField): string {
  return CRITICAL_CHAIN_FIELDS.find((item) => item.key === field)?.label ?? field;
}

function isBlank(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim() === '';
}

/** 时刻解析：区分「没填」与「填了但解析不了」 */
function timeValue(value: string | null | undefined): { present: boolean; ms: number | null } {
  if (isBlank(value)) return { present: false, ms: null };
  const parsed = Date.parse(String(value));
  return { present: true, ms: Number.isNaN(parsed) ? null : parsed };
}

/**
 * 传递链的**时序**约束。
 *
 * 六环节都填了不代表链是通的 —— 「接报时刻早于通知时刻」这种记录，
 * 台账上看着齐全，逻辑上却是断的（人不可能在接到通知之前就接了报）。
 * 这类记录同样进异常清单，只是原因不是「缺环节」而是「时序倒挂」。
 */
export interface CriticalChainOrderRule {
  /** 后一个环节 */
  later: CriticalChainField;
  /** 前一个环节 */
  earlier: CriticalChainField;
  /** 倒挂时的中文说明 */
  label: string;
}

export const CRITICAL_CHAIN_ORDER_RULES: readonly CriticalChainOrderRule[] = [
  { later: 'notified_at', earlier: 'noticed_at', label: '通知时刻早于判出时刻' },
  { later: 'received_at', earlier: 'notified_at', label: '接报时刻早于通知时刻' },
  { later: 'received_at', earlier: 'noticed_at', label: '接报时刻早于判出时刻' },
];

/**
 * 传递链逐环节校验结论。
 *
 * `complete` 只看**有没有**（六环节齐不齐），`traceable` 才看**通不通**
 * （齐不齐 + 时序倒不倒挂）。两个都要留：清单上「不完整」说的是缺环节，
 * 「不可追溯」说的是时序乱了，两种病不能混成一句话。
 */
export interface CriticalChainAudit {
  /** 六环节是否齐全（只看有没有） */
  complete: boolean;
  /** 是否可追溯（齐全且时序不倒挂） */
  traceable: boolean;
  /** 缺失环节的中文名 */
  missing: string[];
  /** 缺失环节的字段名 */
  missing_fields: string[];
  /** 时序倒挂的环节说明 */
  order_violations: string[];
  /** 是否有接报记录（接报时刻 + 接报人都在才算） */
  receipt: boolean;
  /** 中文结论（直接进异常清单） */
  reason: string;
}

/**
 * 逐环节核验传递链。
 *
 * 在 `trace.ts` 的存在性判定之上补时序判定 —— 存在性只有一份口径（`trace.ts`），
 * 本模块不重写一遍，避免同一个「缺接报人」在两处各起一个名字。
 */
export function auditCriticalChain(chain: CriticalChain | null | undefined): CriticalChainAudit {
  const presence = evaluateCriticalChain(chain);
  const order_violations: string[] = [];

  for (const rule of CRITICAL_CHAIN_ORDER_RULES) {
    const later = timeValue(chain ? chain[rule.later] : null);
    const earlier = timeValue(chain ? chain[rule.earlier] : null);
    if (!later.present || !earlier.present) continue;
    if (later.ms === null) {
      order_violations.push(`${labelOf(rule.later)}无法解析`);
      continue;
    }
    if (earlier.ms === null) {
      order_violations.push(`${labelOf(rule.earlier)}无法解析`);
      continue;
    }
    if (later.ms < earlier.ms) {
      order_violations.push(rule.label);
    }
  }

  const receipt =
    !isBlank(chain ? chain.received_at : null) && !isBlank(chain ? chain.received_by : null);

  const traceable = presence.complete && order_violations.length === 0;

  let reason: string;
  if (!presence.complete) {
    reason = presence.reason;
  } else if (order_violations.length > 0) {
    reason = `危急值传递链时序异常：${order_violations.join('、')}，已标「不可追溯」进异常清单`;
  } else {
    reason = '危急值传递六环节齐全（判出 / 通知 / 渠道 / 接报时刻 / 接报人 / 最终状态）';
  }

  return {
    complete: presence.complete,
    traceable,
    missing: presence.missing,
    missing_fields: presence.missing_fields,
    order_violations,
    receipt,
    reason,
  };
}

/**
 * 一条危急值记录。
 *
 * 一条记录 = 一个标本的一个危急值结果。记录里**必须**带清单版本行，
 * 否则事后说清「当时按哪一版清单判的」做不到。
 */
export interface CriticalValueRecord {
  /** 运行 ID */
  run_id: string | null;
  /** 标本号 */
  specimen_no: string;
  /** 申请单号 */
  order_no: string | null;
  /** 项目代码 */
  test_code: string;
  /** 结果值 */
  result_value: string | null;
  /** 结果单位 */
  unit: string | null;
  /** 是否命中院内危急值清单 */
  hit: boolean;
  /** 命中侧（偏低 / 偏高） */
  side: 'low' | 'high' | null;
  /** 命中的阈值 */
  threshold: number | null;
  /** 清单版本行 —— 事后回溯「当时按哪一版清单判的」 */
  threshold_source: string | null;
  /** 是否外送标本 */
  outsend: boolean;
  /** 传递链六环节 */
  chain: CriticalChain;
  /** 双人核对签字记录 */
  confirmations: readonly CriticalSignoff[];
  /** 报出时刻（OBR-22） */
  reported_at: string | null;
}

/** 组装记录所需输入 */
export interface CriticalRecordInput {
  run_id?: string | null;
  specimen_no: string;
  order_no?: string | null;
  test_code: string;
  result_value?: string | null;
  unit?: string | null;
  hit: boolean;
  side?: 'low' | 'high' | null;
  threshold?: number | null;
  threshold_source?: string | null;
  outsend?: boolean;
  chain?: CriticalChain | null;
  confirmations?: readonly CriticalSignoff[];
  reported_at?: string | null;
}

/** 空传递链（缺环节按「没填」处理，不假装齐全） */
function emptyChain(): CriticalChain {
  return {
    noticed_at: null,
    notified_at: null,
    channel: null,
    received_at: null,
    received_by: null,
    final_state: null,
  };
}

/**
 * 组装一条危急值记录。
 *
 * 记录**不含**患者标识（姓名 / 住院号 / 身份证一律不进）——
 * 危急值台账要进早交班与周质控会，带患者明细就是事故。
 */
export function buildCriticalRecord(input: CriticalRecordInput): CriticalValueRecord {
  const chain = input.chain ?? emptyChain();
  return {
    run_id: input.run_id ?? null,
    specimen_no: input.specimen_no ?? '',
    order_no: input.order_no ?? null,
    test_code: input.test_code ?? '',
    result_value: input.result_value ?? null,
    unit: input.unit ?? null,
    hit: input.hit === true,
    side: input.side ?? null,
    threshold: input.threshold ?? null,
    threshold_source: input.threshold_source ?? null,
    outsend: input.outsend === true,
    chain: {
      noticed_at: chain.noticed_at ?? null,
      notified_at: chain.notified_at ?? null,
      channel: chain.channel ?? null,
      received_at: chain.received_at ?? null,
      received_by: chain.received_by ?? null,
      final_state: chain.final_state ?? null,
    },
    confirmations: input.confirmations ?? [],
    reported_at: input.reported_at ?? null,
  };
}

/**
 * 《标本流转异常清单》里的一条元信息。
 *
 * 字段与白名单（`src/core/allowlist.ts`）对齐，落盘前由 `stripToAllowlist` 兜底。
 */
export interface CriticalLedgerRow {
  /** 标本号 */
  specimen_no: string;
  /** 项目代码 */
  test_code: string;
  /** 失败类别（清单「失败类别」列） */
  error_class: string;
  /** 错误码（清单按码聚合） */
  error_code: string;
  /** 缺失环节中文名（逗号分隔；无缺失为空串） */
  missing_steps: string;
  /** 清单版本行 —— 事后回溯「当时按哪一版清单判的」 */
  threshold_source: string | null;
  /** 是否外送标本 */
  outsend: boolean;
  /** 中文原因 */
  reason: string;
  /** 是否阻断回传（挂起的行是 true，其余是 false） */
  blocks_release: boolean;
}

/** 记录级核验结论 */
export interface CriticalRecordEvaluation {
  /** 被核验的记录 */
  record: CriticalValueRecord;
  /** 双人核对签字核验（R3；挂起与否在裁决层判，这里给结论与依据） */
  signoff: CriticalSignoffEvaluation;
  /** 传递链逐环节校验（R4） */
  chain: CriticalChainAudit;
  /** 是否有接报记录 */
  receipt: boolean;
  /** 是否挂起不推进 */
  hold: boolean;
  /** 错误码 */
  error_code: string | null;
  /** 阻断本次回传的规则号（放行时为空） */
  rule_id: string;
  /** 中文结论 */
  reason: string;
  /** 异常清单元信息 */
  ledger_rows: CriticalLedgerRow[];
  /** 提示（不阻断回传，但进异常清单） */
  warnings: string[];
}

/**
 * 记录级核验。
 *
 * **口径**：
 * - **R4 传递链**：缺任一环节 → 标「不完整」进异常清单（含缺失环节名），
 *   **不拦回传** —— 结果可能已经报出去了，只是台账没记全，缺的是记录不是结果。
 * - **R5 外送送达**：外送标记 ∧ 危急值命中 ∧ 没有接报记录 → **挂起不推进**。
 *   外送的标本送出去就管不着了，院内没有接报记录就意味着**没人确认送达**，
 *   这时候放行等于把一条可能没人收到的危急值当成已闭环。
 */
export function evaluateCriticalRecord(record: CriticalValueRecord): CriticalRecordEvaluation {
  const signoff = evaluateCriticalSignoff(record.confirmations, record.reported_at);
  const chain = auditCriticalChain(record.chain);
  const ledger_rows: CriticalLedgerRow[] = [];
  const warnings: string[] = [];

  // ---- R4：传递链 ---------------------------------------------------------
  if (!chain.complete) {
    const reason = `危急值传递链不完整：缺 ${chain.missing.join('、')}，已标「不完整」进异常清单`;
    ledger_rows.push({
      specimen_no: record.specimen_no,
      test_code: record.test_code,
      error_class: '传递链',
      error_code: CRITICAL_ERROR_CODES.TRACE_INCOMPLETE,
      missing_steps: chain.missing.join('、'),
      threshold_source: record.threshold_source,
      outsend: record.outsend,
      reason,
      blocks_release: false,
    });
    warnings.push(reason);
  } else if (chain.order_violations.length > 0) {
    const reason = `危急值传递链时序异常：${chain.order_violations.join('、')}，已标「不可追溯」进异常清单`;
    ledger_rows.push({
      specimen_no: record.specimen_no,
      test_code: record.test_code,
      error_class: '传递链',
      error_code: CRITICAL_ERROR_CODES.TRACE_ORDER_VIOLATION,
      missing_steps: '',
      threshold_source: record.threshold_source,
      outsend: record.outsend,
      reason,
      blocks_release: false,
    });
    warnings.push(reason);
  }

  // ---- R5：外送标本送达 ---------------------------------------------------
  const outsendUndelivered = record.outsend && record.hit && !chain.receipt;
  if (outsendUndelivered) {
    const reason = `外送标本命中院内危急值清单（${record.threshold_source ?? '清单版本未记录'}），但没有接报记录（接报时刻 / 接报人），挂起不推进（${OUTSEND_BASIS}）`;
    ledger_rows.push({
      specimen_no: record.specimen_no,
      test_code: record.test_code,
      error_class: '外送送达',
      error_code: CRITICAL_ERROR_CODES.OUTSEND_RECEIPT_MISSING,
      missing_steps: chain.missing.length > 0 ? chain.missing.join('、') : '接报时刻、接报人',
      threshold_source: record.threshold_source,
      outsend: true,
      reason,
      blocks_release: true,
    });
    return {
      record,
      signoff,
      chain,
      receipt: chain.receipt,
      hold: true,
      error_code: CRITICAL_ERROR_CODES.OUTSEND_RECEIPT_MISSING,
      rule_id: 'R5',
      reason,
      ledger_rows,
      warnings,
    };
  }

  return {
    record,
    signoff,
    chain,
    receipt: chain.receipt,
    hold: false,
    error_code: null,
    rule_id: '',
    reason: chain.complete
      ? '传递链六环节齐全，可追溯'
      : '传递链不完整，已标进异常清单',
    ledger_rows,
    warnings,
  };
}

/**
 * 记录 → 异常清单元信息（对外只用这个函数，不让调用方自己拼行）。
 */
export function criticalLedgerRows(record: CriticalValueRecord): CriticalLedgerRow[] {
  return evaluateCriticalRecord(record).ledger_rows;
}
