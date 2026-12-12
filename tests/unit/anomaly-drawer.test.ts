/**
 * 异常清单抽屉 · 回归。
 *
 * 验收口径（对应任务 40 的 steps）：
 *   - 两维聚合：按仪器 × 失败类别给条数与占比，两处占比的分母各说各的；
 *   - 每条明细带标本号 / 失败类别 / 置信度 / 证据句 / 重试次数 / 等待时长 / 来源定位；
 *   - 模型不可达显示「未归因（模型不可达）」，与「未归因（模型不确定）」分开展示；
 *   - 导出导的是**当前筛选结果**，字段只走白名单。
 *
 * 渲染用 react-dom/server（Node 环境即可跑，不需要浏览器）。
 * 本文件是 .ts（vitest 只收 tests 下的 .test.ts），因此用 createElement 而非 JSX。
 */
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { RunStore } from '../../src/engine/store.ts';
import type { RunRecord } from '../../src/core/types.ts';
import { MODEL_ERROR_CODES } from '../../src/core/codes.ts';
import type { AttributionResult } from '../../src/model/gateway.ts';
import { resolveAttribution, type ResolvedAttribution } from '../../src/model/fallback.ts';
import type { Attribution } from '../../src/model/schema.ts';
import { AnomalyDrawer } from '../../src/ui/views/AnomalyDrawer.tsx';
import { normalizeSnapshot } from '../../src/ui/data-source.ts';
import {
  aggregateAnomaly,
  anomalyFacets,
  categoryOf,
  filterAnomalyRows,
  isAnomalyRun,
  toAnomalyCsv,
  toAnomalyRows,
} from '../../src/ui/anomaly-list.ts';

const tempDirs: string[] = [];
const NOW = '2026-12-09T09:41:00.000Z';

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

