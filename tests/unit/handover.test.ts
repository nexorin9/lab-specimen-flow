/**
 * 交接班摘要草稿 · 回归。
 *
 * 验收口径（对应任务 45 的 steps）：
 *   - 三段齐全（待回传 / 卡住超阈 / 挂起待确认），各带条数与明细；
 *   - 每段附「建议动作」，且**只写建议不自动执行**（模块不 import 出站 / 重放代码）；
 *   - 模型不可达时失败类别写「未归因（模型不可达）」，不写推测性结论；
 *   - 头部带生成时刻、班次时间段与数据来源计数；
 *   - Markdown 与纯文本两版讲同一批事实；
 *   - 产物不带患者可识别明细。
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { computeDeskStats, waitingMsOf } from '../../src/core/desk-stats.ts';
import type { RunRecord, RunStep } from '../../src/core/types.ts';
import {
  DEFAULT_STUCK_THRESHOLD_MS,
  HANDOVER_TITLE,
  UNREACHABLE_LABEL,
  buildHandoverSummary,
  exportHandover,
  formatLocalMoment,
  renderHandoverMarkdown,
  renderHandoverText,
  shiftWindowOf,
  sourceCountsText,
  type HandoverOptions,
} from '../../src/export/handover.ts';
import type { AnomalyAttribution } from '../../src/ui/types.ts';

const NOW = '2026-12-09T09:41:00.000Z';
const PROJECT_ROOT = join(import.meta.dirname, '..', '..');

/**
 * 临时造一份三段齐全的交接班快照。
 *
 * 走产品自己的播种脚本（`scripts/seed-handover-store.ts` → RunStore →
 * append-only 事件流 → 快照投影），数据目录落在临时目录里：
 * 测试自备数据，不依赖仓库里的运行时目录（`data/` 不进仓库），
 * 干净克隆下来 `npm ci && npm test` 同样是绿的。
 */
function seedHandoverSnapshot(dir: string): string {
  const out = join(dir, 'handover-snapshot.json');
  execFileSync(
    'node',
    [
      join(PROJECT_ROOT, 'scripts', 'seed-handover-store.ts'),
      '--data-dir',
      join(dir, 'store'),
      '--out',
      out,
    ],
    { cwd: PROJECT_ROOT, encoding: 'utf8' },
  );
  return out;
}

/** 造一条运行记录 */
function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  const base: RunRecord = {
    run_id: 'run-1',
    specimen_no: 'LAB202612090601',
    order_no: 'ORD202612090601',
    analyzer_id: 'AU6800-02',
    test_code: 'K',
    test_name: '血钾',
    result_value: '6.8',
    unit: 'mmol/L',
    ref_range: '3.9-6.1',
    abnormal_flag: 'H',
    result_status: 'F',
    result_version: 'v1',
    state: '结果已产出',
    attempts: 0,
    steps: [
      {
        name: '回传 LIS',
        type: 'step.run',
        timestamps: {
          queued_at: '2026-12-09T09:00:00.000Z',
          started_at: null,
          ended_at: null,
        },
        status: 'pending',
        error_class: null,
        evidence_span: null,
      },
    ],
    receipt: null,
    pending_writeback: null,
    critical_notice: null,
    source: { source_kind: 'filedrop', source_ref: 'export.csv', source_line_ref: 7 },
    event_count: 3,
    first_event_at: '2026-12-09T09:00:00.000Z',
    last_event_at: '2026-12-09T09:00:00.000Z',
    archived: false,
    duration_ms: null,
    last_error: null,
    pause: null,
    completed_steps: [],
    idempotency_key: 'LAB202612090601:v1',
    duplicate_count: 0,
    duplicate_sources: [],
    adjudication: null,
  };
  return { ...base, ...overrides };
}

/** 造一个「失败步骤」（三态时刻齐全，失败那一刻结束） */
function failedStep(name: string, endedAt: string, evidence: string | null, errorClass: string | null): RunStep {
  return {
    name,
    type: 'step.run',
    timestamps: {
      queued_at: '2026-12-09T08:30:00.000Z',
      started_at: '2026-12-09T08:30:00.000Z',
      ended_at: endedAt,
    },
    status: 'failed',
    error_class: errorClass,
    evidence_span: evidence,
  };
}

/** 待回传：结果已产出，回传那一步刚排队 */
function pendingRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return makeRun({ state: '结果已产出', ...overrides });
}

