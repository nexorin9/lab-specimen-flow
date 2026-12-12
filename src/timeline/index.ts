/**
 * 《标本流转时间轴》对外出口。
 *
 * - `model.ts`：段类型体系（段类型 / 图标 / 图案 / 令牌）
 * - `segments.ts`：由每步三态时刻算分段与时长
 */
export {
  SEGMENT_STYLES,
  STRIPED_PATTERN_TOKEN,
  TIMELINE_ICONS,
  TIMELINE_PATTERNS,
  TIMELINE_SEGMENT_KINDS,
  REFERENCE_BAR_STYLE_KEY,
  UnknownSegmentKindError,
  isSegmentKind,
  segmentStyleOf,
  type SegmentStyle,
  type TimelineIconKey,
  type TimelinePattern,
  type TimelineSegmentKind,
} from './model.ts';

export {
  buildTimeline,
  computeSegments,
  totalDuration,
  wallSpan,
  type Timeline,
  type TimelineInput,
  type TimelineOptions,
  type TimelineSegment,
} from './segments.ts';
