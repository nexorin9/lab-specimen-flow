import type { TraceTimestamps } from '../core/types.ts';

/**
 * 每步三态时刻。
 *
 * 运行引擎的骨架：一条运行里的每一步都记「排队 / 开始 / 结束」三个时刻，
 * 时间轴分段、等待时长、重试耗时、崩溃续跑点全部由它派生。
 */
export const TRACE_RUNTIME_PHASES = ['queued_at', 'started_at', 'ended_at'] as const;

export type TraceRuntime = (typeof TRACE_RUNTIME_PHASES)[number];

export function emptyTrace(): TraceTimestamps {
  return { queued_at: null, started_at: null, ended_at: null };
}

export function traceWith(partial: Partial<TraceTimestamps>): TraceTimestamps {
  return { ...emptyTrace(), ...partial };
}

/**
 * 两个时刻之间相差的毫秒数。
 *
 * 任一端缺失 → 返回 null（**不得**按 0 计）：缺失就是「未知时长」，
 * 画成 0 段会让人误以为这一步瞬间完成。
 */
export function durationMs(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const a = Date.parse(from);
  const b = Date.parse(to);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.max(0, b - a);
}

/** 把毫秒数格式化成 mm:ss；超过 1 小时用 h:mm */
export function formatDuration(ms: number | null): string {
  if (ms === null) return '未知时长';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}
