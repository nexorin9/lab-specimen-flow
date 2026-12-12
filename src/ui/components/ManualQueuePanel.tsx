/**
 * ManualQueuePanel —— 人工处理队列（写回失败、等着组长处理的那几条）。
 *
 * 组长在这个面板上做三件事：
 *   1. 按**仪器**或**失败类别**筛出要看的那几条；
 *   2. 看清每条**为什么卡住**（分色 + 处置建议 + 原始响应体在手里）；
 *   3. 对某一条点「重放」，**按当初失败的那一份请求原样重发**。
 *
 * 一屏一个主角：这张表就是主角，筛选器是配角。
 * 三态（加载 / 空 / 错）与七态（默认 / 悬停 / 按下 / 焦点可见 / 禁用 / 加载 / 空与错）
 * 都在；重放中的那一行按钮转 loading，其余行照常可点。
 */
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { RotateCcw } from 'lucide-react';
import type { ManualQueueRow } from '../types.ts';
import { filterManualQueueRows, manualQueueFacets } from '../manual-queue.ts';
import { Button } from './Button.tsx';
import { EmptyState } from './EmptyState.tsx';
import { ErrorState } from './ErrorState.tsx';
import { LoadingState } from './LoadingState.tsx';
import { StatusBadge } from './StatusBadge.tsx';

export interface ManualQueuePanelProps {
  /** 队列条目 */
  rows: ManualQueueRow[];
  /** 数据状态 */
  state?: 'ready' | 'loading' | 'empty' | 'error';
  /** 错误态说明 */
  error?: { code?: string; title: string; description: string };
  /** 点「重放」时回调（带上幂等键） */
  onReplay?: (row: ManualQueueRow) => void;
  /** 正在重放的幂等键：该行按钮转 loading 并禁用 */
  replayingKey?: string | null;
  /** 空态的下一步动作 */
  emptyAction?: ReactNode;
}

export function ManualQueuePanel({
  rows,
  state = 'ready',
  error,
  onReplay,
  replayingKey = null,
  emptyAction,
}: ManualQueuePanelProps) {
  const [analyzer, setAnalyzer] = useState('');
  const [bucket, setBucket] = useState('');

  const facets = useMemo(() => manualQueueFacets(rows), [rows]);
  const visible = useMemo(
    () =>
      filterManualQueueRows(rows, {
        analyzer_id: analyzer || null,
        failure_bucket: bucket || null,
      }),
    [rows, analyzer, bucket],
  );

  if (state === 'loading') {
    return (
      <div className="mq">
        <LoadingState rows={5} message="正在读事件流里的失败条目…" />
      </div>
    );
  }

  if (state === 'error') {
    return (
      <div className="mq">
        <ErrorState
          code={error?.code}
          title={error?.title ?? '待人工处理队列取不到'}
          description={
            error?.description ??
            '事件流读不出来，已保留上一次队列。请让信息科确认数据目录权限，或点重试重新读取。'
          }
        />
      </div>
    );
  }

  if (state === 'empty' || rows.length === 0) {
    return (
      <div className="mq">
        <EmptyState
          title="没有待人工处理的写回"
          description="上午的回传都写回成功并拿到回执号了。新的失败出现时，这里会按仪器与失败类别列出来。"
          action={emptyAction}
        />
      </div>
    );
  }

  return (
    <div className="mq">
      <div className="mq__filters">
        <div className="field">
          <label className="field__label" htmlFor="mq-analyzer">
            仪器
          </label>
          <div className="field__row">
            <select
              id="mq-analyzer"
              className="field__control"
              value={analyzer}
              onChange={(event) => setAnalyzer(event.target.value)}
            >
              <option value="">全部（{rows.length}）</option>
              {facets.analyzers.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="field">
          <label className="field__label" htmlFor="mq-bucket">
            失败类别
          </label>
          <div className="field__row">
            <select
              id="mq-bucket"
              className="field__control"
              value={bucket}
              onChange={(event) => setBucket(event.target.value)}
            >
              <option value="">全部（{rows.length}）</option>
              {facets.buckets.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.label}（{item.count}）
                </option>
              ))}
            </select>
          </div>
        </div>

        <span className="mq__count tabular">
          显示 {visible.length} / {rows.length} 条
        </span>
      </div>

      {visible.length === 0 ? (
        <EmptyState
          title="这个筛选下没有条目"
          description="换一个仪器或失败类别看看，或把筛选清空回到全部。"
        />
      ) : (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">标本号</th>
                <th scope="col">仪器</th>
                <th scope="col">失败类别</th>
                <th scope="col">该找谁</th>
                <th scope="col" className="numeric">
                  已试次数
                </th>
                <th scope="col">失败时刻</th>
                <th scope="col">状态</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => {
                const replaying = replayingKey === row.idempotency_key;
                return (
                  <tr key={row.key}>
                    <td className="table__mono">
                      <span className="table__truncate" title={row.specimen_no}>
                        {row.specimen_no}
                      </span>
                    </td>
                    <td>{row.analyzer_id}</td>
                    <td>
                      <span
                        className={`mq__bucket mq__bucket--${row.failure_bucket}`}
                        title={row.failure_hint}
                      >
                        {row.failure_label}
                      </span>
                    </td>
                    <td>{row.owner}</td>
                    <td className="numeric">{row.attempts}</td>
                    <td className="table__mono">{row.failed_at}</td>
                    <td>
                      <StatusBadge state={row.state} />
                    </td>
                    <td>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<RotateCcw size={14} aria-hidden="true" />}
                        disabled={!row.replayable || replayingKey !== null}
                        loading={replaying}
                        onClick={() => onReplay?.(row)}
                      >
                        重放
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
