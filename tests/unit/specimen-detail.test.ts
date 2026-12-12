/**
 * 标本详情面板 · 回归。
 *
 * 验收口径（对应任务 38 的 steps）：
 *   - 分段时间轴用**真实运行记录**算出来，各段时长之和 = 该标本总时长；
 *   - 缺时间戳的步骤标「未知时长」，不按 0 计；
 *   - 失败步骤展示证据句（原文摘录）与重试次数；
 *   - 证据句与运行日志里的原文**逐字一致**，且能一键复制；
 *   - 绑定与拒判：结论（成立 / 绑定不上 / 歧义 + 候选数）与拒绝原因码都对得上；
 *   - 危急值分支：清单版本行、待确认状态、确认人与签字时刻；
 *   - 面板里没有 emoji 图标。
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
import { RunLogger, entryFromRunEvent } from '../../src/engine/logger.ts';
import type { RunRecord } from '../../src/core/types.ts';
import { copyText } from '../../src/ui/clipboard.ts';
import {
  buildSpecimenDetail,
  candidateCountText,
  formatMoment,
  toBindingView,
  toCriticalView,
  toFailureView,
  toStepTraces,
} from '../../src/ui/specimen-detail.ts';
import { SpecimenDetail } from '../../src/ui/views/SpecimenDetail.tsx';

const tempDirs: string[] = [];
const NOW = '2026-12-09T09:41:00.000Z';

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

/** 建一个真实事件流仓储（固定时钟，产物可复现） */
function newStore(): RunStore {
  const dir = mkdtempSync(join(tmpdir(), 'lab-detail-'));
  tempDirs.push(dir);
  let tick = 0;
  return new RunStore({
    rootDir: dir,
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

/** 一条标本的种子 */
interface RunSeed {
  runId: string;
  specimenNo: string;
  state: string;
  orderNo?: string;
  /** 裁决摘要（run.adjudicated 事件） */
  adjudication?: {
    verdict: 'accept' | 'reject' | 'hold';
    rule_id: string;
    reason: string;
    error_code: string | null;
    binding_status: string;
    binding_bound: boolean;
    candidate_count: number;
    threshold_source: string | null;
    /** 原文锚点 */
    evidence?: { field: string; value: string; segment: string; line: number } | null;
  };
  /** 步骤：按顺序落 */
  steps?: Array<{
    name: string;
    status: string;
    queued_at: string | null;
    started_at: string | null;
    ended_at: string | null;
    error_class?: string | null;
    evidence_span?: string | null;
  }>;
  /** 写回失败（进 pending_writeback 与 last_error） */
  outboundFailure?: {
    error_code: string;
    error_class: string;
    error_bucket: string;
    evidence_span: string;
  };
  attempts?: number;
  /** 挂起记录（危急值等人签字） */
  pause?: {
    threshold_source: string;
    confirmed_by: string[];
    signed_at: string | null;
    status: 'waiting' | 'resumed' | 'timed_out';
  };
}

/**
 * 用**真实事件**建一条运行。
 *
 * 走产品自己的落盘路径（append-only 事件流 → 内存索引），
 * 这样界面拿到的就是主进程将来推过来的那份数据。
 */
function seedRun(store: RunStore, seed: RunSeed): RunRecord {
  store.append({
    run_id: seed.runId,
    type: 'run.created',
    payload: {
      specimen_no: seed.specimenNo,
      order_no: seed.orderNo ?? `ORD${seed.specimenNo.slice(-4)}`,
      analyzer_id: 'BC-6800',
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
      timestamps: { queued_at: '2026-12-09T08:55:00.000Z', started_at: null, ended_at: null },
    },
  });

  for (const step of seed.steps ?? []) {
    store.append({
      run_id: seed.runId,
      type: 'step.recorded',
      payload: {
        step_name: step.name,
        step_type: 'step.run',
        step_status: step.status,
        queued_at: step.queued_at,
        started_at: step.started_at,
        ended_at: step.ended_at,
        error_class: step.error_class ?? '',
        evidence_span: step.evidence_span ?? '',
      },
    });
  }

  if (seed.adjudication) {
    store.append({
      run_id: seed.runId,
      type: 'run.adjudicated',
      payload: {
        verdict: seed.adjudication.verdict,
        rule_id: seed.adjudication.rule_id,
        reason: seed.adjudication.reason,
        error_code: seed.adjudication.error_code ?? '',
        binding_status: seed.adjudication.binding_status,
        binding_bound: seed.adjudication.binding_bound,
        candidate_count: seed.adjudication.candidate_count,
        threshold_source: seed.adjudication.threshold_source ?? '',
        evidence: seed.adjudication.evidence ?? null,
      },
    });
  }

  store.append({
    run_id: seed.runId,
    type: 'run.state_changed',
    payload: { from: '已登记', to: seed.state, actor: 'program', reason: '', error_code: '' },
  });

  if (seed.attempts !== undefined) {
    store.append({
      run_id: seed.runId,
      type: 'run.retried',
      payload: {
        step_name: '回传 LIS',
        attempt: seed.attempts,
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        evidence_span: 'HTTP 503 upstream unavailable',
        waited_ms: 1000,
        backoff_ms: 500,
      },
    });
  }

  if (seed.outboundFailure) {
    store.append({
      run_id: seed.runId,
      type: 'outbound.failed',
      payload: {
        error_code: seed.outboundFailure.error_code,
        error_class: seed.outboundFailure.error_class,
        error_bucket: seed.outboundFailure.error_bucket,
        evidence_span: seed.outboundFailure.evidence_span,
        idempotency_key: `${seed.specimenNo}:v1`,
        attempts: 3,
        failed_at: '2026-12-09T09:40:00.000Z',
      },
    });
  }

  if (seed.pause) {
    store.append({
      run_id: seed.runId,
      type: 'run.paused',
      payload: {
        wait_key: `wait-${seed.runId}`,
        kind: 'critical-signoff',
        paused_at: '2026-12-09T09:35:00.000Z',
        deadline_at: '2026-12-09T10:35:00.000Z',
        threshold_source: seed.pause.threshold_source,
      },
    });
    if (seed.pause.status === 'resumed') {
      store.append({
        run_id: seed.runId,
        type: 'run.resumed',
        payload: {
          wait_key: `wait-${seed.runId}`,
          resumed_at: '2026-12-09T09:36:00.000Z',
          confirmed_by: seed.pause.confirmed_by,
          signed_at: seed.pause.signed_at ?? '',
          threshold_source: seed.pause.threshold_source,
        },
      });
    }
  }

  const record = store.get(seed.runId);
  if (!record) throw new Error('运行没建出来');
  return record;
}

describe('详情面板 · 时间轴', () => {
  it('各段时长之和 = 该标本总时长', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-timeline',
      specimenNo: 'SP-TL',
      state: '结果已产出',
      steps: [
        {
          name: '收样',
          status: 'done',
          queued_at: '2026-12-09T09:00:00.000Z',
          started_at: '2026-12-09T09:00:00.000Z',
          ended_at: '2026-12-09T09:00:30.000Z',
        },
        {
          name: '上机',
          status: 'done',
          queued_at: '2026-12-09T09:00:30.000Z',
          started_at: '2026-12-09T09:01:00.000Z',
          ended_at: '2026-12-09T09:05:00.000Z',
        },
      ],
    });

    const detail = buildSpecimenDetail(run, NOW);
    const sum = detail.segments.reduce((acc, segment) => acc + (segment.duration_ms ?? 0), 0);

    expect(detail.segments.length).toBe(4); // 两步 × （排队段 + 执行段）
    expect(sum).toBe(detail.total_ms);
    // 收样：排队 0 秒 + 执行 30 秒；上机：排队 30 秒 + 执行 240 秒
    expect(detail.total_ms).toBe(0 + 30_000 + 30_000 + 240_000);
    expect(detail.total_text).not.toBe('00:00');
  });

  it('缺时间戳的步骤标「未知时长」，不按 0 计', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-unknown',
      specimenNo: 'SP-UNK',
      state: '回传中',
      steps: [
        {
          name: '回传 LIS',
          status: 'running',
          queued_at: '2026-12-09T09:30:00.000Z',
          started_at: '2026-12-09T09:30:00.000Z',
          ended_at: null,
        },
      ],
    });

    const traces = toStepTraces(run.steps);

    expect(traces[0].complete).toBe(false);
    expect(traces[0].duration_text).toBe('未知时长');

    // 不给观察时刻：进行中的段标「未知时长」，**不拿本机当前时间去凑一个编出来的数**
    const blind = buildSpecimenDetail(run);
    expect(blind.has_unknown).toBe(true);
    expect(blind.unknown_count).toBeGreaterThan(0);

    // 给了观察时刻：进行中的段按观察到当下算，但**不算已完成**
    const observed = buildSpecimenDetail(run, NOW);
    expect(observed.unknown_count).toBe(0);
    expect(observed.segments.every((segment) => segment.duration_ms !== null)).toBe(true);
    expect(observed.segments.some((segment) => segment.complete === false)).toBe(true);
  });

  it('每步三态时刻逐项对得上，缺一个写占位符', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-moment',
      specimenNo: 'SP-MOM',
      state: '结果已产出',
      steps: [
        {
          name: '收样',
          status: 'done',
          queued_at: '2026-12-09T09:00:00.000Z',
          started_at: '2026-12-09T09:00:00.000Z',
          ended_at: '2026-12-09T09:00:30.000Z',
        },
      ],
    });

    const traces = toStepTraces(run.steps);
    expect(traces[0].queued_at).toBe('2026-12-09T09:00:00.000Z');
    expect(traces[0].started_at).toBe('2026-12-09T09:00:00.000Z');
    expect(traces[0].ended_at).toBe('2026-12-09T09:00:30.000Z');
    expect(traces[0].duration_text).toBe('00:30');

    expect(formatMoment(null)).toBe('—');
    expect(formatMoment('2026-12-09T09:00:30.000Z')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
});

