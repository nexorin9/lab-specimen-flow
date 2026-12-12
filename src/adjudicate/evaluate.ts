/**
 * 判定内核评测（任务 30）。
 *
 * **这一步是「判得对」的唯一证据来源**：把判定内核放到人工标注的金标准上跑一遍，
 * 算出混淆矩阵与三个数（precision / recall / 拒判率），把错判逐条列出来，
 * 让规则能被证伪 —— 而不是「跑通了就算对」。
 *
 * ## 三个数的口径（本文件是唯一裁决口径）
 *
 * | 指标 | 定义 | 门槛（spec.md §6） | 为什么这么算 |
 * |---|---|---|---|
 * | precision | TP / (TP + FP)，正类 = 「可放行回传」 | ≥ 0.90 | 放行的结果里有多少是真的能放行的 —— 放错一条就进错 LIS，代价最高 |
 * | recall | TP / (TP + FN)，正类 = 「可放行回传」 | ≥ 0.85 | 该放行的结果里放行了多少 —— 拦错一条就卡一条标本 |
 * | 拒判率 | **系统判不出、必须人工定夺**的案例数 ÷ 评测案例数 | 0.15–0.40 | 过低 = 机器什么都要自己结案（歧义也猜、归因不了也编类别，等于在瞎猜）；过高 = 什么都推给人，规则太严，人成了瓶颈 |
 *
 * **「判不出、必须人工定夺」怎么算**（两类，边界写死在这张表里，不含糊）：
 *
 * 1. **挂起（hold）** —— 系统明确不结案，等人：危急值待双人核对签字（R3）、
 *    阈值来源缺失（R6）。这类一律计入拒判率。
 * 2. **机器给不出唯一结论的拒判** —— 机器无法从材料里判定谁对谁错，只能由人定夺：
 *    同标本多申请单（歧义）、报文两处标本号/申请单号打架、患者冲突、
 *    HIS 查无此单（可能同步延迟）、复检导致结果不唯一。
 *
 * 其余拒判**不计入**拒判率：它们是机器已经定性了的明确拒判（未审核、缺必填字段、
 * 以床号作标识、条码格式不合规、回报项目不在申请单上……）—— 机器判得清楚，
 * 只是一条不该过的标本，不是「判不出」。
 *
 * ## 两个评测子集与两套口径
 *
 * 金标准 81 例分两个子集，因为它们考的是**两门不同的能力**：
 *
 * - **放行判定子集（R1–R7，74 例）**：这条标本能不能回传 LIS。判定内核
 *   （`src/adjudicate/verdict.ts`）管的就是这一门。
 * - **失败归因子集（R8，7 例）**：这条标本为什么失败，失败类别判不判得出。
 *   这门能力由 ModelGateway 承担（任务 15 已建网关，任务 33/35 落地兜底与降级），
 *   任务 53 起**判定内核也接上了归因闸门**（`src/adjudicate/attribution-gate.ts`）。
 *
 * **两套口径（`EvalVersion`）**：
 *
 * | 口径 | 判定内核 | 主口径算在哪 | 用途 |
 * |---|---|---|---|
 * | **v1** | 不接入归因闸门 | 放行判定子集 | 任务 30 的历史基线，留着做前后对比 |
 * | **v2** | 接入归因闸门 | **全量（两个子集合并）** | 当前口径 —— 能力齐了还单列，等于把已落地的那门能力排除在三个数之外 |
 *
 * 两个口径跑的是**同一份金标准**，差异**只**来自归因闸门这一处；
 * v2 的三个数还须**不低于** v1（`compareWithBaseline()` 把这条口径写死在代码里）。
 *
 * ## 源产品能力与本产品落点
 *
 * 参考产品把「归一化后的运行时派生值」放进可执行对拍里逐条断言：
 * `pkg/conformance/runtime.go` 的 `Config.Runtime()` 归一化成一份运行期契约，
 * `pkg/conformance/runtime_test.go` 用 `require.Equal` 逐条锁住派生值 ——
 * 派生不出来就红，不靠人眼看。
 *
 * 本产品沿用同一套做法：把人工标注的金标准归一成同一份输入契约，
 * 逐条断言判定内核的**结论 / 错误码 / 规则号 / 原文锚点**，
 * 再把派生值（混淆矩阵、三个数、规则维度分布）落成可复核的报告文件。
 */
import { readFileSync } from 'node:fs';

