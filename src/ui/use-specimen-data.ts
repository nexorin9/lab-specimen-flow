/**
 * 标本数据装载 —— 把数据源接成界面的四种状态。
 *
 * 界面只认这四种：**加载 / 满数据 / 空 / 错**。
 * 状态怎么来的（主进程推、快照文件、还是内存里的固定快照）界面不关心，
 * 那是数据源的事。
 *
 * 等待时长的「此刻」由 `now()` 注入：测试里固定时钟，
 * 界面上则每次重算都用真实当前时间。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RunRecord } from '../core/types.ts';
import type { SpecimenDataSource } from './data-source.ts';
import { COPY } from './copy.ts';
import { computeSpecimenStats, toSpecimenRows } from './specimen-list.ts';
import type { AnomalyAttribution, SpecimenListRow, SpecimenStats } from './types.ts';

/** 界面上的四种数据状态 */
export type SpecimenLoadState = 'loading' | 'ready' | 'empty' | 'error';

/** 错态要显示的东西 */
export interface SpecimenError {
  code?: string;
  title: string;
  description: string;
}

export interface SpecimenData {
  state: SpecimenLoadState;
  /** 清单行 */
  rows: SpecimenListRow[];
  /**
   * 运行记录本身（索引投影）。
   *
   * 清单行是「给表格看的」，详情面板要的是运行记录里的东西 ——
   * 分段时间轴、每步三态时刻、绑定结论、危急值分支 —— 那些不在清单行里。
   */
  runs: RunRecord[];
  /** 顶部四个关键数字 */
  stats: SpecimenStats;
  /**
   * 失败归因表（运行 ID → 归因结论）。
   *
   * 主进程跑过模型网关才有；没有时为空表，
   * 异常清单的「失败类别 / 置信度」两列就如实显示「未归因」与「—」。
   */
  attributions: Record<string, AnomalyAttribution>;
  /** 错态详情；非错态为 null */
  error: SpecimenError | null;
  /** 快照时刻；还没拿到为 null */
  loadedAt: string | null;
  /** 重新拉一次 */
  reload: () => void;
}

/** 默认时钟：真实当前时间 */
const defaultNow = (): string => new Date().toISOString();

export function useSpecimenData(
  source: SpecimenDataSource,
  now: () => string = defaultNow,
): SpecimenData {
  const initial = useMemo(() => {
    try {
      return source.initial();
    } catch {
      return null;
    }
    // 数据源身份不变时不重复取初值
  }, [source]);

  const [snapshot, setSnapshot] = useState(initial);
  const [loading, setLoading] = useState(initial === null);
  const [error, setError] = useState<SpecimenError | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    source
      .load()
      .then((next) => {
        if (cancelled) return;
        setSnapshot(next);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setError({
          code: reason instanceof Error ? reason.message : undefined,
          title: COPY.error.title,
          description: COPY.error.description,
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [source, reloadToken]);

  const reload = useCallback(() => setReloadToken((token) => token + 1), []);

  /**
   * 订阅主进程推送。
   *
   * 主进程每轮后台巡检后推一次快照 —— 收到就重新取数，
   * 顶部四个数字与清单随之刷新（「常驻」在界面上的样子：人不动它也在更新）。
   */
  useEffect(() => {
    if (!source.subscribe) return;
    return source.subscribe(() => setReloadToken((token) => token + 1));
  }, [source]);

  const runs = useMemo(() => snapshot?.runs ?? [], [snapshot]);

  const rows = useMemo(() => {
    if (runs.length === 0) return [];
    return toSpecimenRows(runs, now());
    // now 每秒都可能变，这里按快照时刻重算即可（重载时自然刷新）
  }, [runs, snapshot]);

  const stats = useMemo(() => computeSpecimenStats(rows), [rows]);

  const attributions = useMemo(() => snapshot?.attributions ?? {}, [snapshot]);

  const state: SpecimenLoadState = error
    ? 'error'
    : loading && rows.length === 0
      ? 'loading'
      : rows.length === 0
        ? 'empty'
        : 'ready';

  return {
    state,
    rows,
    runs,
    stats,
    attributions,
    error,
    loadedAt: snapshot?.at ?? null,
    reload,
  };
}
