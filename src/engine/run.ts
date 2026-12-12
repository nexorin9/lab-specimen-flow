import type { RunStep, SpecimenRun } from '../core/types.ts';
import type { NormalizedObservation } from '../adapters/types.ts';
import { toSpecimenRun } from '../adapters/normalize.ts';
import { durationMs } from './trace-runtime.ts';
import { STEP_NAMES } from './steps.ts';

/**
 * 运行引擎主路径（竖切版）。
 *
 * 主路径：**事件到达 → 建运行 → 推进具名步骤**。
 * 医院侧的落法是：一条 HL7 报文到达 → 为其中每个项目建一条持久化运行 →
 * 推进「收样 / 上机 / 产出与裁决」三个具名步骤，每步记排队、开始、结束三个时刻。
 *
 * 时刻分两类，不混：
 * - **报文时刻**：采样 / 收样 / 检测 / 报告，来自源报文，是检验科的真实过程时间；
 * - **本机处理时刻**：本产品开始处理与裁决的时刻，来自本机时钟。
 */

/**
 * 院内具名步骤。
 *
 * **唯一定义处在 `src/engine/steps.ts`**（五个具名步骤的完整编排）；
 * 这里转出去是为了让竖切 CLI 与既有调用方不必改 import 路径。
 */
export { STEP_NAMES };

/** 建运行：一条观测 → 一条 SpecimenRun，初始状态「已登记」 */
export function createRun(observation: NormalizedObservation): SpecimenRun {
  const run = toSpecimenRun(observation);
  run.state = '已登记';
  return run;
}

/**
 * 由报文时间构造「收样」「上机」两步。
 * 时间全部取自源报文（采样 / 收样 / 观察 / 报告），不编造也不按 0 计。
 */
export function sourceSteps(observation: NormalizedObservation): RunStep[] {
  const steps: RunStep[] = [];

  if (observation.sampled_at || observation.received_at) {
    steps.push({
      name: STEP_NAMES.COLLECT,
      type: 'step.run',
      timestamps: {
        queued_at: observation.sampled_at,
        started_at: observation.sampled_at,
        ended_at: observation.received_at,
      },
      status: observation.received_at ? 'done' : 'running',
      error_class: null,
      evidence_span: null,
    });
  }

  if (observation.received_at || observation.observed_at) {
    steps.push({
      name: STEP_NAMES.ANALYZE,
      type: 'step.run',
      timestamps: {
        queued_at: observation.received_at,
        started_at: observation.observed_at,
        ended_at: observation.observed_at,
      },
      status: observation.observed_at ? 'done' : 'running',
      error_class: null,
      evidence_span: null,
    });
  }

  return steps;
}

/** 裁决步：本机处理时刻 */
export function adjudicationStep(startedAt: string, failed: boolean, errorClass: string | null): RunStep {
  return {
    name: STEP_NAMES.ADJUDICATE,
    type: 'step.run',
    timestamps: { queued_at: startedAt, started_at: startedAt, ended_at: startedAt },
    status: failed ? 'failed' : 'done',
    error_class: errorClass,
    evidence_span: null,
  };
}

/** 推进：记一步 */
export function recordStep(run: SpecimenRun, step: RunStep): void {
  run.steps.push(step);
}

/**
 * 状态推进**不在这里**。
 *
 * 裸赋值会绕过迁移表，让「已登记 → 已回传」这种跳步悄悄发生。
 * 状态推进一律走 `src/engine/state-machine.ts` 的 `advanceState`：
 * 非法迁移被拒并带错误码，门禁凭据缺失时状态**不变**。
 */

/**
 * 运行总时长：从排队（采样）到结果产出（报告）的毫秒数。
 * 任一端缺失 → null（未知时长，不按 0 计）。
 */
export function runDurationMs(run: SpecimenRun): number | null {
  return durationMs(run.timestamps.queued_at, run.timestamps.ended_at);
}

/** 运行总时长（秒），供清单「等待时长」列 */
export function runDurationSeconds(run: SpecimenRun): number | null {
  const ms = runDurationMs(run);
  return ms === null ? null : Math.floor(ms / 1000);
}