import { parseOrUR01 } from '../adapters/hl7/parser.ts';
import {
  CRITICAL_LIST_ERROR_CODES,
  criticalValueListFromRows,
  type CriticalValueRow,
} from '../critical/list.ts';
import type { CriticalChain, CriticalSignoff } from '../critical/trace.ts';
import type { HisOrderCandidate } from '../binding/binding.ts';
import { RULE_IDS, parseRuleIds, ruleOf } from './rules.ts';
import { adjudicateSpecimen, type CriticalContext } from './verdict.ts';

/** 裁决结论的三种形态 */
export type VerdictKind = 'accept' | 'reject' | 'hold';

/** 金标准里的一条标注（tests/gold/cases.jsonl 的一行） */
export interface GoldCase {
  case_id: string;
  group: string;
  negative_kind: string | null;
  is_negative: boolean;
  input: {
    hl7: string;
    orders: HisOrderCandidate[];
    critical_list: CriticalValueRow[];
    critical_confirmations: CriticalSignoff[];
    critical_chain: CriticalChain | null;
    outsend_flag: boolean;
    alarm: { text: string; code: string; at: string } | null;
    analyzer_model: string | null;
    note: string;
  };
  expected_verdict: VerdictKind;
  expected_reject: boolean;
  expected_error_code: string | null;
  expected_rule_id: string;
  expected_basis: string;
  expected_attribution: string | null;
  /** 本条在金标准文件里的行号（1 基）—— 误判清单据此点回原文行 */
  gold_line: number;
}

/**
 * 「机器判不出、必须人工定夺」的拒判错误码。
 *
 * 这几个码的共同点：**机器无法从材料里判定谁对谁错**，硬判就是瞎猜。
 * 与之相对，「未审核」「缺必填字段」「条码格式不合规」这类码是材料本身不合格，
 * 机器已经定性，不是判不出。
 */
export const HUMAN_DECISION_ERROR_CODES: Record<string, string> = {
  BIND_ORDER_AMBIGUOUS: '同标本命中多条申请单，机器不自动取第一条',
  BIND_SPECIMEN_CONFLICT: '报文两处标本号不一致，哪一条对要人核',
  BIND_ORDER_CONFLICT: '报文两处申请单号不一致，哪一条对要人核',
  BIND_PATIENT_CONFLICT: '报文患者与 HIS 查回的患者不是同一人，须人工核对',
  BIND_ORDER_NOT_FOUND: 'HIS 查无此单（可能同步延迟），要人核',
  RESULT_NOT_UNIQUE: '同一项目两条已审核结果取值不同，哪条有效要人定',
};

/** 门槛（spec.md §6） */
export const EVAL_THRESHOLDS = {
  precision: 0.9,
  recall: 0.85,
  reject_rate_min: 0.15,
  reject_rate_max: 0.4,
} as const;

/**
 * 评测口径版本（任务 53 起）。
 *
 * - **v1** —— 失败归因闸门**未接入**时的判定结果（历史基线，任务 30 产出）。
 *   保留它不是为了好看，而是为了让「改规则之后到底变好了还是变坏了」有个对照物：
 *   同一份金标准、同一套口径，只换判定内核的版本。
 * - **v2** —— 当前口径：失败归因闸门已接入（`ANNOTATION.md` §4.7 优先级表第 1 条），
 *   放行判定（R1–R7）与失败归因（R8）两个子集**合并为主口径** ——
 *   能力齐了还单列，就等于把已经落地的那门能力排除在三个数之外。
 *
 * 两个口径都跑同一份金标准，差异**只**来自判定内核是否接入归因闸门。
 */
export type EvalVersion = 'v1' | 'v2';

export const EVAL_VERSION_LABELS: Record<EvalVersion, string> = {
  v1: 'v1 口径复现（失败归因闸门未接入 · 历史基线）',
  v2: 'v2 口径（当前 · 失败归因闸门已接入 · 两个子集合并为主口径）',
};

/** 单条用例的对拍结果 */
export interface CaseOutcome {
  case_id: string;
  /** 金标准文件行号（可点回原文行） */
  gold_line: number;
  group: string;
  negative_kind: string | null;
  is_negative: boolean;
  /** 评测子集：放行判定（R1–R7）/ 失败归因（R8） */
  cohort: 'release' | 'attribution';
  expected_verdict: VerdictKind;
  actual_verdict: VerdictKind;
  expected_error_code: string | null;
  actual_error_code: string | null;
  expected_rule_id: string;
  actual_rule_id: string;
  expected_rules: string[];
  actual_rules: string[];
  /** 期望有而实得没有的规则号 */
  missing_rules: string[];
  /** 实得有而期望没有的规则号 */
  extra_rules: string[];
  verdict_matched: boolean;
  error_code_matched: boolean;
  rule_matched: boolean;
  /** 三项全对才算这一例判对 */
  matched: boolean;
  /** 原文锚点：字段位 + 取值 + 段行号 + 证据句 */
  evidence: { field: string; value: string; line: number; segment: string };
  /** 是否属「机器判不出、必须人工定夺」（计入拒判率） */
  needs_human: boolean;
  /** 判定理由（中文，直接进异常清单） */
  reason: string;
  /** 标注人写的样例说明 */
  note: string;
}