/** 卡住：待人工处理，失败那一步在 40 分钟前结束 */
function stuckRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return makeRun({
    state: '待人工处理',
    attempts: 3,
    steps: [failedStep('回传 LIS', '2026-12-09T09:01:00.000Z', 'E-104 COMM TIMEOUT', 'comm_lost')],
    last_error: {
      error_code: 'OUTBOUND_RETRY_EXHAUSTED',
      error_class: 'comm_lost',
      evidence_span: 'E-104 COMM TIMEOUT',
    },
    ...overrides,
  });
}

/** 挂起待确认：危急值等着双人核对签字 */
function criticalRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return makeRun({
    state: '危急值待确认',
    result_value: '6.8',
    steps: [
      {
        name: '危急值通知',
        type: 'step.waitForEvent',
        timestamps: {
          queued_at: '2026-12-09T09:30:00.000Z',
          started_at: null,
          ended_at: null,
        },
        status: 'pending',
        error_class: null,
        evidence_span: null,
      },
    ],
    adjudication: {
      verdict: 'hold',
      rule_id: 'R3',
      reason: '命中院内危急值清单，报出前须双人核对签字',
      error_code: null,
      binding_status: 'bound',
      binding_bound: true,
      candidate_count: 1,
      threshold_source: '危急值清单 v2026-03（检验科）',
      critical_threshold: 6.2,
      critical_side: 'high',
      evidence: null,
    },
    ...overrides,
  });
}

function options(overrides: Partial<HandoverOptions> = {}): HandoverOptions {
  return { runs: [], now: NOW, source: '事件流 data/store', ...overrides };
}

/** 模型给的归因结论 */
function attribution(
  failure_category: AnomalyAttribution['failure_category'],
  source: AnomalyAttribution['source'],
  evidence: string,
  confidence = 0.9,
): AnomalyAttribution {
  return { failure_category, source, confidence, evidence_span: evidence };
}

describe('交接班摘要草稿 · 三段', () => {
  it('三段齐全、顺序固定，各带条数', () => {
    const summary = buildHandoverSummary(
      options({
        runs: [
          pendingRun({ run_id: 'r-p1' }),
          pendingRun({ run_id: 'r-p2', specimen_no: 'LAB202612090602' }),
          stuckRun({ run_id: 'r-s1' }),
          criticalRun({ run_id: 'r-c1' }),
        ],
      }),
    );

    expect(summary.sections.map((section) => section.key)).toEqual([
      'pending',
      'stuck',
      'pending_confirm',
    ]);
    expect(summary.sections.map((section) => section.title)).toEqual([
      '待回传',
      '卡住超阈',
      '挂起待确认',
    ]);
    expect(summary.sections.map((section) => section.count)).toEqual([2, 1, 1]);
    // 每段都要有明细（各带条数 = 条数与明细对得上）
    expect(summary.sections[0].items).toHaveLength(2);
    expect(summary.sections[1].items).toHaveLength(1);
    expect(summary.sections[2].items).toHaveLength(1);
  });

  it('待回传段只收「结果已产出 / 回传中」，不收还没出结果的标本', () => {
    const summary = buildHandoverSummary(
      options({
        runs: [
          pendingRun({ run_id: 'r-p1' }),
          makeRun({ run_id: 'r-early', state: '已收样' }),
          makeRun({ run_id: 'r-done', state: '已回传' }),
        ],
      }),
    );
    expect(summary.sections[0].count).toBe(1);
    expect(summary.sections[0].items[0].specimen_no).toBe('LAB202612090601');
  });

  it('卡住超阈只收等待超过阈值的条目；未超阈的单列，不让它消失', () => {
    const summary = buildHandoverSummary(
      options({
        runs: [
          stuckRun({ run_id: 'r-s1' }),
          // 刚失败 2 分钟（未超 10 分钟阈）
          stuckRun({
            run_id: 'r-s2',
            steps: [failedStep('回传 LIS', '2026-12-09T09:39:00.000Z', 'HTTP 503', 'service')],
          }),
        ],
      }),
    );

    expect(summary.sections[1].count).toBe(1);
    expect(summary.sections[1].deferred).toBe(1);
    expect(summary.sections[1].deferred_note).toContain('另有 1 条刚卡住未超阈');
    // 卡住总数（与界面「卡住」同口径）仍是 2
    expect(summary.counts.stuck).toBe(2);
  });

  it('阈值可配置；默认 10 分钟', () => {
    expect(DEFAULT_STUCK_THRESHOLD_MS).toBe(600_000);
    const summary = buildHandoverSummary(
      options({
        runs: [
          stuckRun({
            run_id: 'r-s1',
            steps: [failedStep('回传 LIS', '2026-12-09T09:39:00.000Z', 'HTTP 503', 'service')],
          }),
        ],
        stuckThresholdMs: 60_000,
      }),
    );
    expect(summary.sections[1].count).toBe(1);
    expect(summary.stuck_threshold_ms).toBe(60_000);
  });
});

