import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEGRADE_TEXT_PRIVACY,
  DEGRADE_TEXT_UNREACHABLE,
  ModelGateway,
  type AttributionInput,
  type ModelFetch,
  type ModelHttpRequestInit,
} from '../../src/model/gateway.ts';
import {
  attributeWithDegrade,
  assertDegradeInvariants,
  buildDegradeLogEntry,
  checkDegradeCannotAdvance,
  checkRetryBudget,
  classifyDegrade,
  DEGRADE_CLASSES,
  DEGRADE_POLICIES,
  degradeAdvanceGuard,
  degradePolicy,
  MANUAL_CONFIRMATION_STATES,
  observeRetries,
  writebackRetryDecision,
  type DegradationOutcome,
} from '../../src/model/degrade.ts';
import { MODEL_DEGRADE_ERROR_CODES, MODEL_ERROR_CODES } from '../../src/core/codes.ts';
import { RunLogger } from '../../src/engine/logger.ts';
import { RunStore } from '../../src/engine/store.ts';
import { canNotifyCritical, pauseRun } from '../../src/engine/pause.ts';

/**
 * 模型不可达降级测试。
 *
 * 四条断言主线：
 * 1. **逐类不同处理**：连接失败 / 超时 / 5xx 退避重试 ≤2 次，4xx 一次都不多试，
 *    响应不可解析与结构校验失败各重试 1 次，未配置与含患者标识零外发；
 * 2. **降级不阻塞流水线**：退避用尽 → 关键词兜底 → 回传步骤照常按规则重试；
 * 3. **绝不推进需人工确认的状态**：标本挂在「危急值待确认」上时，
 *    出站 `/critical-values` 调用计数恒为 0，状态机两路都拒绝推进；
 * 4. **降级事件落运行日志**：级别 warn、带降级原因、患者标识不进日志。
 *
 * 模型端点本轮**未实连**：这里用 OpenAI-compatible 协议替身驱动网关，
 * 验证的是降级处置的自洽与流水线不被带停，不是端点可达性。
 */

const INPUT: AttributionInput = {
  specimen_no: 'SP-20261209-0007',
  analyzer_model: 'BC-6800',
  step_name: '回传',
  alarm_text: 'E-104 COMM TIMEOUT after 3 retries',
  vendor_error_code: 'E-104',
  retries: 3,
  elapsed_ms: 182000,
  rule_hint: 'R7 审核态通过，进入回传队列',
};

interface StubOptions {
  responses?: Array<{ status: number; body: string }>;
  throwOn?: 'network' | 'hang';
}

interface Stub {
  impl: ModelFetch;
  calls: number;
}

function stubFetch(options: StubOptions = {}): Stub {
  const responses = options.responses ?? [];
  const stub: Stub = {
    calls: 0,
    impl: (url: string, init: ModelHttpRequestInit) => {
      stub.calls += 1;
      if (options.throwOn === 'network') {
        return Promise.reject(new Error('ECONNREFUSED 10.0.0.1:9'));
      }
      if (options.throwOn === 'hang') {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const error = new Error('The operation was aborted');
            error.name = 'AbortError';
            reject(error);
          });
        });
      }
      const response = responses[Math.min(stub.calls - 1, responses.length - 1)];
      return Promise.resolve({
        status: response.status,
        text: () => Promise.resolve(response.body),
      });
    },
  };
  return stub;
}

function gatewayWith(stub: Stub, overrides: Record<string, unknown> = {}): ModelGateway {
  return new ModelGateway({
    baseUrl: 'https://llm-gw.internal.example/v1',
    model: 'lab-attribution-test',
    apiKey: 'test-key-placeholder-1234',
    fetchImpl: stub.impl,
    sleep: async () => {},
    ...overrides,
  });
}

const tempDirs: string[] = [];

