/**
 * 灰度骨架样例数据 —— 只用于本轮的界面骨架（不接业务逻辑）。
 *
 * 真实数据接入在后续任务完成：这里提供确定性的样例行、状态分布与时间轴段，
 * 用来把七态（加载 / 空 / 错 / 挂起等待 / 失败待人工）都摆出来看效果。
 * 样例里不出现姓名、住院号、身份证等患者可识别明细。
 */
import type { RunState, RunStep } from '../../core/types.ts';
import { buildTimeline } from '../../timeline/segments.ts';
import { toTimelineSegments } from '../timeline-view.ts';
import type { BlockedItem, SpecimenListRow, TimelineSegment } from '../types.ts';

/** 仪器号（院内常见缩写） */
const ANALYZERS = ['AU6000-01', 'AU6000-02', 'BS830-01', 'C800-01', 'H760-01', 'P800-02'];

/** 项目名（院内说法） */
const TESTS = ['血钾', '血钠', '肌酐', '葡萄糖', '白蛋白', '总胆红素', '谷丙转氨基酶', '凝血酶原时间'];

/** 当前步骤 */
const STEPS = ['收样', '上机', '产出与裁决', '回传 LIS', '危急值通知'];

/** 状态轮转：让挂起等待与失败待人工在清单里始终可见 */
const STATE_CYCLE: RunState[] = [
  '已上机',
  '结果已产出',
  '回传中',
  '待人工处理',
  '已回传',
  '结果已产出',
  '危急值待确认',
  '已收样',
  '结果已产出',
  '待人工处理',
  '已回传',
  '结果已产出',
];

/** 失败类别（模型归因结果） */
const FAILURE_CATEGORIES = ['comm_lost', 'barcode_mismatch', 'reagent_exhausted', 'sample_coagulated'];

/** 等待时长文案：mm:ss */
function waitingText(index: number): string {
  const seconds = (index * 37 + 11) % 3600;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

/** 等待时长（毫秒）：与 waitingText 同源，界面的「最久等待」按数值取最大 */
function waitingMs(index: number): number {
  return ((index * 37 + 11) % 3600) * 1000;
}

/**
 * 生成确定性的样例行。不用随机数：同一份代码每次跑出同一批行，
 * 便于截图对照与回归。
 */
function buildRows(count: number): SpecimenListRow[] {
  const rows: SpecimenListRow[] = [];
  for (let index = 0; index < count; index += 1) {
    const state = STATE_CYCLE[index % STATE_CYCLE.length];
    const failed = state === '待人工处理';
    rows.push({
      key: `run-${String(index + 1).padStart(4, '0')}`,
      specimen_no: `LAB2026120${(900000 + index * 37).toString()}`,
      analyzer_id: ANALYZERS[index % ANALYZERS.length],
      test_name: TESTS[index % TESTS.length],
      current_step: STEPS[index % STEPS.length],
      waiting_text: waitingText(index),
      waiting_ms: waitingMs(index),
      attempts: failed ? (index % 3) + 1 : index % 2,
      failure_category: failed ? FAILURE_CATEGORIES[index % FAILURE_CATEGORIES.length] : null,
      state,
      in_progress: state !== '已回传' && state !== '已归档',
      failed,
      source_ref: 'oru-sample.hl7',
      source_line_ref: (index % 18) + 1,
    });
  }
  return rows;
}

/** 满数据：240 行（超过 200 行阈值，分页控件因此可见） */
export const SKELETON_ROWS: SpecimenListRow[] = buildRows(240);

/** 顶部四个关键数字 */
export interface SkeletonStats {
  pending: number;
  stuck: number;
  longestWaiting: string;
  pendingConfirm: number;
}

export const SKELETON_STATS: SkeletonStats = {
  pending: 28,
  stuck: 3,
  longestWaiting: '52:00',
  pendingConfirm: 1,
};

/**
 * 详情面板的时间轴段（骨架版）。
 *
 * 这份样例**不是手写的段**：它由运行引擎的分段模型（`src/timeline/segments.ts`）
 * 从每步三态时刻算出来，再转成视图模型 —— 与真实数据走同一条路，
 * 骨架阶段就能看出「排队 3 分钟」和「执行 8 分钟」在条上是否差出比例。
 *
 * 五类段型都在：排队 / 执行 / 并发等待 / 等签字（未完成，斜纹）/ 失败（实心）。
 */
const SKELETON_STEPS: RunStep[] = [
  {
    name: '收样',
    type: 'step.run',
    timestamps: {
      queued_at: '2026-12-09T08:58:00.000Z',
      started_at: '2026-12-09T09:01:12.000Z',
      ended_at: '2026-12-09T09:02:00.000Z',
    },
    status: 'done',
    error_class: null,
    evidence_span: null,
  },
  {
    name: '上机',
    type: 'step.run',
    timestamps: {
      queued_at: '2026-12-09T09:01:12.000Z',
      started_at: '2026-12-09T09:02:00.000Z',
      ended_at: '2026-12-09T09:10:40.000Z',
    },
    status: 'done',
    error_class: null,
    evidence_span: null,
    wait_reason: 'concurrency',
  },
  {
    name: '产出与裁决',
    type: 'step.run',
    timestamps: {
      queued_at: '2026-12-09T09:10:40.000Z',
      started_at: '2026-12-09T09:11:45.000Z',
      ended_at: '2026-12-09T09:12:50.000Z',
    },
    status: 'done',
    error_class: null,
    evidence_span: null,
  },
  {
    // 挂起中：等双人核对签字回执 —— 时长未知（还没等到回执），斜纹
    name: '危急值核对',
    type: 'step.waitForEvent',
    timestamps: {
      queued_at: '2026-12-09T09:12:45.000Z',
      started_at: '2026-12-09T09:12:50.000Z',
      ended_at: null,
    },
    status: 'running',
    error_class: null,
    evidence_span: null,
  },
  {
    name: '回传 LIS',
    type: 'step.run',
    timestamps: {
      queued_at: '2026-12-09T09:12:50.000Z',
      started_at: '2026-12-09T09:13:05.000Z',
      ended_at: '2026-12-09T09:13:20.000Z',
    },
    status: 'failed',
    error_class: 'comm_lost',
    evidence_span: 'HTTP 503 upstream unavailable — 回传队列拒绝',
  },
];

const SKELETON_TIMELINE = buildTimeline({ run_id: 'run-0001', steps: SKELETON_STEPS });

export const SKELETON_SEGMENTS: TimelineSegment[] = toTimelineSegments(SKELETON_TIMELINE);

/** 挂钟跨度：首段起 → 末段止；与总时长的差即步骤之间的空档 */
export const SKELETON_WALL_SPAN = SKELETON_TIMELINE.wall_span_text;

/** 证据句（脱敏，报文片段） */
export const SKELETON_EVIDENCE =
  'OBX|1|NM|K^血钾||5.4|mmol/L|3.9-6.1|H|||F|||20261209094100';

/** 阻断与待确认：挂起等待 + 失败待人工各一条，详情面板里各有一处呈现 */
export const SKELETON_BLOCKED: BlockedItem[] = [
  {
    key: 'blk-1',
    state: '危急值待确认',
    specimen_no: 'LAB202612090871',
    hint: '等待双人核对签字，未签字前不回传',
  },
  {
    key: 'blk-2',
    state: '待人工处理',
    specimen_no: 'LAB202612090433',
    hint: '回传重试 3 次未成功，已留存原始响应',
  },
];