describe('交接班摘要草稿 · 建议动作只写建议、不自动执行', () => {
  it('模块不 import 出站 / 重放代码，也不发任何外发请求', () => {
    const source = readFileSync(join(PROJECT_ROOT, 'src', 'export', 'handover.ts'), 'utf8');
    expect(source).not.toMatch(/from\s+'[^']*outbound/);
    expect(source).not.toMatch(/from\s+'[^']*engine\/replay/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\breplayWriteback\b|\bsendResults\b|\bnotifyCritical\b/);
  });

  it('三段各带建议动作，且含重放 / 联系厂商 / 催签字', () => {
    const summary = buildHandoverSummary(
      options({
        runs: [pendingRun({ run_id: 'r-p1' }), stuckRun({ run_id: 'r-s1' }), criticalRun({ run_id: 'r-c1' })],
      }),
    );

    for (const section of summary.sections) {
      expect(section.actions.length).toBeGreaterThan(0);
      expect(section.actions.join('\n')).not.toBe('');
    }

    const stuckActions = summary.sections[1].actions.join('\n');
    expect(stuckActions).toContain('重放');
    expect(stuckActions).toContain('联系厂商工程师');
    const confirmActions = summary.sections[2].actions.join('\n');
    expect(confirmActions).toContain('催');
    expect(confirmActions).toContain('签字');
  });
});

describe('交接班摘要草稿 · 模型不可达就如实写', () => {
  it('模型不可达：失败类别写「未归因（模型不可达）」，不写推测性结论', () => {
    const summary = buildHandoverSummary(
      options({
        runs: [stuckRun({ run_id: 'r-s1' })],
        attributions: {
          'r-s1': attribution('unknown', 'unreachable', 'MODEL_NETWORK_ERROR: 模型端点连不上'),
        },
      }),
    );

    const section = summary.sections[1];
    expect(section.items[0].failure_category).toBe(UNREACHABLE_LABEL);
    expect(section.unattributed).toBe(1);
    expect(section.attribution_note).toContain('未取得归因结论');
    expect(section.attribution_note).toContain(UNREACHABLE_LABEL);
    // 不写推测性结论：摘要里不得出现「疑似」「可能是通信问题」这类猜测
    expect(section.attribution_note).not.toContain('疑似');
    expect(section.attribution_note).not.toContain('可能');
    // 建议动作里也要说清「请人工判断」
    expect(section.actions.join('\n')).toContain('请人工判断');
  });

  it('模型给了结论就采信模型的受控类别', () => {
    const summary = buildHandoverSummary(
      options({
        runs: [stuckRun({ run_id: 'r-s1' })],
        attributions: {
          'r-s1': attribution('comm_lost', 'model', 'E-104 COMM TIMEOUT after 3 retries'),
        },
      }),
    );
    expect(summary.sections[1].items[0].failure_category).toBe('通信中断');
    expect(summary.sections[1].unattributed).toBe(0);
    expect(summary.sections[1].attribution_note).toBeNull();
  });

  it('没失败过的标本不写「未归因」——待回传与挂起待确认段不编类别', () => {
    const summary = buildHandoverSummary(
      options({
        runs: [pendingRun({ run_id: 'r-p1' }), criticalRun({ run_id: 'r-c1' })],
      }),
    );
    expect(summary.sections[0].items[0].failure_category).toBeNull();
    expect(summary.sections[2].items[0].failure_category).toBeNull();
    expect(summary.sections[0].unattributed).toBe(0);
    expect(summary.sections[2].unattributed).toBe(0);
    expect(summary.sections[0].attribution_note).toBeNull();
    expect(summary.sections[2].attribution_note).toBeNull();
  });
});