function newStore(): RunStore {
  const dir = mkdtempSync(join(tmpdir(), 'lab-degrade-'));
  tempDirs.push(dir);
  let tick = 0;
  return new RunStore({
    rootDir: dir,
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

function newLogger(): RunLogger {
  const dir = mkdtempSync(join(tmpdir(), 'lab-degrade-log-'));
  tempDirs.push(dir);
  return new RunLogger({ rootDir: dir, clock: () => '2026-12-09T09:30:00.000Z' });
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** 造一条已到「结果已产出」的运行（危急值挂起的前置状态） */
function seedProducedRun(store: RunStore, runId: string, specimenNo: string): void {
  store.append({
    run_id: runId,
    type: 'run.created',
    payload: {
      specimen_no: specimenNo,
      order_no: `ORD${specimenNo.slice(-6)}`,
      analyzer_id: 'BC-6800',
      test_code: 'K',
      test_name: '血钾',
      result_value: '5.4',
      unit: 'mmol/L',
      ref_range: '3.9-6.1',
      abnormal_flag: 'H',
      result_status: 'F',
      result_version: 'v1',
      state: '已登记',
      source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
      timestamps: { queued_at: '2026-12-09T08:55:00Z', started_at: '2026-12-09T09:02:00Z', ended_at: null },
    },
  });
  let from = '已登记';
  for (const to of ['已收样', '已上机', '结果已产出'] as const) {
    store.append({
      run_id: runId,
      type: 'run.state_changed',
      payload: { from, to, actor: 'program', reason: '', error_code: '' },
    });
    from = to;
  }
}

describe('逐类不同处理：连接 / 超时 / 4xx / 5xx / 不可解析 / 结构校验 / 未配 / 隐私', () => {
  it('连接失败 → 网络类降级，指数退避重试 2 次（共 3 次尝试）', async () => {
    const stub = stubFetch({ throwOn: 'network' });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT);

    expect(outcome.degrade_class).toBe(DEGRADE_CLASSES.NETWORK_UNREACHABLE);
    expect(stub.calls).toBe(3);
    expect(outcome.retries).toBe(2);
    expect(outcome.retry_budget.transport).toBe(2);
    expect(outcome.within_budget).toBe(true);
    expect(outcome.resolved.error_code).toBe(MODEL_ERROR_CODES.NETWORK_ERROR);
    expect(outcome.resolved.display).toBe(DEGRADE_TEXT_UNREACHABLE);
  });

  it('读超时 → 超时类降级，同样退避重试 2 次', async () => {
    const stub = stubFetch({ throwOn: 'hang' });
    const outcome = await attributeWithDegrade(gatewayWith(stub, { timeoutMs: 10 }), INPUT);

    expect(outcome.degrade_class).toBe(DEGRADE_CLASSES.TIMEOUT);
    expect(stub.calls).toBe(3);
    expect(outcome.resolved.error_code).toBe(MODEL_ERROR_CODES.TIMEOUT);
  });

  it('4xx 请求被拒 → 不重试，一次都不多试', async () => {
    const stub = stubFetch({ responses: [{ status: 401, body: 'invalid api key' }] });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT);

    expect(outcome.degrade_class).toBe(DEGRADE_CLASSES.CLIENT_REJECTED);
    expect(stub.calls).toBe(1);
    expect(outcome.retries).toBe(0);
    expect(outcome.retry_budget.transport).toBe(0);
    expect(outcome.resolved.error_code).toBe(MODEL_ERROR_CODES.CLIENT_ERROR);
    expect(outcome.resolved.display).toBe(DEGRADE_TEXT_UNREACHABLE);
  });

  it('5xx 服务异常 → 指数退避重试 2 次（共 3 次尝试）', async () => {
    const stub = stubFetch({ responses: [{ status: 503, body: 'upstream unavailable' }] });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT);

    expect(outcome.degrade_class).toBe(DEGRADE_CLASSES.SERVER_ERROR);
    expect(stub.calls).toBe(3);
    expect(outcome.retries).toBe(2);
    expect(outcome.resolved.error_code).toBe(MODEL_ERROR_CODES.SERVER_ERROR);
  });

  it('响应不可解析 → 解析重试 1 次（共 2 次尝试），不计入传输层重试', async () => {
    const stub = stubFetch({ responses: [{ status: 200, body: '这不是 JSON' }] });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT);

    expect(outcome.degrade_class).toBe(DEGRADE_CLASSES.RESPONSE_UNPARSABLE);
    expect(stub.calls).toBe(2);
    expect(outcome.retry_budget.parse).toBe(1);
    expect(outcome.retry_budget.transport).toBe(0);
    expect(outcome.resolved.error_code).toBe(MODEL_ERROR_CODES.RESPONSE_INVALID);
  });

  it('结构校验失败 → 解析重试 1 次，不合规的输出不入库', async () => {
    const stub = stubFetch({
      responses: [
        {
          status: 200,
          body: JSON.stringify({
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    failure_category: 'not_a_controlled_category',
                    confidence: 0.9,
                    evidence_span: 'E-104',
                    human_hint: '查网线',
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          }),
        },
      ],
    });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT);

    expect(outcome.degrade_class).toBe(DEGRADE_CLASSES.SCHEMA_INVALID);
    expect(stub.calls).toBe(2);
    expect(outcome.resolved.error_code).toBe(MODEL_ERROR_CODES.SCHEMA_INVALID);
    expect(outcome.resolved.failure_category).toBe('unknown');
  });

  it('未配置模型端点 → 零外发', async () => {
    const stub = stubFetch();
    const gateway = new ModelGateway({ baseUrl: '', model: '', fetchImpl: stub.impl });
    const outcome = await attributeWithDegrade(gateway, INPUT);

    expect(outcome.degrade_class).toBe(DEGRADE_CLASSES.NOT_CONFIGURED);
    expect(stub.calls).toBe(0);
    expect(outcome.resolved.error_code).toBe(MODEL_ERROR_CODES.CONFIG_MISSING);
  });

  it('材料含患者标识 → 零外发、拒发，且不走关键词兜底', async () => {
    const stub = stubFetch();
    const tainted = { ...INPUT, alarm_text: '条码不匹配 住院号 000123 张某某' };
    const outcome = await attributeWithDegrade(gatewayWith(stub), tainted);

    expect(outcome.degrade_class).toBe(DEGRADE_CLASSES.PRIVACY_BLOCKED);
    expect(stub.calls).toBe(0);
    expect(outcome.resolved.error_code).toBe(MODEL_ERROR_CODES.PRIVACY_VIOLATION);
    expect(outcome.resolved.display).toBe(DEGRADE_TEXT_PRIVACY);
    // 隐私类不拿原文做关键词兜底：材料本身就是脏的
    expect(degradePolicy(DEGRADE_CLASSES.PRIVACY_BLOCKED).keywordFallback).toBe(false);
    expect(outcome.handled_by).toBe('manual_review');
  });

  it('处置口径表：八类齐全，重试上限与「不重试」的类写死在表里', () => {
    const classes = Object.values(DEGRADE_CLASSES);
    expect(classes).toHaveLength(8);
    for (const cls of classes) {
      const policy = DEGRADE_POLICIES[cls];
      expect(policy.label.length).toBeGreaterThan(0);
      expect(policy.logEvent.startsWith('model.degraded.')).toBe(true);
      expect(policy.escalateToManual).toBe(true);
    }
    // 4xx 不重试；传输类退避 ≤2 次；解析类只重试 1 次
    expect(DEGRADE_POLICIES[DEGRADE_CLASSES.CLIENT_REJECTED].transportRetries).toBe(0);
    expect(DEGRADE_POLICIES[DEGRADE_CLASSES.NETWORK_UNREACHABLE].transportRetries).toBe(2);
    expect(DEGRADE_POLICIES[DEGRADE_CLASSES.TIMEOUT].transportRetries).toBe(2);
    expect(DEGRADE_POLICIES[DEGRADE_CLASSES.SERVER_ERROR].transportRetries).toBe(2);
    expect(DEGRADE_POLICIES[DEGRADE_CLASSES.RESPONSE_UNPARSABLE].parseRetries).toBe(1);
    expect(DEGRADE_POLICIES[DEGRADE_CLASSES.SCHEMA_INVALID].parseRetries).toBe(1);
  });

  it('重试预算核对：超出处置口径当场报出来', async () => {
    const stub = stubFetch({ responses: [{ status: 503, body: 'upstream unavailable' }] });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT);
    expect(outcome.within_budget).toBe(true);

    const over = checkRetryBudget([
      { attempt: 1, at: '2026-12-09T09:00:00.000Z', http_status: 503, error_code: MODEL_ERROR_CODES.SERVER_ERROR, evidence_span: 'HTTP 503', elapsed_ms: 5, backoff_ms: 500 },
      { attempt: 2, at: '2026-12-09T09:00:01.000Z', http_status: 503, error_code: MODEL_ERROR_CODES.SERVER_ERROR, evidence_span: 'HTTP 503', elapsed_ms: 5, backoff_ms: 1000 },
      { attempt: 3, at: '2026-12-09T09:00:02.000Z', http_status: 503, error_code: MODEL_ERROR_CODES.SERVER_ERROR, evidence_span: 'HTTP 503', elapsed_ms: 5, backoff_ms: 0 },
      { attempt: 4, at: '2026-12-09T09:00:03.000Z', http_status: 503, error_code: MODEL_ERROR_CODES.SERVER_ERROR, evidence_span: 'HTTP 503', elapsed_ms: 5, backoff_ms: 0 },
    ]);
    expect(over.within_budget).toBe(false);
    expect(over.violation).toContain('超出处置口径');
    expect(over.observed.transport).toBe(4);
  });

  it('观察到的重试次数：传输层与解析层分开数', async () => {
    const stub = stubFetch({ responses: [{ status: 503, body: 'upstream unavailable' }] });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT);
    const observed = observeRetries(outcome.result.attempts);

    expect(observed.transport).toBe(3);
    expect(observed.parse).toBe(0);
    expect(observed.total).toBe(3);
  });
});

