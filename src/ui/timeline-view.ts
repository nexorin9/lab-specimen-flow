/**
 * 时间轴视图模型与分段布局（纯 TS，不依赖 react / electron）。
 *
 * 输入是运行引擎算出的分段模型（`src/timeline/segments.ts`），
 * 输出是渲染进程直接可用的视图段：段样式 + 图案 + 时长 + 条宽占比。
 *
 * 三条硬规矩：
 * 1. **缺时间戳的段显式标「未知时长」**，不得按 0 计 —— 宽度上也给保底份额，
 *    不能因为时长未知就画成一条看不见的缝。
 * 2. **总时长 = 各段时长之和** —— 详情面板上的段和总时长必须对得上。
 * 3. **段宽按时长比例分配** —— 排队 3 分钟和执行 8 分钟在条上就该差出好几倍；
 *    无时长段不在时间刻度上，按固定份额画出并在图例里写明「未知时长」。
 */
import type { Timeline, TimelineSegment as EngineSegment } from '../timeline/segments.ts';
import type { TimelineSegment, TimelineSegmentStyle } from './types.ts';

/**
 * 无时长段（未知时长或 0 毫秒）的保底条宽占比（%）。
 *
 * 无时长的段不在时间刻度上，只能按固定份额画 —— 但必须画得出来，
 * 看不见的段等于把「这一步还没走完」藏起来了。
 *
 * 15% 的由来：这个宽度刚好放得下「未知时长」四个字，
 * 免得关键信号被裁成「未知…」。
 */
export const FLOOR_SHARE_PCT = 15;

/** 全部无时长段合计占比上限（%）：无时长段再多也不能盖过真实时长 */
export const FLOOR_SHARE_CAP_PCT = 40;

/**
 * 段内显示时长文案所需的最小条宽占比（%）。
 *
 * 窄段只留图标：把「03:12」硬塞进 20px 宽的段里只会被裁成「0.」，
 * 精确时长在下方图例里逐条列全。
 */
export const MIN_TEXT_SHARE_PCT = 15;

/** 布局后的段：视图段 + 条宽占比 */
export interface LaidOutSegment extends TimelineSegment {
  /** 条宽占比（%，已归一化，合计 100） */
  flex_basis: number;
  /** 该段是否按保底份额绘制（时长未知或为 0） */
  is_floored: boolean;
}

/**
 * 引擎分段 → 视图段。
 *
 * 只搬运渲染要用的字段：界面层不接触运行引擎内部结构，
 * 更不会碰到 patient_ref 之类不该上屏的字段。
 *
 * 失败证据句只挂在**失败的那一段**上：引擎按「步」记失败，
 * 同一步的排队段也带着这份证据 —— 直接搬过来会让同一条证据在界面上出现两遍。
 */
export function toTimelineSegments(timeline: Timeline): TimelineSegment[] {
  return timeline.segments.map((segment: EngineSegment) => {
    const failed = segment.kind === 'failed';
    return {
      id: segment.id,
      label: segment.label,
      step_name: segment.step_name,
      style: segment.kind as TimelineSegmentStyle,
      pattern: segment.pattern,
      duration_ms: segment.duration_ms,
      duration_text: segment.duration_text,
      complete: segment.complete,
      error_class: failed ? segment.error_class : null,
      evidence_span: failed ? segment.evidence_span : null,
    };
  });
}

/** 各段时长之和（未知时长段不计入，与引擎口径一致） */
export function sumDurations(segments: TimelineSegment[]): number {
  return segments.reduce((sum, segment) => sum + (segment.duration_ms ?? 0), 0);
}

/** 时长是否「在时间刻度上」（已知且大于 0） */
function isOnScale(segment: TimelineSegment): boolean {
  return segment.duration_ms !== null && segment.duration_ms > 0;
}

/**
 * 计算各段的条宽占比。
 *
 * 规则：
 * - 在刻度上的段按真实时长比例分配；
 * - 不在刻度上的段（未知时长 / 0 毫秒）各占 `FLOOR_SHARE_PCT`，
 *   合计不超过 `FLOOR_SHARE_CAP_PCT`；
 * - 全部段都不在刻度上时平分整条；
 * - 占比归一化到合计 100%（保留两位小数，最后一段吸收舍入误差）。
 */
export function layoutSegments(segments: TimelineSegment[]): LaidOutSegment[] {
  if (segments.length === 0) return [];

  const scaled = segments.filter(isOnScale);
  const floored = segments.filter((segment) => !isOnScale(segment));

  let weights: number[];
  if (scaled.length === 0) {
    // 全都没有时长：平分整条，每段都看得见
    weights = segments.map(() => 1);
  } else {
    const floorTotal = Math.min(FLOOR_SHARE_CAP_PCT, floored.length * FLOOR_SHARE_PCT);
    const scaledTotal = scaled.reduce((sum, segment) => sum + (segment.duration_ms ?? 0), 0);
    const remaining = 100 - floorTotal;
    weights = segments.map((segment) => {
      if (!isOnScale(segment)) {
        return floored.length === 0 ? 0 : floorTotal / floored.length;
      }
      return scaledTotal === 0 ? remaining / scaled.length : ((segment.duration_ms ?? 0) / scaledTotal) * remaining;
    });
  }

  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const percentages = weights.map((weight) => (totalWeight === 0 ? 0 : (weight / totalWeight) * 100));

  // 归一化到合计 100%，舍入误差由最后一段吸收
  const rounded = percentages.map((value) => Math.round(value * 100) / 100);
  const drift = 100 - rounded.reduce((sum, value) => sum + value, 0);
  if (rounded.length > 0) {
    rounded[rounded.length - 1] = Math.round((rounded[rounded.length - 1] + drift) * 100) / 100;
  }

  return segments.map((segment, index) => ({
    ...segment,
    flex_basis: rounded[index],
    is_floored: !isOnScale(segment),
  }));
}

/**
 * 紧凑时长文案：不足 1 小时用 mm:ss，超过 1 小时用 h:mm（紧凑刻度）。
 *
 * 总时长用紧凑刻度：详情面板一行放不下 h:mm:ss，
 * 而「各段之和」这个不变式由 `sumDurations` 保证，不靠文案对齐。
 */
export function compactDuration(ms: number | null): string {
  if (ms === null) return '未知时长';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}`;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}
