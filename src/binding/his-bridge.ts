import { ERROR_CODES, HIS_HTTP_ERROR_CODES, HIS_SQL_ERROR_CODES } from '../core/codes.ts';
import {
  bindSpecimen,
  bindingGuardOf,
  type BindingGuard,
  type BindingResult,
  type HisOrderCandidate,
  type ReportIdentity,
} from './binding.ts';

/**
 * HIS 查询 → 三元绑定的桥。
 *
 * 这一层存在的理由只有一条：**把「HIS 没答上来」和「HIS 说没有这张单」分开**。
 *
 * 两者在界面上都是「这条标本绑不上」，但处置完全不同：
 *
 * | 情况 | 真实含义 | 该谁处理 |
 * |---|---|---|
 * | HIS 明确回「没有这张单」（404 / 200 但空数组） | 标本与申请单确实对不上 | 检验科核标本（撤单？标本号错？） |
 * | HIS 超时 / 5xx / 协议错 | **取数路没走通**，压根没问到 | 信息科看接口，重试或转人工 |
 *
 * 把后者静默当成前者，组长就会去核标本 —— 而真正的原因是接口没答上来。
 * 所以桥的四种结论是分开的，**「取数失败」不产出绑定结论**（`binding` 为 null）。
 *
 * 歧义（同一标本命中多条申请单）由绑定层裁决：
 * 结论 `ambiguous` + 错误码 `BIND_ORDER_AMBIGUOUS` + 候选数，
 * 状态机那道 `reviewed` 门禁据此拒绝放行进回传队列。
 */

/** 桥的五种结论 */
export type HisBindingStatus =
  /** 绑定成立：三元齐备且互不矛盾 */
  | 'bound'
  /** HIS 明确回「没有这张标本 / 申请单」 */
  | 'not_found'
  /** 命中多条申请单：判歧义，等人工确认 */
  | 'ambiguous'
  /** 绑定不成立（材料本身的问题：缺字段 / 冲突 / 项目对不上） */
  | 'rejected'
  /** 取数路没走通：超时 / 连不上 / 5xx / 协议错 —— 不等于查无此单 */
  | 'unavailable';

export interface HisBindingOutcome {
  /** 结论 */
  status: HisBindingStatus;
  /** 绑定结论；`unavailable` 时为 null（根本没走到判定这一步） */
  binding: BindingResult | null;
  /** HIS 侧是否真的查过 */
  his_queried: boolean;
  /** HIS 查询层的错误码（取数失败时是这一族的码，不是绑定层的） */
  his_error_code: string | null;
  /** 错误码：取数失败时同 `his_error_code`；其余取绑定层的码 */
  error_code: string | null;
  /** 中文理由，直接进《标本流转异常清单》 */
  reason: string;
  /** 失败证据句（响应体摘要，已脱敏） */
  evidence_span: string | null;
  /** 候选数：歧义时 ≥2，查无此单时 0 */
  candidate_count: number;
  /** 状态机门禁凭据（`confirmed` 才能进回传队列） */
  guard: BindingGuard;
}

/**
 * 桥这一层需要的**最小结构**。
 *
 * 形态 C（HIS 只读 HTTP）与形态 C2（HIS 只读数据库视图）是同一条查询的两套协议，
 * 两者拿回来的申请单行结构相同（`orders-rows.ts` 一份实现），
 * 所以桥只认这六个字段 —— **换协议不必重写绑定层**。
 */
export interface HisOrdersBridgeInput {
  /** 是否拿到可用结果集 */
  ok: boolean;
  /** 查回的申请单行 */
  rows: readonly {
    specimen_no: string;
    order_no: string;
    patient_ref: string;
    test_codes: readonly string[];
  }[];
  /** 候选行数 */
  candidate_count: number;
  /** 取数层错误码；成功为 null */
  error_code: string | null;
  /** 中文理由 */
  reason: string;
  /** 失败证据句 */
  evidence_span: string | null;
}

/** HIS 行 → 绑定层候选行 */
export function toHisCandidates(
  rows: readonly {
    specimen_no: string;
    order_no: string;
    patient_ref: string;
    test_codes: readonly string[];
  }[],
): HisOrderCandidate[] {
  return rows.map((row) => ({
    specimen_no: row.specimen_no,
    order_no: row.order_no,
    patient_ref: row.patient_ref,
    test_codes: row.test_codes.length > 0 ? row.test_codes : undefined,
  }));
}

/**
 * 把 HIS 查询结果接到三元绑定上。
 *
 * 判定顺序：先看**查没查成**（失败就停，不进绑定判定），再看绑定结论。
 */
