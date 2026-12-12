import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  EVAL_THRESHOLDS,
  HUMAN_DECISION_ERROR_CODES,
  computeMetrics,
  computeRuleStats,
  evaluateCase,
  evaluateGoldSet,
  formatEvaluationMarkdown,
  compareWithBaseline,
  loadGoldCases,
  type CaseOutcome,
} from '../../src/adjudicate/evaluate.ts';

/**
 * 判定内核评测自检（任务 30）。
 *
 * 守住的硬约束：
 *   ① 三个数（precision / recall / 拒判率）算得出来，且按 spec §6 的门槛达标；
 *   ② 混淆矩阵与逐条结论自洽（矩阵里的数 = 逐条统计出来的数）；
 *   ③ 误判明细逐条可点回金标准原文行（case_id + 行号 + 差异规则号）；
 *   ④ 规则维度统计能指出「哪条规则拖累最多」；
 *   ⑤ 归因子集（R8）一条不落地单列，不混进三个数、也不被悄悄丢掉；
 *   ⑥ 拒判率的两类构成边界写在代码里，改口径必须改代码并重跑。
 */

const GOLD_PATH = fileURLToPath(new URL('../gold/cases.jsonl', import.meta.url));
const REPORT_JSON = fileURLToPath(new URL('../../reports/gold-matrix.json', import.meta.url));
const REPORT_MD = fileURLToPath(new URL('../../reports/gold-matrix.md', import.meta.url));
const REPORT_V1_JSON = fileURLToPath(new URL('../../reports/gold-matrix-v1.json', import.meta.url));
const REPORT_V2_JSON = fileURLToPath(new URL('../../reports/gold-matrix-v2.json', import.meta.url));

const cases = loadGoldCases(GOLD_PATH);
const evaluation = evaluateGoldSet(cases, {
  generated_at: '2026-12-09T00:00:00.000Z',
  gold_file: 'tests/gold/cases.jsonl',
  version: 'v1',
});

/** v2 口径（当前）：失败归因闸门已接入，两个子集合并为主口径 */
const evaluationV2 = evaluateGoldSet(cases, {
  generated_at: '2026-12-09T00:00:00.000Z',
  gold_file: 'tests/gold/cases.jsonl',
  version: 'v2',
});

describe('金标准对拍 · 三个数', () => {
  it('样本规模与子集划分符合 spec §6（≥60 例、负样本 ≥50%）', () => {
    expect(cases.length).toBeGreaterThanOrEqual(60);
    expect(cases.filter((item) => item.is_negative).length / cases.length).toBeGreaterThanOrEqual(0.5);
    expect(evaluation.cohorts.release + evaluation.cohorts.attribution).toBe(cases.length);
    expect(evaluation.cohorts.release).toBe(74);
    expect(evaluation.cohorts.attribution).toBe(7);
  });

  it('precision ≥ 0.90、recall ≥ 0.85、拒判率落在 0.15–0.40', () => {
    expect(evaluation.metrics.precision).toBeGreaterThanOrEqual(EVAL_THRESHOLDS.precision);
    expect(evaluation.metrics.recall).toBeGreaterThanOrEqual(EVAL_THRESHOLDS.recall);
    expect(evaluation.metrics.reject_rate).toBeGreaterThanOrEqual(EVAL_THRESHOLDS.reject_rate_min);
    expect(evaluation.metrics.reject_rate).toBeLessThanOrEqual(EVAL_THRESHOLDS.reject_rate_max);
    expect(evaluation.pass).toBe(true);
  });

  it('三个数与门槛核对结论一致（门槛不是摆设）', () => {
    expect(evaluation.thresholds.precision.pass).toBe(evaluation.metrics.precision >= EVAL_THRESHOLDS.precision);
    expect(evaluation.thresholds.recall.pass).toBe(evaluation.metrics.recall >= EVAL_THRESHOLDS.recall);
    expect(evaluation.thresholds.reject_rate.pass).toBe(
      evaluation.metrics.reject_rate >= EVAL_THRESHOLDS.reject_rate_min &&
        evaluation.metrics.reject_rate <= EVAL_THRESHOLDS.reject_rate_max,
    );
  });

  it('混淆矩阵与逐条结论自洽（矩阵里的数 = 逐条统计出来的数）', () => {
    const outcomes = cases.map((item) => evaluateCase(item, { version: 'v1' }));
    const release = outcomes.filter((outcome) => outcome.cohort === 'release');
    const recount = { accept: { accept: 0, reject: 0, hold: 0 }, reject: { accept: 0, reject: 0, hold: 0 }, hold: { accept: 0, reject: 0, hold: 0 } };
    for (const outcome of release) recount[outcome.expected_verdict][outcome.actual_verdict] += 1;
    expect(evaluation.matrix).toEqual(recount);
    expect(
      evaluation.metrics.tp + evaluation.metrics.fp + evaluation.metrics.fn + evaluation.metrics.tn,
    ).toBe(release.length);
  });

  it('正类口径为「可放行回传」，TP + FP 等于实得放行数', () => {
    const released = evaluation.matrix.reject.accept + evaluation.matrix.hold.accept + evaluation.matrix.accept.accept;
    expect(evaluation.metrics.tp + evaluation.metrics.fp).toBe(released);
  });
});

