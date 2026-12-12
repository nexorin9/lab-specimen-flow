import type { EvidenceSpan, SpecimenRun, Verdict } from '../core/types.ts';
import type { NormalizedObservation } from '../adapters/types.ts';
import { toSpecimenRun } from '../adapters/normalize.ts';
import { RETURNABLE_STATUSES } from '../adapters/hl7/fields.ts';
import { CRITICAL_ERROR_CODES, ERROR_CODES, notFinalReason, statusConflictReason } from '../core/codes.ts';
import { redactPatientValues } from '../core/allowlist.ts';
import { ruleOf } from './rules.ts';
import {
  bindSpecimen,
  type BindingResult,
  type HisOrderCandidate,
} from '../binding/binding.ts';
import { bindingRejection, reportIdentityOf } from '../binding/reject.ts';
import { matchCriticalValue } from '../critical/match.ts';
import type { CriticalValueList } from '../critical/list.ts';
import {
  adjudicateAttribution,
  type AttributionAdjudication,
  type AttributionContext,
} from './attribution-gate.ts';
import {
  buildCriticalRecord,
  evaluateCriticalRecord,
  type CriticalChainAudit,
} from '../critical/chain.ts';
import {
  evaluateCriticalSignoff,
  type CriticalChain,
  type CriticalSignoff,
  type CriticalSignoffEvaluation,
} from '../critical/trace.ts';

/**
 * 统一裁决器。
 *
 * 一条结果要进回传队列，必须同时过三关：
 *   R2 两种身份查对方式 → R1 标本与申请单绑定 → R7 结果为已审核态 → R3/R4/R5/R6 危急值
 * 任何一关不过 → 拒判（reject）或挂起（hold），**不进回传队列**。
 *
 * 每条判定都带原文锚点（evidence_span）：落在源报文的哪一段、哪个字段、哪一行。
 *
 * R1 / R2 由绑定层（`src/binding/`）判定 —— 绑定与拒判的口径只有一份，
 * 判定内核不另写一套，免得同一个问题在两层各起一个名字、清单按码聚不出来。
 *
 * **三关的分工**：
 * - 拒判（reject）：这条**不该**回传（绑不上、没审核）。
 * - 挂起（hold）：这条**可能该**回传，但**等人**（危急值双人签字、阈值来源缺失）。
 *   挂起的标本停在「危急值待确认」，签字回执到位才推进 —— 挂起不是失败，
 *   是一条正常的业务等待。
 */

/** 错误码分层：清单可按错误码聚合（真源在 `src/core/codes.ts`，此处转出保持旧引用路径） */
export { ERROR_CODES };

/**
 * 危急值这一关的输入上下文。
 *
 * **不传这一项 = 这一关不参与**（纯结果回传判定）。
 * 传了就必须给出院内清单（或明确它读不到），判定层据此回答
 * 「这条是不是危急值、要不要挂起等人签字」。
 */
export interface CriticalContext {
  /** 院内危急值清单；null = 读不到 / 解析不了（阈值来源缺失） */
  list: CriticalValueList | null;
  /** 清单不可用的原话（加载层给的，直接进异常清单） */
  list_error?: { error_code: string; reason: string } | null;
  /** 双人核对签字记录 */
  confirmations?: readonly CriticalSignoff[];
  /** 危急值传递链六环节 */
  chain?: CriticalChain | null;
  /** 是否外送标本 */
  outsend?: boolean;
}

/**
 * 危急值这一关的结论。
 *
 * 逐条对应 R3 / R4 / R5 / R6，字段含义与 `src/critical/` 三个模块一致。
 */