describe('降级不阻塞流水线：关键词兜底 + 回传照常按规则重试', () => {
  it('退避用尽后关键词兜底命中，但不顶替主类别', async () => {
    const stub = stubFetch({ responses: [{ status: 503, body: 'upstream unavailable' }] });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT);

    expect(outcome.handled_by).toBe('keyword_fallback');
    expect(outcome.resolved.display).toBe(DEGRADE_TEXT_UNREACHABLE);
    expect(outcome.resolved.failure_category).toBe('unknown');
    expect(outcome.resolved.keyword_hint?.matched).toBe(true);
    expect(outcome.resolved.keyword_hint?.failure_category).toBe('comm_lost');
    // 流水线没被带停
    expect(outcome.pipeline_blocked).toBe(false);
    expect(outcome.writeback_retry_unaffected).toBe(true);
    expect(outcome.state_advancement).toBe('none');
  });

  it('关键词没命中 → 转人工，不编一个类别', async () => {
    const stub = stubFetch({ responses: [{ status: 503, body: 'upstream unavailable' }] });
    const outcome = await attributeWithDegrade(gatewayWith(stub), {
      ...INPUT,
      alarm_text: 'E-42 device internal fault',
    });

    expect(outcome.handled_by).toBe('manual_review');
    expect(outcome.resolved.failure_category).toBe('unknown');
    expect(outcome.resolved.needs_manual).toBe(true);
    expect(outcome.pipeline_blocked).toBe(false);
  });

  it('回传步骤的重试判定与模型无关：网络错照常重试、4xx 照常不重试', async () => {
    const stub = stubFetch({ throwOn: 'network' });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT);
    expect(outcome.degrade_class).toBe(DEGRADE_CLASSES.NETWORK_UNREACHABLE);

    expect(writebackRetryDecision('network', 1).retry).toBe(true);
    expect(writebackRetryDecision('network', 1).reason).toContain('不改变回传重试判定');
    expect(writebackRetryDecision('client', 1).retry).toBe(false);
    expect(writebackRetryDecision('server', 1).retry).toBe(true);
  });
});