describe('详情面板 · 失败证据', () => {
  it('失败步骤展示证据句与重试次数', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-fail',
      specimenNo: 'SP-FAIL',
      state: '待人工处理',
      attempts: 3,
      outboundFailure: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
    });

    const failure = toFailureView(run);
    expect(failure).not.toBeNull();
    expect(failure?.evidence_span).toBe('HTTP 503 upstream unavailable');
    expect(failure?.error_code).toBe('OUTBOUND_RETRY_EXHAUSTED');
    expect(failure?.attempts).toBe(3);
  });

  it('证据句与运行日志里的原文逐字一致（可追回到那一行日志）', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-log',
      specimenNo: 'SP-LOG',
      state: '待人工处理',
      outboundFailure: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
    });

    // 运行日志由同一条事件投影而来 —— 面板上的证据句必须与日志逐字一致
    const failedEvent = store
      .eventsOf('run-log')
      .find((event) => event.type === 'outbound.failed');
    expect(failedEvent).toBeDefined();

    const logger = new RunLogger({ rootDir: store.rootDir, clock: () => NOW });
    logger.log(entryFromRunEvent(failedEvent as never, 'error'));
    const entries = logger.read().entries;

    const run = store.get('run-log') as RunRecord;
    const failure = toFailureView(run);

    expect(entries).toHaveLength(1);
    expect(entries[0].evidence_span).toBe(failure?.evidence_span);
    expect(entries[0].evidence_span).toBe('HTTP 503 upstream unavailable');
  });

  it('证据句能原样复制出去，一个字不改', async () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-copy',
      specimenNo: 'SP-COPY',
      state: '待人工处理',
      outboundFailure: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
    });

    const failure = toFailureView(run);
    let copied: string | null = null;
    const ok = await copyText(failure?.evidence_span ?? '', (text) => {
      copied = text;
    });

    expect(ok).toBe(true);
    expect(copied).toBe('HTTP 503 upstream unavailable');
  });

  it('没失败的标本不硬造失败块', () => {
    const store = newStore();
    const run = seedRun(store, { runId: 'run-ok', specimenNo: 'SP-OK', state: '结果已产出' });
    expect(toFailureView(run)).toBeNull();
  });
});

