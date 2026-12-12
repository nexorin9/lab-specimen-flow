/**
 * Button —— 七态之一（默认 / 悬停 / 按下 / 焦点可见 / 禁用 / 加载）的主力控件。
 *
 * 一屏一个主角：primary 变体每屏只应出现一次，其余用 secondary / ghost。
 * 图标一律来自 lucide-react，禁止 emoji 当图标。
 */
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 加载态：按钮置灰不可点，显示旋转指示器 */
  loading?: boolean;
  /** 左侧图标（lucide-react 组件） */
  icon?: ReactNode;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  children,
  className,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  const classes = [
    'btn',
    `btn--${variant}`,
    `btn--${size}`,
    loading ? 'is-loading' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type={type}
      className={classes}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? (
        <Loader2 className="btn__spinner" size={16} aria-hidden="true" />
      ) : (
        icon
      )}
      <span className="btn__label">{children}</span>
    </button>
  );
}