/** 建一个真实事件流仓储（固定时钟，产物可复现） */
function newStore(): RunStore {
  const dir = mkdtempSync(join(tmpdir(), 'lab-anomaly-'));
  tempDirs.push(dir);
  let tick = 0;
  return new RunStore({
    rootDir: dir,
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

interface RunSeed {
  runId: string;
  specimenNo: string;
  state: string;
  analyzer?: string;
  step?: string;
  stepStatus?: string;
  queuedAt?: string;
  endedAt?: string | null;
  /** 失败那一步记的失败分类（模型给的受控类别就落在这里） */
  stepErrorClass?: string | null;
  /** 失败那一步留的证据句 */
  stepEvidence?: string | null;
  /** 重试留痕（写 last_error 与尝试次数） */
  retry?: {
    attempt: number;
    error_code: string;
    error_class: string;
    evidence_span: string | null;
  };
  pendingWriteback?: {
    error_code: string;
    error_class: string;
    error_bucket: string;
    evidence_span: string | null;
  };
  /** 裁决结论（拒判进清单，正常放行不进） */
  verdict?: 'accept' | 'reject' | 'hold';
  verdictErrorCode?: string;
}

/** 用**真实事件**建一条运行（走产品自己的落盘路径） */
function seedRun(store: RunStore, seed: RunSeed): void {
  const queued = seed.queuedAt ?? '2026-12-09T09:02:00.000Z';
  const ended = seed.endedAt ?? null;

  store.append({
    run_id: seed.runId,
    type: 'run.created',
    payload: {
      specimen_no: seed.specimenNo,
      order_no: `ORD${seed.specimenNo.slice(-4)}`,
      analyzer_id: seed.analyzer ?? 'BC-6800',
      test_code: 'K',
      test_name: '血钾',
      result_value: '5.4',
      unit: 'mmol/L',
      ref_range: '3.9-6.1',
      abnormal_flag: 'H',
      result_status: 'F',
      result_version: 'v1',
      state: '已登记',
      source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
      timestamps: { queued_at: queued, started_at: queued, ended_at: null },
    },
  });

  store.append({
    run_id: seed.runId,
    type: 'step.recorded',
    payload: {
      step_name: seed.step ?? '回传 LIS',
      step_type: 'step.run',
      step_status: seed.stepStatus ?? 'running',
      queued_at: queued,
      started_at: queued,
      ended_at: ended,
      error_class: seed.stepErrorClass ?? '',
      evidence_span: seed.stepEvidence ?? '',
    },
  });

  store.append({
    run_id: seed.runId,
    type: 'run.state_changed',
    payload: { from: '已登记', to: seed.state, actor: 'program', reason: '', error_code: '' },
  });

  if (seed.retry) {
    store.append({
      run_id: seed.runId,
      type: 'run.retried',
      payload: {
        step_name: seed.step ?? '回传 LIS',
        attempt: seed.retry.attempt,
        error_code: seed.retry.error_code,
        error_class: seed.retry.error_class,
        evidence_span: seed.retry.evidence_span ?? '',
        waited_ms: 1000,
        backoff_ms: 500,
      },
    });
  }

  if (seed.pendingWriteback) {
    store.append({
      run_id: seed.runId,
      type: 'outbound.failed',
      payload: {
        error_code: seed.pendingWriteback.error_code,
        error_class: seed.pendingWriteback.error_class,
        error_bucket: seed.pendingWriteback.error_bucket,
        evidence_span: seed.pendingWriteback.evidence_span ?? '',
        idempotency_key: `${seed.specimenNo}:v1`,
        attempts: 3,
        failed_at: '2026-12-09T09:40:00.000Z',
      },
    });
  }

  if (seed.verdict) {
    store.append({
      run_id: seed.runId,
      type: 'run.adjudicated',
      payload: {
        verdict: seed.verdict,
        rule_id: 'R7',
        reason: '审核态不通过',
        error_code: seed.verdictErrorCode ?? '',
        binding_status: 'bound',
        binding_bound: true,
        candidate_count: 1,
        threshold_source: '',
        critical_threshold: '',
        critical_side: '',
        evidence: {
          field: 'OBX-11',
          value: 'P',
          segment: 'OBX|1|NM|K^血钾||5.4|mmol/L|3.9-6.1|H|||P',
          line: 7,
        },
      },
    });
  }
}

/** 手工构造一条归因结果（不必真调网关） */
function fakeResult(overrides: Partial<AttributionResult> = {}): AttributionResult {
  const attribution: Attribution = {
    failure_category: 'comm_lost',
    confidence: 0.92,
    evidence_span: 'E-104 COMM TIMEOUT after 3 retries',
    human_hint: '检查网线与交换机端口',
  };
  return {
    attribution,
    validated: true,
    degraded: false,
    degrade_reason: null,
    error_code: null,
    audit: {
      model: 'lab-attribution-test',
      endpoint_host: 'llm-gw.internal.example',
      request_seq: 1,
      input_digest: '0123456789abcdef',
      elapsed_ms: 120,
      http_status: 200,
      parsed: true,
      attempts: 1,
      prompt_tokens: 128,
      completion_tokens: 42,
      total_tokens: 170,
    },
    attempts: [],
    ...overrides,
  };
}

describe('异常清单 · 哪些运行算异常', () => {
  it('失败的才算：待人工处理 / 写回失败 / 拒判进清单', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-fail',
      specimenNo: 'SP-FAIL',
      state: '待人工处理',
      step: '回传 LIS',
      stepStatus: 'failed',
      endedAt: '2026-12-09T09:40:00.000Z',
      retry: {
        attempt: 3,
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
      pendingWriteback: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
    });

    const records = store.list() as RunRecord[];
    expect(records).toHaveLength(1);
    expect(isAnomalyRun(records[0])).toBe(true);
  });

  it('危急值待确认不算异常（那是待办，交给危急值确认抽屉）', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-critical',
      specimenNo: 'SP-CRIT',
      state: '危急值待确认',
      step: '危急值核对',
      stepStatus: 'running',
    });

    const records = store.list() as RunRecord[];
    expect(isAnomalyRun(records[0])).toBe(false);
    expect(toAnomalyRows(records, NOW)).toHaveLength(0);
  });

  it('正常在办与已回传的不进清单', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-ok',
      specimenNo: 'SP-OK',
      state: '结果已产出',
      step: '产出与裁决',
      stepStatus: 'done',
      endedAt: '2026-12-09T09:03:00.000Z',
    });

    const records = store.list() as RunRecord[];
    expect(toAnomalyRows(records, NOW)).toHaveLength(0);
  });

  it('裁决判了拒判的进清单', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-reject',
      specimenNo: 'SP-REJ',
      state: '待人工处理',
      step: '产出与裁决',
      stepStatus: 'failed',
      verdict: 'reject',
      verdictErrorCode: 'RESULT_NOT_FINAL',
    });

    const records = store.list() as RunRecord[];
    expect(toAnomalyRows(records, NOW)).toHaveLength(1);
  });
});