export function bindWithHisOrders(report: ReportIdentity, orders: HisOrdersBridgeInput): HisBindingOutcome {
  // ---- 1. 取数失败：不等同于查无此单 ---------------------------------------
  if (!orders.ok) {
    const notFound = orders.error_code === HIS_HTTP_ERROR_CODES.NOT_FOUND;
    const candidates = notFound ? [] : orders.rows;
    const hisQueried = notFound;

    // 404 是 HIS 明确回「没有这张单」，可以走绑定判定（结论就是查无此单）；
    // 其余失败压根没问到，不产出绑定结论。
    if (!notFound) {
      return {
        status: 'unavailable',
        binding: null,
        his_queried: false,
        his_error_code: orders.error_code,
        error_code: orders.error_code,
        reason: orders.reason,
        evidence_span: orders.evidence_span,
        candidate_count: 0,
        guard: 'absent',
      };
    }

    const binding = bindSpecimen({ report, his_candidates: candidates, his_queried: hisQueried });
    return {
      status: 'not_found',
      binding,
      his_queried: true,
      his_error_code: orders.error_code,
      error_code: binding.error_code ?? orders.error_code,
      reason: binding.reason,
      evidence_span: orders.evidence_span,
      candidate_count: 0,
      guard: bindingGuardOf(binding),
    };
  }

  // ---- 2. 查到了：走三元绑定 ------------------------------------------------
  const candidates = toHisCandidates(orders.rows);
  const binding = bindSpecimen({ report, his_candidates: candidates, his_queried: true });

  // 结论分五档：**「绑定不成立」不等于「查无此单」** ——
  // 缺字段 / 冲突 / 项目对不上都是标本侧的问题，与 HIS 有没有这张单无关。
  const status: HisBindingStatus = binding.conclusion === 'ambiguous'
    ? 'ambiguous'
    : binding.conclusion === 'not_found'
      ? 'not_found'
      : binding.bound
        ? 'bound'
        : 'rejected';

  return {
    status,
    binding,
    his_queried: true,
    // 取数层自己的结论（HTTP 侧成功时为 null；视图侧命中多行时为 ROWS_AMBIGUOUS）
    his_error_code: orders.error_code,
    error_code: binding.error_code,
    reason: binding.reason,
    evidence_span: binding.error_code ? binding.reason : null,
    // 候选数按 HIS 侧口径（清单「歧义 + 候选数」那一列要的是查回了几条）
    candidate_count: orders.candidate_count,
    guard: bindingGuardOf(binding),
  };
}

/** 歧义结论的清单文案（候选数 + 候选单号，供异常清单「歧义 + 候选数」一列使用） */
export function ambiguitySummary(outcome: HisBindingOutcome): string | null {
  if (outcome.status !== 'ambiguous' || !outcome.binding) return null;
  const orders = outcome.binding.candidate ? [outcome.binding.candidate.order_no] : [];
  return `歧义（${outcome.candidate_count} 条候选${orders.length > 0 ? `：${orders.join('、')}` : ''}）`;
}

/**
 * 错误码是否属于「取数路没走通」这一族（清单按族分组用）。
 *
 * **两条协议都算**：HTTP 侧的超时 / 5xx，与视图侧的没驱动 / 权限被收权 / 视图改名，
 * 都是「压根没问到 HIS」—— 与「HIS 说没有这张单」是两回事，处置人不同。
 * 混在一起的代价很具体：组长会去核标本，而真正的原因是信息科把账号收了。
 */
export function isHisUnavailableCode(code: string | null): boolean {
  if (!code) return false;
  return (
    code === HIS_HTTP_ERROR_CODES.TIMEOUT ||
    code === HIS_HTTP_ERROR_CODES.NETWORK_ERROR ||
    code === HIS_HTTP_ERROR_CODES.SERVER_ERROR ||
    code === HIS_HTTP_ERROR_CODES.RESPONSE_INVALID ||
    code === HIS_HTTP_ERROR_CODES.CLIENT_ERROR ||
    code === HIS_HTTP_ERROR_CODES.CONFIG_MISSING ||
    code === HIS_SQL_ERROR_CODES.TIMEOUT ||
    code === HIS_SQL_ERROR_CODES.NETWORK_ERROR ||
    code === HIS_SQL_ERROR_CODES.RESPONSE_INVALID ||
    code === HIS_SQL_ERROR_CODES.CONFIG_MISSING ||
    code === HIS_SQL_ERROR_CODES.DRIVER_MISSING ||
    code === HIS_SQL_ERROR_CODES.PERMISSION_DENIED ||
    code === HIS_SQL_ERROR_CODES.VIEW_NOT_FOUND ||
    code === HIS_SQL_ERROR_CODES.COLUMN_MISSING ||
    code === HIS_SQL_ERROR_CODES.CHARSET_MISMATCH
  );
}

/** 绑定层「查无此单」的错误码（与 HIS 查询层的 NOT_FOUND 区分开） */
export const BIND_NOT_FOUND_CODE = ERROR_CODES.BIND_ORDER_NOT_FOUND;
/** 绑定层「歧义」的错误码 */
export const BIND_AMBIGUOUS_CODE = ERROR_CODES.BIND_ORDER_AMBIGUOUS;