describe('交接班摘要草稿 · 头部', () => {
  it('带生成时刻、班次时间段与数据来源计数', () => {
    const summary = buildHandoverSummary(
      options({
        runs: [
          pendingRun({ run_id: 'r-p1' }),
          stuckRun({ run_id: 'r-s1' }),
          criticalRun({ run_id: 'r-c1' }),
          makeRun({
            run_id: 'r-hl7',
            state: '已回传',
            source: { source_kind: 'hl7', source_ref: 'oru.hl7', source_line_ref: 3 },
          }),
        ],
        source: '事件流 data/store（重建 4 条运行）',
      }),
    );

    expect(summary.generated_at).toBe(NOW);
    expect(summary.generated_at_text).toBe(formatLocalMoment(NOW, true));
    expect(summary.shift.text).toContain('班');
    expect(summary.source).toBe('事件流 data/store（重建 4 条运行）');
    // 数据来源计数
    expect(summary.counts.total_runs).toBe(4);
    expect(summary.counts.pending).toBe(1);
    expect(summary.counts.stuck).toBe(1);
    expect(summary.counts.pending_confirm).toBe(1);
    expect(summary.counts.by_source.filedrop).toBe(3);
    expect(summary.counts.by_source.hl7).toBe(1);
    expect(sourceCountsText(summary.counts.by_source)).toContain('仪器导出表 3 条');
  });

  it('计数与界面「待回传 / 卡住 / 挂起待确认」同一口径', () => {
    const runs = [pendingRun({ run_id: 'r-p1' }), stuckRun({ run_id: 'r-s1' }), criticalRun({ run_id: 'r-c1' })];
    const stats = computeDeskStats(runs, Date.parse(NOW));
    const summary = buildHandoverSummary(options({ runs }));
    expect(summary.counts.pending).toBe(stats.pending);
    expect(summary.counts.stuck).toBe(stats.stuck);
    expect(summary.counts.pending_confirm).toBe(stats.pendingConfirm);
  });

  it('班次推算：白天白班、晚上夜班、凌晨仍归前一天的夜班', () => {
    // 班次按**本地时刻**划分（与界面上的时刻文案同一口径），
    // 所以这里用本地时刻构造时刻，测试在任何时区都成立。
    const localInstant = (hour: number, minute = 0): string => {
      const date = new Date();
      date.setHours(hour, minute, 0, 0);
      return date.toISOString();
    };

    const day = shiftWindowOf(localInstant(9, 41));
    expect(day.name).toBe('白班');
    expect(day.from).toBeTruthy();
    expect(day.to).toBeTruthy();

    const night = shiftWindowOf(localInstant(22, 10));
    expect(night.name).toBe('夜班');

    const early = shiftWindowOf(localInstant(3, 20));
    expect(early.name).toBe('夜班');
    // 凌晨 03:20 归的是**前一天 20:00** 起的那一段夜班
    expect(Date.parse(early.to) - Date.parse(early.from)).toBe(12 * 3600 * 1000);
    expect(new Date(early.from).getHours()).toBe(20);
    expect(new Date(early.to).getHours()).toBe(8);
  });
});

describe('交接班摘要草稿 · 不静默丢条目', () => {
  it('明细超上限时，总条数照实写，并写明还有几条未列', () => {
    const runs = Array.from({ length: 8 }, (_, index) =>
      pendingRun({ run_id: `r-p${index}`, specimen_no: `LAB20261209060${index}` }),
    );
    const summary = buildHandoverSummary(options({ runs, detailLimit: 3 }));

    expect(summary.sections[0].count).toBe(8);
    expect(summary.sections[0].items).toHaveLength(3);
    expect(summary.sections[0].truncated).toBe(true);

    const markdown = renderHandoverMarkdown(summary);
    expect(markdown).toContain('待回传（8 条）');
    expect(markdown).toContain('其余 5 条');
  });

  it('等待时长与界面同一口径（同一个数）', () => {
    const run = stuckRun({ run_id: 'r-s1' });
    const summary = buildHandoverSummary(options({ runs: [run] }));
    const expected = waitingMsOf(run, Date.parse(NOW));
    expect(expected).not.toBeNull();
    // 40 分钟 = 40:00
    expect(summary.sections[1].items[0].waiting_text).toBe('40:00');
  });
});