describe('金标准对拍 · 误判明细可点回原文行', () => {
  it('放行判定子集逐条对拍结论、错误码与规则号全对', () => {
    const mismatches = evaluation.errors.map(
      (outcome) =>
        `${outcome.case_id} 期望 ${outcome.expected_verdict}/${outcome.expected_error_code ?? '-'}，实得 ${outcome.actual_verdict}/${outcome.actual_error_code ?? '-'}（规则 期望 ${outcome.expected_rule_id} / 实得 ${outcome.actual_rule_id}）`,
    );
    expect(mismatches).toEqual([]);
  });

  it('每条对拍记录都带 case_id、金标准行号与原文锚点', () => {
    const outcomes = cases.map((item) => evaluateCase(item, { version: 'v1' }));
    for (const outcome of outcomes) {
      expect(outcome.case_id, 'case_id').toMatch(/^G-[A-Z]\d-\d{2}$/);
      expect(outcome.gold_line, outcome.case_id).toBeGreaterThan(0);
      expect(outcome.evidence.field, outcome.case_id).toBeTruthy();
      expect(outcome.evidence.line, outcome.case_id).toBeGreaterThan(0);
    }
  });

  it('金标准行号能定位回 cases.jsonl 的那一行', () => {
    const raw = readFileSync(GOLD_PATH, 'utf8').split('\n');
    const outcome = evaluateCase(cases[0]);
    const line = raw[outcome.gold_line - 1];
    expect(JSON.parse(line).case_id).toBe(outcome.case_id);
  });

  it('规则维度统计能指出哪条规则拖累最多', () => {
    expect(evaluation.worst_rule).not.toBeNull();
    expect(evaluation.worst_rule!.rule_id).toBe('R8');
    expect(evaluation.worst_rule!.errors).toBe(evaluation.attribution_pending.length);
    for (const stat of evaluation.rule_stats) {
      expect(stat.basis_label, stat.rule_id).toBeTruthy();
      expect(stat.errors).toBeLessThanOrEqual(stat.total);
    }
  });
});

describe('金标准对拍 · 归因子集单列不混算', () => {
  it('R8 样例一条不落地列在归因子集里，并写明期望与实得', () => {
    expect(evaluation.attribution_pending.length).toBe(7);
    for (const outcome of evaluation.attribution_pending) {
      expect(outcome.expected_rule_id).toBe('R8');
      expect(outcome.expected_verdict).toBe('hold');
      expect(outcome.missing_rules).toContain('R8');
      expect(outcome.matched).toBe(false);
    }
  });

  it('归因子集不参与三个数（全量视图另行给出并如实标注）', () => {
    const releaseCount = evaluation.cohorts.release;
    expect(evaluation.metrics.tp + evaluation.metrics.fp + evaluation.metrics.fn + evaluation.metrics.tn).toBe(
      releaseCount,
    );
    // 全量视图里归因子集确实被算进去了 —— 不是把问题藏起来
    expect(evaluation.metrics_all.precision).toBeLessThan(evaluation.metrics.precision);
    expect(evaluation.matrix_all.hold.accept).toBe(7);
  });
});

