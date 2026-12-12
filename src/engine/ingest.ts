/**
 * 入站落库：**一条观测 → 建运行 → 记步骤 → 推进状态 → 裁决 → 落事件流**。
 *
 * 这是本产品的主路径，写回侧与快照侧都从这里进 ——
 * 快照播种（`src/cli/snapshot.ts`）、基准计时（`src/cli/bench-command.ts`）
 * 与桌面应用的摄取循环跑的是同一段代码，所以测出来的耗时就是真实耗时。
 *
 * 为什么要抽出来：三处各写一份「建运行 → 落事件 → 裁决」的胶水，
 * 迟早有一处漏落某个事件，于是事件流重建出来的索引与当时不一致 ——
 * 那是最难查的一类问题（现场看着对，重启后不一样）。
 *
 * 事件流是**真源**：每一步都落事件，删掉数据目录重跑即可重建。
 */
import { basename } from 'node:path';

import { parseOrUR01 } from '../adapters/hl7/parser.ts';
import { readFileDrop } from '../adapters/filedrop/reader.ts';
import { adjudicateWithBinding } from '../adjudicate/verdict.ts';
import type { CriticalContext } from '../adjudicate/verdict.ts';
import { idempotencyKey } from '../core/ids.ts';
import {
  adjudicationStep,
  createRun,
  recordStep,
  sourceSteps,
} from './run.ts';
import { advanceState, stateChangePayload } from './state-machine.ts';
import { pauseRun } from './pause.ts';
import type { RunStore } from './store.ts';
import { STEP_NAMES } from './steps.ts';
import type { NormalizedObservation } from '../adapters/types.ts';
import type { HisOrderCandidate } from '../binding/binding.ts';
import type { RunState, SpecimenRun } from '../core/types.ts';

/**
 * 入站的可选参数。
 *
 * HIS 侧候选申请单行**默认不传** —— 没接 HIS 查询时，绑定只做材料内自洽核对，
 * 这一点要如实反映在裁决结论里（`his_queried=false`），不能装作查过。
 */
export interface IngestOptions {
  /** HIS 侧按标本号查回的候选申请单行 */
  his_candidates?: readonly HisOrderCandidate[];
  /** HIS 是否真的查过 */
  his_queried?: boolean;
}

/**
 * 一条观测 → 建运行 + 落事件 + 裁决 + 推进状态。
 *
 * 配了院内危急值清单时，危急值那一关也参与：命中且没有双人核对签字的
 * 结果**挂起等人签字**（状态停在「危急值待确认」），签字回执到位才进回传队列。
 *
 * **返回值是这条运行** —— 下游要把它推进到「回传中」并交给出站客户端，
 * 索引里的投影不含患者标识，构造请求体只能用内存里的这一份。
 */