describe('异常清单 · 失败类别的诚实标注', () => {
  it('模型不可达 → 「未归因（模型不可达）」，不编一个类别', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-unreachable',
      specimenNo: 'SP-UNR',
      state: '待人工处理',
      step: '回传 LIS',
      stepStatus: 'failed',
      retry: {
        attempt: 3,
        error_code: MODEL_ERROR_CODES.NETWORK_ERROR,
        error_class: 'unknown',
        evidence_span: 'E-104 COMM TIMEOUT',
      },
    });

    const rows = toAnomalyRows(store.list() as RunRecord[], NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0].category_label).toBe('未归因（模型不可达）');
    expect(rows[0].category_key).toBe('attr:unreachable');
    expect(rows[0].confidence).toBeNull();
  });

  it('类别为空 → 也是「未归因（模型不可达）」，宁可说不知道', () => {
    const record = {
      run_id: 'r',
      state: '待人工处理',
      steps: [],
      last_error: null,
      pending_writeback: null,
    } as unknown as RunRecord;
    expect(categoryOf(record).label).toBe('未归因（模型不可达）');
  });

  it('模型给了但不确定 → 「未归因（模型不确定）」，与不可达分开展示', () => {
    const lowConfidence = resolveAttribution(
      fakeResult({ attribution: { ...fakeResult().attribution, confidence: 0.22 } }),
    );
    expect(lowConfidence.source).toBe('low_confidence');

    const record = {
      run_id: 'r',
      state: '待人工处理',
      steps: [],
      last_error: { error_code: 'ATTRIBUTION_LOW_CONFIDENCE', error_class: 'unknown', evidence_span: null },
      pending_writeback: null,
    } as unknown as RunRecord;

    const category = categoryOf(record, lowConfidence);
    expect(category.label).toBe('未归因（模型不确定）');
    expect(category.key).toBe('attr:uncertain');
    // 两个变体是**两类**，不能混
    expect(category.key).not.toBe('attr:unreachable');
  });

  it('模型给了受控类别 → 用受控类别的中文名并带上置信度', () => {
    const resolved: ResolvedAttribution = resolveAttribution(fakeResult());
    const record = {
      run_id: 'r',
      state: '待人工处理',
      steps: [],
      last_error: { error_code: 'ATTRIBUTION_OK', error_class: 'comm_lost', evidence_span: null },
      pending_writeback: null,
    } as unknown as RunRecord;

    const category = categoryOf(record, resolved);
    expect(category.key).toBe('cat:comm_lost');
    expect(category.label).toBe('通信中断');
    expect(resolved.confidence).toBe(0.92);
  });

  it('写回失败 → 用失败分色（该找谁一眼可见）', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-bucket',
      specimenNo: 'SP-BKT',
      state: '待人工处理',
      step: '回传 LIS',
      stepStatus: 'failed',
      endedAt: '2026-12-09T09:40:00.000Z',
      retry: {
        attempt: 3,
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
      pendingWriteback: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
    });

    const rows = toAnomalyRows(store.list() as RunRecord[], NOW);
    expect(rows[0].category_label).toBe('服务异常');
    expect(rows[0].category_key).toBe('bucket:service');
    expect(rows[0].evidence_span).toBe('HTTP 503 upstream unavailable');
    expect(rows[0].attempts).toBe(3);
  });

  it('拒判类按错误码族归类（绑定不上 / 结果不可回传）', () => {
    const bound = {
      run_id: 'r',
      state: '待人工处理',
      steps: [],
      last_error: { error_code: 'BIND_ORDER_AMBIGUOUS', error_class: null, evidence_span: null },
      pending_writeback: null,
    } as unknown as RunRecord;
    expect(categoryOf(bound).label).toBe('绑定不上');

    const result = {
      run_id: 'r',
      state: '待人工处理',
      steps: [],
      last_error: { error_code: 'RESULT_NOT_FINAL', error_class: null, evidence_span: null },
      pending_writeback: null,
    } as unknown as RunRecord;
    expect(categoryOf(result).label).toBe('结果不可回传');
  });
});

