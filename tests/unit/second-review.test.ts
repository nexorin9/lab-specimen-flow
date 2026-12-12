/**
 * 双标复核（任务 52）的自检。
 *
 * 这些测试守三件事：
 *
 * 1. **复核不是橡皮图章** —— 手册修订前（v1）那一遍必须仍能复现出那几条分歧；
 *    如果哪天「怎么改都 100% 一致」，说明复核通道变成了复读第一标注人的期望值，
 *    这条复核就没有意义了。
 * 2. **盲读是真的盲** —— 复核入参在结构上不含第一标注人的期望值与自用注解。
 * 3. **协议与产物对得上** —— 抽样规则、三级一致口径、kappa 计算、裁决记录、
 *    落盘产物（20 条 + 4 条定向）都对得上。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadGoldCases } from '../../src/adjudicate/evaluate.ts';
import {
  AGREEMENT_THRESHOLD,
  REVIEW_SAMPLE_SIZE,
  TARGETED_CASE_IDS,
  compareReview,
  computeAgreement,
  selectQueuedCases,
  selectReviewSample,
  selectTargetedCases,
  toBlindCase,
  type Adjudication,
  type ReviewQueue,
  type ReviewRecord,
} from '../../src/gold/second-review.ts';
import { reviewCase, type ManualVersion } from '../../src/gold/second-reviewer.ts';

const GOLD_PATH = resolve('tests/gold/cases.jsonl');
const REVIEWED_AT = '2026-12-09T00:00:00.000Z';

function loadCases() {
  return loadGoldCases(GOLD_PATH);
}

function reviewWith(caseId: string, manual: ManualVersion, cases = loadCases()) {
  const gold = cases.find((item) => item.case_id === caseId);
  if (!gold) throw new Error(`金标准里没有 ${caseId}`);
  const label = reviewCase(toBlindCase(gold), { manual, reviewed_at: REVIEWED_AT });
  return { gold, label };
}

function loadAdjudications(): Record<string, Adjudication> {
  return JSON.parse(readFileSync(resolve('tests/gold/adjudications.json'), 'utf8')) as Record<
    string,
    Adjudication
  >;
}

describe('双标复核 · 抽样规则', () => {
  it('抽 20 例，含正负样本，覆盖四类负样本', () => {
    const sample = selectReviewSample(loadCases());
    expect(sample).toHaveLength(REVIEW_SAMPLE_SIZE);
    expect(sample.filter((item) => !item.is_negative).length).toBeGreaterThan(0);
    expect(sample.filter((item) => item.is_negative).length).toBeGreaterThan(0);
    expect(new Set(sample.map((item) => item.negative_kind).filter(Boolean)).size).toBe(4);
  });

  it('抽样是确定的：跑两次同一批样例', () => {
    const cases = loadCases();
    const first = selectReviewSample(cases).map((item) => item.case_id);
    const second = selectReviewSample(cases).map((item) => item.case_id);
    expect(second).toEqual(first);
  });

  it('抽样不看期望值：正样本按分组取首例，负样本按子类均匀取', () => {
    const sample = selectReviewSample(loadCases());
    // 正样本每个分组至多两例（首例 + 余量补 1 例）
    const positiveGroups = sample.filter((item) => !item.is_negative).map((item) => item.group);
    expect(new Set(positiveGroups).size).toBeGreaterThanOrEqual(7);
    // 负样本四类各 3 例
    for (const kind of ['应拒判', '应判错', '应判不出', '应拒回传']) {
      expect(sample.filter((item) => item.negative_kind === kind)).toHaveLength(3);
    }
  });

  it('定向补录的 4 例不在 20 例协议样本内', () => {
    const sample = selectReviewSample(loadCases()).map((item) => item.case_id);
    const targeted = selectTargetedCases(loadCases()).map((item) => item.case_id);
    expect(targeted).toEqual(TARGETED_CASE_IDS);
    for (const caseId of targeted) expect(sample).not.toContain(caseId);
  });
});

describe('双标复核 · 盲读保证', () => {
  it('复核入参不含第一标注人的期望值与自用注解', () => {
    const gold = loadCases()[0];
    const blind = toBlindCase(gold);
    const serialized = JSON.stringify(blind);
    for (const key of [
      'expected_verdict',
      'expected_reject',
      'expected_error_code',
      'expected_rule_id',
      'expected_basis',
      'expected_attribution',
      'parse_probe',
      '"note"',
    ]) {
      expect(serialized).not.toContain(key);
    }
    // 物化的是材料，不是结论
    expect(blind.input.hl7).toBe(gold.input.hl7);
    expect(Object.keys(blind.input)).toEqual([
      'hl7',
      'orders',
      'critical_list',
      'critical_confirmations',
      'critical_chain',
      'outsend_flag',
      'alarm',
      'analyzer_model',
    ]);
  });

  it('复核通道不 import 被判定的判定内核与绑定实现', () => {
    const source = readFileSync(resolve('src/gold/second-reviewer.ts'), 'utf8');
    expect(source).not.toMatch(/from '\.\.\/adjudicate\//);
    expect(source).not.toMatch(/from '\.\.\/binding\//);
    expect(source).not.toMatch(/from '\.\.\/adapters\//);
  });
});

describe('双标复核 · 复核通道会读出分歧（不是橡皮图章）', () => {
  it('手册修订前：G-D2-01 结论一致但错误码不同（型号专属告警码的判据没成文）', () => {
    const { gold, label } = reviewWith('G-D2-01', 'v1');
    expect(label.verdict).toBe(gold.expected_verdict);
    expect(label.error_code).not.toBe(gold.expected_error_code);
    expect(label.error_code).toBe('ATTRIBUTION_UNRESOLVED');
    expect(gold.expected_error_code).toBe('ATTRIBUTION_ANALYZER_CONTEXT_MISSING');
  });

  it('手册修订前：G-A2-03 结论就不同（更正取代初步的口径没成文）', () => {
    const { gold, label } = reviewWith('G-A2-03', 'v1');
    expect(gold.expected_verdict).toBe('accept');
    expect(label.verdict).toBe('reject');
    expect(label.error_code).toBe('RESULT_NOT_FINAL');
  });

  it('手册修订前：G-B4-02 错误码不同（床号违规与缺标本号的优先级没写死）', () => {
    const { gold, label } = reviewWith('G-B4-02', 'v1');
    expect(label.verdict).toBe(gold.expected_verdict);
    expect(label.error_code).toBe('BIND_SPECIMEN_MISSING');
    expect(gold.expected_error_code).toBe('BIND_BED_AS_IDENTITY');
  });
});

describe('双标复核 · 补过口径后的一致率', () => {
  it('20 例协议样本：严格层一致率 ≥ 门槛且无剩余分歧', () => {
    const cases = loadCases();
    const adjudications = loadAdjudications();
    const sample = selectReviewSample(cases);
    const records: ReviewRecord[] = sample.map((gold) => {
      const label = reviewCase(toBlindCase(gold), { manual: 'v2', reviewed_at: REVIEWED_AT });
      return compareReview(gold, label, adjudications[gold.case_id] ?? null);
    });
    const stats = computeAgreement(records);
    expect(stats.n).toBe(REVIEW_SAMPLE_SIZE);
    expect(stats.strict_agreement_rate).toBeGreaterThanOrEqual(AGREEMENT_THRESHOLD);
    expect(stats.verdict_agreement_rate).toBe(1);
    expect(stats.divergence_count).toBe(0);
    expect(stats.kappa).toBeCloseTo(1, 6);
  });

  it('定向补录 4 例：补口径后全部一致', () => {
    const cases = loadCases();
    const adjudications = loadAdjudications();
    const records = selectTargetedCases(cases).map((gold) => {
      const label = reviewCase(toBlindCase(gold), { manual: 'v2', reviewed_at: REVIEWED_AT });
      return compareReview(gold, label, adjudications[gold.case_id] ?? null);
    });
    const stats = computeAgreement(records);
    expect(stats.n).toBe(TARGETED_CASE_IDS.length);
    expect(stats.strict_agreement_rate).toBe(1);
  });

  it('复核结论带原文锚点与依据（不是光给一个标签）', () => {
    const { label } = reviewWith('G-A1-01', 'v2');
    expect(label.basis).toContain('国卫医发〔2018〕8 号');
    expect(label.basis.length).toBeGreaterThan(30);
    expect(label.observation_verdicts.length).toBeGreaterThan(0);
  });
});

describe('双标复核 · 一致率统计口径', () => {
  const base: ReviewRecord = {
    case_id: 'X',
    group: 'g',
    negative_kind: null,
    is_negative: false,
    reviewer: 'r',
    reviewer_role: 'role',
    reviewed_at: REVIEWED_AT,
    manual: 'v2',
    verdict: 'accept',
    error_code: null,
    rule_id: 'R1',
    basis: '',
    confidence: 0.8,
    open_items: [],
    notes: '',
    uncertainty: null,
    first_verdict: 'accept',
    first_error_code: null,
    first_rule_id: 'R1',
    first_basis: '',
    extracted: {
      specimen_no: '',
      order_no: '',
      patient_ref: '',
      bed_no: '',
      test_code: '',
      result_status: '',
      observation_count: 0,
    },
    verdict_matched: true,
    strict_matched: true,
    full_matched: true,
    divergence_kind: null,
    divergence_note: null,
    adjudication: null,
    adjudication_basis: null,
    first_pass_verdict: null,
    first_pass_error_code: null,
    first_pass_divergence_kind: null,
  };

  it('三级一致各数各的', () => {
    const records: ReviewRecord[] = [
      { ...base, case_id: 'A' },
      { ...base, case_id: 'B', verdict: 'reject', error_code: 'X', verdict_matched: false, strict_matched: false, full_matched: false, first_verdict: 'reject', first_error_code: 'Y' },
      { ...base, case_id: 'C', verdict: 'reject', error_code: 'X', verdict_matched: true, strict_matched: false, full_matched: false, first_verdict: 'reject', first_error_code: 'Y' },
      { ...base, case_id: 'D', verdict: 'reject', error_code: 'Y', verdict_matched: true, strict_matched: true, full_matched: false, first_verdict: 'reject', first_error_code: 'Y' },
    ];
    const stats = computeAgreement(records);
    expect(stats.n).toBe(4);
    expect(stats.verdict_agreements).toBe(3);
    expect(stats.strict_agreements).toBe(2);
    expect(stats.full_agreements).toBe(1);
    expect(stats.verdict_agreement_rate).toBeCloseTo(0.75, 6);
    expect(stats.strict_agreement_rate).toBeCloseTo(0.5, 6);
  });

  it('kappa 在完全一致时为 1，在「各判各的、恰好同类」时不为 1', () => {
    const perfect = computeAgreement([
      { ...base, case_id: 'A' },
      { ...base, case_id: 'B', verdict: 'reject', error_code: 'X', verdict_matched: false, strict_matched: false, full_matched: false, first_verdict: 'reject', first_error_code: 'Y' },
    ]);
    expect(perfect.kappa).toBeCloseTo(1, 6);

    // 两类各判各的，但类别分布完全相同 → 偶然一致拉低 kappa
    const chance = computeAgreement([
      { ...base, case_id: 'A', verdict: 'accept', first_verdict: 'reject', verdict_matched: false, strict_matched: false, full_matched: false },
      { ...base, case_id: 'B', verdict: 'reject', first_verdict: 'accept', verdict_matched: false, strict_matched: false, full_matched: false },
    ]);
    expect(chance.kappa).toBeLessThan(1);
    expect(chance.kappa).toBeGreaterThanOrEqual(-1);
  });
});

describe('双标复核 · 裁决记录与落盘产物', () => {
  it('裁决记录每条四字段齐全', () => {
    const adjudications = loadAdjudications();
    expect(Object.keys(adjudications).length).toBeGreaterThanOrEqual(3);
    for (const [caseId, adjudication] of Object.entries(adjudications)) {
      expect(adjudication.divergence_kind, caseId).toBeTruthy();
      expect(adjudication.divergence_note.length, caseId).toBeGreaterThan(20);
      expect(adjudication.adjudication.length, caseId).toBeGreaterThan(20);
      expect(adjudication.adjudication_basis.length, caseId).toBeGreaterThan(10);
    }
  });

  it('second-review.jsonl 落 20 条，字段齐全，不含患者标识', () => {
    const raw = readFileSync(resolve('tests/gold/second-review.jsonl'), 'utf8');
    const rows = raw
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as ReviewRecord);
    expect(rows).toHaveLength(REVIEW_SAMPLE_SIZE);
    for (const row of rows) {
      expect(row.case_id).toBeTruthy();
      expect(row.reviewer).toBe('second-reviewer/rule-literal');
      expect(row.reviewed_at).toBeTruthy();
      expect(row.basis.length).toBeGreaterThan(20);
      expect(typeof row.verdict_matched).toBe('boolean');
      expect(typeof row.strict_matched).toBe('boolean');
      expect(typeof row.full_matched).toBe('boolean');
      expect(row.first_basis.length).toBeGreaterThan(10);
    }
    // 落盘记录不含患者姓名 / 住院号 / 身份证（patient_ref 只在内存）
    expect(raw).not.toMatch(/住院号|身份证|张某某/);
  });

  it('定向补录产物单独成文件，4 条', () => {
    const raw = readFileSync(resolve('tests/gold/second-review-targeted.jsonl'), 'utf8');
    const rows = raw
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as ReviewRecord);
    expect(rows).toHaveLength(TARGETED_CASE_IDS.length);
    expect(rows.map((row) => row.case_id)).toEqual(TARGETED_CASE_IDS);
  });

  it('复核报告落盘，含一致率、分歧裁决与局限说明', () => {
    const report = readFileSync(resolve('reports/gold-second-review.md'), 'utf8');
    expect(report).toContain('一致率');
    expect(report).toContain('Cohen');
    expect(report).toContain('裁决口径');
    expect(report).toContain('不是院内第二位人员');
    expect(report).toContain('局限');
    expect(report.length).toBeGreaterThan(3000);
  });

  it('标注手册已补三条口径：取代关系 / 错误码优先级 / 型号专属告警码', () => {
    const manual = readFileSync(resolve('tests/gold/ANNOTATION.md'), 'utf8');
    expect(manual).toContain('### 4.3.1 更正结果取代初步结果');
    expect(manual).toContain('### 4.7 错误码优先级');
    expect(manual).toContain('型号专属告警码的判据');
    expect(manual).toContain('## 11. 双标复核与裁决记录');
  });
});

/**
 * 回流复核队列（任务 53）。
 *
 * 守住的硬约束：
 *   ① 队列里的样例必须真实存在于金标准（队列与金标准不同步要人知道，不能静默丢掉）；
 *   ② 队列样例要**单独**复读一遍，结论落盘，状态回写队列（闭环看得见）；
 *   ③ 回流样例**不混进** 20 例协议样本的一致率 —— 两件事回答的不是同一个问题。
 */
