/**
 * TimelineBar —— 《标本流转时间轴》分段条。
 *
 * 改写自参考实现的「运行详情时间轴分段」体系：源产品把一次运行拆成
 * 带图标 / 图案 / 时长的若干段（step.run / step.waitForEvent / 排队 /
 * 并发等待），医院侧落成同一套语义 —— 每份标本一条，每步一段。
 *
 * 本组件是纯函数 + props：
 * - 段模型来自 `src/timeline/segments.ts`（经 `src/ui/timeline-view.ts` 转视图模型）；
 * - 条宽按真实时长比例分配，无时长段按保底份额画出；
 * - 未完成段斜纹、失败段实心、等签字段用警告色；
 * - 样式一律走 `design-system/tokens.css` 令牌，代码里不出现裸色值。
 */
import { Activity, CircleAlert, Clock, Layers, UserCheck } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { formatDuration } from '../../engine/trace-runtime.ts';
import {
  MIN_TEXT_SHARE_PCT,
  compactDuration,
  layoutSegments,
  sumDurations,
} from '../timeline-view.ts';
import type { TimelineSegment, TimelineSegmentStyle } from '../types.ts';

const SEGMENT_ICON: Record<TimelineSegmentStyle, LucideIcon> = {
  queued: Clock,
  run: Activity,
  waiting: UserCheck,
  concurrency: Layers,
  failed: CircleAlert,
};

export interface TimelineBarProps {
  /** 时间轴段（视图模型） */
  segments: TimelineSegment[];
  /** 挂钟跨度文案（可选）：首段起→末段止；与各段之和的差即步骤之间的空档 */
  wallSpanText?: string | null;
}

export function TimelineBar({ segments, wallSpanText = null }: TimelineBarProps) {
  if (segments.length === 0) {
    return (
      <div className="timeline">
        <p className="text-subtle">还没有步骤记录，这条标本刚登记。</p>
      </div>
    );
  }

  const layout = layoutSegments(segments);
  const totalMs = sumDurations(segments);
  const totalText = compactDuration(totalMs);
  const unknownCount = layout.filter((segment) => segment.duration_ms === null).length;

  return (
    <div className="timeline">
      <div className="timeline__track">
        {layout.map((segment) => {
          const Icon = SEGMENT_ICON[segment.style];
          // 未知的段只写「未知时长」这一个信号（图标在下方图例里）；
          // 已知时长的段，宽度够才写时长，太窄就只留图标，免得裁成半个字。
          const isUnknown = segment.duration_ms === null;
          const showDuration = isUnknown || segment.flex_basis >= MIN_TEXT_SHARE_PCT;
          const tooltip = [
            segment.label,
            segment.duration_text,
            segment.error_class ? `失败类别：${segment.error_class}` : null,
            segment.evidence_span ? `证据：${segment.evidence_span}` : null,
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <div
              className={`timeline__segment timeline__segment--${segment.style} timeline__segment--pattern-${segment.pattern}${
                segment.is_floored ? ' is-floored' : ''
              }`}
              key={segment.id}
              style={{ flexBasis: `${segment.flex_basis}%` }}
              title={tooltip}
              data-segment={segment.style}
              data-pattern={segment.pattern}
              data-floored={segment.is_floored ? 'true' : 'false'}
            >
              {isUnknown ? null : <Icon size={12} aria-hidden="true" />}
              {showDuration ? (
                <span className="timeline__segment-duration">{segment.duration_text}</span>
              ) : null}
            </div>
          );
        })}
      </div>

      <ul className="timeline__legend">
        {layout.map((segment) => {
          const Icon = SEGMENT_ICON[segment.style];
          return (
            <li className="timeline__legend-item" key={`legend-${segment.id}`}>
              <span className="timeline__legend-label">
                <Icon size={12} aria-hidden="true" />
                {segment.label}
              </span>
              <span className="timeline__legend-value">{segment.duration_text}</span>
              {segment.evidence_span ? (
                <code className="timeline__legend-evidence">{segment.evidence_span}</code>
              ) : null}
            </li>
          );
        })}
      </ul>

      <div className="timeline__total">
        <span>
          总时长
          {unknownCount > 0 ? (
            <span className="timeline__total-note">（{unknownCount} 段未知时长未计入）</span>
          ) : null}
        </span>
        <span className="timeline__total-value" title={`各段时长之和，精确值 ${formatDuration(totalMs)}`}>
          {totalText}
        </span>
      </div>

      {wallSpanText ? (
        <div className="timeline__wall">
          <span>挂钟跨度</span>
          <span className="timeline__wall-value">{wallSpanText}</span>
          <span className="timeline__total-note">（与总时长的差即步骤之间的空档）</span>
        </div>
      ) : null}
    </div>
  );
}