/** 混淆矩阵（行 = 期望，列 = 实得） */
export type ConfusionMatrix = Record<VerdictKind, Record<VerdictKind, number>>;

/** 规则维度的误判分布 */
export interface RuleErrorStat {
  rule_id: string;
  /** 依据短标签（点回规则注册表） */
  basis_label: string;
  /** 该规则在评测里出现的案例数 */
  total: number;
  /** 其中错判的案例数 */
  errors: number;
  /** 该规则拖累的错判占比 */
  error_rate: number;
  /** 该规则上错判的用例（可点回金标准行） */
  case_ids: string[];
}

/** 三个数 + 门槛核对 */
export interface EvalMetrics {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number;
  recall: number;
  /** 拒判率 = 判不出、必须人工定夺的案例占比 */
  reject_rate: number;
  /** 附：纯挂起率（系统明确不结案的比例） */
  hold_rate: number;
  /** 附：不放行率（拒判 + 挂起的比例） */
  block_rate: number;
}

/** 评测总结果 */
export interface GoldEvaluation {
  /** 口径版本（v1 = 归因闸门未接入的历史基线；v2 = 当前口径） */
  version: EvalVersion;
  generated_at: string;
  gold_file: string;
  total_cases: number;
  cohorts: { release: number; attribution: number };
  /** 主口径的三个数（v1 = 放行判定子集；v2 = 两个子集合并） */
  metrics: EvalMetrics;
  /** 全量（含归因子集）的三个数（对照口径） */
  metrics_all: EvalMetrics;
  /** 放行判定子集（R1–R7）的三个数（任务 30 的同口径，便于前后对比） */
  metrics_release: EvalMetrics;
  /** 失败归因子集（R8）的三个数 */
  metrics_attribution: EvalMetrics;
  /** 门槛核对（主口径） */
  thresholds: {
    precision: { value: number; limit: number; pass: boolean };
    recall: { value: number; limit: number; pass: boolean };
    reject_rate: { value: number; min: number; max: number; pass: boolean };
  };
  /** 主口径的混淆矩阵 */
  matrix: ConfusionMatrix;
  /** 全量混淆矩阵 */
  matrix_all: ConfusionMatrix;
  /** 放行判定子集的混淆矩阵 */
  matrix_release: ConfusionMatrix;
  /** 失败归因子集的混淆矩阵 */
  matrix_attribution: ConfusionMatrix;
  /** 误判明细（主口径子集） */
  errors: CaseOutcome[];
  /** 归因子集逐条（v1：能力未落地，单列不混进三个数；v2：已并入主口径） */
  attribution_pending: CaseOutcome[];
  /** 归因子集里已经判对的（v2 才有意义） */
  attribution_landed: CaseOutcome[];
  /** 规则维度误判分布 */
  rule_stats: RuleErrorStat[];
  /** 拖累最多的规则 */
  worst_rule: RuleErrorStat | null;
  /** 是否全部门槛达标 */
  pass: boolean;
}

/** 与基线（v1）的逐指标对照 */
export interface BaselineComparison {
  /** 基线文件路径 */
  baseline_file: string;
  /** 基线的三个数 */
  baseline: EvalMetrics;
  /** 当前（v2）的三个数 */
  current: EvalMetrics;
  /** 逐指标：当前是否不低于基线 */
  per_metric: {
    precision: { baseline: number; current: number; not_lower: boolean };
    recall: { baseline: number; current: number; not_lower: boolean };
    reject_rate: { baseline: number; current: number; not_lower: boolean };
  };
  /** 三个数是否都不低于基线（任务 53 的验收口径） */
  not_lower: boolean;
  /** 拒判率是否仍落在门槛带内 */
  reject_rate_in_band: boolean;
}

/** 读金标准文件；每行带上它在文件里的行号（误判清单据此点回原文行） */
export function loadGoldCases(path: string): GoldCase[] {
  const raw = readFileSync(path, 'utf8');
  const cases: GoldCase[] = [];
  raw.split('\n').forEach((line, index) => {
    if (line.trim().length === 0) return;
    const parsed = JSON.parse(line) as Omit<GoldCase, 'gold_line'>;
    cases.push({ ...parsed, gold_line: index + 1 });
  });
  return cases;
}

