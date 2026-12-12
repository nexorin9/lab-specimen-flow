/**
 * 异常清单抽屉 —— 质控岗周会看的「哪台机器、哪种错」就在这一屏。
 *
 * 抽屉里有三块，从上到下：
 *
 * 1. **两维聚合矩阵**（仪器 × 失败类别）：每格给出条数与占比。
 *    点格子就筛到那一格 —— 会上被问到「AU6800-02 那几台是不是通信老断」，
 *    点一下就有答案，不必翻明细；
 * 2. **按失败类别的分布**：条数与占比（分母是全部异常条数）；
 * 3. **明细表**：每条带标本号、失败类别、置信度、证据句、重试次数、
 *    等待时长与来源行号，点来源行号可回到原始材料那一行。
 *
 * 三条纪律：
 *
 * 1. **不编类别**：模型不可达写「未归因（模型不可达）」，
 *    与「未归因（模型不确定）」分开展示 —— 两者混成一类，周会上的话就不作数；
 * 2. **占比的分母写清楚**：矩阵格子里是「这台机器里的占比」，
 *    类别分布里是「占全部异常的占比」，两处不混；
 * 3. **导出的就是屏幕上筛出来的那些**：导出按钮导的是**当前筛选结果**，
 *    导完在页脚写明导了几条、筛的什么条件。
 */
import { useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { ClipboardList, Download, RefreshCw, TriangleAlert } from 'lucide-react';
import { Button, Drawer, EmptyState, ErrorState, LoadingState } from '../components/index.ts';
import { COPY } from '../copy.ts';
import { sourcePasteText, sourcePointerText } from '../../core/source-text.ts';
import {
  aggregateAnomaly,
  anomalyFacets,
  filterAnomalyRows,
  filterTextOf,
  toAnomalyCsv,
  type AnomalyExportPayload,
} from '../anomaly-list.ts';
import { copyText } from '../clipboard.ts';
import type { AnomalyRow } from '../types.ts';

export interface AnomalyDrawerProps {
  /** 抽屉是否打开 */
  open: boolean;
  /** 异常条目（视图行） */
  rows: AnomalyRow[];
  /** 数据状态：加载 / 满数据 / 空 / 错 */
  state?: 'ready' | 'loading' | 'empty' | 'error';
  /** 错态详情 */
  error?: { code?: string; title: string; description: string };
  /** 错态重试 / 空态重新读取 */
  onRetry?: () => void;
  /**
   * 导出回调。
   *
   * 给了就走它（任务 44 的导出模块落在这里，主进程负责落盘 CSV / XLSX）；
   * 没给就走浏览器下载兜底，导出的仍是**当前筛选结果**。
   */
  onExport?: (payload: AnomalyExportPayload) => void;
  /** 点来源行号时回调（主进程据此把原始材料那一行摆出来） */
  onOpenSource?: (row: AnomalyRow) => void;
  /** 关闭抽屉 */
  onClose: () => void;
}

/** 导出文件名：按生成时刻命名，落在 out/ 下（不含患者标识） */
function exportFileName(now: string): string {
  const stamp = now.replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  return `标本流转异常清单-${stamp}.csv`;
}

/** 浏览器下载兜底（Electron 下主进程接管后走 onExport） */
function downloadCsv(fileName: string, csv: string): boolean {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  try {
    const blob = new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
    return true;
  } catch {
    return false;
  }
}

export function AnomalyDrawer({
  open,
  rows,
  state = 'ready',
  error,
  onRetry,
  onExport,
  onOpenSource,
  onClose,
}: AnomalyDrawerProps) {
  const [analyzer, setAnalyzer] = useState('');
  const [category, setCategory] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const facets = useMemo(() => anomalyFacets(rows), [rows]);
  const aggregation = useMemo(() => aggregateAnomaly(rows), [rows]);
  const visible = useMemo(
    () =>
      filterAnomalyRows(rows, {
        analyzer_id: analyzer || null,
        category_key: category || null,
      }),
    [rows, analyzer, category],
  );

  /** 筛选条件的人话描述（导出元信息与页脚提示共用一句） */
  const filterText = useMemo(
    () =>
      filterTextOf(
        { analyzer_id: analyzer || null, category_key: category || null },
        rows,
      ),
    [analyzer, category, rows],
  );

  const selectAnalyzer = (value: string): void => {
    setAnalyzer((current) => (current === value ? '' : value));
  };

  const selectCategory = (value: string): void => {
    setCategory((current) => (current === value ? '' : value));
  };

  /** 点格子：同时筛机器与类别；再点一次取消 */
  const selectCell = (analyzerId: string, categoryKey: string): void => {
    const same = analyzer === analyzerId && category === categoryKey;
    setAnalyzer(same ? '' : analyzerId);
    setCategory(same ? '' : categoryKey);
  };

  /**
   * 导出当前筛选结果。
   *
   * 导出的是**屏幕上筛出来的那些**，不是全量 —— 会上说「把 AU6800-02 那 12 条导给我」，
   * 导出的就该是那 12 条。
   */
  const handleExport = (): void => {
    const meta = {
      generated_at: new Date().toISOString(),
      filter_text: filterText,
    };
    const payload: AnomalyExportPayload = {
      rows: visible,
      meta,
      csv: toAnomalyCsv(visible, meta),
    };

    if (onExport) {
      onExport(payload);
      setNotice(`已导出当前筛选结果 ${visible.length} 条（${filterText}）`);
      return;
    }

    const ok = downloadCsv(exportFileName(meta.generated_at), payload.csv);
    setNotice(
      ok
        ? `已导出当前筛选结果 ${visible.length} 条（${filterText}）`
        : '导出未成功：请让信息科在主进程侧导出，或手动复制清单内容',
    );
  };

  /**
   * 点来源定位：回到原始材料那一行。
   *
   * 主进程接得上就直接让它把那一行摆出来；接不上就**复制来源位置**
   * （不静默失败 —— 复制不了就明说）。
   *
   * 复制的是一段能直接粘给厂商工程师的话：来源位置 + 原文那一行。
   * 点不回去时复制的是「来源 + 为什么点不回去」——
   * 只发一句「来源不可回溯」，对方会以为程序坏了。
   */
  const handleOpenSource = async (row: AnomalyRow): Promise<void> => {
    if (onOpenSource) {
      onOpenSource(row);
      return;
    }
    const location = row.source_location ?? sourcePointerText(row.source_ref, row.source_line_ref);
    const text = sourcePasteText({
      location_text: location,
      line_text: row.source_line_text ?? null,
      reason: row.source_trace_reason ?? null,
      specimen_no: row.specimen_no,
      analyzer_id: row.analyzer_id,
      category_label: row.category_label,
    });
    const ok = await copyText(text);
    setNotice(
      ok
        ? `已复制来源位置：${location}`
        : `复制失败，请手动记录来源位置：${location}`,
    );
  };

  const renderBody = (): ReactElement => {
    if (state === 'loading') {
      return <LoadingState rows={5} message={COPY.loading.anomalyMessage} />;
    }

    if (state === 'error') {
      return (
        <ErrorState
          code={error?.code}
          title={error?.title ?? COPY.error.anomalyTitle}
          description={error?.description ?? COPY.error.anomalyDescription}
          onRetry={onRetry}
        />
      );
    }

    if (state === 'empty' || rows.length === 0) {
      return (
        <EmptyState
          title={COPY.empty.anomalyTitle}
          description={COPY.empty.anomalyDescription}
          action={
            <Button variant="secondary" size="sm" icon={<RefreshCw size={14} aria-hidden="true" />} onClick={onRetry}>
              重新读取
            </Button>
          }
        />
      );
    }

    return (
      <>
        <section className="anomaly__block">
          <div className="anomaly__block-head">
            <h3 className="anomaly__block-title">按仪器与失败类别</h3>
            <span className="anomaly__hint">
              共 {aggregation.total} 条异常 · 点格子筛到那一格
            </span>
          </div>

          <div className="table-scroll">
            <table className="table anomaly__matrix">
              <thead>
                <tr>
                  <th scope="col">仪器</th>
                  {aggregation.categories.map((item) => (
                    <th key={item.key} scope="col" className="numeric">
                      <button
                        type="button"
                        className={
                          category === item.key ? 'anomaly__head is-active' : 'anomaly__head'
                        }
                        onClick={() => selectCategory(item.key)}
                        aria-label={`按失败类别 ${item.label} 筛选`}
                      >
                        {item.label}
                        <span className="anomaly__head-meta tabular">
                          {item.count} 条 · {item.ratio_text}
                        </span>
                      </button>
                    </th>
                  ))}
                  <th scope="col" className="numeric">
                    合计
                  </th>
                </tr>
              </thead>
              <tbody>
                {aggregation.analyzers.map((analyzerStat) => (
                  <tr key={analyzerStat.analyzer_id}>
                    <th scope="row">
                      <button
                        type="button"
                        className={
                          analyzer === analyzerStat.analyzer_id
                            ? 'anomaly__head is-active'
                            : 'anomaly__head'
                        }
                        onClick={() => selectAnalyzer(analyzerStat.analyzer_id)}
                        aria-label={`按仪器 ${analyzerStat.analyzer_id} 筛选`}
                      >
                        {analyzerStat.analyzer_id}
                        <span className="anomaly__head-meta tabular">
                          占全部 {analyzerStat.ratio_text}
                        </span>
                      </button>
                    </th>
                    {aggregation.categories.map((categoryStat) => {
                      const cell = analyzerStat.categories.find(
                        (item) => item.key === categoryStat.key,
                      );
                      const count = cell?.count ?? 0;
                      const active =
                        analyzer === analyzerStat.analyzer_id && category === categoryStat.key;

                      return (
                        <td key={categoryStat.key} className="numeric">
                          {count === 0 ? (
                            <span className="anomaly__cell-zero">—</span>
                          ) : (
                            <button
                              type="button"
                              className={active ? 'anomaly__cell is-active' : 'anomaly__cell'}
                              onClick={() => selectCell(analyzerStat.analyzer_id, categoryStat.key)}
                              aria-label={`${analyzerStat.analyzer_id} ${categoryStat.label} ${count} 条，占该机器 ${cell?.ratio_text ?? ''}`}
                            >
                              <span className="anomaly__cell-count tabular">{count}</span>
                              <span className="anomaly__cell-ratio tabular">
                                {cell?.ratio_text ?? ''}
                              </span>
                            </button>
                          )}
                        </td>
                      );
                    })}
                    <td className="numeric tabular">{analyzerStat.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <p className="anomaly__note">
            格子里的占比是「这台机器自己的」条数当分母；表头里的占比是「占全部异常」的条数当分母。
          </p>
        </section>

        <section className="anomaly__block">
          <div className="anomaly__block-head">
            <h3 className="anomaly__block-title">明细</h3>
            <span className="anomaly__hint tabular">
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
                    <th scope="col">失败类别</th>
                    <th scope="col" className="numeric">
                      置信度
                    </th>
                    <th scope="col">失败证据句</th>
                    <th scope="col" className="numeric">
                      重试次数
                    </th>
                    <th scope="col">等待时长</th>
                    <th scope="col">来源定位</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((row) => (
                    <tr key={row.key}>
                      <td className="table__mono">
                        <span className="table__truncate" title={row.specimen_no}>
                          {row.specimen_no}
                        </span>
                      </td>
                      <td>
                        <span className="anomaly__category">{row.category_label}</span>
                      </td>
                      <td className="numeric tabular">
                        {row.confidence === null ? '—' : row.confidence.toFixed(2)}
                      </td>
                      <td>
                        <span className="anomaly__evidence" title={row.evidence_span ?? ''}>
                          {row.evidence_span ?? '—'}
                        </span>
                      </td>
                      <td className="numeric tabular">{row.attempts}</td>
                      <td className="table__mono tabular">{row.waiting_text}</td>
                      <td>
                        <button
                          type="button"
                          className="anomaly__source"
                          onClick={() => {
                            void handleOpenSource(row);
                          }}
                          title={row.source_trace_reason ?? '点一下复制来源定位，可直接粘给厂商工程师'}
                          aria-label={`回到 ${row.source_location ?? row.source_ref}`}
                        >
                          <ClipboardList size={12} aria-hidden="true" />
                          {row.source_location ?? sourcePointerText(row.source_ref, row.source_line_ref)}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </>
    );
  };

  return (
    <Drawer
      open={open}
      wide
      title="标本流转异常清单"
      subtitle={
        rows.length > 0 ? `共 ${rows.length} 条 · 当前筛选 ${filterText}` : '按仪器与失败类别两维聚合'
      }
      onClose={onClose}
      footer={
        <div className="anomaly__footer">
          <span className="anomaly__footer-note">
            {notice ??
              (rows.length > 0
                ? `导出的是当前筛选结果（${visible.length} 条 · ${filterText}）`
                : '没有可导出的条目')}
          </span>
          <div className="anomaly__footer-actions">
            {notice ? (
              <Button variant="ghost" size="sm" onClick={() => setNotice(null)}>
                知道了
              </Button>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              icon={<Download size={14} aria-hidden="true" />}
              disabled={visible.length === 0}
              onClick={handleExport}
            >
              导出当前筛选结果
            </Button>
          </div>
        </div>
      }
    >
      {rows.length > 0 && state === 'ready' ? (
        <div className="anomaly__filters">
          <div className="field">
            <label className="field__label" htmlFor="anomaly-analyzer">
              仪器
            </label>
            <div className="field__row">
              <select
                id="anomaly-analyzer"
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
            <label className="field__label" htmlFor="anomaly-category">
              失败类别
            </label>
            <div className="field__row">
              <select
                id="anomaly-category"
                className="field__control"
                value={category}
                onChange={(event) => setCategory(event.target.value)}
              >
                <option value="">全部（{rows.length}）</option>
                {facets.categories.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.label}（{item.count}）
                  </option>
                ))}
              </select>
            </div>
          </div>

          {analyzer || category ? (
            <Button
              variant="ghost"
              size="sm"
              icon={<TriangleAlert size={14} aria-hidden="true" />}
              onClick={() => {
                setAnalyzer('');
                setCategory('');
              }}
            >
              清空筛选
            </Button>
          ) : null}
        </div>
      ) : null}

      {renderBody()}
    </Drawer>
  );
}

export default AnomalyDrawer;
