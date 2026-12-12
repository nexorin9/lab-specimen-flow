/**
 * DataTable —— 标本清单表（主界面）。
 *
 * 核查类产品的主界面：粘性表头、行悬停、数值列右对齐 + 等宽数字、
 * 超长文本截断 + title 提示、行数超过阈值走分页。
 * 三态（加载 / 空 / 错）在这里分流，行内状态徽标复用 StatusBadge。
 */
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { SpecimenListRow } from '../types.ts';
import { COPY } from '../copy.ts';
import { StatusBadge } from './StatusBadge.tsx';
import { EmptyState } from './EmptyState.tsx';
import { ErrorState } from './ErrorState.tsx';
import { LoadingState } from './LoadingState.tsx';

/** 表格的数据状态 */
export type TableState = 'ready' | 'loading' | 'empty' | 'error';

/**
 * 列优先级：窄屏按优先级隐藏列，避免表格横向溢出。
 *
 * 类名 `col-keep` / `col-mid` / `col-low` 由 `src/ui/app.css` 的响应式小节消费
 * （≤768px 隐藏 mid 与 low）。优先级表在 `src/ui/copy.ts`，
 * 与表头一一对应 —— 这里只负责把类名挂到 `<th>` / `<td>` 上。
 */
export type ColumnPriority = 'keep' | 'mid' | 'low';

/**
 * 取某一列的优先级。
 *
 * 表头与优先级表长度不一致时**不猜**：多出来的列按 `keep` 处理（宁可多显示一列，
 * 也不能把标本号或状态藏掉），并在开发期留下告警。
 */
export function columnPriority(index: number): ColumnPriority {
  const priority = COPY.table.priority[index];
  if (priority) return priority;
  if (process.env.NODE_ENV !== 'production' && COPY.table.priority.length !== COPY.table.headers.length) {
    console.warn(
      `界面文案：表头 ${COPY.table.headers.length} 列与优先级 ${COPY.table.priority.length} 档对不上，第 ${index + 1} 列按 keep 处理`,
    );
  }
  return 'keep';
}

export interface DataTableProps {
  rows: SpecimenListRow[];
  /** 当前选中行 */
  selectedKey?: string | null;
  onSelect?: (row: SpecimenListRow) => void;
  state?: TableState;
  /** 错误态：错误码与说明 */
  error?: { code?: string; title: string; description: string };
  onRetry?: () => void;
  /** 空态的下一步动作 */
  emptyAction?: ReactNode;
  /** 每页行数；超过该行数即出现分页控件 */
  pageSize?: number;
}

/** 模型不可达时的诚实标注：与「模型给了但不确定」分开展示 */
export const UNATTRIBUTED = '未归因（模型不可达）';

/**
 * 超过这个行数就必须能翻页。
 *
 * 200 行以内一屏拉到底（内部滚动即可），
 * 超过 200 行才出现分页控件 —— 一上午几百份标本时，
 * 「翻页」比「滚到看不见底」更省事。
 */
export const PAGINATION_THRESHOLD = 200;

/** 每页行数 */
export const DEFAULT_PAGE_SIZE = 25;

export function DataTable({
  rows,
  selectedKey = null,
  onSelect,
  state = 'ready',
  error,
  onRetry,
  emptyAction,
  pageSize = DEFAULT_PAGE_SIZE,
}: DataTableProps) {
  const [page, setPage] = useState(0);

  /** 超过阈值才分页；没超就一屏拉到底 */
  const paged = rows.length > PAGINATION_THRESHOLD;
  const totalPages = paged ? Math.max(1, Math.ceil(rows.length / pageSize)) : 1;
  const safePage = Math.min(page, totalPages - 1);

  const pageRows = useMemo(
    () =>
      paged
        ? rows.slice(safePage * pageSize, safePage * pageSize + pageSize)
        : rows,
    [rows, safePage, pageSize, paged],
  );

  if (state === 'loading') {
    return (
      <div className="table-wrap">
        <LoadingState rows={8} />
      </div>
    );
  }

  if (state === 'error') {
    return (
      <div className="table-wrap">
        <ErrorState
          code={error?.code}
          title={error?.title ?? COPY.error.title}
          description={error?.description ?? COPY.error.description}
          onRetry={onRetry}
        />
      </div>
    );
  }

  if (state === 'empty' || rows.length === 0) {
    return (
      <div className="table-wrap">
        <EmptyState
          title={COPY.empty.title}
          description={COPY.empty.description}
          action={emptyAction}
        />
      </div>
    );
  }

  return (
    <div className="table-wrap">
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              {COPY.table.headers.map((header, index) => (
                <th
                  key={header}
                  scope="col"
                  className={[
                    index === 4 || index === 5 ? 'numeric' : '',
                    `col-${columnPriority(index)}`,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  {header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((row) => (
              <tr
                key={row.key}
                className={[
                  row.in_progress ? 'is-ongoing' : '',
                  row.failed ? 'is-failed' : '',
                  row.key === selectedKey ? 'is-selected' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                tabIndex={0}
                aria-selected={row.key === selectedKey}
                onClick={() => onSelect?.(row)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect?.(row);
                  }
                }}
              >
                <td className="table__mono col-keep">
                  <span className="table__truncate" title={row.specimen_no}>
                    {row.specimen_no}
                  </span>
                </td>
                <td className="col-mid">{row.analyzer_id}</td>
                <td className="col-mid">
                  <span className="table__truncate" title={row.test_name}>
                    {row.test_name}
                  </span>
                </td>
                <td className="col-low">{row.current_step}</td>
                <td className="numeric col-keep">{row.waiting_text}</td>
                <td className="numeric col-low">{row.attempts}</td>
                <td className="col-low">
                  {row.failure_category ? (
                    <span className="cell-failure" title={row.failure_category}>
                      {row.failure_category}
                    </span>
                  ) : (
                    <span className="cell-failure cell-failure--muted">—</span>
                  )}
                </td>
                <td className="col-keep">
                  <StatusBadge state={row.state} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {paged && totalPages > 1 ? (
        <div className="table-footer">
          <span className="tabular">
            {COPY.list.totalPrefix} {rows.length} {COPY.list.countSuffix} · 第 {safePage + 1} /{' '}
            {totalPages} {COPY.list.pageOf}
          </span>
          <div className="pager">
            <button
              type="button"
              className="pager__page"
              disabled={safePage === 0}
              aria-label={COPY.table.prevPage}
              onClick={() => setPage(safePage - 1)}
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </button>
            <span className="pager__page is-current">{safePage + 1}</span>
            <button
              type="button"
              className="pager__page"
              disabled={safePage >= totalPages - 1}
              aria-label={COPY.table.nextPage}
              onClick={() => setPage(safePage + 1)}
            >
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