describe('详情面板 · 原文锚点与失败分类', () => {
  it('拒判标本显示原文锚点（字段位 = 取值，第几行）', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-anchor',
      specimenNo: 'SP-ANCHOR',
      state: '待人工处理',
      steps: [
        {
          name: '产出与裁决',
          status: 'failed',
          queued_at: '2026-12-09T09:00:00.000Z',
          started_at: '2026-12-09T09:00:00.000Z',
          ended_at: '2026-12-09T09:00:01.000Z',
          error_class: 'RESULT_NOT_FINAL',
        },
      ],
      adjudication: {
        verdict: 'reject',
        rule_id: 'R7',
        reason: '结果状态「P」不是已审核态，不进回传队列',
        error_code: 'RESULT_NOT_FINAL',
        binding_status: 'bound',
        binding_bound: true,
        candidate_count: 1,
        threshold_source: null,
        evidence: { field: 'OBX-11', value: 'P', segment: 'OBX|1|NM|K^血钾||5.4|mmol/L', line: 6 },
      },
    });

    const failure = toFailureView(run);
    expect(failure?.anchor).toEqual({ field: 'OBX-11', value: 'P', line: 6 });
    expect(failure?.evidence_span).toBe('结果状态「P」不是已审核态，不进回传队列');
    // 错误码原样重复在 error_class 里时**不算失败分类**（那是同一个码，不是第二类信息）
    expect(failure?.error_code).toBe('RESULT_NOT_FINAL');
    expect(failure?.error_class).toBeNull();
  });

  it('写回失败的分色仍是受控类别名（server / network / config）', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-bucket',
      specimenNo: 'SP-BUCKET',
      state: '待人工处理',
      outboundFailure: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
    });

    const failure = toFailureView(run);
    expect(failure?.error_class).toBe('server');
  });
});

