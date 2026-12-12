/**
 * 《标本流转时间轴》段类型体系。
 *
 * 改写参考实现的「运行详情时间轴分段」体系：源产品把一次运行拆成若干段，
 * 每段带一个样式键、一个图标键和一种图案（段类型 / 图标 / 图案三件套），
 * 医院侧沿用同一套语义 —— **每份标本一条时间轴，每步一段**。
 *
 * 源侧的样式键与图标键只作为**对齐依据**留在本文件的映射表里，
 * 不进入产品命名、界面文案与对外文档。
 *
 * 本文件是纯 TS 模块（不 import react / electron），以便单测直接消费。
 */

/**
 * 段类型（对应源实现的段样式键）。
 *
 * - `queued`：普通排队段 —— 收到了还没轮到开跑；
 * - `run`：执行段 —— 正在跑这一步；
 * - `waiting`：等签字段 —— 危急值报出前挂着，等双人核对签字回执；
 * - `concurrency`：并发等待段 —— 在等这台仪器的并发槽位；
 * - `failed`：失败段 —— 这一步以失败告终，红色实心。
 */
export const TIMELINE_SEGMENT_KINDS = ['queued', 'run', 'waiting', 'concurrency', 'failed'] as const;

export type TimelineSegmentKind = (typeof TIMELINE_SEGMENT_KINDS)[number];

/**
 * 图案（对应源实现的段图案）。
 *
 * - `solid`：实心；
 * - `dotted`：点阵（普通排队段，弱化）；
 * - `dashed`：虚线（并发等待段）；
 * - `striped`：斜纹（**未完成段** —— 这一步还没走完）。
 */
export const TIMELINE_PATTERNS = ['solid', 'dotted', 'dashed', 'striped'] as const;

export type TimelinePattern = (typeof TIMELINE_PATTERNS)[number];

/**
 * 图标键（对应源实现的段图标）。
 *
 * 用图标**名**而不是图标组件，是为了让时间轴模型保持纯 TS（不依赖 react），
 * 渲染进程按这张表映射到图标库。
 */
export const TIMELINE_ICONS = ['clock', 'activity', 'user-check', 'layers', 'circle-alert'] as const;

export type TimelineIconKey = (typeof TIMELINE_ICONS)[number];

/** 一类段的样式定义 */
export interface SegmentStyle {
  /** 段类型 */
  kind: TimelineSegmentKind;
  /** 院内说法（进界面文案） */
  label: string;
  /** 图标键 */
  icon: TimelineIconKey;
  /** 默认图案 */
  pattern: TimelinePattern;
  /** 主色令牌名（design-system/tokens.css） */
  token: string;
  /** 底色令牌名 */
  token_bg: string;
  /** 图案令牌名 */
  token_pattern: string;
  /** 一句话说明：这段在时间轴上代表什么 */
  hint: string;
}

/**
 * 段类型 → 样式。
 *
 * 令牌名与 `design-system/tokens.css` 的 `--timeline-*` 一一对应，
 * 界面用 `var(--timeline-*)` 引用，代码里不出现裸色值。
 */
export const SEGMENT_STYLES: Record<TimelineSegmentKind, SegmentStyle> = {
  queued: {
    kind: 'queued',
    label: '排队',
    icon: 'clock',
    pattern: 'dotted',
    token: '--timeline-queued',
    token_bg: '--timeline-queued-bg',
    token_pattern: '--timeline-queued-pattern',
    hint: '标本已登记，排在机器前等着开跑',
  },
  run: {
    kind: 'run',
    label: '执行',
    icon: 'activity',
    pattern: 'solid',
    token: '--timeline-run',
    token_bg: '--timeline-run-bg',
    token_pattern: '--timeline-run-pattern',
    hint: '这一步正在跑',
  },
  waiting: {
    kind: 'waiting',
    label: '等签字',
    icon: 'user-check',
    pattern: 'solid',
    token: '--timeline-waiting',
    token_bg: '--timeline-waiting-bg',
    token_pattern: '--timeline-waiting-pattern',
    hint: '危急值报出前挂着，等双人核对签字回执',
  },
  concurrency: {
    kind: 'concurrency',
    label: '并发等待',
    icon: 'layers',
    pattern: 'dashed',
    token: '--timeline-concurrency',
    token_bg: '--timeline-concurrency-bg',
    token_pattern: '--timeline-concurrency-pattern',
    hint: '在等这台仪器的并发槽位',
  },
  failed: {
    kind: 'failed',
    label: '失败',
    icon: 'circle-alert',
    pattern: 'solid',
    token: '--timeline-failed',
    token_bg: '--timeline-failed-bg',
    token_pattern: '--timeline-failed-pattern',
    hint: '这一步以失败告终，已转待人工处理',
  },
};

/** 未完成段的图案令牌（斜纹） */
export const STRIPED_PATTERN_TOKEN = '--timeline-pending-pattern';

/**
 * 段类型 → 源实现段样式键的对齐表。
 *
 * 只作溯源用途：说明医院侧的每类段对应源侧哪一类段，不参与产品行为。
 */
export const REFERENCE_BAR_STYLE_KEY: Record<TimelineSegmentKind, string> = {
  queued: 'timing.queue',
  run: 'step.run',
  waiting: 'step.waitForEvent',
  concurrency: 'timing.concurrency',
  // 源侧没有「失败段」这一类 —— 医院侧新增：失败必须看得见。
  failed: '（源侧无对应，新增）',
};

export class UnknownSegmentKindError extends Error {
  constructor(kind: string) {
    super(`未知的时间轴段类型：${kind}`);
    this.name = 'UnknownSegmentKindError';
  }
}

/**
 * 取段样式。
 *
 * **不在枚举内的取值直接报错**，不静默回落到某个默认样式：
 * 段类型画错时宁可让任务失败，也不要给出一段颜色/图标对不上的时间轴。
 */
export function segmentStyleOf(kind: string): SegmentStyle {
  const style = SEGMENT_STYLES[kind as TimelineSegmentKind];
  if (!style) throw new UnknownSegmentKindError(kind);
  return style;
}

/** 是否是合法的段类型 */
export function isSegmentKind(value: unknown): value is TimelineSegmentKind {
  return typeof value === 'string' && (TIMELINE_SEGMENT_KINDS as readonly string[]).includes(value);
}