describe('双标复核 · 回流复核队列（任务 53）', () => {
  const QUEUE_PATH = resolve('tests/gold/re-review-queue.json');
  const QUEUED_JSONL = resolve('tests/gold/second-review-queued.jsonl');

  function loadQueue(): ReviewQueue {
    return JSON.parse(readFileSync(QUEUE_PATH, 'utf8')) as ReviewQueue;
  }

  it('队列文件存在且结构完整（谁推的、为什么、依据、状态）', () => {
    expect(existsSync(QUEUE_PATH)).toBe(true);
    const queue = loadQueue();
    expect(queue.raised_by.length).toBeGreaterThan(0);
    expect(queue.note.length).toBeGreaterThan(0);
    expect(queue.cases.length).toBeGreaterThanOrEqual(1);
    for (const entry of queue.cases) {
      expect(entry.case_id).toMatch(/^G-[A-Z]\d-\d{2}$/);
      expect(entry.reason.length).toBeGreaterThan(0);
      expect(entry.basis.length).toBeGreaterThan(0);
      expect(['未经二标', '标注存疑', '口径未成文']).toContain(entry.kind);
    }
  });

  it('队列里的样例在金标准中一条都不少（找不到的要报出来，不能静默丢）', () => {
    const queue = loadQueue();
    const cases = loadCases();
    const picked = selectQueuedCases(cases, queue);
    expect(picked.missing).toEqual([]);
    expect(picked.cases.length).toBe(queue.cases.length);
  });

  it('队列样例已复核且状态回写（pending → reviewed，结论写进队列）', () => {
    const queue = loadQueue();
    for (const entry of queue.cases) {
      expect(entry.status, entry.case_id).toBe('reviewed');
      expect(entry.review_result, entry.case_id).toBeTruthy();
      expect(entry.review_result, entry.case_id).toContain('R8');
    }
  });

  it('回流样例逐条复读并落盘，与第一标注人一致（严格层 5/5）', () => {
    expect(existsSync(QUEUED_JSONL)).toBe(true);
    const records = readFileSync(QUEUED_JSONL, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as ReviewRecord);
    const queue = loadQueue();
    expect(records.length).toBe(queue.cases.length);
    const stats = computeAgreement(records);
    expect(stats.n).toBe(queue.cases.length);
    expect(stats.strict_agreements).toBe(stats.n);
    expect(stats.divergence_count).toBe(0);
    for (const record of records) {
      expect(record.verdict, record.case_id).toBe('hold');
      expect(record.rule_id, record.case_id).toBe('R8');
    }
  });

  it('回流样例不混进 20 例协议样本的一致率（两件事各答各的）', () => {
    const queue = loadQueue();
    const sample = selectReviewSample(loadCases());
    const sampleIds = new Set(sample.map((item) => item.case_id));
    // 队列里的样例允许与协议样本重叠（改规则后要重读的），但复核结果**单独成节**落盘
    const records = readFileSync(QUEUED_JSONL, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as ReviewRecord);
    const queuedIds = new Set(records.map((item) => item.case_id));
    expect(queuedIds.size).toBe(queue.cases.length);
    // 协议样本的落盘产物里不含回流补录的记录（两者是两份文件）
    const protocol = readFileSync(resolve('tests/gold/second-review.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as ReviewRecord);
    expect(protocol.length).toBe(REVIEW_SAMPLE_SIZE);
    expect(sampleIds.size).toBe(REVIEW_SAMPLE_SIZE);
  });
});