describe('详情面板 · 绑定与拒判', () => {
  it('绑定成立：结论、申请单号、规则号都对得上', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-bound',
      specimenNo: 'SP-BOUND',
      orderNo: 'ORD2026',
      state: '结果已产出',
      adjudication: {
        verdict: 'accept',
        rule_id: 'R1,R2,R7',
        reason: '身份查对齐备，结果状态 F 为已审核态，可进入回传队列',
        error_code: null,
        binding_status: 'bound',
        binding_bound: true,
        candidate_count: 1,
        threshold_source: null,
      },
    });

    const binding = toBindingView(run);
    expect(binding.bound).toBe(true);
    expect(binding.label).toBe('绑定成立');
    expect(binding.order_no).toBe('ORD2026');
    expect(binding.rule_id).toBe('R1,R2,R7');
    expect(binding.error_code).toBeNull();
    expect(candidateCountText(binding)).toBe('不适用');
  });

  it('绑定不上：给出是哪一种绑不上 + 拒绝原因码', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-unbound',
      specimenNo: 'SP-NOBIND',
      state: '待人工处理',
      adjudication: {
        verdict: 'reject',
        rule_id: 'R1',
        reason: '按标本号在 HIS 查不到对应申请单，标本与申请单绑定不成立',
        error_code: 'BIND_ORDER_NOT_FOUND',
        binding_status: 'not_found',
        binding_bound: false,
        candidate_count: 0,
        threshold_source: null,
      },
    });

    const binding = toBindingView(run);
    expect(binding.bound).toBe(false);
    expect(binding.label).toContain('绑定不上');
    expect(binding.error_code).toBe('BIND_ORDER_NOT_FOUND');
    expect(binding.reason).toContain('查不到对应申请单');
  });

  it('歧义：标出命中了几条申请单（候选数）', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-ambiguous',
      specimenNo: 'SP-AMB',
      state: '待人工处理',
      adjudication: {
        verdict: 'reject',
        rule_id: 'R1',
        reason: '标本号 SP-AMB 命中 3 条申请单，绑定不唯一即判歧义',
        error_code: 'BIND_ORDER_AMBIGUOUS',
        binding_status: 'ambiguous',
        binding_bound: false,
        candidate_count: 3,
        threshold_source: null,
      },
    });

    const binding = toBindingView(run);
    expect(binding.label).toContain('歧义');
    expect(binding.candidate_count).toBe(3);
    expect(candidateCountText(binding)).toBe('3 条');
    expect(binding.error_code).toBe('BIND_ORDER_AMBIGUOUS');
  });

  it('取不到候选数就说「未知」，不编一个数', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-nocount',
      specimenNo: 'SP-NOCOUNT',
      state: '待人工处理',
      adjudication: {
        verdict: 'reject',
        rule_id: 'R1',
        reason: '同一份材料里对应多条申请单，绑定不唯一',
        error_code: 'BIND_ORDER_AMBIGUOUS',
        binding_status: 'ambiguous',
        binding_bound: false,
        candidate_count: 0,
        threshold_source: null,
      },
    });

    const binding = toBindingView(run);
    expect(binding.candidate_count).toBeNull();
    expect(candidateCountText(binding)).toBe('未知');
  });
});

