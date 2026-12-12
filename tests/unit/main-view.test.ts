/**
 * 桌面主屏装配 · 回归。
 *
 * 验收口径（对应任务 37 的 steps）：
 *   - 清单表接**真实数据**：运行引擎的索引投影（RunRecord）→ 视图行；
 *   - 顶部四个关键数字各有明确口径，不是写死的数；
 *   - 等待时长 mm:ss，超过 1 小时 h:mm，缺时间戳不按 0 计；
 *   - 行状态徽标取自状态→颜色令牌映射；未完成行斜纹、失败行实心；
 *   - 空 / 错 / 加载三条路径接占位组件，文案来自文案层；
 *   - 超过 200 行出现分页控件；数值列等宽右对齐；页面里没有 emoji 图标。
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
import { STATE_VIEW } from '../../src/engine/states.ts';
import { MainView } from '../../src/ui/views/MainView.tsx';
import { DataTable, PAGINATION_THRESHOLD } from '../../src/ui/components/DataTable.tsx';
import { COPY } from '../../src/ui/copy.ts';
import { normalizeSnapshot } from '../../src/ui/data-source.ts';
import {
  computeSpecimenStats,
  failureCategoryOf,
  formatDuration,
  toSpecimenRows,
} from '../../src/ui/specimen-list.ts';

const tempDirs: string[] = [];
const NOW = '2026-12-09T09:41:00.000Z';

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

/** 建一个真实事件流仓储（固定时钟，产物可复现） */
function newStore(): RunStore {
  const dir = mkdtempSync(join(tmpdir(), 'lab-mainview-'));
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
  /** 当前步骤（最后一步） */
  step?: string;
  stepStatus?: string;
  /** 当前步骤排队的时刻 */
  queuedAt?: string;
  /** 当前步骤结束的时刻 */
  endedAt?: string | null;
  /** 之前完成的步骤（决定首末跨度） */
  firstQueuedAt?: string;
  attempts?: number;
  pendingWriteback?: {
    error_code: string;
    error_class: string;
    error_bucket: string;
    evidence_span: string | null;
  };
  lastError?: { error_code: string; error_class: string; evidence_span: string | null };
  durationMs?: number;
}

/**
 * 用**真实事件**建一条运行。
 *
 * 走的是产品自己的落盘路径（append-only 事件流 → 内存索引），
 * 不是手搓一个对象 —— 这样界面拿到的就是主进程将来推过来的那份数据。
 */
function seedRun(store: RunStore, seed: RunSeed): void {
  const firstQueued = seed.firstQueuedAt ?? '2026-12-09T08:55:00.000Z';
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
      timestamps: { queued_at: firstQueued, started_at: queued, ended_at: null },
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
    },
  });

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
        step_name: seed.step ?? '回传 LIS',
        attempt: seed.attempts,
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        evidence_span: 'HTTP 503 upstream unavailable',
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

  if (seed.lastError) {
    store.append({
      run_id: seed.runId,
      type: 'run.state_changed',
      payload: {
        from: '结果已产出',
        to: '待人工处理',
        actor: 'program',
        reason: '',
        error_code: seed.lastError.error_code,
      },
    });
  }

  if (seed.durationMs !== undefined) {
    store.append({
      run_id: seed.runId,
      type: 'run.archived',
      payload: {
        final_state: seed.state,
        duration_ms: seed.durationMs,
        retries_total: 0,
        receipt_no: 'LIS-R-0001',
      },
    });
  }
}

