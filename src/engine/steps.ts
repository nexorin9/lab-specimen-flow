import type { RunState, RunStep, SpecimenRun, StepStatus, StepType } from '../core/types.ts';
import { STEP_ERROR_CODES } from '../core/codes.ts';
import {
  DEFAULT_STEP_RETRY_POLICY,
  StepFailure,
  backoffMs,
  classifyStepFailure,
  isRetryableKind,
  shouldRetryStep,
  type RetryPolicy,
  type StepFailureKind,
} from './retry.ts';
import {
  advanceState,
  canAdvance,
  StateTransitionError,
  type AdvanceContext,
} from './state-machine.ts';
import { durationMs } from './trace-runtime.ts';
import type { NewRunEvent } from './store.ts';

/**
 * 具名步骤编排 —— 院内口径的五个具名步骤。
 *
 * 源产品侧的对应能力（见 `spec.md` → `## 开源对照`）：
 * 源产品把「一件必须办成的事」拆成若干**具名步骤**，每步有自己的状态与时刻
 * （`pkg/enums/steptype_enumer.go` 的 `StepTypeRun`；
 * `pkg/enums/traceruntime_enumer.go` 的 `queued_at` / `started_at` / `ended_at` 三态时刻）。
 *
 * 医院侧的落法是把这套「具名步骤 + 三态时刻」搬到标本流转上：
 *
 * | 步骤 | 院内说法 | 这一步成立意味着 |
 * |---|---|---|
 * | 收样 | 标本收样登记 | 标本进了检验科，条码与申请单对得上 |
 * | 上机 | 上机检测 | 标本上了仪器，开始跑 |
 * | 产出与裁决 | 结果产出与判定 | 结果出来了，且通过绑定 / 审核态 / 危急值裁决 |
 * | 危急值通知 | 危急值通知 | 双人核对签字后通知到临床（**仅危急值标本经过**） |
 * | 回传 | 结果写回 LIS | LIS 回了回执号，临床看得见 |
 *
 * 三条纪律：
 *
 * 1. **每步三态时刻齐全**：排队 / 开始 / 结束，缺一即为「未知时长」，
 *    **不按 0 计**（画成 0 段会让人以为这一步瞬间完成）；
 * 2. **失败要有证据句**：原文摘录 + 错误码，直接粘给厂商工程师；
 * 3. **程序只推进机械步骤**：收样 / 上机 / 产出与裁决由程序推进；
 *    危急值通知要双人签字、回传要回执号 —— 拿不出凭据时**停在原地**，
 *    绝不本地标成功。
 */

/** 五个具名步骤（唯一定义处） */
export const STEP_NAMES = {
  /** 标本收样登记 */
  COLLECT: '收样',
  /** 标本上机检测 */
  ANALYZE: '上机',
  /** 结果产出与裁决（不进回传队列的判定都在这一步出） */
  ADJUDICATE: '产出与裁决',
  /** 结果写回 LIS */
  SEND_BACK: '回传',
  /** 危急值通知（仅危急值标本经过） */
  CRITICAL_NOTICE: '危急值通知',
} as const;

export type StepName = (typeof STEP_NAMES)[keyof typeof STEP_NAMES];

/** 五个具名步骤的完整顺序 */
export const STEP_SEQUENCE: readonly StepName[] = [
  STEP_NAMES.COLLECT,
  STEP_NAMES.ANALYZE,
  STEP_NAMES.ADJUDICATE,
  STEP_NAMES.CRITICAL_NOTICE,
  STEP_NAMES.SEND_BACK,
];

/** 每份标本都要走的主链步骤 */
export const MAIN_STEP_SEQUENCE: readonly StepName[] = [
  STEP_NAMES.COLLECT,
  STEP_NAMES.ANALYZE,
  STEP_NAMES.ADJUDICATE,
  STEP_NAMES.SEND_BACK,
];

/** 条件步骤：仅危急值标本经过 */
export const CONDITIONAL_STEP_SEQUENCE: readonly StepName[] = [STEP_NAMES.CRITICAL_NOTICE];

/** 步骤定义 */
export interface StepDefinition {
  /** 步骤名（与 `STEP_NAMES` 一致） */
  name: string;
  /** 步骤类型：普通执行步 / 等待人工回执步 */
  type: StepType;
  /** 界面展示用的院内说法 */
  label: string;
  /** 这一步的起点状态；当前状态不是它就属跳步，不执行 */
  from_state: RunState;
  /** 这一步成立后的状态 */
  to_state: RunState;
  /** 是否条件步骤（仅危急值标本经过） */
  conditional: boolean;
}