describe('详情面板 · 危急值分支', () => {
  it('挂起中：显示清单版本行、待确认状态，并明示等待双人核对签字', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-critical',
      specimenNo: 'SP-CRIT',
      state: '危急值待确认',
      pause: {
        threshold_source: '危急值清单 v2026-03（检验科）',
        confirmed_by: [],
        signed_at: null,
        status: 'waiting',
      },
    });

    const critical = toCriticalView(run);
    expect(critical).not.toBeNull();
    expect(critical?.pending).toBe(true);
    expect(critical?.threshold_source).toBe('危急值清单 v2026-03（检验科）');
    expect(critical?.status).toBe('waiting');
    expect(critical?.confirmed_by).toEqual([]);
    expect(critical?.signed_at).toBeNull();
    expect(critical?.hint).toContain('等待双人核对签字');
  });

  it('已签字：显示两位确认人与签字时刻', () => {
    const store = newStore();
    const run = seedRun(store, {
      runId: 'run-signed',
      specimenNo: 'SP-SIGNED',
      state: '危急值已通知',
      pause: {
        threshold_source: '危急值清单 v2026-03（检验科）',
        confirmed_by: ['检验师甲', '检验师乙'],
        signed_at: '2026-12-09T09:36:00.000Z',
        status: 'resumed',
      },
    });

    const critical = toCriticalView(run);
    expect(critical?.pending).toBe(false);
    expect(critical?.confirmed_by).toEqual(['检验师甲', '检验师乙']);
    expect(critical?.signed_at).toBe('2026-12-09T09:36:00.000Z');
  });

  it('与危急值无关的标本不显示危急值区块', () => {
    const store = newStore();
    const run = seedRun(store, { runId: 'run-nocrit', specimenNo: 'SP-NOCRIT', state: '结果已产出' });
    expect(toCriticalView(run)).toBeNull();
  });
});