describe('主屏 · 真实数据 → 清单行', () => {
  it('行来自运行索引投影：标本号 / 仪器 / 项目 / 当前步骤 / 状态逐项对得上', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-a',
      specimenNo: 'SP-0001',
      state: '结果已产出',
      analyzer: 'AU6800-02',
      step: '产出与裁决',
      stepStatus: 'done',
      queuedAt: '2026-12-09T09:02:00.000Z',
      endedAt: '2026-12-09T09:03:00.000Z',
    });

    const rows = toSpecimenRows(store.list() as RunRecord[], NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0].specimen_no).toBe('SP-0001');
    expect(rows[0].analyzer_id).toBe('AU6800-02');
    expect(rows[0].test_name).toBe('血钾');
    expect(rows[0].current_step).toBe('产出与裁决');
    expect(rows[0].state).toBe('结果已产出');
    expect(rows[0].source_ref).toBe('oru-sample.hl7');
    expect(rows[0].source_line_ref).toBe(7);
  });

  it('在办的标本排在前面，同组内等待久的排前面', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-done',
      specimenNo: 'SP-DONE',
      state: '已回传',
      step: '回传 LIS',
      stepStatus: 'done',
      queuedAt: '2026-12-09T09:00:00.000Z',
      endedAt: '2026-12-09T09:00:10.000Z',
      durationMs: 1000,
    });
    seedRun(store, {
      runId: 'run-wait-long',
      specimenNo: 'SP-LONG',
      state: '结果已产出',
      step: '产出与裁决',
      stepStatus: 'done',
      queuedAt: '2026-12-09T09:00:00.000Z',
      endedAt: '2026-12-09T09:05:00.000Z',
    });
    seedRun(store, {
      runId: 'run-wait-short',
      specimenNo: 'SP-SHORT',
      state: '回传中',
      step: '回传 LIS',
      stepStatus: 'running',
      queuedAt: '2026-12-09T09:38:00.000Z',
      endedAt: null,
    });

    const rows = toSpecimenRows(store.list() as RunRecord[], NOW);
    expect(rows.map((row) => row.specimen_no)).toEqual(['SP-LONG', 'SP-SHORT', 'SP-DONE']);
  });

  it('缺时间戳的标本等待时长是「未知」而不是 0', () => {
    const store = newStore();
    store.append({
      run_id: 'run-no-time',
      type: 'run.created',
      payload: {
        specimen_no: 'SP-NO-TIME',
        order_no: 'ORD0001',
        analyzer_id: 'BS830-01',
        test_code: 'K',
        test_name: '血钾',
        result_version: 'v1',
        state: '已登记',
        source: { source_kind: 'hl7', source_ref: 'x.hl7', source_line_ref: 1 },
      },
    });

    const rows = toSpecimenRows(store.list() as RunRecord[], NOW);
    expect(rows[0].waiting_ms).toBeNull();
    expect(rows[0].waiting_text).not.toBe('00:00');
  });
});

describe('主屏 · 等待时长文案', () => {
  it('不足 1 小时用 mm:ss，超过 1 小时用 h:mm', () => {
    expect(formatDuration(0)).toBe('00:00');
    expect(formatDuration(65_000)).toBe('01:05');
    expect(formatDuration(3_599_000)).toBe('59:59');
    expect(formatDuration(3_600_000)).toBe('1:00');
    expect(formatDuration(3_900_000)).toBe('1:05');
  });

  it('未知时长写「未知时长」，不按 0 计', () => {
    expect(formatDuration(null)).toBe('未知时长');
  });

  it('等待时长按真实时间戳算：结果已产出后等回传的时间算在内', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-wait',
      specimenNo: 'SP-WAIT',
      state: '结果已产出',
      step: '产出与裁决',
      stepStatus: 'done',
      queuedAt: '2026-12-09T09:11:00.000Z',
      endedAt: '2026-12-09T09:11:50.000Z',
    });

    const rows = toSpecimenRows(store.list() as RunRecord[], NOW);
    // 09:11:50 → 09:41:00 = 29 分 10 秒
    expect(rows[0].waiting_ms).toBe(29 * 60 * 1000 + 10 * 1000);
    expect(rows[0].waiting_text).toBe('29:10');
  });
});

describe('主屏 · 失败类别', () => {
  it('写回失败待人工 → 显示分色中文名', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-failed',
      specimenNo: 'SP-FAIL',
      state: '待人工处理',
      step: '回传 LIS',
      stepStatus: 'failed',
      endedAt: '2026-12-09T09:40:00.000Z',
      pendingWriteback: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503 upstream unavailable',
      },
    });

    const rows = toSpecimenRows(store.list() as RunRecord[], NOW);
    expect(rows[0].failure_category).toBe('服务异常');
    expect(rows[0].failed).toBe(true);
  });

  it('模型不可达 → 「未归因（模型不可达）」，不编一个类别', () => {
    const record = {
      run_id: 'r',
      state: '待人工处理',
      last_error: { error_code: 'MODEL_UNREACHABLE', error_class: 'unknown', evidence_span: null },
      pending_writeback: null,
      steps: [],
    } as unknown as RunRecord;
    expect(failureCategoryOf(record)).toBe('未归因（模型不可达）');
  });

  it('没有失败 → 类别为 null（列里显示占位符）', () => {
    const record = {
      run_id: 'r',
      state: '结果已产出',
      last_error: null,
      pending_writeback: null,
      steps: [],
    } as unknown as RunRecord;
    expect(failureCategoryOf(record)).toBeNull();
  });

  it('拒判按错误码族归类：结果类与绑定类各归各类', () => {
    const rejected = (errorCode: string) =>
      ({
        run_id: 'r',
        state: '待人工处理',
        last_error: { error_code: errorCode, error_class: null, evidence_span: null },
        pending_writeback: null,
        steps: [],
      }) as unknown as RunRecord;

    expect(failureCategoryOf(rejected('RESULT_NOT_FINAL'))).toBe('结果不可回传');
    expect(failureCategoryOf(rejected('BIND_ORDER_AMBIGUOUS'))).toBe('绑定不上');
    expect(failureCategoryOf(rejected('CRITICAL_THRESHOLD_SOURCE_MISSING'))).toBe('危急值判不了');
  });
});

