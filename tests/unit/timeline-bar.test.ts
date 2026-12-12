/**
 * 《标本流转时间轴》分段条 · 渲染与布局回归。
 *
 * 验收口径（时间轴渲染任务）：
 *   - 五类段型各有落点：排队 / 执行 / 并发等待 / 等签字 / 失败
 *   - 未完成段斜纹、失败段实心、未知时长有独立文案（不按 0 计）
 *   - 条宽按时长比例分配，无时长段按保底份额画出（不能看不见）
 *   - 总时长 = 各段时长之和；超 1 小时用紧凑刻度 h:mm
 *   - 图案与宽度全部走 design-system/tokens.css 令牌
 *
 * 渲染用 react-dom/server（Node 环境即可跑）；本文件是 .ts，
 * 因此用 createElement 而非 JSX。
 */
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTimeline } from '../../src/timeline/segments.ts';
import type { RunStep } from '../../src/core/types.ts';
import { TimelineBar } from '../../src/ui/components/index.ts';
import {
  compactDuration,
  layoutSegments,
  sumDurations,
  toTimelineSegments,
} from '../../src/ui/timeline-view.ts';
import type { TimelineSegment } from '../../src/ui/types.ts';

const COMPONENT_CSS = readFileSync(
  join(process.cwd(), 'src/ui/components/components.css'),
  'utf8',
);
const TOKENS_CSS = readFileSync(join(process.cwd(), 'design-system/tokens.css'), 'utf8');

/** 造一条运行：每步三态时刻 → 分段模型 → 视图模型 */
function segmentsOf(steps: RunStep[]): TimelineSegment[] {
  return toTimelineSegments(buildTimeline({ run_id: 'run-test', steps }));
}

/** 两段已知时长的运行：收样 60s 排队 + 600s 执行，核对 60s 排队 + 300s 执行 */
const KNOWN_STEPS: RunStep[] = [
  {
    name: '收样',
    type: 'step.run',
    timestamps: {
      queued_at: '2026-12-09T09:00:00.000Z',
      started_at: '2026-12-09T09:01:00.000Z',
      ended_at: '2026-12-09T09:11:00.000Z',
    },
    status: 'done',
    error_class: null,
    evidence_span: null,
  },
  {
    name: '核对',
    type: 'step.run',
    timestamps: {
      queued_at: '2026-12-09T09:00:00.000Z',
      started_at: '2026-12-09T09:01:00.000Z',
      ended_at: '2026-12-09T09:06:00.000Z',
    },
    status: 'done',
    error_class: null,
    evidence_span: null,
  },
];

/** 挂起中的等签字段：没有结束时刻 → 时长未知 */
const UNKNOWN_STEPS: RunStep[] = [
  {
    name: '危急值核对',
    type: 'step.waitForEvent',
    timestamps: {
      queued_at: '2026-12-09T09:00:00.000Z',
      started_at: '2026-12-09T09:00:00.000Z',
      ended_at: null,
    },
    status: 'running',
    error_class: null,
    evidence_span: null,
  },
];

/** 失败的回传步：留下失败分类与证据句 */
const FAILED_STEPS: RunStep[] = [
  {
    name: '回传 LIS',
    type: 'step.run',
    timestamps: {
      queued_at: '2026-12-09T09:00:00.000Z',
      started_at: '2026-12-09T09:00:05.000Z',
      ended_at: '2026-12-09T09:00:20.000Z',
    },
    status: 'failed',
    error_class: 'comm_lost',
    evidence_span: 'HTTP 503 upstream unavailable',
  },
];