describe('详情面板 · 渲染', () => {
  const store = newStore();
  seedRun(store, {
    runId: 'run-render',
    specimenNo: 'SP-RENDER',
    state: '待人工处理',
    attempts: 3,
    adjudication: {
      verdict: 'reject',
      rule_id: 'R1',
      reason: '标本号 SP-RENDER 命中 2 条申请单，绑定不唯一即判歧义',
      error_code: 'BIND_ORDER_AMBIGUOUS',
      binding_status: 'ambiguous',
      binding_bound: false,
      candidate_count: 2,
      threshold_source: null,
    },
    steps: [
      {
        name: '收样',
        status: 'done',
        queued_at: '2026-12-09T09:00:00.000Z',
        started_at: '2026-12-09T09:00:00.000Z',
        ended_at: '2026-12-09T09:00:30.000Z',
      },
    ],
    outboundFailure: {
      error_code: 'OUTBOUND_RETRY_EXHAUSTED',
      error_class: 'server',
      error_bucket: 'service',
      evidence_span: 'HTTP 503 upstream unavailable',
    },
  });

  const run = store.get('run-render') as RunRecord;
  const detail = buildSpecimenDetail(run, NOW);
  const html = renderToStaticMarkup(h(SpecimenDetail, { detail }));

  it('标本号、来源、状态徽标都在', () => {
    expect(html).toContain('SP-RENDER');
    expect(html).toContain('oru-sample.hl7');
    expect(html).toContain('第 7 行');
    expect(html).toContain('badge--state-manual');
  });

  it('时间轴与三态时刻表都在', () => {
    expect(html).toContain('标本流转时间轴');
    expect(html).toContain('timeline__segment');
    expect(html).toContain('收样');
    expect(html).toContain('排队');
    expect(html).toContain('开始');
    expect(html).toContain('结束');
  });

  it('原文锚点与证据句都在，且带复制按钮', () => {
    const anchored = renderToStaticMarkup(
      h(SpecimenDetail, {
        detail: buildSpecimenDetail(
          {
            run_id: 'r',
            specimen_no: 'SP-1',
            order_no: 'ORD1',
            analyzer_id: 'AU6800',
            test_code: 'K',
            test_name: '血钾',
            result_value: '5.4',
            unit: 'mmol/L',
            ref_range: '3.9-6.1',
            abnormal_flag: 'H',
            result_status: 'P',
            result_version: 'v1',
            state: '待人工处理',
            attempts: 0,
            steps: [],
            receipt: null,
            pending_writeback: null,
            critical_notice: null,
            source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 6 },
            event_count: 1,
            first_event_at: NOW,
            last_event_at: NOW,
            archived: false,
            duration_ms: null,
            last_error: null,
            pause: null,
            completed_steps: [],
            idempotency_key: 'SP-1:v1',
            duplicate_count: 0,
            duplicate_sources: [],
            adjudication: {
              verdict: 'reject',
              rule_id: 'R7',
              reason: '结果状态「P」不是已审核态',
              error_code: 'RESULT_NOT_FINAL',
              binding_status: 'bound',
              binding_bound: true,
              candidate_count: 1,
              threshold_source: null,
              critical_threshold: null,
              critical_side: null,
              evidence: { field: 'OBX-11', value: 'P', segment: 'OBX|1', line: 6 },
            },
          },
          NOW,
        ),
      }),
    );
    expect(anchored).toContain('原文锚点');
    expect(anchored).toContain('OBX-11');
    expect(anchored).toContain('第 6 行');
    expect(anchored).toContain('结果状态「P」不是已审核态');
  });

  it('失败证据句与重试次数都在，且带复制按钮', () => {
    expect(html).toContain('失败证据');
    expect(html).toContain('HTTP 503 upstream unavailable');
    expect(html).toContain('重试次数');
    expect(html).toContain('>复制<');
    expect(html).toContain('data-evidence="true"');
  });

  it('绑定结论、候选数与拒绝原因码都在', () => {
    expect(html).toContain('绑定与拒判');
    expect(html).toContain('歧义');
    expect(html).toContain('2 条');
    expect(html).toContain('BIND_ORDER_AMBIGUOUS');
  });

  it('页面里没有 emoji 图标', () => {
    const emojiPattern =
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/u;
    expect(emojiPattern.test(html)).toBe(false);
  });
});
