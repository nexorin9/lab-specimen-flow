/**
 * 《标本流转时间轴》分段计算。
 *
 * 输入是运行引擎记下的**每步三态时刻**（排队 / 开始 / 结束），
 * 输出是这条标本的时间轴段：每段带图标、图案、时长。
 *
 * 两条硬规矩：
 * 1. **缺时间戳的段显式标「未知时长」**，不得按 0 计 ——
 *    画成 0 段会让人以为这一步瞬间完成。
 * 2. **总时长 = 各段时长之和** —— 详情面板上看到的段和总时长必须对得上。
 */
import type { RunStep } from '../core/types.ts';
import { durationMs, formatDuration } from '../engine/trace-runtime.ts';
import {
  SEGMENT_STYLES,
  STRIPED_PATTERN_TOKEN,
  segmentStyleOf,
  type TimelineIconKey,
  type TimelinePattern,
  type TimelineSegmentKind,
} from './model.ts';

/** 时间轴上的一段 */
export interface TimelineSegment {
  /** 段 ID：同一份标本内唯一 */
  id: string;
  /** 属于第几步（0 基） */
  step_index: number;
  /** 步骤名 */
  step_name: string;
  /** 段标题：步骤名 · 段类型 */
  label: string;
  /** 段类型 */
  kind: TimelineSegmentKind;
  /** 图标键 */
  icon: TimelineIconKey;
  /** 图案 */
  pattern: TimelinePattern;
  /** 时长（毫秒）；缺时间戳为 null —— **未知时长，不按 0 计** */
  duration_ms: number | null;
  /** 时长文案；未知时长显示「未知时长」 */
  duration_text: string;
  /** 该段是否已走完（未走完 = 斜纹） */
  complete: boolean;
  /** 该段起点的时刻（排队时刻） */
  queued_at: string | null;
  /** 该段终点的时刻（开始时刻） */
  started_at: string | null;
  /** 所属步骤的结束时刻 */
  ended_at: string | null;
  /** 失败分类；未失败为 null */
  error_class: string | null;
  /** 失败证据句；未失败为 null */
  evidence_span: string | null;
}

/** 一份标本的完整时间轴 */
export interface Timeline {
  /** 运行 ID */
  run_id: string;
  /** 各段（按步骤序，步内先排队后执行） */
  segments: TimelineSegment[];
  /** **各段时长之和**（不含未知时长段） */
  total_ms: number;
  /** 总时长文案 */
  total_text: string;
  /** 是否存在未知时长段 */
  has_unknown: boolean;
  /** 未知时长段的条数 */
  unknown_count: number;
  /** 挂钟跨度：首段起 → 末段止；与各段之和的差值即步骤之间的空档 */
  wall_span_ms: number | null;
  /** 挂钟跨度文案 */
  wall_span_text: string;
  /** 步骤数 */
  step_count: number;
}

export interface TimelineInput {
  run_id: string;
  steps: RunStep[];
}

export interface TimelineOptions {
  /**
   * 观察时刻：用于把**进行中**的段算到当下。
   *
   * 缺省时进行中的段时长标「未知时长」而不是拿本机当前时间去凑 ——
   * 时间轴是审计证据，宁可说「不知道」也不说一个编出来的数。
   */
  as_of?: string | null;
}

/**
 * 由三态时刻算出一段的时长。
 *
 * 终点缺失时回落到观察时刻；两者都缺 → null（未知时长）。
 */
function segmentDuration(
  from: string | null,
  to: string | null,
  asOf: string | null,
): { duration_ms: number | null; complete: boolean } {
  if (!from) return { duration_ms: null, complete: false };
  if (to) {
    const ms = durationMs(from, to);
    return { duration_ms: ms, complete: ms !== null };
  }
  const fallback = durationMs(from, asOf);
  return { duration_ms: fallback, complete: false };
}

/** 一段该用哪种图案：未完成段斜纹，失败段实心 */
function segmentPattern(kind: TimelineSegmentKind, complete: boolean): TimelinePattern {
  // 失败段始终实心（红色实心 = 这一步以失败告终），其余未完成段斜纹。
  if (kind === 'failed') return 'solid';
  return complete ? SEGMENT_STYLES[kind].pattern : 'striped';
}

/**
 * 由步骤列表算出时间轴段。
 *
 * 每一步最多产生两段：
 * - **排队段**：`queued_at → started_at`（还没开始就结束在排队上 → 未完成斜纹）；
 * - **执行段**：`started_at → ended_at`（按步骤类型与结果落到执行 / 等签字 / 失败三种段型）。
 */