describe('主屏 · 顶部四个关键数字', () => {
  it('各按自己的口径算，不是写死的数', () => {
    const store = newStore();
    seedRun(store, {
      runId: 'run-1',
      specimenNo: 'SP-1',
      state: '结果已产出',
      step: '产出与裁决',
      stepStatus: 'done',
      queuedAt: '2026-12-09T09:00:00.000Z',
      endedAt: '2026-12-09T09:00:30.000Z',
    });
    seedRun(store, {
      runId: 'run-2',
      specimenNo: 'SP-2',
      state: '回传中',
      step: '回传 LIS',
      stepStatus: 'running',
      queuedAt: '2026-12-09T09:35:00.000Z',
      endedAt: null,
    });
    seedRun(store, {
      runId: 'run-3',
      specimenNo: 'SP-3',
      state: '待人工处理',
      step: '回传 LIS',
      stepStatus: 'failed',
      queuedAt: '2026-12-09T09:20:00.000Z',
      endedAt: '2026-12-09T09:40:00.000Z',
      pendingWriteback: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'server',
        error_bucket: 'service',
        evidence_span: 'HTTP 503',
      },
    });
    seedRun(store, {
      runId: 'run-4',
      specimenNo: 'SP-4',
      state: '危急值待确认',
      step: '危急值核对',
      stepStatus: 'running',
      queuedAt: '2026-12-09T09:30:00.000Z',
      endedAt: null,
    });
    seedRun(store, {
      runId: 'run-5',
      specimenNo: 'SP-5',
      state: '已回传',
      step: '回传 LIS',
      stepStatus: 'done',
      queuedAt: '2026-12-09T08:50:00.000Z',
      endedAt: '2026-12-09T08:51:00.000Z',
      durationMs: 60_000,
    });

    const rows = toSpecimenRows(store.list() as RunRecord[], NOW);
    const stats = computeSpecimenStats(rows);

    expect(stats.pending).toBe(2); // 结果已产出 + 回传中
    expect(stats.stuck).toBe(1); // 待人工处理
    expect(stats.pendingConfirm).toBe(1); // 危急值待确认
    // 最久等待：结果已产出那条从 09:00:30 产出算起，到 09:41 已等 40 分 30 秒
    // （危急值那条 11 分钟、写回失败那条 1 分钟，都比它短）
    expect(stats.longestWaitingMs).toBe(40 * 60 * 1000 + 30 * 1000);
    expect(stats.longestWaiting).toBe('40:30');
  });

  it('没有在办标本时最久等待显示占位符，不显示 00:00', () => {
    const stats = computeSpecimenStats([]);
    expect(stats.longestWaitingMs).toBeNull();
    expect(stats.longestWaiting).not.toBe('00:00');
  });
});