/** 金标准样例的危急值上下文（清单行 → 清单对象；清单为空 = 读不到） */
function criticalContextOf(gold: GoldCase): CriticalContext {
  const listResult =
    gold.input.critical_list.length > 0
      ? criticalValueListFromRows(gold.input.critical_list)
      : {
          ok: false,
          list: null,
          error_code: CRITICAL_LIST_ERROR_CODES.MISSING,
          reason: '未配置院内危急值清单路径',
          decoded_with: null,
        };
  return {
    list: listResult.list,
    list_error:
      listResult.ok || listResult.error_code === null
        ? null
        : { error_code: listResult.error_code, reason: listResult.reason },
    confirmations: gold.input.critical_confirmations,
    chain: gold.input.critical_chain,
    outsend: gold.input.outsend_flag,
  };
}

/** 失败归因子集：期望规则号为 R8 的用例 */
function isAttributionCase(gold: GoldCase): boolean {
  return parseRuleIds(gold.expected_rule_id).includes('R8');
}

/** 单条用例的对拍 */
export function evaluateCase(gold: GoldCase, options: { version?: EvalVersion } = {}): CaseOutcome {
  const version = options.version ?? 'v2';
  const observations = parseOrUR01(gold.input.hl7, {
    source_kind: 'hl7',
    source_ref: `${gold.case_id}.hl7`,
    source_line_ref: 0,
  });
  const lines = gold.input.hl7.split('\r\n');

  const specimen = adjudicateSpecimen({
    observations,
    his_candidates: gold.input.orders,
    his_queried: true,
    critical: criticalContextOf(gold),
    rawLine: (line) => lines[line - 1] ?? '',
    // v1 口径不接入失败归因闸门（复现任务 30 的历史基线）；v2 接入。
    // 差异**只**来自这一处 —— 其余判定路径两个口径完全一致。
    attribution:
      version === 'v2'
        ? { alarm: gold.input.alarm, analyzer_model: gold.input.analyzer_model }
        : null,
  });

  const verdict = specimen.verdict;
  const expectedRules = parseRuleIds(gold.expected_rule_id);
  const actualRules = parseRuleIds(verdict.rule_id);
  const missingRules = expectedRules.filter((id) => !actualRules.includes(id));
  const extraRules = actualRules.filter((id) => !expectedRules.includes(id));

  const verdictMatched = verdict.verdict === gold.expected_verdict;
  const errorCodeMatched = (verdict.error_code ?? null) === gold.expected_error_code;
  const ruleMatched =
    missingRules.length === 0 && extraRules.length === 0 && expectedRules.length === actualRules.length;

  const needsHuman =
    verdict.verdict === 'hold' ||
    (verdict.verdict === 'reject' &&
      verdict.error_code !== null &&
      verdict.error_code in HUMAN_DECISION_ERROR_CODES);

  return {
    case_id: gold.case_id,
    gold_line: gold.gold_line,
    group: gold.group,
    negative_kind: gold.negative_kind,
    is_negative: gold.is_negative,
    cohort: isAttributionCase(gold) ? 'attribution' : 'release',
    expected_verdict: gold.expected_verdict,
    actual_verdict: verdict.verdict,
    expected_error_code: gold.expected_error_code,
    actual_error_code: verdict.error_code ?? null,
    expected_rule_id: gold.expected_rule_id,
    actual_rule_id: verdict.rule_id,
    expected_rules: expectedRules,
    actual_rules: actualRules,
    missing_rules: missingRules,
    extra_rules: extraRules,
    verdict_matched: verdictMatched,
    error_code_matched: errorCodeMatched,
    rule_matched: ruleMatched,
    matched: verdictMatched && errorCodeMatched && ruleMatched,
    evidence: {
      field: verdict.evidence_span.field,
      value: verdict.evidence_span.value,
      line: verdict.evidence_span.line,
      segment: verdict.evidence_span.segment,
    },
    needs_human: needsHuman,
    reason: verdict.reason,
    note: gold.input.note,
  };
}

function emptyMatrix(): ConfusionMatrix {
  return {
    accept: { accept: 0, reject: 0, hold: 0 },
    reject: { accept: 0, reject: 0, hold: 0 },
    hold: { accept: 0, reject: 0, hold: 0 },
  };
}

