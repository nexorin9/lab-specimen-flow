import type { RunState, SignoffOutcome, SignoffReceipt } from '../core/types.ts';
import { PauseError, resumeRun } from './pause.ts';
import { StateTransitionError } from './state-machine.ts';
import type { RunRepository } from './store.ts';

/**
 * 危急值双人核对签字的**写路径**（主进程侧）。
 *
 * 抽屉（渲染进程）只负责收集与呈现；真正动状态的是这里：
 *
 * ```
 * 签字回执 ──▶ resumeRun ──▶ 写确认记录 + 解除挂起 ──▶ 危急值已通知 ──▶ 才进回传队列
 * ```
 *
 * 三条纪律：
 *
 * 1. **失败不推进状态** —— 校验不过就抛错，状态**保持**「危急值待确认」，
 *    界面拿到的 `state` 是提交前的状态，绝不谎报成功。
 * 2. **失败带错误码** —— 等待键对不上 / 确认人不足 / 缺清单版本行，
 *    各自一个码，界面按码给不同的提示。
 * 3. **程序不推进业务结论态** —— 「危急值待确认 → 危急值已通知」这条迁移
 *    只认人工签字（`actor = human`），引擎层再严一道。
 */
import { PAUSE_ERROR_CODES } from './pause.ts';

/** 提交层的错误码（引擎层错误码之外的补充） */
export const SIGNOFF_ERROR_CODES = {
  /** 运行不存在 */
  RUN_NOT_FOUND: 'SIGNOFF_RUN_NOT_FOUND',
  /** 提交过程中出了别的问题（引擎层错误码之外的兜底） */
  SUBMIT_FAILED: 'SIGNOFF_SUBMIT_FAILED',
} as const;

/** 失败时的兜底结果 */
function failure(
  error_code: string,
  message: string,
  state: RunState | null,
): SignoffOutcome {
  return {
    ok: false,
    error_code,
    message,
    state,
    confirmed_by: [],
    signed_at: null,
    threshold_source: null,
  };
}

/**
 * 提交一次双人核对签字。
 *
 * 成功 → 确认记录已写入事件流、挂起已解除、状态推进到「危急值已通知」；
 * 失败 → 状态不变、事件流不写确认记录，返回带错误码的结果。
 */
export function submitSignoff(
  store: RunRepository,
  runId: string,
  receipt: SignoffReceipt,
): SignoffOutcome {
  const before = store.get(runId);
  if (!before) {
    return failure(
      SIGNOFF_ERROR_CODES.RUN_NOT_FOUND,
      `运行不存在：${runId}`,
      null,
    );
  }
  const stateBefore = before.state;

  try {
    const pause = resumeRun(store, runId, receipt);
    const after = store.get(runId);
    const confirmers = pause.confirmed_by;
    return {
      ok: true,
      error_code: null,
      message: `双人核对签字完成（确认人 ${confirmers.length} 人，签字时刻 ${pause.signed_at ?? '—'}，清单 ${pause.threshold_source}），已解除挂起`,
      state: after?.state ?? '危急值已通知',
      confirmed_by: [...confirmers],
      signed_at: pause.signed_at,
      threshold_source: pause.threshold_source,
    };
  } catch (error) {
    if (error instanceof PauseError) {
      return failure(error.error_code, error.message, stateBefore);
    }
    if (error instanceof StateTransitionError) {
      return failure(error.error_code, error.message, stateBefore);
    }
    const reason = error instanceof Error ? error.message : String(error);
    return failure(
      SIGNOFF_ERROR_CODES.SUBMIT_FAILED,
      `签字提交失败：${reason}`,
      stateBefore,
    );
  }
}

/** 挂起层错误码的中文说明（界面按码给提示，不自己猜） */
export const SIGNOFF_ERROR_LABELS: Record<string, string> = {
  [PAUSE_ERROR_CODES.RUN_NOT_FOUND]: '这条标本已经不在了',
  [PAUSE_ERROR_CODES.PAUSE_NOT_FOUND]: '这条标本没有挂着等人签字',
  [PAUSE_ERROR_CODES.PAUSE_NOT_WAITING]: '这条标本已经不处于等待签字状态',
  [PAUSE_ERROR_CODES.PAUSE_ALREADY_RESUMED]: '这条标本已经签过字了，不重复签',
  [PAUSE_ERROR_CODES.PAUSE_EXPIRED]: '挂起已超时，须人工重新处理后再签字',
  [PAUSE_ERROR_CODES.WAIT_KEY_MISMATCH]: '签字回执与这条标本对不上',
  [PAUSE_ERROR_CODES.SIGNATURE_INVALID]: '确认人不足 2 人或缺签字时刻',
  [PAUSE_ERROR_CODES.THRESHOLD_SOURCE_MISSING]: '缺院内危急值清单版本行',
  [PAUSE_ERROR_CODES.ILLEGAL_STATE]: '当前状态不允许签字放行',
  [SIGNOFF_ERROR_CODES.RUN_NOT_FOUND]: '这条标本已经不在了',
  [SIGNOFF_ERROR_CODES.SUBMIT_FAILED]: '签字提交失败',
};