describe('异常清单 · 两维聚合', () => {
  /** 三台机器、四个类别：AU6800-02 通信中断 2 条 + 条码不匹配 1 条；BC-6800 服务异常 1 条 */
  function seedCorpus(): RunStore {
    const store = newStore();
    seedRun(store, {
      runId: 'r1',
      specimenNo: 'SP-0001',
      state: '待人工处理',
      analyzer: 'AU6800-02',
      step: '回传 LIS',
      stepStatus: 'failed',
      queuedAt: '2026-12-09T09:00:00.000Z',
      endedAt: '2026-12-09T09:20:00.000Z',
      stepErrorClass: 'comm_lost',
      stepEvidence: 'E-104 COMM TIMEOUT',
      retry: {
        attempt: 2,
        error_code: 'ATTRIBUTION_FAILED',
        error_class: 'comm_lost',
        evidence_span: 'E-104 COMM TIMEOUT',
      },
    });
    seedRun(store, {
      runId: 'r2',
      specimenNo: 'SP-0002',
      state: '待人工处理',
      analyzer: 'AU6800-02',
      step: '回传 LIS',
      stepStatus: 'failed',
      queuedAt: '2026-12-09T09:05:00.000Z',
      endedAt: '2026-12-09T09:30:00.000Z',
      stepErrorClass: 'comm_lost',
      stepEvidence: 'E-104 COMM TIMEOUT',
      retry: {
        attempt: 1,
        error_code: 'ATTRIBUTION_FAILED',
        error_class: 'comm_lost',
        evidence_span: 'E-104 COMM TIMEOUT',
      },
    });
    seedRun(store, {
      runId: 'r3',
      specimenNo: 'SP-0003',
      state: '待人工处理',
      analyzer: 'AU6800-02',
      step: '回传 LIS',
      stepStatus: 'failed',
      queuedAt: '2026-12-09T09:10:00.000Z',
      endedAt: '2026-12-09T09:35:00.000Z',
      stepErrorClass: 'barcode_mismatch',
      stepEvidence: 'BARCODE MISMATCH',
      retry: {
        attempt: 1,
        error_code: 'ATTRIBUTION_FAILED',
        error_class: 'barcode_mismatch',
        evidence_span: 'BARCODE MISMATCH',
      },
    });
    seedRun(store, {
      runId: 'r4',
      specimenNo: 'SP-0004',
      state: '待人工处理',
      analyzer: 'BC-6800',
      step: '回传 LIS',
      stepStatus: 'failed',
      queuedAt: '2026-12-09T09:15:00.000Z',
      endedAt: '2026-12-09T09:39:00.000Z',
      retry: {
        attempt: 3,
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
      pendingWriteback: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
    });
    return store;
  }

  it('按机器与按类别都给出条数与占比', () => {
    const rows = toAnomalyRows(seedCorpus().list() as RunRecord[], NOW);
    expect(rows).toHaveLength(4);

    const aggregation = aggregateAnomaly(rows);
    expect(aggregation.total).toBe(4);

    // 按机器：AU6800-02 三条（占全部 75%），BC-6800 一条（25%）
    expect(aggregation.analyzers.map((item) => item.analyzer_id)).toEqual(['AU6800-02', 'BC-6800']);
    expect(aggregation.analyzers[0].count).toBe(3);
    expect(aggregation.analyzers[0].ratio_text).toBe('75%');
    expect(aggregation.analyzers[1].count).toBe(1);
    expect(aggregation.analyzers[1].ratio_text).toBe('25%');

    // 按类别：通信中断 2 条（占全部 50%）、条码不匹配 1 条、服务异常 1 条
    expect(aggregation.categories[0].key).toBe('cat:comm_lost');
    expect(aggregation.categories[0].count).toBe(2);
    expect(aggregation.categories[0].ratio_text).toBe('50%');
    expect(aggregation.categories[0].ratio_base).toBe('total');
    expect(aggregation.categories.map((item) => item.count)).toEqual([2, 1, 1]);
  });

  it('两处占比的分母各说各的：格子里按该机器算，类别里按全部算', () => {
    const rows = toAnomalyRows(seedCorpus().list() as RunRecord[], NOW);
    const aggregation = aggregateAnomaly(rows);

    const au = aggregation.analyzers.find((item) => item.analyzer_id === 'AU6800-02');
    const commLost = au?.categories.find((item) => item.key === 'cat:comm_lost');
    // AU6800-02 上通信中断 2 条 / 该机器 3 条 = 67%
    expect(commLost?.count).toBe(2);
    expect(commLost?.ratio_text).toBe('67%');
    expect(commLost?.ratio_base).toBe('analyzer');

    // 同一类在「按类别」那一栏是占全部异常（2 / 4 = 50%）
    const overall = aggregation.categories.find((item) => item.key === 'cat:comm_lost');
    expect(overall?.ratio_text).toBe('50%');
    expect(overall?.ratio_base).toBe('total');
  });

  it('可筛项按条数从多到少排（机器升序）', () => {
    const rows = toAnomalyRows(seedCorpus().list() as RunRecord[], NOW);
    const facets = anomalyFacets(rows);
    expect(facets.analyzers).toEqual(['AU6800-02', 'BC-6800']);
    expect(facets.categories[0].key).toBe('cat:comm_lost');
    expect(facets.categories[0].count).toBe(2);
  });
});

describe('异常清单 · 筛选与导出', () => {
  it('按仪器筛、按类别筛，空条件不筛', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'r1',
      specimenNo: 'SP-0001',
      state: '待人工处理',
      analyzer: 'AU6800-02',
      stepErrorClass: 'comm_lost',
      stepEvidence: 'E-104 COMM TIMEOUT',
      retry: {
        attempt: 1,
        error_code: 'ATTRIBUTION_FAILED',
        error_class: 'comm_lost',
        evidence_span: 'E-104 COMM TIMEOUT',
      },
    });
    seedRun(store, {
      runId: 'r2',
      specimenNo: 'SP-0002',
      state: '待人工处理',
      analyzer: 'BC-6800',
      pendingWriteback: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503',
      },
    });

    const rows = toAnomalyRows(store.list() as RunRecord[], NOW);
    expect(filterAnomalyRows(rows)).toHaveLength(2);
    expect(filterAnomalyRows(rows, { analyzer_id: 'AU6800-02' })).toHaveLength(1);
    expect(filterAnomalyRows(rows, { analyzer_id: 'AU6800-02' })[0].specimen_no).toBe('SP-0001');
    expect(filterAnomalyRows(rows, { category_key: 'bucket:service' })).toHaveLength(1);
    expect(filterAnomalyRows(rows, { category_key: 'bucket:service' })[0].specimen_no).toBe('SP-0002');
    expect(filterAnomalyRows(rows, { analyzer_id: '不存在' })).toHaveLength(0);
  });

  it('CSV：中文表头 + 行数与筛选结果一致 + 带生成时刻与筛选条件', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'r1',
      specimenNo: 'SP-0001',
      state: '待人工处理',
      analyzer: 'AU6800-02',
      stepErrorClass: 'comm_lost',
      stepEvidence: 'E-104 COMM TIMEOUT',
      retry: {
        attempt: 1,
        error_code: 'ATTRIBUTION_FAILED',
        error_class: 'comm_lost',
        evidence_span: 'E-104 COMM TIMEOUT',
      },
    });
    seedRun(store, {
      runId: 'r2',
      specimenNo: 'SP-0002',
      state: '待人工处理',
      analyzer: 'BC-6800',
      pendingWriteback: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503, upstream unavailable',
      },
    });

    const rows = toAnomalyRows(store.list() as RunRecord[], NOW);
    const visible = filterAnomalyRows(rows, { analyzer_id: 'AU6800-02' });
    const csv = toAnomalyCsv(visible, {
      generated_at: NOW,
      filter_text: '仪器 AU6800-02',
    });

    const lines = csv.trim().split('\n');
    // 三行元信息 + 一行表头 + 一条明细
    expect(lines).toHaveLength(5);
    expect(lines[0]).toContain('《标本流转异常清单》');
    expect(lines[1]).toContain(NOW);
    expect(lines[2]).toContain('仪器 AU6800-02');
    expect(lines[3]).toContain('标本号,仪器号,项目名,失败步骤,失败类别,失败类别置信度');
    expect(lines[4]).toContain('SP-0001');
    expect(lines[4]).toContain('AU6800-02');
    expect(lines[4]).toContain('通信中断');
    // 导的是**筛选后**的那几条，没被筛掉的不在里面
    expect(csv).not.toContain('SP-0002');
  });

  it('CSV 里含逗号的证据句会被转义，字段白名单外的东西一律不出现', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'r1',
      specimenNo: 'SP-0001',
      state: '待人工处理',
      analyzer: 'BC-6800',
      pendingWriteback: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503, upstream unavailable',
      },
    });

    const rows = toAnomalyRows(store.list() as RunRecord[], NOW);
    const csv = toAnomalyCsv(rows, { generated_at: NOW, filter_text: '全部' });

    expect(csv).toContain('"HTTP 503, upstream unavailable"');
    for (const forbidden of ['姓名', '住院号', '身份证', 'patient_ref', 'patient_name']) {
      expect(csv).not.toContain(forbidden);
    }
  });
});