/** 按某一子集算混淆矩阵与三个数 */
export function computeMetrics(outcomes: readonly CaseOutcome[]): {
  matrix: ConfusionMatrix;
  metrics: EvalMetrics;
} {
  const matrix = emptyMatrix();
  let hold = 0;
  let needHuman = 0;

  for (const outcome of outcomes) {
    matrix[outcome.expected_verdict][outcome.actual_verdict] += 1;
    if (outcome.actual_verdict === 'hold') hold += 1;
    if (outcome.needs_human) needHuman += 1;
  }

  // 正类 = 可放行回传（accept）
  const tp = matrix.accept.accept;
  const fp = matrix.reject.accept + matrix.hold.accept;
  const fn = matrix.accept.reject + matrix.accept.hold;
  const tn = matrix.reject.reject + matrix.reject.hold + matrix.hold.reject + matrix.hold.hold;

  const total = outcomes.length;
  return {
    matrix,
    metrics: {
      tp,
      fp,
      fn,
      tn,
      precision: tp + fp === 0 ? 1 : tp / (tp + fp),
      recall: tp + fn === 0 ? 1 : tp / (tp + fn),
      reject_rate: total === 0 ? 0 : needHuman / total,
      hold_rate: total === 0 ? 0 : hold / total,
      block_rate: total === 0 ? 0 : (matrix.reject.accept + matrix.reject.reject + matrix.reject.hold + matrix.hold.accept + matrix.hold.reject + matrix.hold.hold) / total,
    },
  };
}

/** 规则维度误判分布：哪条规则拖累最多 */
export function computeRuleStats(outcomes: readonly CaseOutcome[]): RuleErrorStat[] {
  const stats = new Map<string, { total: number; errors: number; caseIds: string[] }>();

  const touch = (ruleId: string, outcome: CaseOutcome, isError: boolean): void => {
    const entry = stats.get(ruleId) ?? { total: 0, errors: 0, caseIds: [] };
    entry.total += 1;
    if (isError) {
      entry.errors += 1;
      entry.caseIds.push(outcome.case_id);
    }
    stats.set(ruleId, entry);
  };

  for (const outcome of outcomes) {
    const rules = new Set([...outcome.expected_rules, ...outcome.actual_rules]);
    for (const ruleId of rules) touch(ruleId, outcome, !outcome.matched);
  }

  return RULE_IDS.filter((id) => stats.has(id)).map((ruleId) => {
    const entry = stats.get(ruleId)!;
    let basis = '';
    try {
      basis = `${ruleOf(ruleId).basis.doc_no} · ${ruleOf(ruleId).basis.clause}`;
    } catch {
      basis = '未登记规则';
    }
    return {
      rule_id: ruleId,
      basis_label: basis,
      total: entry.total,
      errors: entry.errors,
      error_rate: entry.total === 0 ? 0 : entry.errors / entry.total,
      case_ids: entry.caseIds,
    };
  });
}

/**
 * 跑完整评测。
 *
 * `generated_at` 由调用方注入（测试里传固定值，报告才可复现比对）。
 * `version` 决定判定内核用哪一版口径（见 `EvalVersion`）。
 */
export function evaluateGoldSet(
  cases: readonly GoldCase[],
  options: { generated_at: string; gold_file: string; version?: EvalVersion },
): GoldEvaluation {
  const version = options.version ?? 'v2';
  const outcomes = cases.map((item) => evaluateCase(item, { version }));
  const release = outcomes.filter((outcome) => outcome.cohort === 'release');
  const attribution = outcomes.filter((outcome) => outcome.cohort === 'attribution');

  const releaseCalc = computeMetrics(release);
  const attributionCalc = computeMetrics(attribution);
  const allCalc = computeMetrics(outcomes);

  // 主口径：v1 = 放行判定子集（归因能力未落地，单列）；v2 = 两个子集合并
  const primary = version === 'v1' ? releaseCalc : allCalc;

  const thresholds = {
    precision: {
      value: primary.metrics.precision,
      limit: EVAL_THRESHOLDS.precision,
      pass: primary.metrics.precision >= EVAL_THRESHOLDS.precision,
    },
    recall: {
      value: primary.metrics.recall,
      limit: EVAL_THRESHOLDS.recall,
      pass: primary.metrics.recall >= EVAL_THRESHOLDS.recall,
    },
    reject_rate: {
      value: primary.metrics.reject_rate,
      min: EVAL_THRESHOLDS.reject_rate_min,
      max: EVAL_THRESHOLDS.reject_rate_max,
      pass:
        primary.metrics.reject_rate >= EVAL_THRESHOLDS.reject_rate_min &&
        primary.metrics.reject_rate <= EVAL_THRESHOLDS.reject_rate_max,
    },
  };

  const ruleStats = computeRuleStats(outcomes);
  const worst = ruleStats
    .filter((stat) => stat.errors > 0)
    .sort((a, b) => b.errors - a.errors || b.error_rate - a.error_rate)[0] ?? null;

  const primaryOutcomes = version === 'v1' ? release : outcomes;

  return {
    version,
    generated_at: options.generated_at,
    gold_file: options.gold_file,
    total_cases: outcomes.length,
    cohorts: { release: release.length, attribution: attribution.length },
    metrics: primary.metrics,
    metrics_all: allCalc.metrics,
    metrics_release: releaseCalc.metrics,
    metrics_attribution: attributionCalc.metrics,
    thresholds,
    matrix: primary.matrix,
    matrix_all: allCalc.matrix,
    matrix_release: releaseCalc.matrix,
    matrix_attribution: attributionCalc.matrix,
    errors: primaryOutcomes.filter((outcome) => !outcome.matched),
    attribution_pending: attribution.filter((outcome) => !outcome.matched),
    attribution_landed: attribution.filter((outcome) => outcome.matched),
    rule_stats: ruleStats,
    worst_rule: worst,
    pass: thresholds.precision.pass && thresholds.recall.pass && thresholds.reject_rate.pass,
  };
}