export interface CriticalAdjudication {
  /** 是否命中院内危急值清单 */
  hit: boolean;
  /** 能否判定（清单不可用 / 单位不一致 / 值不是数值 → 判不了） */
  determinable: boolean;
  /** 是否**必须**做危急值判定（仪器自己标了 HH / LL） */
  required: boolean;
  /** 是否需要挂起等人 */
  hold: boolean;
  /** 院内清单版本行（写进记录行；清单不可用时为空） */
  threshold_source: string | null;
  /** 命中的阈值与侧 */
  threshold: number | null;
  side: 'low' | 'high' | null;
  /** 错误码（判不了或口径打架时） */
  error_code: string | null;
  /** 中文结论（直接进异常清单） */
  reason: string;
  /** 双人核对签字核验（R3） */
  signoff: CriticalSignoffEvaluation | null;
  /** 传递链核验（R4） */
  chain: CriticalChainAudit | null;
  /** 传递链核验（R5） */
  receipt: boolean;
  /** 阻断本次回传的规则号（放行时为空） */
  rule_id: string;
  /** 院内清单是否参与了本次判定（决定放行结论里带不带 R6） */
  list_used: boolean;
  /** 原文锚点字段位 */
  anchor_field: string;
  /** 原文锚点取值 */
  anchor_value: string;
  /** 提示（不阻断回传，但进异常清单） */
  warnings: string[];
}

export interface AdjudicateInput {
  run: SpecimenRun;
  observation: NormalizedObservation;
  /** 原文行号（用于锚点） */
  line: number;
  /** 原始段文本（用于锚点） */
  rawSegment: string;
  /** HIS 侧按标本号查回的候选申请单行（未接入 HIS 查询时留空） */
  his_candidates?: readonly HisOrderCandidate[];
  /** HIS 是否真的查过；false 表示尚未接入 HIS 查询，只做材料内自洽核对 */
  his_queried?: boolean;
  /** 危急值这一关的上下文；不传 = 这一关不参与 */
  critical?: CriticalContext;
  /**
   * 失败归因闸门（R8）的上下文；不传 / alarm 为 null = 这一关不参与。
   *
   * 任务 53 起：仪器报了告警且失败类别判不出 → 挂起转人工，不由机器自动回传
   * （依据 `tests/gold/ANNOTATION.md` §4.7 优先级表第 1 条、§8 第 9 条）。
   */
  attribution?: AttributionContext | null;
}

/** 裁决结果 + 绑定结论（下游要用绑定凭据推进状态机时取这个） */
export interface AdjudicationOutcome {
  verdict: Verdict;
  binding: BindingResult;
  /** 危急值这一关的结论（未参与时为 null） */
  critical: CriticalAdjudication | null;
  /** 失败归因闸门的结论（未参与时为 null） */
  attribution: AttributionAdjudication | null;
}

/**
 * 原文锚点。
 *
 * `segment` 是**原始那一行**：仪器导出表的原始行带着「患者标识」列，
 * 锚点会落进事件流、再落进异常清单的「失败证据句」列 ——
 * 所以患者标识的值在这里就被隐去，只留字段位与行号。
 */
function anchor(field: string, value: string, input: AdjudicateInput): EvidenceSpan {
  const patientValues = input.run.patient_ref ? [input.run.patient_ref] : [];
  const segment = input.rawSegment.length > 200 ? `${input.rawSegment.slice(0, 200)}…` : input.rawSegment;
  return {
    field,
    value: redactPatientValues(value, patientValues),
    segment: redactPatientValues(segment, patientValues),
    line: input.line,
  };
}

/**
 * 危急值这一关的裁决。
 *
 * **三条不能破的纪律**：
 *
 * 1. **阈值只认本院清单** —— 清单读不到就不出危急值判定，也不按经验阈值猜。
 * 2. **仪器标了危急（HH / LL）而我们判不了 → 挂起**，绝不按「非危急值」放行。
 *    仪器自己都觉得危急，我们没有依据推翻它，那就交给人。
 * 3. **命中即挂起等双人核对签字** —— 签字回执没到位之前，一条出站写回都不许发生。
 */