describe('硬约束：模型输出绝不推进需人工确认的状态', () => {
  it('标本挂在「危急值待确认」上时，降级归因后出站调用计数仍为 0', async () => {
    const store = newStore();
    seedProducedRun(store, 'run-d1', 'LAB20261200001');
    pauseRun(store, 'run-d1', {
      wait_key: 'LAB20261200001:v1',
      threshold_source: '院内危急值清单 v2026.03 第 12 行：血钾 > 6.5 mmol/L',
      deadline_at: '2026-12-09T10:00:00Z',
      paused_at: '2026-12-09T09:30:00Z',
    });

    let criticalCalls = 0;
    const notify = (): boolean => {
      const record = store.get('run-d1');
      if (!record) return false;
      const gate = canNotifyCritical(record);
      if (!gate.ok) return false;
      criticalCalls += 1;
      return true;
    };

    const stub = stubFetch({ throwOn: 'network' });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT, {
      context: { run_id: 'run-d1', specimen_no: 'LAB20261200001', step_name: '危急值通知', state: '危急值待确认' },
    });

    // 出站闸门问不过 → 一次都不发
    expect(notify()).toBe(false);
    expect(criticalCalls).toBe(0);
    // 状态没有被降级路径动过
    expect(store.get('run-d1')?.state).toBe('危急值待确认');
    expect(outcome.state_advancement).toBe('none');
    expect(outcome.resolved.business_conclusion).toBeNull();
  });

  it('状态机两路都拒绝：程序推进被拒（ACTOR_NOT_ALLOWED）、人工推进缺签字被拒（CONFIRMATION_MISSING）', () => {
    const byProgram = checkDegradeCannotAdvance('危急值待确认', '危急值已通知', 'program');
    expect(byProgram.ok).toBe(false);
    expect(byProgram.error_code).toBe('ACTOR_NOT_ALLOWED');

    const byHuman = checkDegradeCannotAdvance('危急值待确认', '危急值已通知', 'human');
    expect(byHuman.ok).toBe(false);
    expect(byHuman.error_code).toBe('CONFIRMATION_MISSING');
  });

  it('推进守卫恒为「不允许」，且写明只有双人签字能解除', async () => {
    const stub = stubFetch({ throwOn: 'network' });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT, {
      context: { state: '危急值待确认' },
    });

    expect(outcome.advance_guard.allowed).toBe(false);
    expect(outcome.advance_guard.error_code).toBe(MODEL_DEGRADE_ERROR_CODES.OUTPUT_NOT_A_SIGNOFF);
    expect(outcome.advance_guard.message).toContain('双人核对签字');
    expect(MANUAL_CONFIRMATION_STATES).toContain('危急值待确认');
  });

  it('不变量自检：流水线被阻塞 / 状态被推进 / 归因产出业务结论，一律当场拦下', () => {
    const stub = stubFetch({ throwOn: 'network' });
    const base = { ...emptyOutcome() };

    expect(() => assertDegradeInvariants({ ...base, pipeline_blocked: true } as unknown as DegradationOutcome)).toThrow(
      MODEL_DEGRADE_ERROR_CODES.PIPELINE_BLOCKED,
    );
    expect(() =>
      assertDegradeInvariants({ ...base, state_advancement: '已回传' } as unknown as DegradationOutcome),
    ).toThrow(MODEL_DEGRADE_ERROR_CODES.STATE_ADVANCED);
    expect(() =>
      assertDegradeInvariants({
        ...base,
        resolved: { ...base.resolved, business_conclusion: '可以回传' },
      } as unknown as DegradationOutcome),
    ).toThrow(MODEL_DEGRADE_ERROR_CODES.OUTPUT_NOT_A_SIGNOFF);
  });
});