/**
 * 与基线（v1）逐指标对照。
 *
 * 任务 53 的验收口径：**三个数都不得低于 v1**。口径写死在这里，不靠人眼看。
 * 另附「拒判率是否仍在门槛带内」—— 拒判率是个越低越好的方向，
 * 但低到 0 就成瞎猜了，带内与否单独看。
 */
export function compareWithBaseline(
  current: EvalMetrics,
  baseline: EvalMetrics,
  baselineFile: string,
): BaselineComparison {
  const perMetric = {
    precision: {
      baseline: baseline.precision,
      current: current.precision,
      not_lower: current.precision >= baseline.precision,
    },
    recall: {
      baseline: baseline.recall,
      current: current.recall,
      not_lower: current.recall >= baseline.recall,
    },
    reject_rate: {
      baseline: baseline.reject_rate,
      current: current.reject_rate,
      not_lower: current.reject_rate >= baseline.reject_rate,
    },
  };
  return {
    baseline_file: baselineFile,
    baseline,
    current,
    per_metric: perMetric,
    not_lower:
      perMetric.precision.not_lower &&
      perMetric.recall.not_lower &&
      perMetric.reject_rate.not_lower,
    reject_rate_in_band:
      current.reject_rate >= EVAL_THRESHOLDS.reject_rate_min &&
      current.reject_rate <= EVAL_THRESHOLDS.reject_rate_max,
  };
}

function fmt(value: number, digits = 4): string {
  return value.toFixed(digits);
}

/** 混淆矩阵 Markdown（行 = 期望，列 = 实得） */
export function formatMatrix(matrix: ConfusionMatrix): string {
  const header = '| 期望 \\ 实得 | 放行 accept | 拒判 reject | 挂起 hold |';
  const divider = '|---|---:|---:|---:|';
  const rows = (['accept', 'reject', 'hold'] as VerdictKind[]).map(
    (expected) =>
      `| ${expected} | ${matrix[expected].accept} | ${matrix[expected].reject} | ${matrix[expected].hold} |`,
  );
  return [header, divider, ...rows].join('\n');
}

/** 误判明细 Markdown（逐条可点回金标准原文行） */
export function formatErrorTable(outcomes: readonly CaseOutcome[]): string {
  if (outcomes.length === 0) return '本子集逐条对拍**无错判**。';
  const header =
    '| case_id | 金标准行 | 期望 | 实得 | 差异规则号 | 原文锚点 | 说明 |';
  const divider = '|---|---:|---|---|---|---|---|';
  const rows = outcomes.map((outcome) => {
    const diff = [
      ...outcome.missing_rules.map((id) => `缺 ${id}`),
      ...outcome.extra_rules.map((id) => `多 ${id}`),
    ].join(' / ') || '—';
    const anchor = `${outcome.evidence.field}=${outcome.evidence.value}（段第 ${outcome.evidence.line} 行）`;
    return `| ${outcome.case_id} | ${outcome.gold_line} | ${outcome.expected_verdict}${
      outcome.expected_error_code ? ` / ${outcome.expected_error_code}` : ''
    } | ${outcome.actual_verdict}${outcome.actual_error_code ? ` / ${outcome.actual_error_code}` : ''} | ${diff} | ${anchor} | ${outcome.note} |`;
  });
  return [header, divider, ...rows].join('\n');
}

/** 规则维度误判分布 Markdown */
export function formatRuleStats(stats: readonly RuleErrorStat[]): string {
  const header = '| 规则号 | 依据 | 涉及案例 | 错判 | 拖累占比 | 错判用例 |';
  const divider = '|---|---|---:|---:|---:|---|';
  const rows = stats.map((stat) =>
    `| ${stat.rule_id} | ${stat.basis_label} | ${stat.total} | ${stat.errors} | ${fmt(stat.error_rate, 3)} | ${
      stat.case_ids.length > 0 ? stat.case_ids.join(' / ') : '—'
    } |`,
  );
  return [header, divider, ...rows].join('\n');
}