function adjudicateCritical(input: AdjudicateInput, context: CriticalContext): CriticalAdjudication {
  const { observation } = input;
  const match = matchCriticalValue(
    {
      test_code: observation.test_code,
      result_value: observation.result_value,
      unit: observation.unit,
      abnormal_flag: observation.abnormal_flag,
    },
    context.list,
    { listError: context.list_error ?? null },
  );

  const base = {
    hit: match.hit,
    determinable: match.determinable,
    required: match.required,
    threshold_source: match.threshold_source,
    threshold: match.threshold,
    side: match.side,
    signoff: null as CriticalSignoffEvaluation | null,
    chain: null as CriticalChainAudit | null,
    receipt: false,
    list_used: context.list !== null,
    anchor_field: 'OBX-5',
    anchor_value: observation.result_value,
    warnings: [] as string[],
  };

  // ---- 命中院内危急值清单 --------------------------------------------------
  if (match.hit) {
    const signoff = evaluateCriticalSignoff(context.confirmations ?? [], observation.reported_at);

    // R3：报出前须双人核对签字 —— 签字没到位就挂起
    if (!signoff.ok) {
      return {
        ...base,
        hold: true,
        error_code: CRITICAL_ERROR_CODES.SIGNOFF_PENDING,
        rule_id: 'R3',
        signoff,
        anchor_field: 'OBX-5',
        anchor_value: observation.result_value,
        reason: `${match.reason}；${signoff.reason}，挂起等双人核对签字，签字回执到位前不回传`,
      };
    }

    // 记录级核验（R4 传递链 + R5 外送送达）：
    // 合成一条危急值记录（带清单版本行），逐环节校验后给出「挂起 / 进异常清单」的结论。
    const record = buildCriticalRecord({
      run_id: input.run.run_id,
      specimen_no: input.run.specimen_no,
      order_no: input.run.order_no,
      test_code: observation.test_code,
      result_value: observation.result_value,
      unit: observation.unit,
      hit: match.hit,
      side: match.side,
      threshold: match.threshold,
      threshold_source: match.threshold_source,
      outsend: context.outsend === true,
      chain: context.chain ?? null,
      confirmations: context.confirmations ?? [],
      reported_at: observation.reported_at,
    });
    const recordEvaluation = evaluateCriticalRecord(record);
    const chain = recordEvaluation.chain;

    // R5：外送标本命中危急值 → 必须有接报记录，否则挂起不推进
    if (recordEvaluation.hold) {
      return {
        ...base,
        hold: true,
        error_code: recordEvaluation.error_code,
        rule_id: recordEvaluation.rule_id,
        signoff,
        chain,
        anchor_field: 'OBX-5',
        anchor_value: observation.result_value,
        reason: recordEvaluation.reason,
        warnings: recordEvaluation.warnings,
      };
    }

    const warnings = recordEvaluation.warnings;

    return {
      ...base,
      hold: false,
      error_code: null,
      rule_id: '',
      signoff,
      chain,
      receipt: recordEvaluation.receipt,
      warnings,
      reason: `${match.reason}；${signoff.reason}；${
        chain.complete ? '传递链六环节齐全' : `传递链不完整（缺 ${chain.missing.join('、')}），已标进异常清单`
      }，可进入回传队列`,
    };
  }

  // ---- 清单判为非危急值：正常放行（R6 参与了判定） ------------------------
  if (match.determinable) {
    return {
      ...base,
      hold: false,
      error_code: null,
      rule_id: '',
      reason: `${match.reason}，按非危急值处理，可进入回传队列`,
    };
  }

  // ---- 判不了：按错误码分流 -----------------------------------------------
  const code = match.error_code ?? CRITICAL_ERROR_CODES.THRESHOLD_SOURCE_MISSING;

  // 阈值来源缺失、而仪器又没标危急：清单缺口不拦这一条，但必须进异常清单
  if (code === CRITICAL_ERROR_CODES.THRESHOLD_SOURCE_MISSING && !match.required) {
    return {
      ...base,
      hold: false,
      error_code: null,
      rule_id: '',
      warnings: [`危急值阈值来源缺失：${match.reason}；本条仪器未标危急，按非危急值回传，缺口已进异常清单`],
      reason: `${match.reason}；本条仪器未标危急，按非危急值处理，可进入回传队列`,
    };
  }

  // 其余判不了的情形（仪器标危急但清单缺项目 / 单位不一致 / 值不是数值 /
  // 仪器与清单口径打架）：一律转人工，签字确认前不回传。
  const anchorField =
    code === CRITICAL_ERROR_CODES.UNIT_MISMATCH
      ? 'OBX-6'
      : code === CRITICAL_ERROR_CODES.FLAG_LIST_MISMATCH
        ? 'OBX-8'
        : 'OBX-5';

  return {
    ...base,
    hold: true,
    error_code: code,
    rule_id: 'R6',
    anchor_field: anchorField,
    anchor_value:
      anchorField === 'OBX-6' ? observation.unit : anchorField === 'OBX-8' ? observation.abnormal_flag : observation.result_value,
    reason: `${match.reason}，挂起转人工确认，人工确认前不回传`,
  };
}

