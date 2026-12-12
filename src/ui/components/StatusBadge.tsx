/**
 * StatusBadge —— 运行状态徽标。
 *
 * 文案与颜色令牌都从 src/engine/states.ts 的 STATE_VIEW 取，组件里不写状态文案，
 * 也不写裸色值（类名 → tokens.css 里的 --state-* 令牌）。
 * 图标来自 lucide-react。
 */
import {
  Archive,
  BellRing,
  CheckCircle2,
  CircleAlert,
  ClipboardList,
  FileCheck2,
  FlaskConical,
  Microscope,
  PauseCircle,
  Send,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { stateView } from '../../engine/states.ts';
import type { RunState } from '../../core/types.ts';

const STATE_ICON: Record<RunState, LucideIcon> = {
  已登记: ClipboardList,
  已收样: FlaskConical,
  已上机: Microscope,
  结果已产出: FileCheck2,
  回传中: Send,
  已回传: CheckCircle2,
  已归档: Archive,
  待人工处理: CircleAlert,
  危急值待确认: PauseCircle,
  危急值已通知: BellRing,
};

export interface StatusBadgeProps {
  state: RunState;
  /** 附加说明：例如「等待双人核对签字」，显示在徽标右侧 */
  hint?: string;
  /** 徽标后是否带图标 */
  withIcon?: boolean;
}

export function StatusBadge({ state, hint, withIcon = true }: StatusBadgeProps) {
  const view = stateView(state);
  const Icon = STATE_ICON[state];

  return (
    <span className={`badge badge--${view.token}`} data-state={state}>
      {withIcon ? <Icon className="badge__icon" size={12} aria-hidden="true" /> : null}
      {view.label}
      {hint ? <span className="badge__hint">· {hint}</span> : null}
    </span>
  );
}