/** 评测报告 Markdown（落 reports/gold-matrix*.md） */
export function formatEvaluationMarkdown(
  evaluation: GoldEvaluation,
  options: { baseline?: BaselineComparison } = {},
): string {
  const m = evaluation.metrics;
  const a = evaluation.metrics_all;
  const r = evaluation.metrics_release;
  const at = evaluation.metrics_attribution;
  const isV1 = evaluation.version === 'v1';
  const baseline = options.baseline ?? null;

  const lines: string[] = [
    '# 判定内核 · 金标准混淆矩阵',
    '',
    `> 本文件由 \`npm run gold:eval\` 从代码生成（真源：\`src/adjudicate/evaluate.ts\`），请勿手工编辑。`,
    `> 生成时刻：${evaluation.generated_at}　金标准：${evaluation.gold_file}　口径：**${EVAL_VERSION_LABELS[evaluation.version]}**`,
    '',
    '## 一、样本与子集',
    '',
    '| 项 | 数值 |',
    '|---|---:|',
    `| 金标准总例数 | ${evaluation.total_cases} |`,
    `| 放行判定子集（R1–R7） | ${evaluation.cohorts.release} |`,
    `| 失败归因子集（R8） | ${evaluation.cohorts.attribution} |`,
    `| **主口径算在哪** | ${isV1 ? '放行判定子集（R1–R7）' : '**全量（两个子集合并）**'} |`,
    '',
    '两个子集考的是两门能力：放行判定 = 这条标本能不能回传 LIS；失败归因 = 这条标本',
    isV1
      ? '为什么失败、类别判不判得出。v1 口径下失败归因闸门**未接入**，归因子集单列在第五节，没有混进三个数。'
      : '为什么失败、类别判不判得出。v2 口径下失败归因闸门**已接入**（`ANNOTATION.md` §4.7 优先级表第 1 条），两门能力都落地了，因此两个子集合并为主口径。',
    '',
    '## 二、三个数（主口径）',
    '',
    '| 指标 | 数值 | 门槛（spec.md §6） | 结论 |',
    '|---|---:|---|---|',
    `| precision | ${fmt(m.precision)} | ≥ ${EVAL_THRESHOLDS.precision} | ${
      evaluation.thresholds.precision.pass ? '达标' : '**未达标**'
    } |`,
    `| recall | ${fmt(m.recall)} | ≥ ${EVAL_THRESHOLDS.recall} | ${
      evaluation.thresholds.recall.pass ? '达标' : '**未达标**'
    } |`,
    `| 拒判率 | ${fmt(m.reject_rate)} | ${EVAL_THRESHOLDS.reject_rate_min}–${EVAL_THRESHOLDS.reject_rate_max} | ${
      evaluation.thresholds.reject_rate.pass ? '达标' : '**未达标**'
    } |`,
    '',
    '口径：正类 = 「可放行回传」；precision = TP/(TP+FP)，recall = TP/(TP+FN)。',
    '拒判率 = **系统判不出、必须人工定夺**的案例占比 —— 挂起（危急值待签字、阈值来源缺失、',
    '**失败归因判不出**）与机器给不出唯一结论的拒判（同标本多申请单、报文两处标识打架、',
    '患者冲突、HIS 查无此单、结果不唯一）计入；材料本身不合格的明确拒判（未审核、缺必填字段、',
    '床号作标识、格式不合规等）不计入 —— 那是机器判得清楚，不是不判。',
    '',
    `二值计数：TP = ${m.tp} · FP = ${m.fp} · FN = ${m.fn} · TN = ${m.tn} · 合计 ${
      isV1 ? evaluation.cohorts.release : evaluation.total_cases
    }`,
    '',
    '附：纯挂起率（系统明确不结案）= ' +
      fmt(m.hold_rate) +
      '　不放行率（拒判 + 挂起）= ' +
      fmt(m.block_rate) +
      '（这两个是辅助口径，不是门槛口径）',
    '',
    '## 三、混淆矩阵（主口径）',
    '',
    formatMatrix(evaluation.matrix),
    '',
    '## 四、误判明细（主口径子集）',
    '',
    formatErrorTable(evaluation.errors),
    '',
    '## 五、失败归因子集（R8）',
    '',
    isV1
      ? evaluation.attribution_pending.length === 0
        ? '本轮无归因子集样例。'
        : [
            '这几例考的是「失败类别判不判得出」。**v1 口径下判定内核尚未接入归因闸门**，',
            '因此这些样例当前会被放行 —— 这正是「在瞎猜」的风险面，已逐条列出。',
            '任务 53 起闸门已接入（v2 口径），重跑本矩阵即并入主口径。',
            '',
            formatErrorTable(evaluation.attribution_pending),
          ].join('\n')
      : evaluation.attribution_landed.length === 0
        ? '本轮无归因子集样例。'
        : [
            `这 ${evaluation.attribution_landed.length} 例考的是「失败类别判不判得出」，`,
            'v2 口径下**已接入归因闸门**（`ANNOTATION.md` §4.7 优先级表第 1 条 / §8 第 9 条）：',
            '仪器告警在场且类别判不出 → 挂起转人工处置，规则号只列 R8。逐条对拍全对，',
            '下表列出实际结论。',
            '',
            formatErrorTable(evaluation.attribution_landed),
          ].join('\n'),
    '',
    '## 六、规则维度误判分布',
    '',
    formatRuleStats(evaluation.rule_stats),
    '',
    evaluation.worst_rule
      ? `拖累最多的规则：**${evaluation.worst_rule.rule_id}**（${evaluation.worst_rule.basis_label}），` +
          `错判 ${evaluation.worst_rule.errors} 例，占该规则涉及案例的 ${fmt(evaluation.worst_rule.error_rate, 3)}。`
      : '本轮无规则维度的错判 —— 逐条对拍全对。',
    '',
    '## 七、分子集与全量对照',
    '',
    '| 指标 | 主口径 | 放行子集（R1–R7） | 归因子集（R8） | 全量 |',
    '|---|---:|---:|---:|---:|',
    `| precision | ${fmt(m.precision)} | ${fmt(r.precision)} | ${fmt(at.precision)} | ${fmt(a.precision)} |`,
    `| recall | ${fmt(m.recall)} | ${fmt(r.recall)} | ${fmt(at.recall)} | ${fmt(a.recall)} |`,
    `| 拒判率 | ${fmt(m.reject_rate)} | ${fmt(r.reject_rate)} | ${fmt(at.reject_rate)} | ${fmt(a.reject_rate)} |`,
    '',
    formatMatrix(evaluation.matrix_all),
    '',
  ];

  if (baseline) {
    lines.push(
      '## 八、与 v1 基线的逐指标对照（任务 53 验收口径）',
      '',
      `基线文件：\`${baseline.baseline_file}\``,
      '',
      '| 指标 | v1 基线 | v2 当前 | 是否不低于基线 |',
      '|---|---:|---:|---|',
      `| precision | ${fmt(baseline.baseline.precision)} | ${fmt(baseline.current.precision)} | ${
        baseline.per_metric.precision.not_lower ? '是' : '**否**'
      } |`,
      `| recall | ${fmt(baseline.baseline.recall)} | ${fmt(baseline.current.recall)} | ${
        baseline.per_metric.recall.not_lower ? '是' : '**否**'
      } |`,
      `| 拒判率 | ${fmt(baseline.baseline.reject_rate)} | ${fmt(baseline.current.reject_rate)} | ${
        baseline.per_metric.reject_rate.not_lower ? '是' : '**否**'
      } |`,
      '',
      `结论：三个数${baseline.not_lower ? '**都不低于** v1 基线' : '**有低于** v1 基线的项'}；` +
        `拒判率${baseline.reject_rate_in_band ? '仍在门槛带内' : '**已落在门槛带外**'}。`,
      '',
    );
  }

  lines.push(
    '## 九、口径与局限',
    '',
    '- v1 / v2 两套口径跑的是**同一份金标准**，差异**只**来自判定内核是否接入失败归因闸门；',
    '  v1 口径保留下来是为了让「改规则之后到底变好了还是变坏了」有对照物。',
    '- 逐条误判的成因分析与每处修订的依据见 `docs/gold-revision-plan.md`。',
    '- 归因提示词不在金标准上调参；生成式压力数据只进 `tests/stress/`，不参与本矩阵。',
    '- 金标准由人工标注与真实脱敏样例构成，不由本产品任何代码生成（`tests/gold/ANNOTATION.md`）。',
    '- 拒判率的两类构成（挂起 / 机器给不出唯一结论）边界写死在 `src/adjudicate/evaluate.ts`',
    '  的 `HUMAN_DECISION_ERROR_CODES`，改口径必须改代码并重跑本矩阵。',
    '- 归因闸门只用确定性词表判定，**模型不参与**（模型不可达不阻塞流水线，模型也无权决定',
    '  一条结果要不要进 LIS）。',
    '',
  );
  return lines.join('\n');
}