/**
 * 裁决（含绑定结论）。
 *
 * 判定顺序：**先绑定、后审核态、最后危急值** —— 绑不上的结果连「是不是已审核态」
 * 都不必问，先告诉组长「这张条码跟哪张单对不上」才是有用的。
 */
export function adjudicateWithBinding(input: AdjudicateInput): AdjudicationOutcome {
  const { run, observation } = input;
  const base = {
    run_id: run.run_id,
    specimen_no: run.specimen_no,
    order_no: run.order_no,
    test_code: run.test_code,
  };

  // ---- 闸门零：R8 失败归因（仪器告警且失败类别判不出） ------------------------
  // 排序依据：`tests/gold/ANNOTATION.md` §4.7 错误码优先级表**第 1 条**与 §11.4
  // 第 3 条 —— 仪器报了告警 → 这次运行**没产出可用结果** → 绑定与审核态还没轮到判；
  // 归因判不出时规则号**只列 R8**，不把没走到的关卡算进去。
  //
  // 这一关只用确定性词表判定（模型不参与）：模型不可达时流水线照样跑，
  // 模型也永远无权决定一条结果要不要进 LIS（任务 35）。
  const attribution = input.attribution ? adjudicateAttribution(input.attribution) : null;

  // ---- R2 两种身份查对方式 + R1 标本与申请单绑定 ---------------------------
  const binding = bindSpecimen({
    report: reportIdentityOf(observation),
    his_candidates: input.his_candidates,
    his_queried: input.his_queried,
  });

  // 归因闸门先于绑定：告警判不出时，绑不绑得上已经不是当前要回答的问题
  if (attribution && attribution.hold) {
    return {
      binding,
      critical: null,
      attribution,
      verdict: {
        ...base,
        verdict: 'hold',
        rule_id: 'R8',
        reason: attribution.reason,
        evidence_span: {
          field: attribution.anchor_field,
          value: attribution.anchor_value,
          segment: attribution.evidence_span,
          line: input.line,
        },
        error_code: attribution.error_code,
      },
    };
  }

  if (!binding.bound) {
    return {
      binding,
      critical: null,
      attribution,
      verdict: bindingRejection(binding, run, {
        rawSegment: input.rawSegment,
        line: input.line,
      }),
    };
  }

  // ---- R1 结果唯一性：同一项目不得出现两条不同的已审核结果 ------------------
  // 被取代的同项目观测分三种，只有第三种要拒判：
  //   初步态被最终态取代（P → F）：正常；
  //   状态 / 值 / 观察时刻全同：**重复投递**，按幂等键合并成一次回传；
  //   两条都已是最终态，但值或观察时刻不同（复检 / 重跑）：**结果不唯一**，
  //   无法判定哪条是本次报出，绝不自动取第一条回传。
  const conflicting = observation.superseded.filter(
    (other) =>
      RETURNABLE_STATUSES.includes(other.status) &&
      (other.result_value !== observation.result_value || other.observed_at !== observation.observed_at),
  );
  if (conflicting.length > 0) {
    return {
      binding,
      critical: null,
      attribution,
      verdict: {
        ...base,
        verdict: 'reject',
        rule_id: 'R1',
        reason: `同一标本同一项目出现 ${conflicting.length + 1} 条已审核结果且取值或观察时刻不同（${[
          `${observation.result_value}@${observation.observed_at ?? '未知'}`,
          ...conflicting.map((other) => `${other.result_value}@${other.observed_at ?? '未知'}`),
        ].join(' / ')}），结果不唯一，须人工判定哪条有效，不得自动取第一条回传`,
        evidence_span: anchor('OBX-11', observation.result_status, input),
        error_code: ERROR_CODES.RESULT_NOT_UNIQUE,
      },
    };
  }

  // ---- R7 结果为已审核态 ---------------------------------------------------
  // 适配层已经做过报文级校验（审核态不是 F/C、OBR-25 与 OBX-11 矛盾），
  // 命中即带拒判标记过来；这里直接采信，不再重复判一遍。
  if (observation.rejection) {
    return {
      binding,
      critical: null,
      attribution,
      verdict: {
        ...base,
        verdict: 'reject',
        rule_id: observation.rejection.rule_id,
        reason: observation.rejection.reason,
        evidence_span: anchor(observation.rejection.field, observation.rejection.value, input),
        error_code: observation.rejection.code,
      },
    };
  }
  if (!RETURNABLE_STATUSES.includes(observation.result_status)) {
    return {
      binding,
      critical: null,
      attribution,
      verdict: {
        ...base,
        verdict: 'reject',
        rule_id: 'R7',
        reason: notFinalReason(observation.result_status),
        evidence_span: anchor('OBX-11', observation.result_status, input),
        error_code: ERROR_CODES.RESULT_NOT_FINAL,
      },
    };
  }
  if (
    observation.order_result_status &&
    observation.order_result_status !== observation.result_status &&
    RETURNABLE_STATUSES.includes(observation.order_result_status) === false
  ) {
    return {
      binding,
      critical: null,
      attribution,
      verdict: {
        ...base,
        verdict: 'reject',
        rule_id: 'R7',
        reason: statusConflictReason(observation.order_result_status, observation.result_status),
        evidence_span: anchor('OBR-25', observation.order_result_status, input),
        error_code: ERROR_CODES.RESULT_STATUS_CONFLICT,
      },
    };
  }
  // OBX-5 结果值为空：状态写成 F 也只是一张空报告，不能当已审核结果回传
  if (observation.result_value.trim() === '') {
    return {
      binding,
      critical: null,
      attribution,
      verdict: {
        ...base,
        verdict: 'reject',
        rule_id: 'R7',
        reason: '结果值（OBX-5）为空，缺必填字段，不能视为可回传的完整结果，须人工补录后方可回传',
        evidence_span: anchor('OBX-5', observation.result_value, input),
        error_code: ERROR_CODES.RESULT_VALUE_MISSING,
      },
    };
  }

  // ---- 第四关：危急值判定 --------------------------------------------------
  const critical = input.critical ? adjudicateCritical(input, input.critical) : null;

  if (critical && critical.hold) {
    return {
      binding,
      critical,
      attribution,
      verdict: {
        ...base,
        verdict: 'hold',
        rule_id: critical.rule_id,
        reason: critical.reason,
        evidence_span: anchor(critical.anchor_field, critical.anchor_value, input),
        error_code: critical.error_code,
        threshold_source: critical.threshold_source,
      },
    };
  }

  // ---- 全部关卡齐过 --------------------------------------------------------
  // 放行时列出**全部已满足**的规则号（拒判 / 挂起时只列阻断的那一条），
  // 这样「这条为什么判成这样」在清单上能一眼看全。
  const satisfied = ['R1', 'R2'];
  // R8 排在最前（与 §4.7 优先级表的闸门次序一致）：告警判得出时它也算已满足，
  // 让人一眼看出「这条带着告警过来的，但归因判得出，没卡住」。
  if (attribution && attribution.resolved) satisfied.unshift('R8');
  if (critical) {
    if (critical.hit) {
      satisfied.push('R3', 'R4');
      if (input.critical?.outsend === true) satisfied.push('R5');
    }
    if (critical.list_used) satisfied.push('R6');
  }
  satisfied.push('R7');
  // 规则号必须都在注册表里（ruleOf 对未登记的规则号直接抛错）——
  // 免得裁决结论里混进一个点不回依据的规则号。
  satisfied.forEach((id) => ruleOf(id));

  const criticalNote = critical
    ? critical.hit
      ? `，${critical.reason}`
      : ''
    : '';

  return {
    binding,
    critical,
    attribution,
    verdict: {
      ...base,
      verdict: 'accept',
      rule_id: satisfied.join(','),
      reason: `身份查对齐备（标本号 + 申请单号），结果状态 ${observation.result_status} 为已审核态${criticalNote}，可进入回传队列`,
      evidence_span: anchor('OBX-11', observation.result_status, input),
      error_code: null,
      threshold_source: critical?.threshold_source ?? null,
    },
  };
}

