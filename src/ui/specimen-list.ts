/**
 * 标本清单的视图适配层（纯 TS，不依赖 react / electron）。
 *
 * 输入是运行引擎的索引投影（`RunRecord`），输出是界面直接可用的
 * **清单行** 与 **顶部四个关键数字**。
 *
 * 三条硬规矩：
 *
 * 1. **界面不碰患者标识**：`RunRecord` 里本来就没有 `patient_ref`
 *    （患者标识只存在于内存中的绑定结果），这一层也不去别处取它。
 * 2. **不知道就说不知道**：缺时间戳 → 时长为 `null`（显示「未知时长」），
 *    绝不按 0 计；模型不可达 → 失败类别写「未归因（模型不可达）」，
 *    绝不编一个类别。
 * 3. **口径写在函数名里**：待回传 / 卡住 / 挂起待确认各有一套明确的状态集合，
 *    不靠调用方猜。
 */
import { FAILURE_BUCKET_META } from '../core/codes.ts';
import { FAILURE_CATEGORY_META } from '../model/schema.ts';
import type { FailureCategory } from '../model/schema.ts';
import type { RunRecord } from '../core/types.ts';
import { ACTIVE_STATES, DONE_STATES, currentStepOf, isActiveState, waitingMsOf } from '../core/desk-stats.ts';
import { COPY, UNKNOWN_TEXT } from './copy.ts';
import { compactDuration } from './timeline-view.ts';
import type { SpecimenListRow, SpecimenStats } from './types.ts';

/**
 * 在办 / 了结状态集合与「是否在办」「等了多久」的判定**不在这里写** ——
 * 它们是主进程与渲染进程共用的口径，真源在 `src/core/desk-stats.ts`。
 * 这里再转出去是为了不改动既有 import 路径。
 */
export { ACTIVE_STATES, DONE_STATES, isActiveState, waitingMsOf };

/**
 * 时长文案：不足 1 小时用 mm:ss，超过 1 小时用 h:mm。
 *
 * 格式规则只有一处（`src/ui/timeline-view.ts` 的 `compactDuration`），
 * 清单列与时间轴用的是同一套 —— 两边各写一遍，迟早会对不上。
 *
 * 缺时长 → 「未知时长」，**不按 0 计**：
 * 「00:00」会被读成「瞬间完成」，那是假信息。
 */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '未知时长';
  return compactDuration(ms);
}

/** 清单里的等待时长文案：未知时长显示占位符「—」（列宽有限，不写「未知时长」） */
export function formatWaiting(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return UNKNOWN_TEXT;
  return formatDuration(ms);
}

/**
 * 当前步骤：在跑或最后跑过的那一步。
 *
 * 真源在 `src/core/desk-stats.ts`（主进程与渲染进程共用同一口径）。
 */
export { currentStepOf };

/**
 * 拒判错误码 → 清单「失败类别」列的中文类别。
 *
 * 按**码族**归类，不逐条枚举：清单这一列回答的是「这是哪一类问题」，
 * 具体错误码留给详情面板与异常清单（那里能点回原文）。
 */
const REJECT_CATEGORY_BY_PREFIX: ReadonlyArray<{ prefix: string; label: string }> = [
  { prefix: 'BIND_', label: '绑定不上' },
  { prefix: 'RESULT_', label: '结果不可回传' },
  { prefix: 'CRITICAL_', label: '危急值判不了' },
  { prefix: 'ATTRIBUTION_', label: '未归因' },
];

/**
 * 失败类别：清单「失败类别」列显示给技术组长看的中文名。
 *
 * 取值顺序：
 * 1. **写回失败待人工**（`pending_writeback`）→ 用分色中文名（配置错 / 服务异常 /
 *    网络错 / 待人工核对），这是他下一步要处理的那一类；
 * 2. **最后一次错误的归类**（`last_error.error_class`）→ 若是模型归因类别则用其中文名，
 *    若是出站分色则用分色中文名；
 * 3. **最后一次错误的错误码**（`last_error.error_code`）→ 按码族归类
 *    （绑定不上 / 结果不可回传 / 危急值判不了）；
 * 4. 都没有 → null（列里显示占位符）。
 *
 * 模型不可达时，`error_class` 记的是 `unknown`，
 * 这里显示「未归因（模型不可达）」——**不编一个类别**。
 */
