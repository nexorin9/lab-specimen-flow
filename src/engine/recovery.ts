import type { PauseStatus, RunState } from '../core/types.ts';
import { idempotencyKey } from '../core/ids.ts';
import type { RunRecord, RunRepository } from './store.ts';

/**
 * 崩溃恢复与续跑。
 *
 * 桌面常驻产品随时可能被杀（重启、更新、断电）。恢复的口径只有一条：
 * **事件流是唯一事实来源，索引是它的投影** —— 重建后必须与崩溃前逐字段一致。
 *
 * 续跑的两条纪律：
 *
 * 1. **从最后一个完成步骤接着跑** —— 已完成的步骤不再执行（`resumePlan`）。
 * 2. **绝不重复已完成的写回** —— 写回完成的判据是「LIS 回执号已落盘」，
 *    不只看本地步骤状态：崩在「LIS 已收下、本地还没来得及标记完成」这个缝上时，
 *    只有回执号能救 —— 重写一次，LIS 里就多一条结果。
 *
 * 还有一条**不许自动推进**的纪律：挂在 `step.waitForEvent` 上的步骤（危急值等
 * 双人核对签字）**不由崩溃恢复推进**，只能由签字回执解除。否则「进程重启」
 * 就等于「绕过人工确认」，这条红线不能有缝。
 *
 * 源产品侧的对应能力：运行状态与时刻由事件推进并留痕
 * （源 `pkg/cqrs/connect_history.go` 的 `WorkerConnection.Status` +
 * `ConnectedAt` / `LastHeartbeatAt` / `DisconnectedAt`），
 * 每步三态时刻用显式枚举表达（源 `pkg/enums/traceruntime_enumer.go` 的
 * `queued_at` / `started_at` / `ended_at`）。
 */

/** 写回步骤名（回传 LIS） */
export const WRITE_BACK_STEP = '回传';

/** 续跑计划：哪些已完成、哪些待跑、从哪一步接着跑 */
export interface ResumePlan {
  /** 已完成步骤名（去重保序） */
  completed_steps: string[];
  /** 待执行步骤名 */
  pending_steps: string[];
  /** 续跑起点（下一个待执行步骤）；没有待执行步骤为 null */
  resume_from: string | null;
  /** 写回是否已完成（已有回执号或写回步骤已 done） */
  writeback_done: boolean;
}

/** 恢复出来的一条运行 */
export interface RecoveredRun extends ResumePlan {
  run_id: string;
  specimen_no: string;
  state: RunState;
  /** 是否仍在等人签字（挂起中） */
  awaiting_signoff: boolean;
  /** 挂起状态；没挂起为 null */
  pause_status: PauseStatus | null;
  /** 是否已归档 */
  archived: boolean;
}

/** 崩溃恢复报告 */
export interface RecoveryReport {
  /** 从事件流恢复的事件条数 */
  restored_events: number;
  /** 崩溃时写了一半的末行条数（已跳过） */
  torn_lines: number;
  /** 无法解析或不属于运行事件行数 */
  skipped_lines: number;
  /** 索引里的运行总数 */
  total_runs: number;
  /** 可续跑的运行 */
  resumable: RecoveredRun[];
  /** 仍挂起等人签字的运行（**不自动推进**） */
  awaiting_signoff: RecoveredRun[];
  /** 已归档的运行（不再续跑） */
  finished: RecoveredRun[];
  /** 因写回已完成而不会再发的条数 */
  writeback_skipped: number;
  /** 恢复期告警（中文，直接进界面与 doctor 输出） */
  warnings: string[];
}

/** 步骤执行结果 */
export interface StepOutcome {
  status: 'done' | 'failed';
  /** LIS 回执号；有回执号才算写回成功 */
  receipt_no?: string | null;
  /** 幂等键；不传则按 specimen_no + result_version 推导 */
  idempotency_key?: string | null;
  error_code?: string | null;
  error_class?: string | null;
  evidence_span?: string | null;
}

/** 步骤处理器：由上层（回传队列 / 判定内核）注入，本模块不猜业务逻辑 */
export type StepHandler = (record: RunRecord) => Promise<StepOutcome> | StepOutcome;

/** 续跑结果 */
export interface ContinueResult {
  run_id: string;
  /** 实际执行的步骤 */
  executed: string[];
  /** 已完成而跳过的步骤 */
  skipped: string[];
  /** 需人工回执、本轮不自动执行的步骤 */
  deferred: string[];
  /** 本轮是否真的调过写回 */
  writeback_called: boolean;
}

/**
 * 写回是否已完成。
 *
 * 判据是**回执号**，不只是本地步骤状态：崩在「LIS 已收下结果、本地还没标记
 * 完成」这个缝上时，回执号是唯一能证明「已经写回过」的东西。
 */
export function writebackDone(record: RunRecord): boolean {
  if (record.receipt && record.receipt.receipt_no.trim() !== '') return true;
  return record.completed_steps.includes(WRITE_BACK_STEP);
}