/** 裁决（只要结论，不带绑定细节） */
export function adjudicate(input: AdjudicateInput): Verdict {
  return adjudicateWithBinding(input).verdict;
}

/** 标本级裁决的输入 */
export interface SpecimenAdjudicationInput {
  /** 同一份材料里取出的全部结果观测 */
  observations: readonly NormalizedObservation[];
  /** HIS 侧按标本号查回的候选申请单行 */
  his_candidates?: readonly HisOrderCandidate[];
  /** HIS 是否真的查过 */
  his_queried?: boolean;
  /** 危急值这一关的上下文 */
  critical?: CriticalContext;
  /**
   * 失败归因闸门（R8）的上下文；不传 / alarm 为 null = 这一关不参与。
   *
   * 标本级口径：告警是**整份材料**的事（一次运行一条告警），
   * 所以同一份材料的每条观测都吃同一个上下文。
   */
  attribution?: AttributionContext | null;
  /** 取原文某一行（用于锚点）；缺省给空串 */
  rawLine?: (line: number) => string;
}

/** 标本级裁决结果 */
export interface SpecimenAdjudicationOutcome {
  /** 标本级结论（最严的那条） */
  verdict: Verdict;
  /** 逐条结论 */
  outcomes: AdjudicationOutcome[];
  /** 本标本共有几条结果观测 */
  observation_count: number;
}

