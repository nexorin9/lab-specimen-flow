/**
 * EmptyState —— 空态：说明原因 + 下一步动作入口。
 */
import type { ReactNode } from 'react';
import { Inbox } from 'lucide-react';

export interface EmptyStateProps {
  title: string;
  description: string;
  /** 下一步动作入口（按钮） */
  action?: ReactNode;
  icon?: ReactNode;
}

export function EmptyState({ title, description, action, icon }: EmptyStateProps) {
  return (
    <div className="state" role="status">
      <span className="state__icon">{icon ?? <Inbox size={20} aria-hidden="true" />}</span>
      <span className="state__title">{title}</span>
      <span className="state__description">{description}</span>
      {action}
    </div>
  );
}
