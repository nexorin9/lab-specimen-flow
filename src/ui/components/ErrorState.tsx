/**
 * ErrorState —— 错态：错误码 + 说明 + 重试动作。
 *
 * 错误码直接显示（不藏进日志），便于组长照着码去问信息科。
 */
import type { ReactNode } from 'react';
import { CircleAlert, RefreshCw } from 'lucide-react';
import { Button } from './Button.tsx';

export interface ErrorStateProps {
  title: string;
  description: string;
  /** 错误码，如 HIS_HTTP_504 */
  code?: string;
  /** 重试动作；不传则不渲染重试按钮 */
  onRetry?: () => void;
  extra?: ReactNode;
}

export function ErrorState({ title, description, code, onRetry, extra }: ErrorStateProps) {
  return (
    <div className="state" role="alert">
      <span className="state__icon state__icon--danger">
        <CircleAlert size={20} aria-hidden="true" />
      </span>
      {code ? <span className="state__code">{code}</span> : null}
      <span className="state__title">{title}</span>
      <span className="state__description">{description}</span>
      {onRetry ? (
        <Button variant="secondary" size="sm" icon={<RefreshCw size={14} aria-hidden="true" />} onClick={onRetry}>
          重试
        </Button>
      ) : null}
      {extra}
    </div>
  );
}