/**
 * 标本级裁决：把同一份材料里的多条结果观测汇成一条标本级结论。
 *
 * **为什么要有标本级这一层**：一份材料（一份报文 / 一张导出表）里的多条观测
 * 属于**同一份标本**。只要其中一条被判拒或挂起，这条标本就不能整份回传 ——
 * 否则 LIS 里会出现「一半结果已进、一半没进」的标本，临床看到的不是一份完整报告。
 *
 * 口径：逐条裁决 → 取**最严**的一条作为标本级结论（拒判 > 挂起 > 放行）。
 */
export function adjudicateSpecimen(input: SpecimenAdjudicationInput): SpecimenAdjudicationOutcome {
  const outcomes = input.observations.map((observation) =>
    adjudicateWithBinding({
      run: toSpecimenRun(observation),
      observation,
      line: observation.source.source_line_ref,
      rawSegment: input.rawLine ? input.rawLine(observation.source.source_line_ref) : '',
      his_candidates: input.his_candidates,
      his_queried: input.his_queried,
      critical: input.critical,
      attribution: input.attribution,
    }),
  );

  const rejected = outcomes.find((outcome) => outcome.verdict.verdict === 'reject');
  const held = outcomes.find((outcome) => outcome.verdict.verdict === 'hold');
  const picked = rejected ?? held ?? outcomes[0];

  if (!picked) {
    throw new Error('标本级裁决至少要有一条观测');
  }

  const verdict: Verdict = { ...picked.verdict };
  if (outcomes.length > 1 && (rejected || held)) {
    const others = outcomes.filter((outcome) => outcome !== picked).length;
    verdict.reason = `${picked.verdict.reason}（本标本共 ${outcomes.length} 条结果，其中 ${others} 条另有结论，整份标本不回传）`;
  }

  return {
    verdict,
    outcomes,
    observation_count: outcomes.length,
  };
}
