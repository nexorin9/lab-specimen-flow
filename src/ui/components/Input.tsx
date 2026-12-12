/**
 * Input —— 带标签、辅助说明与错误态的输入框。
 *
 * 错误态必须给出具体提示文案（红框 + 文案），不只把边框变红。
 */
import type { InputHTMLAttributes, ReactNode } from 'react';
import { CircleAlert } from 'lucide-react';

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  /** 字段名，界面顶部显示 */
  label: string;
  /** 辅助说明（正常态） */
  hint?: string;
  /** 错误提示文案；给定时进入错误态 */
  error?: string;
  /** 字段前缀图标 */
  leadingIcon?: ReactNode;
}

export function Input({
  label,
  hint,
  error,
  leadingIcon,
  className,
  id,
  ...rest
}: InputProps) {
  const controlId = id ?? `field-${label}`;
  const hasError = Boolean(error);

  return (
    <div className={['field', hasError ? 'field--error' : '', className ?? ''].filter(Boolean).join(' ')}>
      <label className="field__label" htmlFor={controlId}>
        {label}
      </label>
      <div className="field__row">
        {leadingIcon ? (
          <span className="field__leading" aria-hidden="true">
            {leadingIcon}
          </span>
        ) : null}
        <input
          id={controlId}
          className="field__control"
          aria-invalid={hasError || undefined}
          aria-describedby={hasError ? `${controlId}-error` : undefined}
          {...rest}
        />
      </div>
      {hasError ? (
        <span className="field__error" id={`${controlId}-error`} role="alert">
          <CircleAlert size={12} aria-hidden="true" />
          {error}
        </span>
      ) : hint ? (
        <span className="field__hint">{hint}</span>
      ) : null}
    </div>
  );
}