describe('拒判率口径 · 机器判不出 vs 机器已定性', () => {
  it('挂起一律计入拒判率', () => {
    const outcomes = cases.map((item) => evaluateCase(item, { version: 'v1' }));
    for (const outcome of outcomes.filter((item) => item.actual_verdict === 'hold')) {
      expect(outcome.needs_human, outcome.case_id).toBe(true);
    }
  });

  it('机器给不出唯一结论的拒判计入拒判率', () => {
    for (const code of Object.keys(HUMAN_DECISION_ERROR_CODES)) {
      const outcome: CaseOutcome = {
        case_id: 'X-1',
        gold_line: 1,
        group: '测试',
        negative_kind: '应拒判',
        is_negative: true,
        cohort: 'release',
        expected_verdict: 'reject',
        actual_verdict: 'reject',
        expected_error_code: code,
        actual_error_code: code,
        expected_rule_id: 'R1',
        actual_rule_id: 'R1',
        expected_rules: ['R1'],
        actual_rules: ['R1'],
        missing_rules: [],
        extra_rules: [],
        verdict_matched: true,
        error_code_matched: true,
        rule_matched: true,
        matched: true,
        evidence: { field: 'OBX-11', value: 'F', line: 1, segment: '' },
        needs_human: false,
        reason: '',
        note: '',
      };
      // 用真实的 needs_human 判定口径重算：hold 或命中人工定夺码族 → 计入
      const calc = computeMetrics([{ ...outcome, needs_human: code in HUMAN_DECISION_ERROR_CODES }]);
      expect(calc.metrics.reject_rate, code).toBe(code in HUMAN_DECISION_ERROR_CODES ? 1 : 0);
    }
  });

  it('材料本身不合格的明确拒判不计入拒判率', () => {
    const definiteCodes = ['RESULT_NOT_FINAL', 'RESULT_STATUS_CONFLICT', 'RESULT_VALUE_MISSING', 'BIND_BED_AS_IDENTITY'];
    for (const code of definiteCodes) {
      expect(code in HUMAN_DECISION_ERROR_CODES, code).toBe(false);
    }
  });

  it('拒判率 = 判不出案例数 ÷ 评测案例数（分子分母口径可复核）', () => {
    const outcomes = cases.map((item) => evaluateCase(item, { version: 'v1' }));
    const release = outcomes.filter((outcome) => outcome.cohort === 'release');
    const needHuman = release.filter((outcome) => outcome.needs_human).length;
    expect(evaluation.metrics.reject_rate).toBeCloseTo(needHuman / release.length, 10);
    expect(needHuman).toBe(21);
  });

  it('辅助口径（纯挂起率 / 不放行率）也如实给出', () => {
    const outcomes = cases.map((item) => evaluateCase(item, { version: 'v1' }));
    const release = outcomes.filter((outcome) => outcome.cohort === 'release');
    const hold = release.filter((outcome) => outcome.actual_verdict === 'hold').length;
    const blocked = release.filter((outcome) => outcome.actual_verdict !== 'accept').length;
    expect(evaluation.metrics.hold_rate).toBeCloseTo(hold / release.length, 10);
    expect(evaluation.metrics.block_rate).toBeCloseTo(blocked / release.length, 10);
  });
});

describe('评测产物', () => {
  it('reports/gold-matrix.json 与 reports/gold-matrix.md 已落盘且含三个数', () => {
    expect(existsSync(REPORT_JSON)).toBe(true);
    expect(existsSync(REPORT_MD)).toBe(true);
    const json = JSON.parse(readFileSync(REPORT_JSON, 'utf8'));
    expect(typeof json.metrics.precision).toBe('number');
    expect(typeof json.metrics.recall).toBe('number');
    expect(typeof json.metrics.reject_rate).toBe('number');
    const md = readFileSync(REPORT_MD, 'utf8');
    expect(md).toContain('precision');
    expect(md).toContain('recall');
    expect(md).toContain('拒判率');
    expect(md).toContain('误判明细');
    expect(md).toContain('规则维度误判分布');
  });

  it('Markdown 报告逐条列出误判（含 case_id 与金标准行号）', () => {
    const md = formatEvaluationMarkdown(evaluation);
    for (const outcome of evaluation.attribution_pending) {
      expect(md, outcome.case_id).toContain(outcome.case_id);
      expect(md, outcome.case_id).toContain(String(outcome.gold_line));
    }
  });

  it('规则维度统计的样本数与逐条结论自洽', () => {
    const outcomes = cases.map((item) => evaluateCase(item, { version: 'v1' }));
    const stats = computeRuleStats(outcomes);
    for (const stat of stats) {
      const touched = outcomes.filter((outcome) =>
        [...outcome.expected_rules, ...outcome.actual_rules].includes(stat.rule_id),
      );
      expect(stat.total, stat.rule_id).toBe(touched.length);
      expect(stat.errors, stat.rule_id).toBe(touched.filter((outcome) => !outcome.matched).length);
    }
  });
});


