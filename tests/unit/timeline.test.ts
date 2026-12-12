/**
 * 《标本流转时间轴》分段模型与段时长计算。
 *
 * 覆盖：段类型体系、排队段 / 执行段 / 等签字段 / 并发等待段 / 失败段的时长计算、
 * 段落顺序、总时长与各段之和相等、缺时间戳段显式标「未知时长」而非按 0 计。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import type { RunStep } from '../../src/core/types.ts';
import {
  SEGMENT_STYLES,
  STRIPED_PATTERN_TOKEN,
  TIMELINE_SEGMENT_KINDS,
  UnknownSegmentKindError,
  isSegmentKind,
  segmentStyleOf,
} from '../../src/timeline/model.ts';
import { buildTimeline, computeSegments, totalDuration, wallSpan } from '../../src/timeline/segments.ts';

interface StepInit {
  name?: string;
  type?: RunStep['type'];
  queued_at?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  status?: RunStep['status'];
  error_class?: string | null;
  evidence_span?: string | null;
  wait_reason?: RunStep['wait_reason'];
}

function step(init: StepInit = {}): RunStep {
  return {
    name: init.name ?? '收样',
    type: init.type ?? 'step.run',
    timestamps: {
      queued_at: init.queued_at ?? null,
      started_at: init.started_at ?? null,
      ended_at: init.ended_at ?? null,
    },
    status: init.status ?? 'done',
    error_class: init.error_class ?? null,
    evidence_span: init.evidence_span ?? null,
    wait_reason: init.wait_reason ?? null,
  };
}

const TOKENS_CSS = readFileSync(
  fileURLToPath(new URL('../../design-system/tokens.css', import.meta.url)),
  'utf8',
);

describe('段类型体系', () => {
  it('五类段各有段类型 / 图标 / 图案 / 令牌', () => {
    expect([...TIMELINE_SEGMENT_KINDS].sort()).toEqual(
      ['concurrency', 'failed', 'queued', 'run', 'waiting'].sort(),
    );
    for (const kind of TIMELINE_SEGMENT_KINDS) {
      const style = SEGMENT_STYLES[kind];
      expect(style.kind).toBe(kind);
      expect(style.icon).toBeTruthy();
      expect(style.pattern).toBeTruthy();
      expect(style.token).toMatch(/^--timeline-/);
      expect(style.label.length).toBeGreaterThan(0);
      expect(style.hint.length).toBeGreaterThan(0);
    }
  });

  it('五种段型各归其类：普通排队点阵、执行实心、并发虚线、失败实心', () => {
    expect(SEGMENT_STYLES.queued.pattern).toBe('dotted');
    expect(SEGMENT_STYLES.run.pattern).toBe('solid');
    expect(SEGMENT_STYLES.concurrency.pattern).toBe('dashed');
    expect(SEGMENT_STYLES.failed.pattern).toBe('solid');
    expect(SEGMENT_STYLES.waiting.pattern).toBe('solid');
  });

  it('段令牌名在 design-system/tokens.css 里真实存在（令牌先行，不散落裸值）', () => {
    for (const kind of TIMELINE_SEGMENT_KINDS) {
      const style = SEGMENT_STYLES[kind];
      expect(TOKENS_CSS).toContain(style.token);
      expect(TOKENS_CSS).toContain(style.token_bg);
      expect(TOKENS_CSS).toContain(style.token_pattern);
    }
    expect(TOKENS_CSS).toContain(STRIPED_PATTERN_TOKEN);
  });

  it('不在枚举内的段类型直接报错，不静默回落（对齐源侧枚举语义）', () => {
    expect(() => segmentStyleOf('不存在的段型')).toThrow(UnknownSegmentKindError);
    expect(() => segmentStyleOf('')).toThrow(/未知的时间轴段类型/);
    expect(isSegmentKind('run')).toBe(true);
    expect(isSegmentKind('sleep')).toBe(false);
    expect(isSegmentKind(42)).toBe(false);
  });
});

describe('段时长计算', () => {
  it('排队段时长 = 开始时刻 − 排队时刻', () => {
    const segments = computeSegments([
      step({
        queued_at: '2026-12-09T09:00:00.000Z',
        started_at: '2026-12-09T09:03:12.000Z',
        ended_at: '2026-12-09T09:10:00.000Z',
      }),
    ]);
    expect(segments).toHaveLength(2);
    expect(segments[0].kind).toBe('queued');
    expect(segments[0].duration_ms).toBe((3 * 60 + 12) * 1000);
    expect(segments[0].duration_text).toBe('03:12');
    expect(segments[0].complete).toBe(true);
    expect(segments[0].pattern).toBe('dotted');
  });

  it('执行段时长 = 结束时刻 − 开始时刻', () => {
    const segments = computeSegments([
      step({
        queued_at: '2026-12-09T09:00:00.000Z',
        started_at: '2026-12-09T09:03:12.000Z',
        ended_at: '2026-12-09T09:11:52.000Z',
      }),
    ]);
    const run = segments[1];
    expect(run.kind).toBe('run');
    expect(run.duration_ms).toBe((11 * 60 + 52 - (3 * 60 + 12)) * 1000);
    expect(run.duration_text).toBe('08:40');
    expect(run.complete).toBe(true);
    expect(run.pattern).toBe('solid');
  });

  it('等签字段：等待人工回执的步骤落成 waiting 段', () => {
    const segments = computeSegments([
      step({
        name: '危急值通知',
        type: 'step.waitForEvent',
        queued_at: '2026-12-09T09:00:00.000Z',
        started_at: '2026-12-09T09:01:00.000Z',
        ended_at: null,
        status: 'running',
      }),
    ]);
    const waiting = segments.find((segment) => segment.kind === 'waiting');
    expect(waiting).toBeDefined();
    expect(waiting!.step_name).toBe('危急值通知');
    expect(waiting!.icon).toBe('user-check');
    expect(waiting!.complete).toBe(false);
    expect(waiting!.pattern).toBe('striped');
  });

  it('并发等待段：等仪器槽位的排队落成 concurrency 段（虚线）', () => {
    const segments = computeSegments([
      step({
        wait_reason: 'concurrency',
        queued_at: '2026-12-09T09:00:00.000Z',
        started_at: '2026-12-09T09:02:00.000Z',
        ended_at: '2026-12-09T09:02:30.000Z',
      }),
    ]);
    const concurrency = segments.find((segment) => segment.kind === 'concurrency');
    expect(concurrency).toBeDefined();
    expect(concurrency!.duration_ms).toBe(2 * 60 * 1000);
    expect(concurrency!.pattern).toBe('dashed');
    expect(concurrency!.icon).toBe('layers');
  });

  it('失败段：失败步骤落成 failed 段（红色实心）且带证据句', () => {
    const segments = computeSegments([
      step({
        name: '回传 LIS',
        queued_at: '2026-12-09T09:00:00.000Z',
        started_at: '2026-12-09T09:00:30.000Z',
        ended_at: '2026-12-09T09:01:00.000Z',
        status: 'failed',
        error_class: 'comm_lost',
        evidence_span: 'HTTP 502 Bad Gateway',
      }),
    ]);
    const failed = segments.find((segment) => segment.kind === 'failed');
    expect(failed).toBeDefined();
    expect(failed!.pattern).toBe('solid');
    expect(segmentStyleOf(failed!.kind).token).toBe('--timeline-failed');
    expect(failed!.error_class).toBe('comm_lost');
    expect(failed!.evidence_span).toBe('HTTP 502 Bad Gateway');
    expect(failed!.duration_ms).toBe(30 * 1000);
  });

  it('未完成段斜纹，已完成段按段型图案', () => {
    const segments = computeSegments([
      step({
        queued_at: '2026-12-09T09:00:00.000Z',
        started_at: '2026-12-09T09:01:00.000Z',
        ended_at: null,
        status: 'running',
      }),
    ]);
    const run = segments[1];
    expect(run.complete).toBe(false);
    expect(run.pattern).toBe('striped');
  });
});

describe('段落顺序与总时长', () => {
  const steps: RunStep[] = [
    step({
      name: '收样',
      queued_at: '2026-12-09T09:00:00.000Z',
      started_at: '2026-12-09T09:00:30.000Z',
      ended_at: '2026-12-09T09:03:00.000Z',
    }),
    step({
      name: '上机',
      queued_at: '2026-12-09T09:03:00.000Z',
      started_at: '2026-12-09T09:03:10.000Z',
      ended_at: '2026-12-09T09:11:50.000Z',
    }),
    step({
      name: '产出与裁决',
      queued_at: '2026-12-09T09:11:50.000Z',
      started_at: '2026-12-09T09:11:55.000Z',
      ended_at: '2026-12-09T09:13:00.000Z',
    }),
  ];

  it('段落顺序按步骤序，步内先排队后执行', () => {
    const segments = computeSegments(steps);
    expect(segments.map((segment) => segment.label)).toEqual([
      '收样·排队',
      '收样·执行',
      '上机·排队',
      '上机·执行',
      '产出与裁决·排队',
      '产出与裁决·执行',
    ]);
    expect(segments.map((segment) => segment.step_index)).toEqual([0, 0, 1, 1, 2, 2]);
  });

  it('总时长 = 各段时长之和', () => {
    const timeline = buildTimeline({ run_id: 'run-0001', steps });
    const sum = timeline.segments.reduce((acc, segment) => acc + (segment.duration_ms ?? 0), 0);
    expect(timeline.total_ms).toBe(sum);
    expect(timeline.total_ms).toBe(totalDuration(timeline.segments));
    expect(timeline.total_text).toBe('13:00');
    expect(timeline.has_unknown).toBe(false);
    expect(timeline.unknown_count).toBe(0);
    expect(timeline.step_count).toBe(3);
  });

  it('挂钟跨度 = 首段起 → 末段止，与各段之和的差值即步骤间空档', () => {
    const withGap: RunStep[] = [
      step({
        queued_at: '2026-12-09T09:00:00.000Z',
        started_at: '2026-12-09T09:01:00.000Z',
        ended_at: '2026-12-09T09:02:00.000Z',
      }),
      step({
        queued_at: '2026-12-09T09:07:00.000Z',
        started_at: '2026-12-09T09:07:10.000Z',
        ended_at: '2026-12-09T09:08:00.000Z',
      }),
    ];
    const timeline = buildTimeline({ run_id: 'run-0002', steps: withGap });
    // 各段之和 = 60s + 60s + 10s + 50s = 180s
    expect(timeline.total_ms).toBe(180 * 1000);
    // 挂钟跨度 = 09:00:00 → 09:08:00 = 480s（差 300s 是步骤之间的空档）
    expect(timeline.wall_span_ms).toBe(480 * 1000);
    expect(wallSpan(timeline.segments)).toBe(480 * 1000);
  });

  it('没有步骤时时间轴为空，总时长 0，不报错', () => {
    const timeline = buildTimeline({ run_id: 'run-0003', steps: [] });
    expect(timeline.segments).toHaveLength(0);
    expect(timeline.total_ms).toBe(0);
    expect(timeline.total_text).toBe('00:00');
    expect(timeline.has_unknown).toBe(false);
    expect(timeline.wall_span_ms).toBeNull();
  });
});

describe('未知时长：缺时间戳不按 0 计', () => {
  it('缺结束时刻且无观察时刻 → 时长为 null，文案「未知时长」，不是 0', () => {
    const timeline = buildTimeline({
      run_id: 'run-0004',
      steps: [
        step({
          queued_at: '2026-12-09T09:00:00.000Z',
          started_at: '2026-12-09T09:00:30.000Z',
          ended_at: null,
          status: 'running',
        }),
      ],
    });
    const run = timeline.segments[1];
    expect(run.duration_ms).toBeNull();
    expect(run.duration_text).toBe('未知时长');
    expect(run.duration_ms).not.toBe(0);
    expect(timeline.has_unknown).toBe(true);
    expect(timeline.unknown_count).toBe(1);
    // 已知段（排队段）照常计入总和
    expect(timeline.total_ms).toBe(30 * 1000);
  });

  it('给了观察时刻时，进行中的段按观察到当下计算', () => {
    const timeline = buildTimeline(
      {
        run_id: 'run-0005',
        steps: [
          step({
            queued_at: '2026-12-09T09:00:00.000Z',
            started_at: '2026-12-09T09:00:30.000Z',
            ended_at: null,
            status: 'running',
          }),
        ],
      },
      { as_of: '2026-12-09T09:02:30.000Z' },
    );
    const run = timeline.segments[1];
    expect(run.duration_ms).toBe(2 * 60 * 1000);
    expect(run.duration_text).toBe('02:00');
    expect(run.complete).toBe(false);
    expect(run.pattern).toBe('striped');
    expect(timeline.has_unknown).toBe(false);
  });

  it('缺排队时刻的步骤不产生排队段，只产出执行段', () => {
    const segments = computeSegments([
      step({
        queued_at: null,
        started_at: '2026-12-09T09:00:00.000Z',
        ended_at: '2026-12-09T09:00:40.000Z',
      }),
    ]);
    expect(segments).toHaveLength(1);
    expect(segments[0].kind).toBe('run');
  });
});