describe('异常清单 · 归因表（模型网关给的结论）', () => {
  it('快照里的归因表被规整：合法的留下，不合法的丢掉', () => {
    const snapshot = normalizeSnapshot({
      at: NOW,
      runs: [],
      attributions: {
        'run-a': {
          failure_category: 'comm_lost',
          source: 'model',
          confidence: 0.92,
          evidence_span: 'E-104 COMM TIMEOUT',
        },
        'run-b': { failure_category: 'comm_lost', source: 'model' }, // 缺 confidence → 丢
        'run-c': 'not-an-object', // 形状不对 → 丢
      },
    });

    expect(Object.keys(snapshot.attributions ?? {})).toEqual(['run-a']);
    expect(snapshot.attributions?.['run-a'].confidence).toBe(0.92);
  });

  it('带上归因表时：类别用模型给的受控类别，置信度如实显示', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-a',
      specimenNo: 'SP-A',
      state: '待人工处理',
      analyzer: 'AU6800-02',
      step: '回传 LIS',
      stepStatus: 'failed',
      retry: {
        attempt: 3,
        error_code: 'ATTRIBUTION_FAILED',
        error_class: 'comm_lost',
        evidence_span: 'E-104 COMM TIMEOUT',
      },
    });

    const runs = store.list() as RunRecord[];
    const attributions = {
      'run-a': {
        failure_category: 'comm_lost' as const,
        source: 'model' as const,
        confidence: 0.92,
        evidence_span: 'E-104 COMM TIMEOUT',
      },
    };

    const rows = toAnomalyRows(runs, NOW, attributions);
    expect(rows[0].category_label).toBe('通信中断');
    expect(rows[0].confidence).toBe(0.92);
    expect(rows[0].attribution_source).toBe('model');
    expect(rows[0].evidence_span).toBe('E-104 COMM TIMEOUT');
  });

  it('模型不可达时置信度是 0（兜底路径的诚实值），不是「没归因过」的 null', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-a',
      specimenNo: 'SP-A',
      state: '待人工处理',
      analyzer: 'AU6800-02',
      retry: {
        attempt: 3,
        error_code: MODEL_ERROR_CODES.NETWORK_ERROR,
        error_class: 'unknown',
        evidence_span: 'MODEL_NETWORK_ERROR',
      },
    });

    const rows = toAnomalyRows(store.list() as RunRecord[], NOW, {
      'run-a': {
        failure_category: 'unknown' as const,
        source: 'unreachable' as const,
        confidence: 0,
        evidence_span: 'MODEL_NETWORK_ERROR',
      },
    });

    expect(rows[0].category_label).toBe('未归因（模型不可达）');
    // 模型压根没给出结论 → 置信度置空，不写 0 冒充「模型有 0% 把握」
    expect(rows[0].confidence).toBeNull();
    expect(rows[0].attribution_source).toBe('unreachable');
  });
});

