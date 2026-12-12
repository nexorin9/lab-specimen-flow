import type { PauseKind, PauseRecord, PauseStatus, RunState, SignoffReceipt } from '../core/types.ts';
import { PAUSE_KIND_CRITICAL_SIGNOFF } from '../core/types.ts';
import {
  checkTransition,
  stateChangePayload,
  StateTransitionError,
  type AdvanceContext,
  type StateTransition,
} from './state-machine.ts';
import type { RunRecord, RunRepository } from './store.ts';

/**
 * 挂起等待人工回执。
 *
 * 院内场景：**危急值报出之前挂起**，等两位检验人员核对完结果并签字，
 * 拿到那张签字回执才继续往下走（通知临床 + 回传 LIS）。
 *
 * 这条纪律是硬的：
 *
 * 1. **没有签字回执就不发** —— 出站 `/critical-values` 的调用闸门在这里
 *    （`canNotifyCritical`），没有回执就一次都不会被调用，不是「调用了被拒」。
 * 2. **程序不推进结论态** —— 「危急值待确认 → 危急值已通知」只由人工签字推进，
 *    迁移表里 `actor = human`，程序推进会被状态机拒（`ACTOR_NOT_ALLOWED`）。
 * 3. **挂起超时只是标记，不自动升级** —— 超时标「待确认超时」，
 *    **不自动发送、不自动升级为危急值已通知、不推进到回传队列**；
 *    怎么办由人决定（转「待人工处理」是另一条人工迁移）。
 *
 * 挂起记录落进 append-only 事件流（`run.paused` / `run.resumed` / `run.pause_expired`），
 * 所以进程崩溃重启后，「这条标本还挂着等人签字」这件事不会丢 ——
 * 源产品侧的对应能力是「运行挂起，匹配事件到达才恢复」
 * （源 `pkg/execution/pauses/` + `StepTypeWaitForEvent` + `pkg/execution/execution.go:95` `Resume`），
 * 医院侧把它落成「危急值报出前挂起，等双人核对签字回执到达才继续」。
 */

/** 挂起层错误码 */
export const PAUSE_ERROR_CODES = {
  /** 运行不存在 */
  RUN_NOT_FOUND: 'RUN_NOT_FOUND',
  /** 该运行没有挂起记录 */
  PAUSE_NOT_FOUND: 'PAUSE_NOT_FOUND',
  /** 挂起已不在等待中（已恢复或已超时） */
  PAUSE_NOT_WAITING: 'PAUSE_NOT_WAITING',
  /** 挂起已恢复过，不重复恢复 */
  PAUSE_ALREADY_RESUMED: 'PAUSE_ALREADY_RESUMED',
  /** 挂起已超时，须人工重新处理 */
  PAUSE_EXPIRED: 'PAUSE_EXPIRED',
  /** 签字回执与挂起对不上（等待键不一致） */
  WAIT_KEY_MISMATCH: 'WAIT_KEY_MISMATCH',
  /** 签字回执本身不成立（确认人不足 2 人 / 无签字时刻） */
  SIGNATURE_INVALID: 'SIGNATURE_INVALID',
  /** 缺院内危急值清单版本行 */
  THRESHOLD_SOURCE_MISSING: 'THRESHOLD_SOURCE_MISSING',
  /** 当前状态不允许挂起 */
  ILLEGAL_STATE: 'ILLEGAL_STATE',
} as const;

export type PauseErrorCode = (typeof PAUSE_ERROR_CODES)[keyof typeof PAUSE_ERROR_CODES];

/** 挂起层异常：带错误码，清单按码聚合 */
export class PauseError extends Error {
  readonly error_code: PauseErrorCode;

  constructor(error_code: PauseErrorCode, message: string) {
    super(message);
    this.name = 'PauseError';
    this.error_code = error_code;
  }
}

/** 挂起状态的院内说法（界面「挂起」列直接取这张表） */
export const PAUSE_STATUS_LABEL: Record<PauseStatus, string> = {
  waiting: '等待双人核对签字',
  resumed: '已双人核对签字',
  timed_out: '待确认超时',
};

/** 危急值通知步骤名 —— 等待人工回执的那一步（源产品侧的 `step.waitForEvent`） */
export const CRITICAL_NOTIFY_STEP = '危急值通知';

