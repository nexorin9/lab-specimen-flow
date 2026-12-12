/**
 * 详情面板外壳 —— 标本详情的**加载 / 空 / 错**三态落点。
 *
 * 主屏（清单表）与异常清单抽屉各自已有三态；详情面板原先只有「有数据」一种，
 * 数据没到或取不到时右边是一块空白 —— 组长分不清是「还没加载」还是「这条真没详情」。
 *
 * 这个组件只做分流，不解释口径：
 *
 *   - `loading` 骨架 + 进度提示（说清在等什么）；
 *   - `empty`   说明为什么空 + 下一步动作入口；
 *   - `error`   错误码 + 重试动作（码直接显示，便于照着码去问信息科）；
 *   - `ready`   交给 `SpecimenDetail` 渲染真实内容。
 *
 * 三态的外框与真实详情一致（都是 `.panel` 卡片），切换时版式不跳。
 */
import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button, EmptyState, ErrorState, LoadingState } from '../components/index.ts';
import { COPY } from '../copy.ts';
import { SpecimenDetail } from './SpecimenDetail.tsx';
import type { SpecimenDetailView } from '../types.ts';

/** 详情面板的数据状态（与清单表同一套） */
export type DetailPanelState = 'loading' | 'ready' | 'empty' | 'error';

export interface SpecimenDetailPanelProps {
  /** 数据状态 */
  state?: DetailPanelState;
  /** 详情视图模型（`ready` 时必须有） */
  detail?: SpecimenDetailView | null;
  /** 错态详情 */
  error?: { code?: string; title: string; description: string };
  /** 错态重试 */
  onRetry?: () => void;
  /** 空态的下一步动作（不传则用默认的「去看标本清单」） */
  emptyAction?: ReactNode;
  /** 复制回调（测试可注入） */
  onCopy?: (text: string) => void;
  /** 打开危急值确认抽屉 */
  onOpenCriticalConfirm?: () => void;
}

export function SpecimenDetailPanel({
  state = 'ready',
  detail = null,
  error,
  onRetry,
  emptyAction,
  onCopy,
  onOpenCriticalConfirm,
}: SpecimenDetailPanelProps) {
  if (state === 'loading') {
    return (
      <div className="panel" data-state="loading">
        <LoadingState rows={4} message={COPY.loading.detailMessage} />
      </div>
    );
  }

  if (state === 'error') {
    return (
      <div className="panel" data-state="error">
        <ErrorState
          code={error?.code}
          title={error?.title ?? COPY.error.detailTitle}
          description={error?.description ?? COPY.error.detailDescription}
          onRetry={onRetry}
        />
      </div>
    );
  }

  if (state === 'empty' || !detail) {
    return (
      <div className="panel" data-state="empty">
        <EmptyState
          title={COPY.empty.detailTitle}
          description={COPY.empty.detailDescription}
          action={
            emptyAction ?? (
              <Button
                variant="primary"
                size="sm"
                icon={<ArrowLeft size={14} aria-hidden="true" />}
              >
                {COPY.empty.detailAction}
              </Button>
            )
          }
        />
      </div>
    );
  }

  return (
    <SpecimenDetail
      detail={detail}
      onCopy={onCopy}
      onOpenCriticalConfirm={onOpenCriticalConfirm}
    />
  );
}

export default SpecimenDetailPanel;