export function failureCategoryOf(run: RunRecord): string | null {
  const pending = run.pending_writeback;
  if (pending) {
    const bucket = FAILURE_BUCKET_META[pending.error_bucket as keyof typeof FAILURE_BUCKET_META];
    if (bucket) return bucket.label;
    return pending.error_class ?? null;
  }

  const errorClass = run.last_error?.error_class ?? null;
  if (errorClass) {
    const category = FAILURE_CATEGORY_META[errorClass as FailureCategory];
    if (category) {
      return errorClass === 'unknown' ? '未归因（模型不可达）' : category.label;
    }

    const bucket = FAILURE_BUCKET_META[errorClass as keyof typeof FAILURE_BUCKET_META];
    if (bucket) return bucket.label;

    return errorClass;
  }

  const errorCode = run.last_error?.error_code ?? null;
  if (errorCode) {
    const family = REJECT_CATEGORY_BY_PREFIX.find((item) => errorCode.startsWith(item.prefix));
    if (family) return family.label;
    return errorCode;
  }

  return null;
}

/**
 * 运行记录 → 清单行。
 *
 * 行序：**在办的排在前面，已了结的沉到后面**，
 * 同一组内按等待时长从长到短 —— 技术组长先看卡得最久的那些。
 */
export function toSpecimenRows(runs: RunRecord[], now: string): SpecimenListRow[] {
  const nowMs = Date.parse(now);
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : 0;

  const rows = runs.map((run) => {
    const step = currentStepOf(run);
    const waitingMs = waitingMsOf(run, safeNowMs);
    return {
      key: run.run_id,
      specimen_no: run.specimen_no || UNKNOWN_TEXT,
      analyzer_id: run.analyzer_id || UNKNOWN_TEXT,
      test_name: run.test_name || run.test_code || UNKNOWN_TEXT,
      current_step: step?.name || UNKNOWN_TEXT,
      waiting_text: formatWaiting(waitingMs),
      waiting_ms: waitingMs,
      attempts: run.attempts ?? 0,
      failure_category: failureCategoryOf(run),
      state: run.state,
      in_progress: isActiveState(run.state),
      failed: run.state === '待人工处理' || Boolean(run.pending_writeback),
      source_ref: run.source?.source_ref ?? '',
      source_line_ref: run.source?.source_line_ref ?? 0,
    } satisfies SpecimenListRow;
  });

  return rows.sort((a, b) => {
    const activeDiff = Number(isActiveState(b.state)) - Number(isActiveState(a.state));
    if (activeDiff !== 0) return activeDiff;
    return (b.waiting_ms ?? -1) - (a.waiting_ms ?? -1);
  });
}

/**
 * 顶部四个关键数字。
 *
 * 口径（每一条都对应现场一个具体问题）：
 *
 * - **待回传**：结果已产出或正在回传、但还没拿到 LIS 回执的标本数；
 * - **卡住**：回传失败、已经转「待人工处理」等着组长处理的标本数；
 * - **最久等待**：在办标本里等得最久的那条的等待时长（mm:ss，超过 1 小时 h:mm）；
 * - **挂起待确认**：危急值报出前挂着、等双人核对签字的标本数。
 */
export function computeSpecimenStats(rows: SpecimenListRow[]): SpecimenStats {
  let pending = 0;
  let stuck = 0;
  let pendingConfirm = 0;
  let longestMs: number | null = null;

  for (const row of rows) {
    if (row.state === '结果已产出' || row.state === '回传中') pending += 1;
    if (row.state === '待人工处理') stuck += 1;
    if (row.state === '危急值待确认') pendingConfirm += 1;

    if (isActiveState(row.state) && row.waiting_ms !== null) {
      if (longestMs === null || row.waiting_ms > longestMs) longestMs = row.waiting_ms;
    }
  }

  return {
    pending,
    stuck,
    longestWaiting: longestMs === null ? UNKNOWN_TEXT : formatDuration(longestMs),
    longestWaitingMs: longestMs,
    pendingConfirm,
  };
}

/** 清单底部的条数文案：共 12 条 */
export function listCountText(total: number): string {
  return `${COPY.list.totalPrefix} ${total} ${COPY.list.countSuffix}`;
}