/** 挂起请求 */
export interface PauseRequest {
  /** 等待键：签字回执按它与挂起配对 */
  wait_key: string;
  /** 挂起类型（当前只有危急值签字回执） */
  kind?: PauseKind;
  /** 依据的院内危急值清单版本行（缺它不出危急值判定） */
  threshold_source: string;
  /** 挂起时限（ISO 时刻） */
  deadline_at?: string;
  /** 挂起时限（毫秒）；与 deadline_at 二选一 */
  timeout_ms?: number;
  /** 挂起时刻；不传取当前时刻 */
  paused_at?: string;
  /** 挂起原因，进事件流 */
  reason?: string;
}

/** 出站闸门的判定结果 */
export interface SignoffGate {
  ok: boolean;
  error_code: string | null;
  message: string;
}

/** 挂起在内存里的实时态（读索引用，不落盘） */
export interface PauseView {
  run_id: string;
  status: PauseStatus;
  label: string;
  wait_key: string;
  threshold_source: string;
  paused_at: string;
  deadline_at: string;
  confirmed_by: string[];
  signed_at: string | null;
  /** 已等待时长（毫秒）；缺时刻为 null（未知，不按 0 计） */
  waited_ms: number | null;
  /** 是否已过挂起时限 */
  overdue: boolean;
}

function requireRun(store: RunRepository, runId: string): RunRecord {
  const record = store.get(runId);
  if (!record) {
    throw new PauseError(PAUSE_ERROR_CODES.RUN_NOT_FOUND, `运行不存在：${runId}`);
  }
  return record;
}

/**
 * 状态推进的唯一入口。
 *
 * 走状态机的迁移表：不在表里的迁移被拒并带错误码，门禁凭据缺失时状态**不变**。
 * 推进成功后把 `run.state_changed` 落进事件流，事后可逐条回放。
 */
function applyTransition(
  store: RunRepository,
  runId: string,
  to: RunState,
  ctx: AdvanceContext,
): StateTransition {
  const record = requireRun(store, runId);
  const from = record.state;
  const check = checkTransition(from, to, ctx);
  if (!check.ok) {
    throw new StateTransitionError({
      error_code: check.error_code,
      message: check.message,
      from,
      to,
      actor: ctx.actor,
    });
  }
  store.append({
    run_id: runId,
    type: 'run.state_changed',
    payload: stateChangePayload(from, to, ctx),
  });
  return check.transition;
}

/**
 * 挂起一条运行（危急值报出前）。
 *
 * 顺序：**先过状态机**（迁移不成立就不留挂起记录），再落 `run.paused` 事件，
 * 最后补一条 `step.waitForEvent` 步骤 —— 时间轴上这一段就是「等签字段」。
 */
export function pauseRun(store: RunRepository, runId: string, request: PauseRequest): PauseRecord {
  const record = requireRun(store, runId);
  if (record.pause && record.pause.status === 'waiting') {
    throw new PauseError(
      PAUSE_ERROR_CODES.PAUSE_NOT_WAITING,
      `该标本已在挂起中（等待键 ${record.pause.wait_key}），不重复挂起`,
    );
  }
  const thresholdSource = request.threshold_source?.trim() ?? '';
  if (!thresholdSource) {
    throw new PauseError(
      PAUSE_ERROR_CODES.THRESHOLD_SOURCE_MISSING,
      '阈值来源缺失：院内危急值清单版本行不能为空',
    );
  }

  const kind = request.kind ?? PAUSE_KIND_CRITICAL_SIGNOFF;
  const pausedAt = request.paused_at ?? new Date().toISOString();
  const deadlineAt =
    request.deadline_at ??
    (request.timeout_ms !== undefined ? addMs(pausedAt, request.timeout_ms) : '');

  applyTransition(store, runId, '危急值待确认', {
    actor: 'program',
    threshold_source: thresholdSource,
    reason: request.reason ?? '命中院内危急值清单，挂起等双人核对签字',
  });

  store.append({
    run_id: runId,
    type: 'run.paused',
    payload: {
      wait_key: request.wait_key,
      kind,
      paused_at: pausedAt,
      deadline_at: deadlineAt,
      threshold_source: thresholdSource,
    },
  });

  // 等签字段：时间轴上这一段是「等人工回执」，不是执行段
  store.append({
    run_id: runId,
    type: 'step.recorded',
    payload: {
      step_name: CRITICAL_NOTIFY_STEP,
      step_type: 'step.waitForEvent',
      step_status: 'running',
      error_class: '',
      evidence_span: '',
      queued_at: pausedAt,
      started_at: pausedAt,
      ended_at: '',
    },
  });

  const pause = store.get(runId)?.pause;
  if (!pause) {
    throw new PauseError(PAUSE_ERROR_CODES.PAUSE_NOT_FOUND, '挂起记录未落盘，事件流异常');
  }
  return pause;
}