/**
 * v2 口径（任务 53「判定内核第二版」）。
 *
 * 守住的硬约束：
 *   ① 失败归因闸门接入后，7 例归因样例逐条判对，**全量零错判**；
 *   ② v2 的三个数**都不低于** v1 基线（口径写死在 `compareWithBaseline()`）；
 *   ③ 拒判率仍在 0.15–0.40 门槛带内；
 *   ④ v1 口径仍可复现（历史基线不被改坏）。
 */
describe('金标准对拍 · v2 口径（失败归因闸门已接入）', () => {
  it('v2 全量零错判：7 例归因样例逐条判对并并入主口径', () => {
    expect(evaluationV2.errors).toEqual([]);
    expect(evaluationV2.attribution_landed.length).toBe(7);
    expect(evaluationV2.attribution_pending.length).toBe(0);
    for (const outcome of evaluationV2.attribution_landed) {
      expect(outcome.expected_rule_id).toBe('R8');
      expect(outcome.actual_rule_id).toBe('R8');
      expect(outcome.actual_verdict).toBe('hold');
      expect(outcome.matched, outcome.case_id).toBe(true);
    }
  });

  it('v2 主口径 = 全量 81 例（两个子集合并），放行子集口径与 v1 一致', () => {
    expect(evaluationV2.metrics.tp + evaluationV2.metrics.fp + evaluationV2.metrics.fn + evaluationV2.metrics.tn).toBe(
      cases.length,
    );
    expect(evaluationV2.metrics_release.precision).toBe(evaluation.metrics.precision);
    expect(evaluationV2.metrics_release.recall).toBe(evaluation.metrics.recall);
    expect(evaluationV2.metrics_release.reject_rate).toBe(evaluation.metrics.reject_rate);
  });

  it('v2 的三个数都不低于 v1 基线，且拒判率仍在门槛带内', () => {
    const comparison = compareWithBaseline(evaluationV2.metrics, evaluation.metrics, 'reports/gold-matrix-v1.json');
    expect(comparison.per_metric.precision.not_lower).toBe(true);
    expect(comparison.per_metric.recall.not_lower).toBe(true);
    expect(comparison.per_metric.reject_rate.not_lower).toBe(true);
    expect(comparison.not_lower).toBe(true);
    expect(comparison.reject_rate_in_band).toBe(true);
    expect(evaluationV2.pass).toBe(true);
  });

  it('v1 口径仍可复现：7 例归因样例照旧「期望 hold / 实得 accept」，历史基线没被改坏', () => {
    expect(evaluation.attribution_pending.length).toBe(7);
    expect(evaluation.errors.length).toBe(0);
    expect(evaluation.worst_rule?.rule_id).toBe('R8');
  });

  it('报告产物已落盘：v1 基线、v2 当前与通用名三份都在', () => {
    for (const path of [REPORT_JSON, REPORT_MD, REPORT_V1_JSON, REPORT_V2_JSON]) {
      expect(existsSync(path), path).toBe(true);
    }
    const v2 = JSON.parse(readFileSync(REPORT_V2_JSON, 'utf8'));
    expect(v2.version).toBe('v2');
    expect(typeof v2.metrics.precision).toBe('number');
    expect(typeof v2.metrics.recall).toBe('number');
    expect(typeof v2.metrics.reject_rate).toBe('number');
    expect(v2.baseline.not_lower).toBe(true);
    expect(v2.errors).toEqual([]);
  });
});