/** 五个具名步骤的定义表 */
export const STEP_DEFINITIONS: readonly StepDefinition[] = [
  {
    name: STEP_NAMES.COLLECT,
    type: 'step.run',
    label: '收样',
    from_state: '已登记',
    to_state: '已收样',
    conditional: false,
  },
  {
    name: STEP_NAMES.ANALYZE,
    type: 'step.run',
    label: '上机',
    from_state: '已收样',
    to_state: '已上机',
    conditional: false,
  },
  {
    name: STEP_NAMES.ADJUDICATE,
    type: 'step.run',
    label: '产出与裁决',
    from_state: '已上机',
    to_state: '结果已产出',
    conditional: false,
  },
  {
    name: STEP_NAMES.CRITICAL_NOTICE,
    type: 'step.run',
    label: '危急值通知',
    from_state: '危急值待确认',
    to_state: '危急值已通知',
    conditional: true,
  },
  {
    name: STEP_NAMES.SEND_BACK,
    type: 'step.run',
    label: '回传',
    from_state: '回传中',
    to_state: '已回传',
    conditional: false,
  },
];

/** 按名字取步骤定义；取不到返回 undefined（不静默回落成别的步骤） */
export function stepDefinition(name: string): StepDefinition | undefined {
  return STEP_DEFINITIONS.find((s) => s.name === name);
}

/** 步骤执行实现：抛错即失败 */
export type StepExecutor = () => Promise<void> | void;

/** 事件落点（事件流仓储或测试替身） */
export interface StepEventSink {
  append(event: NewRunEvent): unknown;
}

/** 一次尝试的留痕 */
export interface StepAttemptRecord {
  /** 第几次尝试（1 基） */
  attempt: number;
  /** 这次尝试结束的时刻 */
  at: string;
  /** 这次尝试成没成 */
  status: 'done' | 'failed';
  /** 错误码；成功为 null */
  error_code: string | null;
  /** 失败归类；成功为 null */
  error_class: StepFailureKind | null;
  /** 失败证据句；成功为 null */
  evidence_span: string | null;
  /** 本次尝试耗时（毫秒） */
  waited_ms: number;
  /** 这次失败后到下一次尝试的退避时长（毫秒）；末次或不退避为 0 */
  backoff_ms: number;
}

/** 步骤执行结果 */
export interface StepOutcome {
  /** 这一步最终成没成 */
  ok: boolean;
  /** 步骤记录（含三态时刻与失败证据句）；未执行时为 null */
  step: RunStep | null;
  /** 每次尝试的留痕 */
  attempts: StepAttemptRecord[];
  /** 最终失败原因；成功为 null */
  failure: StepFailure | null;
  /** 是否因为重试超次而失败（区别于「压根不该重试」） */
  exhausted: boolean;
  /** 是否因为「不可重试」而失败 */
  not_retryable: boolean;
  /** 是否被跳步检查拦下（压根没执行） */
  skipped: boolean;
  /** 失败后是否已转「待人工处理」 */
  handed_over: boolean;
  /** 运行状态（转人工处理后会变） */
  state: RunState;
  /** 状态推进被拒时的错误码；成功为 null */
  state_error_code: string | null;
}

/** 步骤执行参数 */
export interface StepRunOptions {
  /** 事件落点；不传则只在返回值里给留痕 */
  sink?: StepEventSink;
  /** 重试口径；不传用默认（3 次 / 500ms 基数） */
  policy?: Partial<RetryPolicy>;
  /** 可注入的等待实现（测试里不真睡） */
  sleep?: (ms: number) => Promise<void>;
  /** 可注入的时钟 */
  clock?: () => string;
  /** 状态推进的补充凭据（如回执号、双人签字） */
  advanceContext?: Partial<AdvanceContext>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 步骤三态时刻是否齐全。
 *
 * 三个时刻齐全才算这一步的时长是「已知的」；
 * 缺一个就是未知时长，**不按 0 计**。
 */
export function stepTimestampsComplete(step: RunStep): boolean {
  const t = step.timestamps;
  return Boolean(t.queued_at && t.started_at && t.ended_at);
}

/** 步骤耗时（毫秒）；时刻缺失返回 null（未知时长，不按 0 计） */
export function stepDurationMs(step: RunStep): number | null {
  return durationMs(step.timestamps.started_at, step.timestamps.ended_at);
}

/**
 * 步骤执行器。
 *
 * 一个实例跑一个具名步骤：记三态时刻 → 执行 → 失败按退避重试 → 超次转人工处理。
 * 事件留痕（`step.recorded` / `run.retried` / `step.finished` / `run.state_changed`）
 * 走事件流仓储，字段与仓储白名单逐字对齐。
 */
export class StepRunner {
  private readonly sink: StepEventSink | undefined;
  private readonly policy: RetryPolicy;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly clock: () => string;

