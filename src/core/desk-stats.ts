/**
 * 工作台四个关键数字的**口径真源**（纯 TS，不依赖 react / electron）。
 *
 * 这四个数（待回传 / 卡住 / 最久等待 / 挂起待确认）是产品的主界面入口，
 * 渲染进程要显示它们、托盘角标要用其中一个、主进程巡检后要把它们推给界面 ——
 * 三处消费同一份口径，所以口径只写在这里**一处**。
 *
 * 两处实现不许各写一遍：
 * - 渲染进程：`src/ui/specimen-list.ts` 的 `computeSpecimenStats`（按清单行算）；
 * - 主进程：本文件的 `computeDeskStats`（按运行记录算）。
 *
 * 两者必须逐字段相等 —— `tests/unit/desk-stats.test.ts` 里有一条对拍用例盯着这件事。
 */
import type { RunRecord, RunState, RunStep } from './types.ts';

/**
 * 在办状态：还没走完的标本。
 *
 * 「危急值已通知」不在其中：通知发出去之后这条标本仍要回传，
 * 它归到「结果已产出 / 回传中」那一档去算待回传。
 */
export const ACTIVE_STATES: readonly RunState[] = [
  '已登记',
  '已收样',
  '已上机',
  '结果已产出',
  '回传中',
  '待人工处理',
  '危急值待确认',
];

/** 了结状态：结果已经进 LIS（或这条标本不再需要回传） */
export const DONE_STATES: readonly RunState[] = ['已回传', '已归档', '危急值已通知'];

/** 是否在办（还没走完） */
export function isActiveState(state: RunState): boolean {
  return ACTIVE_STATES.includes(state);
}

/** 当前步骤：在跑或最后跑过的那一步 */
export function currentStepOf(run: RunRecord): RunStep | null {
  if (!run.steps || run.steps.length === 0) return null;
  return run.steps[run.steps.length - 1] ?? null;
}

/**
 * 这条标本已经等了多久（毫秒）。
 *
 * - **在办的标本**：从「当前这一步开始排队（或刚结束、还没轮到下一步）」算到此刻。
 *   结果已产出还没回传的那几分钟，就落在这里 —— 那是技术组长最想看见的一段；
 * - **了结的标本**：给整条流程的总耗时（归档事件的总时长优先，否则按首末步骤跨度算）；
 * - **时间戳缺失**：null（未知时长，不按 0 计）。
 */
export function waitingMsOf(run: RunRecord, nowMs: number): number | null {
  const step = currentStepOf(run);

  if (!isActiveState(run.state)) {
    if (typeof run.duration_ms === 'number' && run.duration_ms >= 0) return run.duration_ms;

    const first = run.steps[0]?.timestamps?.queued_at ?? null;
    const last = run.steps[run.steps.length - 1]?.timestamps?.ended_at ?? null;
    if (!first || !last) return null;
    const span = Date.parse(last) - Date.parse(first);
    return Number.isFinite(span) && span >= 0 ? span : null;
  }

  if (!step) return null;
  // 当前步还在跑 → 从排队算起；当前步已结束、下一步还没接上 → 从它结束时算起
  const waitSince = step.timestamps?.ended_at ?? step.timestamps?.queued_at ?? null;
  if (!waitSince) return null;

  const span = nowMs - Date.parse(waitSince);
  return Number.isFinite(span) && span >= 0 ? span : null;
}

/**
 * 工作台的四个关键数字。
 *
 * 口径与界面上的四张数字卡一一对应；
 * `stuck` 同时是**托盘角标的数字**（待人工处理条数）。
 */
export interface DeskStats {
  /** 待回传：结果已产出或正在回传、还没拿到 LIS 回执 */
  pending: number;
  /** 卡住：回传失败待人工处理（= 托盘角标数字） */
  stuck: number;
  /** 最久等待（毫秒）；无在办标本时为 null */
  longestWaitingMs: number | null;
  /** 挂起待确认：危急值等双人核对签字 */
  pendingConfirm: number;
}

/**
 * 按运行记录算这四个数字。
 *
 * 与界面那份算法**逐字段相等** —— 对拍用例在 `tests/unit/desk-stats.test.ts`。
 * 谁改了口径让两边对不上，那条用例会红。
 */
export function computeDeskStats(runs: RunRecord[], nowMs: number): DeskStats {
  let pending = 0;
  let stuck = 0;
  let pendingConfirm = 0;
  let longestMs: number | null = null;

  for (const run of runs) {
    if (run.state === '结果已产出' || run.state === '回传中') pending += 1;
    if (run.state === '待人工处理') stuck += 1;
    if (run.state === '危急值待确认') pendingConfirm += 1;

    if (isActiveState(run.state)) {
      const waiting = waitingMsOf(run, nowMs);
      if (waiting !== null && (longestMs === null || waiting > longestMs)) longestMs = waiting;
    }
  }

  return {
    pending,
    stuck,
    longestWaitingMs: longestMs,
    pendingConfirm,
  };
}
