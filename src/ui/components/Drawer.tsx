/**
 * Drawer —— 侧边抽屉（危急值确认、异常清单等）。
 *
 * 进出用 --dur-3（240ms），这是本产品仅有的三处动效之一。
 * 关闭走右上角按钮或遮罩点击，不用原生 confirm。
 */
import type { ReactNode } from 'react';
import { X } from 'lucide-react';

export interface DrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
  /**
   * 宽版抽屉：内容本身是宽表时用（异常清单的两维聚合矩阵 + 明细表）。
   *
   * 默认 420px 是给「签字回执」那种窄表单留的；宽表塞进去会横向塌掉。
   */
  wide?: boolean;
}

export function Drawer({ open, title, subtitle, onClose, footer, children, wide = false }: DrawerProps) {
  return (
    <div className={open ? 'drawer is-open' : 'drawer'} aria-hidden={!open}>
      <div className="drawer__overlay" onClick={onClose} />
      <aside
        className={wide ? 'drawer__panel drawer__panel--wide' : 'drawer__panel'}
        role="dialog"
        aria-label={title}
      >
        <header className="drawer__header">
          <div>
            <h2 className="drawer__title">{title}</h2>
            {subtitle ? <p className="drawer__subtitle">{subtitle}</p> : null}
          </div>
          <button type="button" className="drawer__close" aria-label="关闭" onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="drawer__body">{children}</div>
        {footer ? <footer className="drawer__footer">{footer}</footer> : null}
      </aside>
    </div>
  );
}