export function ingestObservation(
  store: RunStore,
  observation: NormalizedObservation,
  rawLines: string[],
  critical: CriticalContext | null,
  options: IngestOptions = {},
): SpecimenRun {
  const run = createRun(observation);

  /**
   * 落盘前要隐去的患者标识值。
   *
   * 患者标识只在内存里有用（绑定要拿它核对），但它一旦顺着 reason 或证据句
   * 落进事件流，就会一路流进异常清单、交接班摘要、运行日志与模型审计 ——
   * 那就是患者明细外流。所以在这里声明它，仓储写盘前统一按值隐去。
   */
  const patientValues = run.patient_ref ? [run.patient_ref] : [];

  store.append({
    run_id: run.run_id,
    type: 'run.created',
    at: run.timestamps.queued_at ?? undefined,
    patient_values: patientValues,
    payload: {
      specimen_no: run.specimen_no,
      order_no: run.order_no,
      analyzer_id: run.analyzer_id,
      test_code: run.test_code,
      test_name: observation.test_name,
      result_value: run.result_value,
      unit: run.unit,
      ref_range: run.ref_range,
      abnormal_flag: run.abnormal_flag,
      result_status: run.result_status,
      result_version: run.result_version,
      idempotency_key: idempotencyKey(run.specimen_no, run.result_version),
      state: run.state,
      source: run.source,
      timestamps: run.timestamps,
    },
  });

  /** 推状态并同步落事件 */
  const advance = (to: RunState, ctx: Parameters<typeof advanceState>[2]): void => {
    const from = run.state;
    advanceState(run, to, ctx);
    store.append({
      run_id: run.run_id,
      type: 'run.state_changed',
      patient_values: patientValues,
      payload: stateChangePayload(from, to, ctx),
    });
  };

  for (const step of sourceSteps(observation)) {
    recordStep(run, step);
    store.append({
      run_id: run.run_id,
      type: 'step.recorded',
      at: step.timestamps.queued_at ?? undefined,
      patient_values: patientValues,
      payload: {
        step_name: step.name,
        step_type: step.type,
        step_status: step.status,
        queued_at: step.timestamps.queued_at,
        started_at: step.timestamps.started_at,
        ended_at: step.timestamps.ended_at,
      },
    });
    advance(step.name === STEP_NAMES.COLLECT ? '已收样' : '已上机', { actor: 'program' });
  }

  const outcome = adjudicateWithBinding({
    run,
    observation,
    line: observation.source.source_line_ref,
    rawSegment: rawLines[observation.source.source_line_ref - 1] ?? '',
    his_candidates: options.his_candidates,
    his_queried: options.his_queried,
    critical: critical ?? undefined,
  });
  const verdict = outcome.verdict;

  // 裁决摘要落事件流：**为什么判成这样 / 绑没绑上 / 危急值按哪版清单判的**
  // 三件事的答案只在裁决这一刻产生，落进索引后详情面板随时能取。
  store.append({
    run_id: run.run_id,
    type: 'run.adjudicated',
    patient_values: patientValues,
    payload: {
      verdict: verdict.verdict,
      rule_id: verdict.rule_id,
      reason: verdict.reason,
      error_code: verdict.error_code ?? '',
      binding_status: outcome.binding.conclusion,
      binding_bound: outcome.binding.bound,
      candidate_count: outcome.binding.candidate_count,
      threshold_source: verdict.threshold_source ?? '',
      critical_threshold: outcome.critical?.threshold ?? null,
      critical_side: outcome.critical?.side ?? null,
      evidence: verdict.evidence_span,
    },
  });

  const adjudicated = adjudicationStep(
    // 裁决是**本机**处理出来的，时刻取本机时钟（不是报文里的报告时刻）——
    // 报文时刻与本机时刻是两类时间，混在一起算等待时长会算出负数。
    store.now(),
    verdict.verdict !== 'accept',
    verdict.error_code,
  );
  recordStep(run, adjudicated);
  store.append({
    run_id: run.run_id,
    type: 'step.recorded',
    at: adjudicated.timestamps.queued_at ?? undefined,
    patient_values: patientValues,
    payload: {
      step_name: adjudicated.name,
      step_type: adjudicated.type,
      step_status: adjudicated.status,
      queued_at: adjudicated.timestamps.queued_at,
      started_at: adjudicated.timestamps.started_at,
      ended_at: adjudicated.timestamps.ended_at,
      error_class: adjudicated.error_class,
    },
  });

  if (verdict.verdict === 'accept') {
    advance('结果已产出', { actor: 'program' });
    return run;
  }

  // 危急值命中且没有双人核对签字 → **挂起等人签字**（不是失败）：
  // 结果已经产出，只是这张危急值要等两个人核对签字后才放行。
  const criticalHold =
    verdict.verdict === 'hold' &&
    outcome.critical !== null &&
    outcome.critical.hold &&
    (outcome.critical.threshold_source ?? '') !== '';
  if (criticalHold) {
    advance('结果已产出', { actor: 'program' });
    pauseRun(store, run.run_id, {
      wait_key: `${run.run_id}:critical-signoff`,
      threshold_source: outcome.critical?.threshold_source ?? '',
      reason: verdict.reason,
    });
    return run;
  }

  advance('待人工处理', {
    actor: 'program',
    error_code: verdict.error_code ?? 'REJECT_UNCLASSIFIED',
    evidence_span: verdict.reason,
  });

  return run;
}

/** HL7 报文播种：真实解析器出的观测 */
export function seedFromHl7(
  store: RunStore,
  inputPath: string,
  raw: string,
  critical: CriticalContext | null,
): number {
  const lines = raw.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);
  const observations = parseOrUR01(raw, {
    source_kind: 'hl7',
    source_ref: basename(inputPath),
    source_line_ref: 0,
  });
  for (const observation of observations) {
    ingestObservation(store, observation, lines, critical);
  }
  return observations.length;
}

/** 仪器导出表播种：真实投递读取器出的观测（含脏行跳过与重复行合并） */
export function seedFromFileDrop(
  store: RunStore,
  inputPath: string,
  critical: CriticalContext | null,
): number {
  const result = readFileDrop(inputPath);
  for (const observation of result.observations) {
    ingestObservation(store, observation, [], critical);
  }
  return result.observations.length;
}