describe('降级事件落运行日志（warn + 降级原因）', () => {
  it('降级后落一条 warn 记录，带降级原因与处置提示', async () => {
    const logger = newLogger();
    const stub = stubFetch({ responses: [{ status: 503, body: 'upstream unavailable' }] });
    await attributeWithDegrade(gatewayWith(stub), INPUT, {
      logger,
      context: { run_id: 'RUN-0007', specimen_no: 'SP-20261209-0007', step_name: '回传', at: '2026-12-09T09:30:00.000Z' },
    });

    const { entries, skipped_lines } = logger.read();
    expect(skipped_lines).toBe(0);
    expect(entries).toHaveLength(1);
    expect(entries[0].level).toBe('warn');
    expect(entries[0].event).toBe('model.degraded.server');
    expect(entries[0].error_code).toBe(MODEL_ERROR_CODES.SERVER_ERROR);
    expect(entries[0].message).toContain(DEGRADE_TEXT_UNREACHABLE);
    expect(entries[0].message).toContain('模型服务异常');
    expect(entries[0].run_id).toBe('RUN-0007');
    expect(entries[0].specimen_no).toBe('SP-20261209-0007');
  });

  it('隐私类降级：患者标识不进日志（证据句整段丢弃）', async () => {
    const logger = newLogger();
    const stub = stubFetch();
    await attributeWithDegrade(gatewayWith(stub), { ...INPUT, alarm_text: '条码不匹配 住院号 000123' }, {
      logger,
      context: { run_id: 'RUN-0008', specimen_no: 'SP-20261209-0008' },
    });

    const { entries } = logger.read();
    expect(entries).toHaveLength(1);
    expect(entries[0].level).toBe('warn');
    expect(entries[0].event).toBe('model.degraded.privacy');
    expect(entries[0].evidence_span).toBe('');
    expect(entries[0].evidence_span).not.toContain('住院号');
    expect(entries[0].message).toContain('零外发');
  });

  it('没降级时不落日志', async () => {
    const logger = newLogger();
    const stub = stubFetch({
      responses: [
        {
          status: 200,
          body: JSON.stringify({
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    failure_category: 'comm_lost',
                    confidence: 0.92,
                    evidence_span: 'COMM TIMEOUT after 3 retries',
                    human_hint: '检查网线与交换机端口',
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          }),
        },
      ],
    });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT, { logger });

    expect(outcome.degrade_class).toBeNull();
    expect(outcome.handled_by).toBe('none');
    expect(outcome.log_entry).toBeNull();
    expect(logger.read().entries).toHaveLength(0);
  });

  it('降级分类：未降级返回 null，降级后按错误码归类', async () => {
    const stub = stubFetch({ responses: [{ status: 401, body: 'invalid api key' }] });
    const outcome = await attributeWithDegrade(gatewayWith(stub), INPUT);
    expect(classifyDegrade(outcome.result)).toBe(DEGRADE_CLASSES.CLIENT_REJECTED);

    const okStub = stubFetch({
      responses: [
        {
          status: 200,
          body: JSON.stringify({
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    failure_category: 'comm_lost',
                    confidence: 0.92,
                    evidence_span: 'COMM TIMEOUT',
                    human_hint: '查网线',
                  }),
                },
                finish_reason: 'stop',
              },
            ],
          }),
        },
      ],
    });
    const ok = await attributeWithDegrade(gatewayWith(okStub), INPUT);
    expect(classifyDegrade(ok.result)).toBeNull();
  });
});

