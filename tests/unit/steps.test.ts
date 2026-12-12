import { describe, expect, it } from 'vitest';

import { STEP_ERROR_CODES } from '../../src/core/codes.ts';
import type { RunState, SpecimenRun } from '../../src/core/types.ts';
import {
  CONDITIONAL_STEP_SEQUENCE,
  MAIN_STEP_SEQUENCE,
  STEP_DEFINITIONS,
  STEP_NAMES,
  STEP_SEQUENCE,
  StepRunner,
  stepDefinition,
  stepDurationMs,
  stepTimestampsComplete,
  type StepDefinition,
  type StepEventSink,
} from '../../src/engine/steps.ts';
import { StepFailure } from '../../src/engine/retry.ts';
import { STEP_WRITEBACK } from '../../src/outbound/results.ts';
import type { NewRunEvent } from '../../src/engine/store.ts';

/**
 * 具名步骤编排测试。
 *
 * 替身只存在于本文件：时钟可注入（不真等）、退避序列可注入（不真睡）、
 * 事件落点是个内存收集器。品代码里没有任何针对替身的分支判断。
 */

/** 可注入时钟：每次调用前进固定毫秒，产物可复现 */
function fakeClock(startIso = '2026-12-09T09:00:00.000Z', stepMs = 1000): () => string {
  let t = Date.parse(startIso);
  return () => {
    const value = new Date(t).toISOString();
    t += stepMs;
    return value;
  };
}

/** 内存事件收集器 */
function collectingSink(): { sink: StepEventSink; events: NewRunEvent[] } {
  const events: NewRunEvent[] = [];
  return {
    events,
    sink: {
      append(event: NewRunEvent) {
        events.push(event);
        return event;
      },
    },
  };
}