describe('时间轴分段条 · 段型渲染', () => {
  const segments = segmentsOf([...KNOWN_STEPS, ...UNKNOWN_STEPS, ...FAILED_STEPS]);
  const html = renderToStaticMarkup(h(TimelineBar, { segments }));

  it('五类段型各有落点：排队 / 执行 / 并发等待 / 等签字 / 失败', () => {
    const styles = html.match(/data-segment="([a-z]+)"/g) ?? [];
    // 排队 / 执行 / 等签字 / 失败 四类在本组样例里出现；并发等待由并发样例另测
    expect(styles).toContain('data-segment="queued"');
    expect(styles).toContain('data-segment="run"');
    expect(styles).toContain('data-segment="waiting"');
    expect(styles).toContain('data-segment="failed"');
  });

  it('并发等待段单独成型（虚线图案）', () => {
    const concurrency = renderToStaticMarkup(
      h(TimelineBar, {
        segments: segmentsOf([
          {
            name: '上机',
            type: 'step.run',
            timestamps: {
              queued_at: '2026-12-09T09:00:00.000Z',
              started_at: '2026-12-09T09:00:30.000Z',
              ended_at: '2026-12-09T09:01:00.000Z',
            },
            status: 'done',
            error_class: null,
            evidence_span: null,
            wait_reason: 'concurrency',
          },
        ]),
      }),
    );
    expect(concurrency).toContain('data-segment="concurrency"');
    expect(concurrency).toContain('data-pattern="dashed"');
  });

  it('未完成段斜纹、失败段实心', () => {
    // 等签字段未走完 → 斜纹
    expect(html).toContain('data-segment="waiting"');
    expect(html).toMatch(/data-segment="waiting"[^>]*data-pattern="striped"/);
    // 失败段 → 实心
    expect(html).toMatch(/data-segment="failed"[^>]*data-pattern="solid"/);
  });

  it('失败段的证据句（原文锚点）在界面上留得住', () => {
    expect(html).toContain('HTTP 503 upstream unavailable');
    expect(html).toContain('timeline__legend-evidence');
    expect(html).toContain('comm_lost');
  });

  it('未知时长有独立文案，不按 0 计', () => {
    expect(html).toContain('未知时长');
    // 未知时长的段不能是 0 宽（看不见 = 把「还没走完」藏起来）
    const floored = layoutSegments(segments).filter((segment) => segment.is_floored);
    expect(floored.length).toBeGreaterThan(0);
    expect(floored.every((segment) => segment.flex_basis > 0)).toBe(true);
    expect(html).toContain('data-floored="true"');
    expect(html).toContain('段未知时长未计入');
    // 未知的段在条上直接写「未知时长」，不是只靠图例说明
    const flooredMarkups = html.match(/data-floored="true"[^]*?<\/div>/g) ?? [];
    expect(flooredMarkups.some((markup) => markup.includes('未知时长'))).toBe(true);
  });

  it('空时间轴给出说明而不是画一条空条', () => {
    const empty = renderToStaticMarkup(h(TimelineBar, { segments: [] }));
    expect(empty).toContain('还没有步骤记录');
    expect(empty).not.toContain('timeline__track');
  });
});

describe('时间轴分段条 · 宽度分配', () => {
  it('条宽按时长比例分配（600s 的段是 300s 的段的两倍宽）', () => {
    const layout = layoutSegments(segmentsOf(KNOWN_STEPS));
    const runA = layout.find((segment) => segment.step_name === '收样' && segment.style === 'run');
    const runB = layout.find((segment) => segment.step_name === '核对' && segment.style === 'run');
    expect(runA).toBeDefined();
    expect(runB).toBeDefined();
    expect(runA!.duration_ms).toBe(600_000);
    expect(runB!.duration_ms).toBe(300_000);
    expect(runA!.flex_basis / runB!.flex_basis).toBeCloseTo(2, 2);
  });

  it('占比归一化到合计 100%', () => {
    for (const segments of [
      segmentsOf(KNOWN_STEPS),
      segmentsOf(UNKNOWN_STEPS),
      segmentsOf([...KNOWN_STEPS, ...UNKNOWN_STEPS, ...FAILED_STEPS]),
    ]) {
      const total = layoutSegments(segments).reduce((sum, segment) => sum + segment.flex_basis, 0);
      expect(total).toBeCloseTo(100, 2);
    }
  });

  it('无时长段按保底份额画出，且不盖过真实时长', () => {
    const layout = layoutSegments(segmentsOf([...KNOWN_STEPS, ...UNKNOWN_STEPS]));
    const floored = layout.filter((segment) => segment.is_floored);
    expect(floored.length).toBeGreaterThan(0);
    // 每个无时长段各占一份保底份额（15%，末段吸收舍入误差），合计不超过 40% 上限
    for (const segment of floored) {
      expect(segment.flex_basis).toBeCloseTo(15, 1);
    }
    const flooredShare = floored.reduce((sum, segment) => sum + segment.flex_basis, 0);
    expect(flooredShare).toBeLessThanOrEqual(40);
    // 保底段仍带宽度，看得见
    expect(floored.every((segment) => segment.flex_basis > 0)).toBe(true);
  });

  it('全部无时长时平分整条，每段都画得出来', () => {
    const layout = layoutSegments(segmentsOf(UNKNOWN_STEPS));
    expect(layout.length).toBeGreaterThan(0);
    for (const segment of layout) {
      expect(segment.flex_basis).toBeGreaterThan(0);
    }
  });
});