describe('交接班摘要草稿 · 两版文本', () => {
  const runs = [
    pendingRun({ run_id: 'r-p1' }),
    stuckRun({ run_id: 'r-s1' }),
    criticalRun({ run_id: 'r-c1' }),
  ];
  const attributions = {
    'r-s1': attribution('unknown', 'unreachable', 'MODEL_NETWORK_ERROR: 模型端点连不上'),
  };

  it('Markdown 与纯文本讲同一批事实', () => {
    const result = exportHandover(options({ runs, attributions }));
    const markdown = result.markdown;
    const text = result.text;

    for (const needle of [
      HANDOVER_TITLE,
      '待回传',
      '卡住超阈',
      '挂起待确认',
      'LAB202612090601',
      'LAB202612090601',
      UNREACHABLE_LABEL,
      '重放',
      '联系厂商工程师',
      '签字',
    ]) {
      expect(markdown).toContain(needle);
      expect(text).toContain(needle);
    }
    // 两版的三个条数一致
    expect(markdown).toContain('待回传（1 条）');
    expect(text).toContain('【一、待回传】1 条');
  });

  it('抬头写明是草稿，写回以 LIS 回执号为准', () => {
    const { markdown, text } = exportHandover(options({ runs }));
    expect(markdown).toContain('草稿');
    expect(markdown).toContain('回执号');
    expect(text).toContain('草稿');
  });

  it('危急值段带清单版本行与阈值方向，不编阈值', () => {
    const { markdown } = exportHandover(options({ runs }));
    expect(markdown).toContain('危急值清单 v2026-03（检验科）');
    expect(markdown).toContain('高于危急值上限 6.2');

    const noThreshold = buildHandoverSummary(
      options({
        runs: [
          criticalRun({
            run_id: 'r-c2',
            adjudication: {
              verdict: 'hold',
              rule_id: 'R3',
              reason: '命中院内危急值清单',
              error_code: null,
              binding_status: 'bound',
              binding_bound: true,
              candidate_count: 1,
              threshold_source: null,
              critical_threshold: null,
              critical_side: null,
              evidence: null,
            },
          }),
        ],
      }),
    );
    expect(renderHandoverMarkdown(noThreshold)).toContain('危急值阈值未记录');
  });
});

describe('交接班摘要草稿 · 不带患者可识别明细', () => {
  it('产物里 grep 不到姓名 / 住院号 / 身份证 / patient_ref', () => {
    const { markdown, text } = exportHandover(
      options({ runs: [pendingRun({ run_id: 'r-p1' }), stuckRun({ run_id: 'r-s1' })] }),
    );
    for (const needle of ['姓名', '住院号', '身份证', 'patient_ref']) {
      expect(markdown).not.toContain(needle);
      expect(text).not.toContain(needle);
    }
  });

  it('证据句里混进患者标识时换成占位，不让它进摘要', () => {
    const { markdown, text } = exportHandover(
      options({
        runs: [
          stuckRun({
            run_id: 'r-s1',
            steps: [failedStep('回传 LIS', '2026-12-09T09:01:00.000Z', '住院号 123456 写入失败', 'comm_lost')],
            last_error: {
              error_code: 'OUTBOUND_RETRY_EXHAUSTED',
              error_class: 'comm_lost',
              evidence_span: '住院号 123456 写入失败',
            },
          }),
        ],
      }),
    );
    expect(markdown).toContain('原文含患者标识，未留存');
    expect(text).toContain('原文含患者标识，未留存');
    expect(markdown).not.toContain('123456');
    expect(text).not.toContain('123456');
  });
});

describe('交接班摘要草稿 · CLI', () => {
  it('npm run export -- --handover 生成 out/handover.md 与 out/handover.txt', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'handover-out-'));
    const seedDir = mkdtempSync(join(tmpdir(), 'handover-seed-'));
    try {
      execFileSync(
        'node',
        [
          join(PROJECT_ROOT, 'src', 'cli', 'export.ts'),
          '--handover',
          '--snapshot',
          seedHandoverSnapshot(seedDir),
          '--out-dir',
          outDir,
        ],
        { cwd: PROJECT_ROOT, encoding: 'utf8' },
      );

      const markdown = readFileSync(join(outDir, 'handover.md'), 'utf8');
      const text = readFileSync(join(outDir, 'handover.txt'), 'utf8');

      // 三段齐全且各带条数
      expect(markdown).toContain('## 一、待回传（');
      expect(markdown).toContain('## 二、卡住超阈（');
      expect(markdown).toContain('## 三、挂起待确认（');
      // 头部三件套
      expect(markdown).toContain('生成时刻：');
      expect(markdown).toContain('班次时间段：');
      expect(markdown).toContain('数据来源计数：');
      // 无模型时含「未归因」标注
      expect(markdown).toContain(UNREACHABLE_LABEL);
      expect(text).toContain(UNREACHABLE_LABEL);
      // 建议动作三件套
      expect(markdown).toContain('重放');
      expect(markdown).toContain('联系厂商工程师');
      expect(markdown).toContain('催当班检验师补双人核对签字');
      // 不带患者标识
      for (const needle of ['姓名', '住院号', '身份证', 'patient_ref']) {
        expect(markdown).not.toContain(needle);
        expect(text).not.toContain(needle);
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(seedDir, { recursive: true, force: true });
    }
  });
});