describe('主屏 · 渲染', () => {
  const store = newStore();
  seedRun(store, {
    runId: 'run-1',
    specimenNo: 'SP-0001',
    state: '结果已产出',
    step: '产出与裁决',
    stepStatus: 'done',
    queuedAt: '2026-12-09T09:00:00.000Z',
    endedAt: '2026-12-09T09:00:30.000Z',
  });
  seedRun(store, {
    runId: 'run-2',
    specimenNo: 'SP-0002',
    state: '待人工处理',
    step: '回传 LIS',
    stepStatus: 'failed',
    queuedAt: '2026-12-09T09:20:00.000Z',
    endedAt: '2026-12-09T09:40:00.000Z',
    pendingWriteback: {
      error_code: 'OUTBOUND_RETRY_EXHAUSTED',
      error_class: 'server',
      error_bucket: 'service',
      evidence_span: 'HTTP 503 upstream unavailable',
    },
  });
  seedRun(store, {
    runId: 'run-3',
    specimenNo: 'SP-0003',
    state: '危急值待确认',
    step: '危急值核对',
    stepStatus: 'running',
    queuedAt: '2026-12-09T09:30:00.000Z',
    endedAt: null,
  });

  const rows = toSpecimenRows(store.list() as RunRecord[], NOW);
  const stats = computeSpecimenStats(rows);
  const html = renderToStaticMarkup(
    h(MainView, { stats, rows, state: 'ready' as const, selectedKey: 'run-1' }),
  );

  it('顶部四个关键数字都有落点，且只有「待回传」用主色加粗', () => {
    for (const label of ['待回传', '卡住', '最久等待', '挂起待确认']) {
      expect(html).toContain(label);
    }
    expect(html.match(/class="stat stat--primary"/g)?.length ?? 0).toBe(1);
    expect(html).toContain('stat__value');
  });

  it('清单表八个列头齐全，数值列右对齐且等宽', () => {
    for (const header of COPY.table.headers) {
      expect(html).toContain(header);
    }
    // 数值列同时挂列优先级类名（窄屏按优先级隐藏），所以不是独占的 class="numeric"
    expect(html).toMatch(/class="numeric col-/);
  });

  it('行状态徽标取自状态→颜色令牌映射，不是组件内散写', () => {
    expect(html).toContain(`badge--${STATE_VIEW['结果已产出'].token}`);
    expect(html).toContain(`badge--${STATE_VIEW['待人工处理'].token}`);
    expect(html).toContain(`badge--${STATE_VIEW['危急值待确认'].token}`);
  });

  it('未完成行带斜纹类、失败行带实心类', () => {
    expect(html).toContain('is-ongoing');
    expect(html).toContain('is-failed');
  });

  it('清单里出现真实标本号与失败类别', () => {
    expect(html).toContain('SP-0001');
    expect(html).toContain('服务异常');
  });

  it('页面里没有 emoji 图标', () => {
    const emojiPattern =
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/u;
    expect(emojiPattern.test(html)).toBe(false);
  });
});

describe('主屏 · 三条路径与分页', () => {
  it('加载态、错态、空态的文案都来自文案层', () => {
    const loading = renderToStaticMarkup(h(DataTable, { rows: [], state: 'loading' }));
    expect(loading).toContain(COPY.loading.message);

    const empty = renderToStaticMarkup(h(DataTable, { rows: [], state: 'empty' }));
    expect(empty).toContain(COPY.empty.title);
    expect(empty).toContain(COPY.empty.description);

    const failed = renderToStaticMarkup(
      h(DataTable, {
        rows: [],
        state: 'error',
        error: { code: 'SNAPSHOT_HTTP_ERROR', title: COPY.error.title, description: COPY.error.description },
        onRetry: () => undefined,
      }),
    );
    expect(failed).toContain('SNAPSHOT_HTTP_ERROR');
    expect(failed).toContain(COPY.error.title);
  });

  it('超过 200 行出现分页控件，不足 200 行不出现', () => {
    const many = Array.from({ length: PAGINATION_THRESHOLD + 40 }, (_, index) => ({
      key: `run-${index}`,
      specimen_no: `SP-${index}`,
      analyzer_id: 'AU6800-02',
      test_name: '血钾',
      current_step: '回传 LIS',
      waiting_text: '01:00',
      waiting_ms: 60_000,
      attempts: 0,
      failure_category: null,
      state: '结果已产出' as const,
      in_progress: true,
      failed: false,
      source_ref: 'oru-sample.hl7',
      source_line_ref: 7,
    }));

    const paged = renderToStaticMarkup(h(DataTable, { rows: many }));
    expect(paged).toContain('aria-label="下一页"');
    expect(paged).toContain(`共 ${PAGINATION_THRESHOLD + 40} 条`);

    const short = renderToStaticMarkup(h(DataTable, { rows: many.slice(0, 200) }));
    expect(short).not.toContain('aria-label="下一页"');
  });
});

describe('主屏 · 快照校验', () => {
  it('结构不对的快照被挡下，不让白屏进界面', () => {
    expect(() => normalizeSnapshot(null)).toThrow();
    expect(() => normalizeSnapshot({ runs: 'not-an-array' })).toThrow();
  });

  it('缺字段的运行被跳过，其余照常进清单', () => {
    const snapshot = normalizeSnapshot({
      at: '2026-12-09T09:41:00.000Z',
      runs: [
        { run_id: 'run-a', specimen_no: 'SP-1', state: '结果已产出', steps: [] },
        { specimen_no: 'SP-2' },
      ],
    });
    expect(snapshot.runs).toHaveLength(1);
    expect(snapshot.runs[0].specimen_no).toBe('SP-1');
  });
});
