/**
 * 人工处理队列的视图适配层。
 *
 * 业务层给的是「错误码 + 失败归类」，界面要的是「中文名 + 色值令牌 + 该找谁」。
 * 这层转换放在 UI 侧而不是业务侧：业务层不该管界面怎么上色，
 * 界面也不该自己去猜错误码的含义。
 *
 * 筛选是**纯函数** —— 不依赖 React 状态，好测、好复用：
 * 界面上的两个下拉（仪器 / 失败类别）与任务 40 的异常清单抽屉共用这一套口径。
 */
import type { ManualQueueItem } from '../outbound/replay.ts';
import type { FailureBucket, ManualQueueRow } from './types.ts';

/** 队列筛选条件 */
export interface ManualQueueViewFilter {
  /** 按仪器号筛 */
  analyzer_id?: string | null;
  /** 按失败错误码筛 */
  error_code?: string | null;
  /** 按分色筛 */
  failure_bucket?: string | null;
}

/** 业务条目 → 视图行 */
export function toManualQueueRows(items: ManualQueueItem[]): ManualQueueRow[] {
  return items.map((item) => ({
    key: item.idempotency_key || item.run_id,
    idempotency_key: item.idempotency_key,
    specimen_no: item.specimen_no,
    analyzer_id: item.analyzer_id,
    test_code: item.test_code,
    state: item.state,
    error_code: item.error_code,
    failure_bucket: item.error_bucket as FailureBucket,
    failure_label: item.error_bucket_label,
    failure_token: item.error_bucket_token,
    owner: item.owner,
    failure_hint: item.hint,
    retryable: item.retryable,
    attempts: item.attempts,
    failed_at: item.failed_at,
    evidence_span: item.evidence_span,
    raw_body: item.raw_body,
    replayable: item.replayable,
  }));
}

/** 按条件筛（空条件 = 不筛） */
export function filterManualQueueRows(
  rows: ManualQueueRow[],
  filter: ManualQueueViewFilter = {},
): ManualQueueRow[] {
  return rows.filter((row) => {
    if (filter.analyzer_id && row.analyzer_id !== filter.analyzer_id) return false;
    if (filter.error_code && row.error_code !== filter.error_code) return false;
    if (filter.failure_bucket && row.failure_bucket !== filter.failure_bucket) return false;
    return true;
  });
}

/** 下拉选项：可筛的仪器号与失败类别 */
export interface ManualQueueFacets {
  /** 出现过的仪器号（升序） */
  analyzers: string[];
  /** 出现过的失败类别（按出现次数从多到少） */
  buckets: Array<{ key: string; label: string; count: number }>;
  /** 出现过的错误码（按出现次数从多到少） */
  errorCodes: Array<{ code: string; label: string; count: number }>;
}

/** 统计可筛项，供界面渲染下拉 */
export function manualQueueFacets(rows: ManualQueueRow[]): ManualQueueFacets {
  const analyzers = [...new Set(rows.map((row) => row.analyzer_id).filter(Boolean))].sort();

  const bucketCount = new Map<string, { label: string; count: number }>();
  for (const row of rows) {
    const entry = bucketCount.get(row.failure_bucket) ?? { label: row.failure_label, count: 0 };
    entry.count += 1;
    bucketCount.set(row.failure_bucket, entry);
  }

  const codeCount = new Map<string, { label: string; count: number }>();
  for (const row of rows) {
    const entry = codeCount.get(row.error_code) ?? { label: row.error_code, count: 0 };
    entry.count += 1;
    codeCount.set(row.error_code, entry);
  }

  const byCount = (a: { count: number }, b: { count: number }): number => b.count - a.count;

  return {
    analyzers,
    buckets: [...bucketCount.entries()]
      .map(([key, value]) => ({ key, label: value.label, count: value.count }))
      .sort(byCount),
    errorCodes: [...codeCount.entries()]
      .map(([code, value]) => ({ code, label: value.label, count: value.count }))
      .sort(byCount),
  };
}