export function computeSegments(steps: RunStep[], asOf: string | null = null): TimelineSegment[] {
  const segments: TimelineSegment[] = [];

  steps.forEach((step, stepIndex) => {
    const ts = step.timestamps;

    // 1. 排队段
    if (ts.queued_at) {
      const queuedKind: TimelineSegmentKind = step.wait_reason === 'concurrency' ? 'concurrency' : 'queued';
      const style = segmentStyleOf(queuedKind);
      const { duration_ms, complete } = segmentDuration(ts.queued_at, ts.started_at, asOf);
      segments.push({
        id: `seg-${stepIndex}-${queuedKind}`,
        step_index: stepIndex,
        step_name: step.name,
        label: `${step.name}·${style.label}`,
        kind: queuedKind,
        icon: style.icon,
        pattern: segmentPattern(queuedKind, complete),
        duration_ms,
        duration_text: formatDuration(duration_ms),
        complete,
        queued_at: ts.queued_at,
        started_at: ts.started_at,
        ended_at: ts.ended_at,
        error_class: step.error_class,
        evidence_span: step.evidence_span,
      });
    }

    // 2. 执行段
    if (ts.started_at) {
      const kind: TimelineSegmentKind =
        step.status === 'failed' ? 'failed' : step.type === 'step.waitForEvent' ? 'waiting' : 'run';
      const style = segmentStyleOf(kind);
      const { duration_ms, complete } = segmentDuration(ts.started_at, ts.ended_at, asOf);
      segments.push({
        id: `seg-${stepIndex}-${kind}`,
        step_index: stepIndex,
        step_name: step.name,
        label: `${step.name}·${style.label}`,
        kind,
        icon: style.icon,
        pattern: segmentPattern(kind, complete),
        duration_ms,
        duration_text: formatDuration(duration_ms),
        complete,
        queued_at: ts.queued_at,
        started_at: ts.started_at,
        ended_at: ts.ended_at,
        error_class: step.error_class,
        evidence_span: step.evidence_span,
      });
    }
  });

  return segments;
}

/** 各段时长之和（未知时长段不计入） */
export function totalDuration(segments: TimelineSegment[]): number {
  return segments.reduce((sum, segment) => sum + (segment.duration_ms ?? 0), 0);
}

/**
 * 挂钟跨度：首段起 → 末段止。
 *
 * 与「各段之和」的差值就是**步骤之间的空档**（标本等下一台机器、等人工签字的间隙），
 * 用来回答「这条标本从进来到出去到底隔了多久」。
 */
export function wallSpan(segments: TimelineSegment[], asOf: string | null = null): number | null {
  const starts: number[] = [];
  const ends: number[] = [];

  for (const segment of segments) {
    const queued = segment.queued_at ? Date.parse(segment.queued_at) : Number.NaN;
    const started = segment.started_at ? Date.parse(segment.started_at) : Number.NaN;
    const ended = segment.ended_at ? Date.parse(segment.ended_at) : Number.NaN;
    if (!Number.isNaN(queued)) starts.push(queued);
    if (!Number.isNaN(started)) {
      starts.push(started);
      ends.push(started);
    }
    if (!Number.isNaN(ended)) ends.push(ended);
  }

  if (asOf) {
    const observed = Date.parse(asOf);
    if (!Number.isNaN(observed)) ends.push(observed);
  }

  if (starts.length === 0 || ends.length === 0) return null;
  return Math.max(0, Math.max(...ends) - Math.min(...starts));
}

/**
 * 算出一条标本的完整时间轴。
 *
 * 不变量：`total_ms === 各段 duration_ms 之和`（未知时长段不计入，且计数在 `unknown_count`）。
 */
export function buildTimeline(input: TimelineInput, options: TimelineOptions = {}): Timeline {
  const asOf = options.as_of ?? null;
  const segments = computeSegments(input.steps, asOf);
  const totalMs = totalDuration(segments);
  const unknownCount = segments.filter((segment) => segment.duration_ms === null).length;
  const span = wallSpan(segments, asOf);

  return {
    run_id: input.run_id,
    segments,
    total_ms: totalMs,
    total_text: formatDuration(totalMs),
    has_unknown: unknownCount > 0,
    unknown_count: unknownCount,
    wall_span_ms: span,
    wall_span_text: formatDuration(span),
    step_count: input.steps.length,
  };
}

/** 未完成段的斜纹图案令牌名（界面取用） */
export { STRIPED_PATTERN_TOKEN };