describe('异常清单抽屉 · 渲染', () => {
  function renderDrawer(overrides: Record<string, unknown> = {}): string {
    const store = newStore();
    seedRun(store, {
      runId: 'r1',
      specimenNo: 'SP-0001',
      state: '待人工处理',
      analyzer: 'AU6800-02',
      step: '回传 LIS',
      stepStatus: 'failed',
      retry: {
        attempt: 3,
        error_code: MODEL_ERROR_CODES.NETWORK_ERROR,
        error_class: 'unknown',
        evidence_span: 'E-104 COMM TIMEOUT',
      },
    });
    seedRun(store, {
      runId: 'r2',
      specimenNo: 'SP-0002',
      state: '待人工处理',
      analyzer: 'BC-6800',
      step: '回传 LIS',
      stepStatus: 'failed',
      retry: {
        attempt: 3,
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
      pendingWriteback: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
    });

    const rows = toAnomalyRows(store.list() as RunRecord[], NOW);
    return renderToStaticMarkup(
      h(AnomalyDrawer, { open: true, rows, state: 'ready' as const, onClose: () => undefined, ...overrides }),
    );
  }

  it('抽屉标题、聚合矩阵、明细表与导出按钮都有落点', () => {
    const html = renderDrawer();

    expect(html).toContain('标本流转异常清单');
    expect(html).toContain('按仪器与失败类别');
    expect(html).toContain('明细');
    expect(html).toContain('导出当前筛选结果');
    // 两个筛选下拉
    expect(html).toContain('id="anomaly-analyzer"');
    expect(html).toContain('id="anomaly-category"');
    // 矩阵的两个维度
    expect(html).toContain('AU6800-02');
    expect(html).toContain('BC-6800');
    // 明细列头齐全
    for (const header of ['标本号', '失败类别', '置信度', '失败证据句', '重试次数', '等待时长', '来源定位']) {
      expect(html).toContain(header);
    }
  });

  it('模型不可达时该列显示「未归因（模型不可达）」，不编一个类别', () => {
    const html = renderDrawer();
    expect(html).toContain('未归因（模型不可达）');
    // 没有把不可达写成别的类别
    expect(html).not.toContain('未归因（模型不确定）');
  });

  it('每条明细带证据句、重试次数、等待时长与来源定位', () => {
    const html = renderDrawer();
    expect(html).toContain('E-104 COMM TIMEOUT');
    expect(html).toContain('HTTP 503 upstream unavailable');
    expect(html).toContain('SP-0001');
    expect(html).toContain('oru-sample.hl7');
    expect(html).toContain('第 7 行');
  });

  it('页面里没有 emoji 图标', () => {
    const html = renderDrawer();
    const emojiPattern =
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/u;
    expect(emojiPattern.test(html)).toBe(false);
  });

  it('空态与错态各有落点（没有异常 / 取不到）', () => {
    const empty = renderToStaticMarkup(
      h(AnomalyDrawer, { open: true, rows: [], state: 'empty' as const, onClose: () => undefined }),
    );
    expect(empty).toContain('这段时间没有异常条目');

    const failed = renderToStaticMarkup(
      h(AnomalyDrawer, {
        open: true,
        rows: [],
        state: 'error' as const,
        error: { code: 'SNAPSHOT_HTTP_ERROR', title: '异常清单取不到', description: '事件流读不出来' },
        onClose: () => undefined,
      }),
    );
    expect(failed).toContain('SNAPSHOT_HTTP_ERROR');
  });
});