describe('时间轴分段条 · 总时长', () => {
  it('总时长文案 = 各段时长之和', () => {
    const segments = segmentsOf(KNOWN_STEPS);
    const html = renderToStaticMarkup(h(TimelineBar, { segments }));
    const expected = compactDuration(sumDurations(segments));
    expect(expected).toBe('17:00');
    expect(html).toContain(expected);
  });

  it('未知时长段不计入总时长，并在界面上写明', () => {
    const segments = segmentsOf([...KNOWN_STEPS, ...UNKNOWN_STEPS]);
    const html = renderToStaticMarkup(h(TimelineBar, { segments }));
    expect(html).toContain(compactDuration(sumDurations(segments)));
    expect(html).toContain('段未知时长未计入');
  });

  it('超 1 小时的总时长用紧凑刻度 h:mm', () => {
    expect(compactDuration(3_600_000)).toBe('1:00');
    expect(compactDuration(3_780_000)).toBe('1:03');
    expect(compactDuration(59 * 60_000)).toBe('59:00');
    expect(compactDuration(null)).toBe('未知时长');
  });

  it('挂钟跨度（首段起→末段止）单独一行，与总时长分开', () => {
    const html = renderToStaticMarkup(
      h(TimelineBar, { segments: segmentsOf(KNOWN_STEPS), wallSpanText: '11:00' }),
    );
    expect(html).toContain('挂钟跨度');
    expect(html).toContain('11:00');
    expect(html).toContain('步骤之间的空档');
  });
});

describe('时间轴分段条 · 令牌纪律', () => {
  it('图案与保底宽度走令牌，CSS 里没有裸色值', () => {
    for (const token of [
      '--timeline-pattern-striped',
      '--timeline-pattern-dotted',
      '--timeline-pattern-dashed',
      '--timeline-pattern-opacity',
      '--timeline-pattern-dot-size',
      '--timeline-segment-min-width',
    ]) {
      expect(TOKENS_CSS).toContain(`${token}:`);
      expect(COMPONENT_CSS).toContain(`var(${token})`);
    }
    expect(COMPONENT_CSS.match(/#[0-9A-Fa-f]{3,8}\b/g) ?? []).toEqual([]);
  });

  it('斜纹 / 点阵 / 虚线三种图案在 CSS 里各有实现', () => {
    expect(COMPONENT_CSS).toContain('.timeline__segment--pattern-striped::after');
    expect(COMPONENT_CSS).toContain('.timeline__segment--pattern-dotted::after');
    expect(COMPONENT_CSS).toContain('.timeline__segment--pattern-dashed::after');
    expect(COMPONENT_CSS).toContain('background-image: var(--timeline-pattern-striped)');
  });

  it('图标全部来自图标库，界面里不出现 emoji', () => {
    const emojiPattern =
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/u;
    const html = renderToStaticMarkup(h(TimelineBar, { segments: segmentsOf(KNOWN_STEPS) }));
    expect(emojiPattern.test(html)).toBe(false);
  });
});