/**
 * 交回签字回执，恢复推进。
 *
 * 三道校验缺一不可：等待键对得上、确认人 ≥ 2 人、有签字时刻、清单版本行在。
 * 校验不过 → 抛错，**状态不变、挂起不变、出站不会发**。
 */
export function resumeRun(
  store: RunRepository,
  runId: string,
  receipt: SignoffReceipt,
): PauseRecord {
  const record = requireRun(store, runId);
  const pause = record.pause;
  if (!pause) {
    throw new PauseError(PAUSE_ERROR_CODES.PAUSE_NOT_FOUND, '该运行没有挂起记录');
  }
  if (pause.status === 'timed_out') {
    throw new PauseError(
      PAUSE_ERROR_CODES.PAUSE_EXPIRED,
      `挂起已超时（${PAUSE_STATUS_LABEL.timed_out}），须人工重新处理后再恢复`,
    );
  }
  if (pause.status === 'resumed') {
    throw new PauseError(
      PAUSE_ERROR_CODES.PAUSE_ALREADY_RESUMED,
      `挂起已于 ${pause.resumed_at ?? '—'} 恢复过，不重复恢复`,
    );
  }
  if (receipt.wait_key !== pause.wait_key) {
    throw new PauseError(
      PAUSE_ERROR_CODES.WAIT_KEY_MISMATCH,
      `签字回执与挂起对不上：回执等待键 ${receipt.wait_key}，挂起等待键 ${pause.wait_key}`,
    );
  }
  const confirmers = (receipt.confirmed_by ?? []).filter((name) => name && name.trim() !== '');
  if (confirmers.length < 2 || !receipt.signed_at || receipt.signed_at.trim() === '') {
    throw new PauseError(
      PAUSE_ERROR_CODES.SIGNATURE_INVALID,
      `签字回执不成立：确认人 ${confirmers.length} 人（须至少 2 人），签字时刻 ${
        receipt.signed_at ? '已填' : '缺失'
      }`,
    );
  }
  if (!receipt.threshold_source || receipt.threshold_source.trim() === '') {
    throw new PauseError(
      PAUSE_ERROR_CODES.THRESHOLD_SOURCE_MISSING,
      '签字回执缺院内危急值清单版本行',
    );
  }

  applyTransition(store, runId, '危急值已通知', {
    actor: 'human',
    confirmed_by: confirmers,
    signed_at: receipt.signed_at,
    threshold_source: receipt.threshold_source,
    reason:
      receipt.conclusion === '一致'
        ? '双人核对签字完成（核对结论：一致）'
        : '双人核对签字完成（核对结论：不一致，仍由人工决定后续）',
  });

  store.append({
    run_id: runId,
    type: 'run.resumed',
    payload: {
      wait_key: pause.wait_key,
      resumed_at: receipt.signed_at,
      confirmed_by: confirmers,
      signed_at: receipt.signed_at,
      threshold_source: receipt.threshold_source,
    },
  });

  store.append({
    run_id: runId,
    type: 'step.finished',
    payload: {
      step_name: CRITICAL_NOTIFY_STEP,
      step_status: 'done',
      ended_at: receipt.signed_at,
      error_class: '',
      evidence_span: '',
    },
  });

  const updated = store.get(runId)?.pause;
  if (!updated) {
    throw new PauseError(PAUSE_ERROR_CODES.PAUSE_NOT_FOUND, '挂起记录未落盘，事件流异常');
  }
  return updated;
}

/**
 * 挂起超时：标「待确认超时」。
 *
 * **只标记，不动作**：不自动升级为「危急值已通知」、不自动发送通知、
 * 不推进到回传队列、状态**保持**「危急值待确认」。
 * 后续怎么办是人的决定（转「待人工处理」是迁移表里另一条人工迁移）。
 */