/** 续跑计划：按记录的步骤顺序算出「从哪一步接着跑」 */
export function resumePlan(record: RunRecord): ResumePlan {
  const completed = [...record.completed_steps];
  const done = writebackDone(record);
  const pending = record.steps
    .filter((step) => step.status !== 'done')
    .filter((step) => !(step.name === WRITE_BACK_STEP && done))
    .map((step) => step.name);
  return {
    completed_steps: completed,
    pending_steps: pending,
    resume_from: pending[0] ?? null,
    writeback_done: done,
  };
}

/**
 * 崩溃恢复入口。
 *
 * 重建索引 → 按「是否等人签字 / 是否已归档」分桶 → 给出续跑计划。
 * 挂起中的运行单列一桶：**不自动推进**，等签字回执。
 */
export function recover(store: RunRepository): RecoveryReport {
  const diagnostics = store.restoreWithDiagnostics();

  const resumable: RecoveredRun[] = [];
  const awaiting: RecoveredRun[] = [];
  const finished: RecoveredRun[] = [];
  const warnings: string[] = [];
  let writeback_skipped = 0;

  for (const record of store.list()) {
    const plan = resumePlan(record);
    const awaitingSignoff =
      record.pause?.status === 'waiting' || record.state === '危急值待确认';
    const item: RecoveredRun = {
      run_id: record.run_id,
      specimen_no: record.specimen_no,
      state: record.state,
      awaiting_signoff: awaitingSignoff,
      pause_status: record.pause?.status ?? null,
      archived: record.archived,
      ...plan,
    };

    if (record.archived) {
      finished.push(item);
      continue;
    }
    if (awaitingSignoff) {
      awaiting.push(item);
      continue;
    }
    if (plan.writeback_done) {
      writeback_skipped += 1;
      warnings.push(
        `${record.specimen_no}：写回已有回执号 ${record.receipt?.receipt_no ?? '—'}，续跑时不再重发`,
      );
    }
    resumable.push(item);
  }

  if (diagnostics.torn_lines > 0) {
    warnings.push(
      `事件流有 ${diagnostics.torn_lines} 行在崩溃时写了一半，已跳过（那行本来就没写完）`,
    );
  }
  if (diagnostics.skipped_lines > 0) {
    warnings.push(
      `事件流有 ${diagnostics.skipped_lines} 行无法解析为运行事件，未恢复（请查 events/ 目录）`,
    );
  }

  return {
    restored_events: diagnostics.restored,
    torn_lines: diagnostics.torn_lines,
    skipped_lines: diagnostics.skipped_lines,
    total_runs: store.size(),
    resumable,
    awaiting_signoff: awaiting,
    finished,
    writeback_skipped,
    warnings,
  };
}

/**
 * 续跑一条运行。
 *
 * 按记录的步骤顺序走：
 *
 * - 已完成的步骤 → 跳过（`skipped`）；
 * - 写回已完成（LIS 已回执）→ 跳过，**绝不重复写回**；
 * - 等人工回执的步骤（`step.waitForEvent`）→ 挂起（`deferred`），本轮不执行；
 * - 其余未完成步骤 → 交给上层注入的处理器执行。
 *
 * 上层没给处理器的步骤**不猜、不代填**，直接跳过 —— 宁可少跑一步，
 * 也不能在崩溃恢复里替业务做决定。
 */
export async function continueRun(
  store: RunRepository,
  record: RunRecord,
  handlers: Record<string, StepHandler>,
  options: { clock?: () => string } = {},
): Promise<ContinueResult> {
  const clock = options.clock ?? (() => new Date().toISOString());
  const executed: string[] = [];
  const skipped: string[] = [];
  const deferred: string[] = [];
  let writeback_called = false;

  const done = writebackDone(record);

  for (const step of record.steps) {
    if (step.name === WRITE_BACK_STEP && done) {
      skipped.push(step.name);
      continue;
    }
    if (step.type === 'step.waitForEvent') {
      deferred.push(step.name);
      continue;
    }
    if (step.status === 'done') {
      skipped.push(step.name);
      continue;
    }
    const handler = handlers[step.name];
    if (!handler) {
      skipped.push(step.name);
      continue;
    }

    const outcome = await handler(record);
    executed.push(step.name);
    if (step.name === WRITE_BACK_STEP) writeback_called = true;

    store.append({
      run_id: record.run_id,
      type: 'step.finished',
      payload: {
        step_name: step.name,
        step_status: outcome.status,
        ended_at: clock(),
        error_class: outcome.error_class ?? '',
        evidence_span: outcome.evidence_span ?? '',
      },
    });

    if (outcome.receipt_no) {
      store.append({
        run_id: record.run_id,
        type: 'receipt.recorded',
        payload: {
          receipt_no: outcome.receipt_no,
          idempotency_key:
            outcome.idempotency_key ?? idempotencyKey(record.specimen_no, record.result_version),
          at: clock(),
        },
      });
    }
  }

  return { run_id: record.run_id, executed, skipped, deferred, writeback_called };
}
