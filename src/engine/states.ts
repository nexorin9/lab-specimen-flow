import type { RunState } from '../core/types.ts';
import { isTerminalState } from './state-machine.ts';

/**
 * 运行状态 → 展示文案 / 颜色令牌 / 时间轴段样式。
 *
 * 界面直接消费这张映射表，不在组件里散落状态文案与颜色。
 * 颜色令牌名指向 `design-system/tokens.css`（令牌任务落地），此处不写裸色值。
 *
 * `terminal` 以 **迁移表**为准（`src/engine/state-machine.ts` 的 `STATE_TRANSITIONS`）：
 * 没有出边的态才是终态。「已回传」还可继续归档、「危急值已通知」还可继续进回传队列，
 * 因此二者不是终态，唯一终态是「已归档」。
 */
export interface StateView {
  /** 院内说法 */
  label: string;
  /** 颜色令牌名 */
  token: string;
  /** 时间轴段样式令牌名 */
  timelineStyle: string;
  /** 是否为终态（无出边） */
  terminal: boolean;
}

export const RUN_STATE_ORDER: readonly RunState[] = [
  '已登记',
  '已收样',
  '已上机',
  '结果已产出',
  '回传中',
  '已回传',
  '已归档',
  '待人工处理',
  '危急值待确认',
  '危急值已通知',
];

export const STATE_VIEW: Record<RunState, StateView> = {
  已登记: { label: '已登记', token: 'state-registered', timelineStyle: 'timeline-queued', terminal: isTerminalState('已登记') },
  已收样: { label: '已收样', token: 'state-collected', timelineStyle: 'timeline-run', terminal: isTerminalState('已收样') },
  已上机: { label: '已上机', token: 'state-analyzed', timelineStyle: 'timeline-run', terminal: isTerminalState('已上机') },
  结果已产出: { label: '结果已产出', token: 'state-result', timelineStyle: 'timeline-run', terminal: isTerminalState('结果已产出') },
  回传中: { label: '回传中', token: 'state-sending', timelineStyle: 'timeline-run', terminal: isTerminalState('回传中') },
  已回传: { label: '已回传', token: 'state-sent', timelineStyle: 'timeline-run', terminal: isTerminalState('已回传') },
  已归档: { label: '已归档', token: 'state-archived', timelineStyle: 'timeline-run', terminal: isTerminalState('已归档') },
  待人工处理: { label: '待人工处理', token: 'state-manual', timelineStyle: 'timeline-failed', terminal: isTerminalState('待人工处理') },
  危急值待确认: { label: '危急值待确认', token: 'state-critical-pending', timelineStyle: 'timeline-waiting', terminal: isTerminalState('危急值待确认') },
  危急值已通知: { label: '危急值已通知', token: 'state-critical-notified', timelineStyle: 'timeline-run', terminal: isTerminalState('危急值已通知') },
};

export function stateView(state: RunState): StateView {
  return STATE_VIEW[state];
}
