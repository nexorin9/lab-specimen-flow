import type { EvidenceSpan, SpecimenRun, Verdict } from '../core/types.ts';
import type { NormalizedObservation } from '../adapters/types.ts';
import { redactPatientValues } from '../core/allowlist.ts';
import { bindingGuardOf, type BindingGuard, type BindingResult } from './binding.ts';

/**
 * 绑定层 → 裁决结果的转换。
 *
 * 绑定层只回答一个问题：**这条结果能不能进回传队列**。
 * 「不能」这件事怎么写进异常清单、怎么在界面上说清楚，是这一层的事：
 *
 *   - 一条带原文锚点的 `Verdict`（字段位 + 取值 + 原始段文本 + 行号）；
 *   - 一个状态机门禁凭据（`confirmed` / `ambiguous` / `absent`），
 *     让「歧义」和「压根没绑上」在状态机里走不同的路。
 *
 * 放在 `src/binding/` 而不是 `src/adjudicate/`，是为了让判定内核（任务 13）
 * 与绑定层共用同一份拒判口径 —— 同一个问题不许在两层各起一个名字。
 */

/** 生成拒判裁决所需的原文锚点上下文 */
export interface BindingAnchorContext {
  /** 原始段文本（截断到 200 字符后进锚点） */
  rawSegment: string;
  /** 原文行号（1 基） */
  line: number;
}

/**
 * 原文锚点。
 *
 * 锚点里的 `segment` 是**原始那一行** —— 仪器导出表的原始行里带着「患者标识」
 * 那一列，HL7 的 PID 段里带着 PID-3。锚点会落进事件流、再落进异常清单的
 * 「失败证据句」列，所以这里必须把患者标识的值隐去：
 * 留字段位（PID-3）、留行号，**不给值**。
 */
function anchorOf(
  result: BindingResult,
  context: BindingAnchorContext,
  patientRef: string,
): EvidenceSpan {
  const segment = context.rawSegment.length > 200 ? `${context.rawSegment.slice(0, 200)}…` : context.rawSegment;
  const patientValues = patientRef ? [patientRef] : [];
  return {
    field: result.field,
    value: redactPatientValues(result.value, patientValues),
    segment: redactPatientValues(segment, patientValues),
    line: context.line,
  };
}

/**
 * 绑定不成立 → 拒判裁决。
 *
 * 绑定成立时**不**走这里 —— 成立与否由判定内核综合 R1 / R2 / R7 后给出结论。
 */
export function bindingRejection(
  result: BindingResult,
  run: SpecimenRun,
  context: BindingAnchorContext,
): Verdict {
  if (result.bound) {
    throw new Error('绑定成立不该走拒判路径：调用方要先判 result.bound');
  }
  return {
    run_id: run.run_id,
    specimen_no: run.specimen_no,
    order_no: run.order_no,
    test_code: run.test_code,
    verdict: 'reject',
    rule_id: result.rule_id,
    reason: result.reason,
    evidence_span: anchorOf(result, context, run.patient_ref),
    error_code: result.error_code,
  };
}

/** 绑定结论 → 状态机「已审核态」门禁凭据（转出，便于状态机侧引用同一份口径） */
export { bindingGuardOf };
export type { BindingGuard };

/**
 * 观测 → 绑定请求里的报告侧身份字段。
 *
 * 只取**已经在内存里**的字段；患者标识只在内存，落盘前由白名单剥离。
 */
export function reportIdentityOf(observation: NormalizedObservation): {
  specimen_no: string;
  order_no: string;
  patient_ref: string;
  bed_no: string;
  test_code: string;
  test_name: string;
  specimen_no_secondary: string;
  order_no_secondary: string;
  sibling_order_nos: readonly string[];
} {
  return {
    specimen_no: observation.specimen_no,
    order_no: observation.order_no,
    patient_ref: observation.patient_ref,
    bed_no: observation.bed_no,
    test_code: observation.test_code,
    test_name: observation.test_name,
    specimen_no_secondary: observation.specimen_no_secondary,
    order_no_secondary: observation.order_no_secondary,
    sibling_order_nos: observation.sibling_order_nos ?? [],
  };
}