  constructor(options: StepRunOptions = {}) {
    this.sink = options.sink;
    this.policy = { ...DEFAULT_STEP_RETRY_POLICY, ...options.policy };
    this.sleep = options.sleep ?? defaultSleep;
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  /**
   * 跑一个具名步骤。
   *
   * 成功：产出三态时刻齐全的 `RunStep`，机械步骤顺带推进状态。
   * 失败：按退避重试；重试超次或压根不该重试 → 转「待人工处理」，
   * **本地绝不标成功**（步骤状态为 `failed`，运行状态不进「已回传」这类成功态）。
   */
  async run(
    run: SpecimenRun,
    definition: StepDefinition,
    execute: StepExecutor,
    options: StepRunOptions = {},
  ): Promise<StepOutcome> {
    const clock = options.clock ?? this.clock;
    const sleep = options.sleep ?? this.sleep;
    const sink = options.sink ?? this.sink;
    const policy: RetryPolicy = { ...this.policy, ...options.policy };

    // ---- 跳步检查：当前状态不是这一步的起点，压根不执行 ----
    if (run.state !== definition.from_state) {
      const failure = new StepFailure({
        kind: 'business',
        error_code: STEP_ERROR_CODES.ORDER_VIOLATION,
        message: `步骤顺序不对：当前状态「${run.state}」不是步骤「${definition.name}」的起点「${definition.from_state}」`,
        evidence_span: `当前状态「${run.state}」不是步骤「${definition.name}」的起点「${definition.from_state}」`,
      });
      return {
        ok: false,
        step: null,
        attempts: [],
        failure,
        exhausted: false,
        not_retryable: true,
        skipped: true,
        handed_over: false,
        state: run.state,
        state_error_code: failure.error_code,
      };
    }

    const queuedAt = clock();
    const step: RunStep = {
      name: definition.name,
      type: definition.type,
      timestamps: { queued_at: queuedAt, started_at: null, ended_at: null },
      status: 'running',
      error_class: null,
      evidence_span: null,
    };

    // ---- 开一步：排队时刻落事件流 ----
    sink?.append({
      run_id: run.run_id,
      type: 'step.recorded',
      payload: {
        step_name: step.name,
        step_type: step.type,
        step_status: 'running',
        error_class: null,
        evidence_span: null,
        queued_at: step.timestamps.queued_at,
        started_at: null,
        ended_at: null,
      },
    });

    const attempts: StepAttemptRecord[] = [];
    let failure: StepFailure | null = null;
    let attempt = 0;

    while (attempt < policy.maxAttempts) {
      attempt += 1;
      const startedAt = clock();
      step.timestamps.started_at = startedAt;

      try {
        await execute();
        const endedAt = clock();
        step.timestamps.ended_at = endedAt;
        step.status = 'done';

        attempts.push({
          attempt,
          at: endedAt,
          status: 'done',
          error_code: null,
          error_class: null,
          evidence_span: null,
          waited_ms: durationMs(startedAt, endedAt) ?? 0,
          backoff_ms: 0,
        });

        sink?.append({
          run_id: run.run_id,
          type: 'step.finished',
          payload: {
            step_name: step.name,
            step_status: 'done',
            ended_at: endedAt,
            error_code: null,
            error_class: null,
            evidence_span: null,
          },
        });

        run.steps.push(step);
        const advance = this.advanceAfterSuccess(run, definition, sink, options.advanceContext);
        return {
          ok: true,
          step,
          attempts,
          failure: null,
          exhausted: false,
          not_retryable: false,
          skipped: false,
          handed_over: false,
          state: run.state,
          state_error_code: advance.error_code,
        };
      } catch (error) {
        const stepFailure = classifyStepFailure(error);
        const endedAt = clock();
        const waited = durationMs(startedAt, endedAt) ?? 0;
        const retryable = shouldRetryStep(stepFailure.kind, attempt, policy);
        const backoff = retryable ? backoffMs(attempt, policy) : 0;

        attempts.push({
          attempt,
          at: endedAt,
          status: 'failed',
          error_code: stepFailure.error_code,
          error_class: stepFailure.kind,
          evidence_span: stepFailure.evidence_span,
          waited_ms: waited,
          backoff_ms: backoff,
        });
        failure = stepFailure;

        if (!retryable) {
          // 终态失败：这一步到此为止，不在本地标成功
          step.status = 'failed';
          step.error_class = stepFailure.kind;
          step.evidence_span = stepFailure.evidence_span;
          step.timestamps.ended_at = endedAt;
          run.steps.push(step);

          sink?.append({
            run_id: run.run_id,
            type: 'step.finished',
            payload: {
              step_name: step.name,
              step_status: 'failed',
              ended_at: endedAt,
              error_code: stepFailure.error_code,
              error_class: stepFailure.kind,
              evidence_span: stepFailure.evidence_span,
            },
          });

          break;
        }

        // ---- 可重试：留痕后按退避等一等再试 ----
        sink?.append({
          run_id: run.run_id,
          type: 'run.retried',
          payload: {
            step_name: step.name,
            attempt,
            error_code: stepFailure.error_code,
            error_class: stepFailure.kind,
            evidence_span: stepFailure.evidence_span,
            waited_ms: waited,
            backoff_ms: backoff,
          },
        });

        if (backoff > 0) await sleep(backoff);
      }
    }

    // ---- 失败收口：转「待人工处理」，绝不本地标成功 ----
    const handover = this.handOver(run, definition, failure, sink);
    return {
      ok: false,
      step,
      attempts,
      failure,
      exhausted: failure ? isExhausted(failure.kind, attempt, policy) : false,
      not_retryable: failure ? !isExhausted(failure.kind, attempt, policy) : false,
      skipped: false,
      handed_over: handover.handed_over,
      state: run.state,
      state_error_code: handover.error_code,
    };
  }

  /**
   * 成功后的状态推进。
   *
   * **只推进机械步骤**：门禁型迁移（回传要回执号、危急值通知要双人签字）
   * 拿不到凭据时推进被拒，错误码带回给调用方 —— 状态**不变**，
   * 不静默把这条标本标成「已回传」。
   */
  private advanceAfterSuccess(
    run: SpecimenRun,
    definition: StepDefinition,
    sink: StepEventSink | undefined,
    extra: Partial<AdvanceContext> | undefined,
  ): { error_code: string | null } {
    const from = run.state;
    const ctx: AdvanceContext = {
      actor: 'program',
      reason: `步骤「${definition.name}」完成`,
      ...extra,
    };

    const check = canAdvance(from, definition.to_state, ctx);
    if (!check.ok) {
      // 门禁型迁移：推进不成但步骤本身是成功的，返回错误码让调用方知道
      return { error_code: check.error_code };
    }

    try {
      advanceState(run, definition.to_state, ctx);
    } catch (error) {
      if (error instanceof StateTransitionError) return { error_code: error.error_code };
      return { error_code: null };
    }

    sink?.append({
      run_id: run.run_id,
      type: 'run.state_changed',
      payload: {
        from,
        to: run.state,
        actor: 'program',
        reason: ctx.reason ?? '',
        error_code: '',
      },
    });
    return { error_code: null };
  }

  /**
   * 失败 → 转「待人工处理」。
   *
   * 转不成（当前状态没有到「待人工处理」的边）时**状态不变**，
   * 把错误码带回 —— 不为了「总要有个去处」就硬改状态。
   */
  private handOver(
    run: SpecimenRun,
    definition: StepDefinition,
    failure: StepFailure | null,
    sink: StepEventSink | undefined,
  ): { handed_over: boolean; error_code: string | null } {
    if (!failure) return { handed_over: false, error_code: null };

    const from = run.state;
    const reason = `步骤「${definition.name}」失败，转待人工处理`;
    const ctx: AdvanceContext = {
      actor: 'program',
      error_code: failure.error_code,
      evidence_span: failure.evidence_span,
      reason,
    };

    const check = canAdvance(from, '待人工处理', ctx);
    if (!check.ok) {
      return { handed_over: false, error_code: check.error_code };
    }

    try {
      advanceState(run, '待人工处理', ctx);
    } catch (error) {
      if (error instanceof StateTransitionError) return { handed_over: false, error_code: error.error_code };
      return { handed_over: false, error_code: null };
    }

    sink?.append({
      run_id: run.run_id,
      type: 'run.state_changed',
      payload: {
        from,
        to: run.state,
        actor: 'program',
        reason,
        error_code: failure.error_code,
      },
    });
    return { handed_over: true, error_code: null };
  }
}

/** 是不是「重试超次」（归类值得重试 + 次数用完） */
function isExhausted(kind: StepFailureKind, attempt: number, policy: RetryPolicy): boolean {
  if (!isRetryableKind(kind)) return false;
  return attempt >= Math.max(1, policy.maxAttempts);
}

/** 步骤状态快照：给界面与日志用 */
export function stepSnapshot(step: RunStep): {
  name: string;
  status: StepStatus;
  queued_at: string | null;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  error_class: string | null;
  evidence_span: string | null;
} {
  return {
    name: step.name,
    status: step.status,
    queued_at: step.timestamps.queued_at,
    started_at: step.timestamps.started_at,
    ended_at: step.timestamps.ended_at,
    duration_ms: stepDurationMs(step),
    error_class: step.error_class,
    evidence_span: step.evidence_span,
  };
}