export function expirePause(
  store: RunRepository,
  runId: string,
  options: { now?: string } = {},
): PauseRecord {
  const record = requireRun(store, runId);
  const pause = record.pause;
  if (!pause) {
    throw new PauseError(PAUSE_ERROR_CODES.PAUSE_NOT_FOUND, '该运行没有挂起记录');
  }
  if (pause.status === 'resumed') {
    throw new PauseError(
      PAUSE_ERROR_CODES.PAUSE_ALREADY_RESUMED,
      '挂起已恢复，不存在超时',
    );
  }
  if (pause.status === 'timed_out') {
    throw new PauseError(
      PAUSE_ERROR_CODES.PAUSE_NOT_WAITING,
      '挂起已标「待确认超时」，不重复标记',
    );
  }

  const expiredAt = options.now ?? new Date().toISOString();
  const waited = elapsedMs(pause.paused_at, expiredAt);

  store.append({
    run_id: runId,
    type: 'run.pause_expired',
    payload: {
      wait_key: pause.wait_key,
      expired_at: expiredAt,
      waited_ms: waited ?? 0,
    },
  });

  const updated = store.get(runId)?.pause;
  if (!updated) {
    throw new PauseError(PAUSE_ERROR_CODES.PAUSE_NOT_FOUND, '挂起记录未落盘，事件流异常');
  }
  return updated;
}

/**
 * 出站闸门：危急值通知能不能发。
 *
 * 这是「无双人签字时 `/critical-values` 调用计数为 0」的结构性保证：
 * 出站层先问这个闸门，问不过就不发 —— 不是「发了被拒」。
 */
export function canNotifyCritical(record: RunRecord): SignoffGate {
  const pause = record.pause;
  if (!pause) {
    return {
      ok: false,
      error_code: 'SIGNATURE_MISSING',
      message: '危急值通知须有双人核对签字回执：当前无挂起记录',
    };
  }
  if (pause.status === 'waiting') {
    return {
      ok: false,
      error_code: 'SIGNATURE_PENDING',
      message: `危急值通知仍${PAUSE_STATUS_LABEL.waiting}`,
    };
  }
  if (pause.status === 'timed_out') {
    return {
      ok: false,
      error_code: 'SIGNATURE_EXPIRED',
      message: `挂起${PAUSE_STATUS_LABEL.timed_out}，须人工重新处理后再通知`,
    };
  }
  const confirmers = pause.confirmed_by.filter((name) => name && name.trim() !== '');
  if (confirmers.length < 2 || !pause.signed_at) {
    return {
      ok: false,
      error_code: 'SIGNATURE_INVALID',
      message: `签字记录不完整：确认人 ${confirmers.length} 人（须至少 2 人），签字时刻 ${
        pause.signed_at ? '已填' : '缺失'
      }`,
    };
  }
  return {
    ok: true,
    error_code: null,
    message: `双人核对签字完成（${confirmers.length} 人，${pause.signed_at}，清单 ${pause.threshold_source}）`,
  };
}

/** 列出所有仍在等人签字的挂起（界面「挂起待确认」数字的来源） */
export function pendingPauses(store: RunRepository): PauseRecord[] {
  return store
    .list()
    .map((record) => record.pause)
    .filter((pause): pause is PauseRecord => pause !== null && pause.status === 'waiting');
}

/** 挂起视图：给界面用（文案、等待时长、是否超时） */
export function pauseView(record: RunRecord, now: string = new Date().toISOString()): PauseView | null {
  const pause = record.pause;
  if (!pause) return null;
  const waited = elapsedMs(pause.paused_at, now);
  return {
    run_id: pause.run_id,
    status: pause.status,
    label: PAUSE_STATUS_LABEL[pause.status],
    wait_key: pause.wait_key,
    threshold_source: pause.threshold_source,
    paused_at: pause.paused_at,
    deadline_at: pause.deadline_at,
    confirmed_by: [...pause.confirmed_by],
    signed_at: pause.signed_at,
    waited_ms: waited,
    overdue:
      pause.status === 'waiting' &&
      Boolean(pause.deadline_at) &&
      Date.parse(now) > Date.parse(pause.deadline_at),
  };
}

/** 是否已过挂起时限 */
export function isOverdue(pause: PauseRecord, now: string = new Date().toISOString()): boolean {
  if (pause.status !== 'waiting' || !pause.deadline_at) return false;
  const deadline = Date.parse(pause.deadline_at);
  if (Number.isNaN(deadline)) return false;
  return Date.parse(now) > deadline;
}

function addMs(iso: string, ms: number): string {
  const base = Date.parse(iso);
  if (Number.isNaN(base)) return iso;
  return new Date(base + ms).toISOString();
}

/** 两个时刻之间的毫秒数；任一端缺失 → null（未知时长，不按 0 计） */
function elapsedMs(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const a = Date.parse(from);
  const b = Date.parse(to);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.max(0, b - a);
}
