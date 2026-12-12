/**
 * 主屏 —— 顶部四个关键数字 + 标本清单表。
 *
 * 一屏一个主角：**清单表是主角，四个数字是它的入口**。
 * 数字只占一行的高度，不能抢走表格的注意力；
 * 其中只有「待回传」用主色加粗 —— 那是技术组长最关心的一格。
 *
 * 数据从外面进来（`rows` / `stats` 由 `src/ui/specimen-list.ts` 从真实运行记录算出），
 * 这个组件不自己造数据、不自己解释口径。
 */
import type { ReactNode } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { Button, DataTable } from '../components/index.ts';
import type { TableState } from '../components/index.ts';
import { COPY } from '../copy.ts';
import { listCountText } from '../specimen-list.ts';
import type { SpecimenListRow, SpecimenStats } from '../types.ts';

/** 一个关键数字卡片 */
interface StatCardProps {
  label: string;
  value: string | number;
  meta: string;
  /** 主角数字：主色 + 加粗 + 左侧色条 */
  primary?: boolean;
}

function StatCard({ label, value, meta, primary = false }: StatCardProps) {
  return (
    <div className={primary ? 'stat stat--primary' : 'stat'}>
      <span className="stat__label">{label}</span>
      <span className="stat__value">{value}</span>
      <span className="stat__meta">{meta}</span>
    </div>
  );
}

export interface MainViewProps {
  /** 顶部四个关键数字 */
  stats: SpecimenStats;
  /** 标本清单行 */
  rows: SpecimenListRow[];
  /** 表格状态：加载 / 满数据 / 空 / 错 */
  state?: TableState;
  /** 错态详情 */
  error?: { code?: string; title: string; description: string };
  /** 错态重试 */
  onRetry?: () => void;
  /** 当前选中行 */
  selectedKey?: string | null;
  /** 选中行回调 */
  onSelect?: (row: SpecimenListRow) => void;
  /** 空态的下一步动作 */
  emptyAction?: ReactNode;
  /** 右侧详情面板槽位（详情装配任务接入） */
  detail?: ReactNode;
  /** 清单表头部的附加操作 */
  tableActions?: ReactNode;
}

export function MainView({
  stats,
  rows,
  state = 'ready',
  error,
  onRetry,
  selectedKey = null,
  onSelect,
  emptyAction,
  detail,
  tableActions,
}: MainViewProps) {
  return (
    <>
      <section className="app__stats" aria-label="关键数字">
        <StatCard
          label={COPY.stats.pending.label}
          value={stats.pending}
          meta={COPY.stats.pending.meta}
          primary
        />
        <StatCard label={COPY.stats.stuck.label} value={stats.stuck} meta={COPY.stats.stuck.meta} />
        <StatCard
          label={COPY.stats.longestWaiting.label}
          value={stats.longestWaiting}
          meta={COPY.stats.longestWaiting.meta}
        />
        <StatCard
          label={COPY.stats.pendingConfirm.label}
          value={stats.pendingConfirm}
          meta={COPY.stats.pendingConfirm.meta}
        />
      </section>

      <main className={detail ? 'app__main' : 'app__main app__main--solo'}>
        <section className="app__list">
          <div className="panel-head">
            <div className="panel-head__title">
              <h2>{COPY.list.title}</h2>
              <span className="panel-head__count">{listCountText(rows.length)}</span>
            </div>
            {tableActions ?? (
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw size={14} aria-hidden="true" />}
                onClick={onRetry}
              >
                刷新清单
              </Button>
            )}
          </div>

          <DataTable
            rows={rows}
            state={state}
            selectedKey={selectedKey}
            onSelect={onSelect}
            error={error}
            onRetry={onRetry}
            emptyAction={
              emptyAction ?? (
                <Button variant="primary" size="sm" icon={<Download size={14} aria-hidden="true" />}>
                  选择投递目录
                </Button>
              )
            }
          />
        </section>

        {detail ? <aside className="app__detail">{detail}</aside> : null}
      </main>
    </>
  );
}

export default MainView;