describe('日志记录构造', () => {
  it('buildDegradeLogEntry 单独可用，字段与结构化运行日志对齐', () => {
    const entry = buildDegradeLogEntry(DEGRADE_CLASSES.TIMEOUT, {
      failure_category: 'unknown',
      display: DEGRADE_TEXT_UNREACHABLE,
      source: 'unreachable',
      confidence: 0,
      needs_manual: true,
      manual_reason: null,
      evidence_span: '请求超时（60000ms）',
      human_hint: '查网线',
      business_conclusion: null,
      keyword_hint: null,
      error_code: MODEL_ERROR_CODES.TIMEOUT,
      degrade_reason: DEGRADE_TEXT_UNREACHABLE,
    });

    expect(entry.event).toBe('model.degraded.timeout');
    // 级别由写入器统一置为 warn，构造层不带 level（免得两处各写一个口径）
    expect(Object.keys(entry)).not.toContain('level');
    expect(entry.error_code).toBe(MODEL_ERROR_CODES.TIMEOUT);
    expect(entry.message).toContain(DEGRADE_TEXT_UNREACHABLE);
  });
});

/** 造一个空结论（不变量自检用） */
function emptyOutcome(): DegradationOutcome {
  return {
    resolved: {
      failure_category: 'unknown',
      display: DEGRADE_TEXT_UNREACHABLE,
      source: 'unreachable',
      confidence: 0,
      needs_manual: true,
      manual_reason: null,
      evidence_span: '',
      human_hint: '',
      business_conclusion: null,
      keyword_hint: null,
      error_code: null,
      degrade_reason: DEGRADE_TEXT_UNREACHABLE,
    },
    degrade_class: DEGRADE_CLASSES.NETWORK_UNREACHABLE,
    handled_by: 'manual_review',
    retries: 0,
    retry_budget: { transport: 2, parse: 0 },
    within_budget: true,
    pipeline_blocked: false,
    state_advancement: 'none',
    writeback_retry_unaffected: true,
    degrade_reason: DEGRADE_TEXT_UNREACHABLE,
    advance_guard: degradeAdvanceGuard('危急值待确认', {
      failure_category: 'unknown',
      display: DEGRADE_TEXT_UNREACHABLE,
      source: 'unreachable',
      confidence: 0,
      needs_manual: true,
      manual_reason: null,
      evidence_span: '',
      human_hint: '',
      business_conclusion: null,
      keyword_hint: null,
      error_code: null,
      degrade_reason: DEGRADE_TEXT_UNREACHABLE,
    }),
    log_entry: null,
    result: {} as never,
  };
}