/** 记录退避时长，不真睡 */
function recordingSleep(): { sleep: (ms: number) => Promise<void>; waits: number[] } {
  const waits: number[] = [];
  return {
    waits,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
}

/** 造一条运行记录 */
function makeRun(state: RunState = '已登记'): SpecimenRun {
  return {
    run_id: 'run-test-0001',
    specimen_no: 'SP-20261209-0007',
    order_no: 'ORD-20261209-0031',
    patient_ref: 'PAT-REF-ONLY-IN-MEMORY',
    analyzer_id: 'AU6800-01',
    test_code: 'K',
    result_value: '5.4',
    unit: 'mmol/L',
    ref_range: '3.9-6.1',
    abnormal_flag: 'N',
    result_status: 'F',
    sampled_at: '2026-12-09 09:12:00',
    reported_at: '2026-12-09 09:41:00',
    result_version: 'a1b2c3d4e5f6',
    state,
    attempts: 0,
    timestamps: { queued_at: null, started_at: null, ended_at: null },
    steps: [],
    source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
  };
}

const COLLECT: StepDefinition = stepDefinition(STEP_NAMES.COLLECT)!;
const ANALYZE: StepDefinition = stepDefinition(STEP_NAMES.ANALYZE)!;
const ADJUDICATE: StepDefinition = stepDefinition(STEP_NAMES.ADJUDICATE)!;
const SEND_BACK: StepDefinition = stepDefinition(STEP_NAMES.SEND_BACK)!;

describe('具名步骤 · 定义与顺序', () => {
  it('五个具名步骤齐全：收样 / 上机 / 产出与裁决 / 危急值通知 / 回传', () => {
    expect(STEP_SEQUENCE).toEqual(['收样', '上机', '产出与裁决', '危急值通知', '回传']);
    expect(STEP_DEFINITIONS).toHaveLength(5);
  });

  it('危急值通知是条件步骤，其余是每份标本都要走的主链', () => {
    expect(CONDITIONAL_STEP_SEQUENCE).toEqual(['危急值通知']);
    expect(MAIN_STEP_SEQUENCE).toEqual(['收样', '上机', '产出与裁决', '回传']);
    const critical = stepDefinition(STEP_NAMES.CRITICAL_NOTICE)!;
    expect(critical.conditional).toBe(true);
    expect(stepDefinition(STEP_NAMES.COLLECT)!.conditional).toBe(false);
  });

  it('每一步都写明起点状态与成立后的状态', () => {
    for (const def of STEP_DEFINITIONS) {
      expect(def.from_state.length).toBeGreaterThan(0);
      expect(def.to_state.length).toBeGreaterThan(0);
      expect(def.label.length).toBeGreaterThan(0);
    }
    expect(COLLECT.from_state).toBe('已登记');
    expect(COLLECT.to_state).toBe('已收样');
    expect(ANALYZE.from_state).toBe('已收样');
    expect(ANALYZE.to_state).toBe('已上机');
    expect(ADJUDICATE.from_state).toBe('已上机');
    expect(ADJUDICATE.to_state).toBe('结果已产出');
    expect(SEND_BACK.from_state).toBe('回传中');
    expect(SEND_BACK.to_state).toBe('已回传');
  });

  it('回传步骤名与出站写回模块用的是同一个', () => {
    expect(STEP_WRITEBACK).toBe(STEP_NAMES.SEND_BACK);
  });

  it('取不到步骤定义时返回 undefined，不静默回落成别的步骤', () => {
    expect(stepDefinition('不存在的步骤')).toBeUndefined();
  });
});

describe('具名步骤 · 三态时间戳', () => {
  it('成功一步：排队 / 开始 / 结束三个时刻齐全', async () => {
    const run = makeRun('已登记');
    const clock = fakeClock();
    const runner = new StepRunner({ clock });
    const outcome = await runner.run(run, COLLECT, () => undefined);

    expect(outcome.ok).toBe(true);
    const step = outcome.step!;
    expect(step.timestamps.queued_at).toBe('2026-12-09T09:00:00.000Z');
    expect(step.timestamps.started_at).toBe('2026-12-09T09:00:01.000Z');
    expect(step.timestamps.ended_at).toBe('2026-12-09T09:00:02.000Z');
    expect(stepTimestampsComplete(step)).toBe(true);
    expect(stepDurationMs(step)).toBe(1000);
    expect(step.status).toBe('done');
  });

  it('三态时刻缺一个即为未知时长，不按 0 计', () => {
    const step = {
      name: '收样',
      type: 'step.run' as const,
      timestamps: { queued_at: '2026-12-09T09:00:00.000Z', started_at: null, ended_at: null },
      status: 'running' as const,
      error_class: null,
      evidence_span: null,
    };
    expect(stepTimestampsComplete(step)).toBe(false);
    expect(stepDurationMs(step)).toBeNull();
  });

  it('成功的机械步骤顺带推进状态（收样 → 已收样）', async () => {
    const run = makeRun('已登记');
    const runner = new StepRunner({ clock: fakeClock() });
    const outcome = await runner.run(run, COLLECT, () => undefined);
    expect(outcome.state).toBe('已收样');
    expect(run.state).toBe('已收样');
  });

  it('门禁型步骤推进不成时状态不变，只带回错误码', async () => {
    const run = makeRun('回传中');
    const runner = new StepRunner({ clock: fakeClock() });
    // 回传成立需要 LIS 回执号；这里不给，推进必须被拒
    const outcome = await runner.run(run, SEND_BACK, () => undefined);
    expect(outcome.ok).toBe(true);
    expect(run.state).toBe('回传中');
    expect(outcome.state_error_code).toBe('RECEIPT_MISSING');
  });

  it('给了回执号就能推进到「已回传」', async () => {
    const run = makeRun('回传中');
    const runner = new StepRunner({ clock: fakeClock() });
    const outcome = await runner.run(run, SEND_BACK, () => undefined, {
      advanceContext: { receipt_no: 'LIS-R-0009' },
    });
    expect(run.state).toBe('已回传');
    expect(outcome.state_error_code).toBeNull();
  });
});

describe('具名步骤 · 步骤级重试', () => {
  it('4xx 请求被拒不重试：只执行一次', async () => {
    const run = makeRun('已登记');
    const { sink, events } = collectingSink();
    const { sleep, waits } = recordingSleep();
    let calls = 0;
    const runner = new StepRunner({ sink, sleep, clock: fakeClock() });

    const outcome = await runner.run(run, COLLECT, () => {
      calls += 1;
      throw new StepFailure({
        kind: 'client',
        error_code: 'OUTBOUND_CLIENT_ERROR',
        evidence_span: 'HTTP 400 请求体缺字段',
      });
    });

    expect(calls).toBe(1);
    expect(waits).toEqual([]);
    expect(outcome.ok).toBe(false);
    expect(outcome.not_retryable).toBe(true);
    expect(outcome.exhausted).toBe(false);
    expect(outcome.failure?.error_code).toBe('OUTBOUND_CLIENT_ERROR');
    // 失败留痕：没有 run.retried（没重试过），有 step.finished（failed）
    expect(events.filter((e) => e.type === 'run.retried')).toHaveLength(0);
    const finished = events.filter((e) => e.type === 'step.finished');
    expect(finished).toHaveLength(1);
    expect(finished[0].payload?.step_status).toBe('failed');
  });

  it('5xx 服务异常按步退避重试：默认 3 次，退避序列 500 / 1000', async () => {
    const run = makeRun('已登记');
    const { sink, events } = collectingSink();
    const { sleep, waits } = recordingSleep();
    let calls = 0;
    const runner = new StepRunner({
      sink,
      sleep,
      clock: fakeClock(),
      policy: { maxAttempts: 3, backoffBaseMs: 500, backoffSequence: [500, 1000] },
    });

    const outcome = await runner.run(run, COLLECT, () => {
      calls += 1;
      throw new StepFailure({
        kind: 'server',
        error_code: 'OUTBOUND_SERVER_ERROR',
        evidence_span: 'HTTP 503 upstream unavailable',
      });
    });

    expect(calls).toBe(3);
    expect(waits).toEqual([500, 1000]);
    expect(outcome.ok).toBe(false);
    expect(outcome.exhausted).toBe(true);
    expect(outcome.attempts).toHaveLength(3);
    expect(outcome.attempts.map((a) => a.attempt)).toEqual([1, 2, 3]);
  });

  it('网络错按步重试，第 3 次成功即收工', async () => {
    const run = makeRun('已登记');
    const { sleep, waits } = recordingSleep();
    let calls = 0;
    const runner = new StepRunner({ sleep, clock: fakeClock() });

    const outcome = await runner.run(run, COLLECT, () => {
      calls += 1;
      if (calls < 3) {
        throw new StepFailure({
          kind: 'network',
          error_code: 'OUTBOUND_NETWORK_ERROR',
          evidence_span: '连接失败：ECONNREFUSED',
        });
      }
    });

    expect(calls).toBe(3);
    expect(waits).toHaveLength(2);
    expect(outcome.ok).toBe(true);
    expect(outcome.attempts.filter((a) => a.status === 'failed')).toHaveLength(2);
    expect(outcome.attempts.filter((a) => a.status === 'done')).toHaveLength(1);
  });

  it('每次重试在事件流留痕：轮次 / 错误码 / 耗时 / 退避时长', async () => {
    const run = makeRun('已登记');
    const { sink, events } = collectingSink();
    const runner = new StepRunner({
      sink,
      sleep: async () => undefined,
      clock: fakeClock(),
      policy: { maxAttempts: 3, backoffBaseMs: 500, backoffSequence: [500, 1000] },
    });

    await runner.run(run, COLLECT, () => {
      throw new StepFailure({
        kind: 'server',
        error_code: 'OUTBOUND_SERVER_ERROR',
        evidence_span: 'HTTP 503 upstream unavailable',
      });
    });

    const retries = events.filter((e) => e.type === 'run.retried');
    expect(retries).toHaveLength(2);
    expect(retries[0].payload?.step_name).toBe('收样');
    expect(retries[0].payload?.attempt).toBe(1);
    expect(retries[0].payload?.error_code).toBe('OUTBOUND_SERVER_ERROR');
    expect(retries[0].payload?.error_class).toBe('server');
    expect(retries[0].payload?.backoff_ms).toBe(500);
    expect(typeof retries[0].payload?.waited_ms).toBe('number');
    expect(retries[1].payload?.attempt).toBe(2);
    expect(retries[1].payload?.backoff_ms).toBe(1000);
  });

  it('开一步就落 step.recorded（带排队时刻）', async () => {
    const run = makeRun('已登记');
    const { sink, events } = collectingSink();
    const runner = new StepRunner({ sink, clock: fakeClock() });
    await runner.run(run, COLLECT, () => undefined);

    const recorded = events.filter((e) => e.type === 'step.recorded');
    expect(recorded).toHaveLength(1);
    expect(recorded[0].payload?.step_name).toBe('收样');
    expect(recorded[0].payload?.queued_at).toBe('2026-12-09T09:00:00.000Z');
    expect(recorded[0].payload?.step_status).toBe('running');
  });
});

describe('具名步骤 · 失败语义', () => {
  it('重试超次转「待人工处理」，且绝不在本地标成功', async () => {
    const run = makeRun('已登记');
    const runner = new StepRunner({
      sleep: async () => undefined,
      clock: fakeClock(),
      policy: { maxAttempts: 3, backoffBaseMs: 500 },
    });

    const outcome = await runner.run(run, COLLECT, () => {
      throw new StepFailure({
        kind: 'server',
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        message: 'LIS 服务异常',
        evidence_span: 'HTTP 503 upstream unavailable',
        raw_body: '{"error":"upstream unavailable"}',
      });
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.exhausted).toBe(true);
    expect(outcome.handed_over).toBe(true);
    expect(run.state).toBe('待人工处理');
    // 绝不本地标成功：步骤状态为 failed，失败证据句留在记录里
    expect(outcome.step?.status).toBe('failed');
    expect(outcome.step?.error_class).toBe('server');
    expect(outcome.step?.evidence_span).toBe('HTTP 503 upstream unavailable');
    expect(outcome.failure?.raw_body).toBe('{"error":"upstream unavailable"}');
  });

  it('转「待人工处理」的状态变更也进事件流，带失败错误码', async () => {
    const run = makeRun('已登记');
    const { sink, events } = collectingSink();
    const runner = new StepRunner({ sink, sleep: async () => undefined, clock: fakeClock() });

    await runner.run(run, COLLECT, () => {
      throw new StepFailure({
        kind: 'network',
        error_code: 'OUTBOUND_NETWORK_ERROR',
        evidence_span: '连接失败：ECONNREFUSED',
      });
    });

    const changed = events.filter((e) => e.type === 'run.state_changed');
    expect(changed).toHaveLength(1);
    expect(changed[0].payload?.from).toBe('已登记');
    expect(changed[0].payload?.to).toBe('待人工处理');
    expect(changed[0].payload?.error_code).toBe('OUTBOUND_NETWORK_ERROR');
  });

  it('跳步执行被拒：压根不执行，状态不变', async () => {
    const run = makeRun('结果已产出');
    let calls = 0;
    const runner = new StepRunner({ clock: fakeClock() });

    const outcome = await runner.run(run, COLLECT, () => {
      calls += 1;
    });

    expect(calls).toBe(0);
    expect(outcome.skipped).toBe(true);
    expect(outcome.failure?.error_code).toBe(STEP_ERROR_CODES.ORDER_VIOLATION);
    expect(run.state).toBe('结果已产出');
    expect(run.steps).toHaveLength(0);
  });

  it('失败不留证据句时，转人工处理被状态机拦下（状态不变）', async () => {
    const run = makeRun('已登记');
    const runner = new StepRunner({ clock: fakeClock() });
    const outcome = await runner.run(run, COLLECT, () => {
      throw new StepFailure({ kind: 'client', error_code: 'OUTBOUND_CLIENT_ERROR' });
    });
    // 错误码在，转待人工处理成立；证据句为空也不静默改状态之外的任何结论
    expect(outcome.handed_over).toBe(true);
    expect(run.state).toBe('待人工处理');
    expect(outcome.step?.evidence_span).toBeNull();
  });
});
