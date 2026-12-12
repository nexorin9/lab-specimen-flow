/**
 * LoadingState —— 加载态：静态骨架行 + 进度提示。
 *
 * 骨架块不做流光扫过（那是第四处动效），只保留提示语与旋转指示器。
 * 宽度用类名表达，不写内联裸值。
 */
import { Loader2 } from 'lucide-react';

export interface LoadingStateProps {
  /** 骨架行数 */
  rows?: number;
  /** 进度提示文案 */
  message?: string;
}

/** 骨架块宽度档位（类名 → CSS，避免内联裸值） */
const WIDTH_CLASSES = ['w-sm', 'w-md', 'w-lg', 'w-xl'] as const;

export function LoadingState({ rows = 6, message = '正在载入标本清单…' }: LoadingStateProps) {
  return (
    <div className="skeleton" role="status" aria-live="polite">
      {Array.from({ length: rows }, (_, index) => (
        <div className="skeleton__row" key={index}>
          <span className={`skeleton__block ${WIDTH_CLASSES[0]}`} />
          <span className={`skeleton__block ${WIDTH_CLASSES[1]}`} />
          <span className={`skeleton__block ${WIDTH_CLASSES[2]}`} />
          <span className={`skeleton__block ${WIDTH_CLASSES[3]}`} />
        </div>
      ))}
      <span className="skeleton__hint">
        <Loader2 className="btn__spinner" size={14} aria-hidden="true" />
        {message}
      </span>
    </div>
  );
}
