import { describe, expect, it } from 'vitest';

import {
  DEGRADE_TEXT_CONFIG,
  DEGRADE_TEXT_PRIVACY,
  DEGRADE_TEXT_SCHEMA,
  DEGRADE_TEXT_UNREACHABLE,
  ModelGateway,
  type AttributionInput,
  type AttributionResult,
  type ModelFetch,
  type ModelHttpRequestInit,
} from '../../src/model/gateway.ts';
import {
  DEFAULT_MIN_CONFIDENCE,
  KEYWORD_FALLBACK_CATEGORIES,
  KEYWORD_FALLBACK_CONFIDENCE,
  KEYWORD_RULES,
  annotateFailure,
  keywordFallback,
  resolveAttribution,
  selectNeedsManual,
  toAttributionRow,
} from '../../src/model/fallback.ts';
import { FAILURE_CATEGORY_META, type Attribution } from '../../src/model/schema.ts';
import { MODEL_ERROR_CODES } from '../../src/core/codes.ts';
import { shouldRetryStep } from '../../src/engine/retry.ts';
import { checkTransition } from '../../src/engine/state-machine.ts';
import type { RunStep, SpecimenRun } from '../../src/core/types.ts';

/**
 * 失败归因兜底测试。
 *
 * 三条断言主线：
 * 1. **关键词只命中三类高置信类别**（杯位配置错、标本凝血刻意不覆盖）；
 * 2. **置信度不足一律归 unknown 并转人工**，不写回任何业务结论；
 * 3. **模型不可达显示「未归因（模型不可达）」**，与「模型给了但不确定」区分开，
 *    且兜底路径**不阻塞流水线**（回传步骤照常按规则重试）。
 *
 * 模型端点本轮**未实连**：这里用 OpenAI-compatible 协议替身驱动网关，
 * 验证的是归因结论的诚实性与流水线不被阻塞，不是端点可达性。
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
  responses: Array<{ status: number; body: string }>;
  throwOn?: 'network' | 'hang';
}

function stubFetch(options: StubOptions): { impl: ModelFetch; calls: unknown[] } {
  const calls: unknown[] = [];
  let index = 0;
  const impl: ModelFetch = (url: string, init: ModelHttpRequestInit) => {
    calls.push({ url, init });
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
    const response = options.responses[Math.min(index, options.responses.length - 1)];
    index += 1;
    return Promise.resolve({ status: response.status, text: () => Promise.resolve(response.body) });
  };
  return { impl, calls };
}

/** 把一条归因包成 OpenAI-compatible 响应信封 */
function envelope(attribution: Partial<Attribution>): string {
  const payload: Attribution = {
    failure_category: 'comm_lost',
    confidence: 0.92,
    evidence_span: 'COMM TIMEOUT after 3 retries',
    human_hint: '检查仪器与工作站之间的网线与交换机端口',
    ...attribution,
  };
  return JSON.stringify({
    id: 'chatcmpl-test',
    model: 'lab-attribution-test',
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(payload) }, finish_reason: 'stop' }],
  });
}

function gatewayWith(fetchImpl: ModelFetch, overrides: Record<string, unknown> = {}): ModelGateway {
  return new ModelGateway({
    baseUrl: 'https://llm-gw.internal.example/v1',
    model: 'lab-attribution-test',
    apiKey: 'test-key-placeholder-1234',
    fetchImpl,
    sleep: async () => {},
    ...overrides,
  });
}

/** 手工构造一条归因结果（测纯函数分支时不必真调网关） */
function fakeResult(overrides: Partial<AttributionResult> = {}): AttributionResult {
  const attribution: Attribution = {
    failure_category: 'comm_lost',
    confidence: 0.92,
    evidence_span: 'COMM TIMEOUT after 3 retries',
    human_hint: '检查网线与交换机端口',
  };
  return {
    attribution,
    validated: true,
    degraded: false,
    degrade_reason: null,
    error_code: null,
    audit: {
      model: 'lab-attribution-test',
      endpoint_host: 'llm-gw.internal.example',
      request_seq: 1,
      input_digest: '0123456789abcdef',
      elapsed_ms: 120,
      http_status: 200,
      parsed: true,
      attempts: 1,
      prompt_tokens: 128,
      completion_tokens: 42,
      total_tokens: 170,
    },
    attempts: [],
    ...overrides,
  };
}

describe('关键词兜底（只覆盖三类高置信类别）', () => {
  it('词表里的类别只有三类，且都在受控白名单内', () => {
    const categories = [...new Set(KEYWORD_RULES.map((rule) => rule.category))];
    expect(categories.sort()).toEqual(['barcode_mismatch', 'comm_lost', 'reagent_exhausted']);
    for (const category of categories) {
      expect(KEYWORD_FALLBACK_CATEGORIES).toContain(category);
    }
    // 受控类别共六个，关键词只覆盖其中三个 —— 杯位配置错与标本凝血刻意不覆盖
    expect(KEYWORD_FALLBACK_CATEGORIES).toHaveLength(3);
    expect(KEYWORD_FALLBACK_CATEGORIES).not.toContain('sample_cup_config');
    expect(KEYWORD_FALLBACK_CATEGORIES).not.toContain('sample_coagulated');
  });

  it('通信中断类告警命中 comm_lost，证据句逐字摘录原文', () => {
    const result = keywordFallback('E-104 COMM TIMEOUT after 3 retries');
    expect(result.matched).toBe(true);
    expect(result.failure_category).toBe('comm_lost');
    expect(result.confidence).toBe(KEYWORD_FALLBACK_CONFIDENCE);
    // 命中词条按原文大小写摘录（不改写）
    expect(result.matched_phrase).toBe('COMM TIMEOUT');
    expect(result.evidence_span).toContain('COMM TIMEOUT');
  });

  it('条码类告警命中 barcode_mismatch', () => {
    const result = keywordFallback('AU6800 barCode MISMATCH: sample id not found');
    expect(result.matched).toBe(true);
    expect(result.failure_category).toBe('barcode_mismatch');
  });

  it('试剂耗尽类告警命中 reagent_exhausted', () => {
    const result = keywordFallback('试剂余量不足，请及时更换');
    expect(result.matched).toBe(true);
    expect(result.failure_category).toBe('reagent_exhausted');
  });

  it('杯位配置错与标本凝血**不**兜底，一律归 unknown', () => {
    const cup = keywordFallback('样本杯位配置错误，cup position misconfigured');
    expect(cup.matched).toBe(false);
    expect(cup.failure_category).toBe('unknown');
    expect(cup.confidence).toBe(0);

    const clot = keywordFallback('标本凝血，sample clotted，吸样失败');
    expect(clot.matched).toBe(false);
    expect(clot.failure_category).toBe('unknown');
  });

  it('认不出的告警归 unknown，不猜类别', () => {
    const result = keywordFallback('E-42 device internal fault');
    expect(result.matched).toBe(false);
    expect(result.failure_category).toBe('unknown');
    expect(result.matched_phrase).toBeNull();
    expect(result.human_hint).toContain('请人工判断');
  });

  it('多条同时命中时取词条最长的那条（结果确定可复现）', () => {
    const result = keywordFallback('communication timeout caused by barcode mismatch');
    // "barcode mismatch"（15 字符）比 "communication timeout"（20 字符）短，
    // 最长的是 communication timeout —— 但两条都是通信/条码，取最长者
    expect(result.matched).toBe(true);
    expect(result.matched_phrase).toBe('communication timeout');
    expect(result.failure_category).toBe('comm_lost');
  });

  it('阈值高于关键词自带置信度时，命中也不算数', () => {
    const result = keywordFallback('COMM TIMEOUT', { minConfidence: 0.95 });
    expect(result.matched).toBe(false);
    expect(result.failure_category).toBe('unknown');
  });
});

describe('置信度低于阈值：一律归 unknown 并转人工', () => {
  it('模型给了 0.30 的结论 → 归 unknown、转人工、不写回业务结论', async () => {
    const stub = stubFetch({
      responses: [{ status: 200, body: envelope({ failure_category: 'comm_lost', confidence: 0.3 }) }],
    });
    const result = await gatewayWith(stub.impl).attribute(INPUT);
    const resolved = resolveAttribution(result, { alarm_text: INPUT.alarm_text });

    expect(resolved.failure_category).toBe('unknown');
    expect(resolved.display).toBe('未归因（置信度不足 0.30）');
    expect(resolved.source).toBe('low_confidence');
    expect(resolved.needs_manual).toBe(true);
    expect(resolved.manual_reason).toContain('低于阈值');
    expect(resolved.business_conclusion).toBeNull();
  });

  it('置信度恰好等于阈值即采信（默认 0.6）', () => {
    const resolved = resolveAttribution(
      fakeResult({ attribution: { failure_category: 'comm_lost', confidence: DEFAULT_MIN_CONFIDENCE, evidence_span: 'COMM TIMEOUT', human_hint: '查网线' } }),
      { alarm_text: 'COMM TIMEOUT' },
    );
    expect(resolved.source).toBe('model');
    expect(resolved.failure_category).toBe('comm_lost');
    expect(resolved.display).toBe(FAILURE_CATEGORY_META.comm_lost.label);
    expect(resolved.needs_manual).toBe(false);
  });

  it('阈值可配置：放宽到 0.2 后 0.30 的结论被采信', () => {
    const resolved = resolveAttribution(
      fakeResult({ attribution: { failure_category: 'comm_lost', confidence: 0.3, evidence_span: 'COMM TIMEOUT', human_hint: '查网线' } }),
      { alarm_text: 'COMM TIMEOUT', minConfidence: 0.2 },
    );
    expect(resolved.source).toBe('model');
    expect(resolved.failure_category).toBe('comm_lost');
  });

  it('低置信时关键词提示只进提示，不顶替主类别', () => {
    const resolved = resolveAttribution(
      fakeResult({ attribution: { failure_category: 'comm_lost', confidence: 0.3, evidence_span: 'COMM TIMEOUT', human_hint: '查网线' } }),
      { alarm_text: 'COMM TIMEOUT after 3 retries' },
    );
    expect(resolved.failure_category).toBe('unknown');
    expect(resolved.keyword_hint?.matched).toBe(true);
    expect(resolved.keyword_hint?.failure_category).toBe('comm_lost');
    expect(resolved.human_hint).toContain('通信中断');
  });
});

describe('模型不可达：显示「未归因（模型不可达）」，与 unknown 区分开', () => {
  it('连接失败 → 展示串为「未归因（模型不可达）」', async () => {
    const stub = stubFetch({ responses: [], throwOn: 'network' });
    const result = await gatewayWith(stub.impl).attribute(INPUT);
    const resolved = resolveAttribution(result, { alarm_text: INPUT.alarm_text });

    expect(result.degraded).toBe(true);
    expect(resolved.failure_category).toBe('unknown');
    expect(resolved.display).toBe(DEGRADE_TEXT_UNREACHABLE);
    expect(resolved.display).toBe('未归因（模型不可达）');
    expect(resolved.source).toBe('unreachable');
    expect(resolved.needs_manual).toBe(true);
    expect(resolved.business_conclusion).toBeNull();
  });

  it('请求超时 → 同样显示「未归因（模型不可达）」', async () => {
    const stub = stubFetch({ responses: [], throwOn: 'hang' });
    const result = await gatewayWith(stub.impl, { timeoutMs: 10 }).attribute(INPUT);
    const resolved = resolveAttribution(result, { alarm_text: INPUT.alarm_text });

    expect(result.error_code).toBe(MODEL_ERROR_CODES.TIMEOUT);
    expect(resolved.display).toBe(DEGRADE_TEXT_UNREACHABLE);
  });

  it('端点 5xx → 同样显示「未归因（模型不可达）」', async () => {
    const stub = stubFetch({ responses: [{ status: 503, body: 'upstream unavailable' }] });
    const result = await gatewayWith(stub.impl, { maxServerRetries: 0 }).attribute(INPUT);
    const resolved = resolveAttribution(result, { alarm_text: INPUT.alarm_text });

    expect(result.error_code).toBe(MODEL_ERROR_CODES.SERVER_ERROR);
    expect(resolved.display).toBe(DEGRADE_TEXT_UNREACHABLE);
  });

  it('模型自己说「未归因」时展示串是「未归因」，与不可达区分开', () => {
    const resolved = resolveAttribution(
      fakeResult({ attribution: { failure_category: 'unknown', confidence: 0.9, evidence_span: 'E-42', human_hint: '信息不足' } }),
      { alarm_text: 'E-42 device internal fault' },
    );
    expect(resolved.source).toBe('model');
    expect(resolved.display).toBe('未归因');
    expect(resolved.display).not.toBe(DEGRADE_TEXT_UNREACHABLE);
    expect(resolved.needs_manual).toBe(true);
  });

  it('模型输出未过结构校验 → 显示「未归因（模型输出未通过结构校验）」', async () => {
    const stub = stubFetch({ responses: [{ status: 200, body: '这不是 JSON' }] });
    const result = await gatewayWith(stub.impl, { maxParseRetries: 0 }).attribute(INPUT);
    const resolved = resolveAttribution(result, { alarm_text: INPUT.alarm_text });

    expect(resolved.source).toBe('schema');
    expect(resolved.display).toBe(DEGRADE_TEXT_SCHEMA);
    expect(resolved.display).not.toBe(DEGRADE_TEXT_UNREACHABLE);
  });

  it('未配置模型端点 → 显示「未归因（未配置模型端点）」', async () => {
    const result = await new ModelGateway({ baseUrl: '', model: '', fetchImpl: stubFetch({ responses: [] }).impl }).attribute(INPUT);
    const resolved = resolveAttribution(result, { alarm_text: INPUT.alarm_text });

    expect(resolved.source).toBe('config');
    expect(resolved.display).toBe(DEGRADE_TEXT_CONFIG);
  });

  it('材料含患者标识被拒发 → 显示「未归因（材料含患者标识，未发往模型端点）」', async () => {
    const result = await gatewayWith(stubFetch({ responses: [] }).impl).attribute({
      ...INPUT,
      alarm_text: '条码不匹配 住院号 000123 张某某',
    });
    const resolved = resolveAttribution(result, { alarm_text: '条码不匹配 住院号 000123 张某某' });

    expect(resolved.source).toBe('privacy');
    expect(resolved.display).toBe(DEGRADE_TEXT_PRIVACY);
    expect(resolved.business_conclusion).toBeNull();
  });
});

describe('兜底路径不阻塞流水线', () => {
  it('归因只挂元信息：步骤状态、错误分类、已试次数一个都不改', async () => {
    const stub = stubFetch({ responses: [], throwOn: 'network' });
    const result = await gatewayWith(stub.impl).attribute(INPUT);
    const resolved = resolveAttribution(result, { alarm_text: INPUT.alarm_text });

    const step: RunStep = {
      name: '回传',
      type: 'step.run',
      timestamps: { queued_at: '2026-12-09T09:00:00.000Z', started_at: '2026-12-09T09:00:01.000Z', ended_at: null },
      status: 'failed',
      error_class: 'network',
      evidence_span: 'HTTP 503 upstream unavailable',
    };
    const annotated = annotateFailure(step, resolved);

    expect(annotated.status).toBe('failed');
    expect(annotated.error_class).toBe('network');
    expect(annotated.evidence_span).toBe('HTTP 503 upstream unavailable');
    expect(annotated.timestamps).toEqual(step.timestamps);
    // 原对象未被改动
    expect(Object.keys(step)).not.toContain('attribution');
    expect(annotated.attribution.failure_category).toBe('unknown');
    expect(annotated.attribution.business_conclusion).toBeNull();
  });

  it('回传步骤照常按规则重试：归因不影响是否重试的判定', async () => {
    const stub = stubFetch({ responses: [], throwOn: 'network' });
    const result = await gatewayWith(stub.impl).attribute(INPUT);
    const resolved = resolveAttribution(result, { alarm_text: INPUT.alarm_text });

    // 归因不可达
    expect(shouldRetryStep('network', 1)).toBe(true);
    // 归因不可达（同一份归因结论，不改变重试口径）
    expect(shouldRetryStep('network', 1)).toBe(true);
    expect(resolved.source).toBe('unreachable');
    // 归因不推进任何状态：运行态仍是「回传中」
    expect(resolved.business_conclusion).toBeNull();
  });

  it('归因拿不到推进危急值状态的任何凭据', async () => {
    const stub = stubFetch({ responses: [], throwOn: 'network' });
    const result = await gatewayWith(stub.impl).attribute(INPUT);
    const resolved = resolveAttribution(result, { alarm_text: INPUT.alarm_text });

    // 危急值待确认 → 危急值已通知：须人工推进 + 双人核对签字
    const check = checkTransition('危急值待确认', '危急值已通知', {
      actor: 'human',
      // 归因只提供元信息，不提供任何确认凭据
      error_code: resolved.error_code,
      evidence_span: resolved.evidence_span,
    });
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.error_code).toBe('CONFIRMATION_MISSING');
    }
  });

  it('归因不推进运行状态：run 对象的状态字段不因归因而改变', async () => {
    const stub = stubFetch({ responses: [], throwOn: 'network' });
    const result = await gatewayWith(stub.impl).attribute(INPUT);
    const resolved = resolveAttribution(result, { alarm_text: INPUT.alarm_text });

    const run = { state: '回传中' } as SpecimenRun;
    annotateFailure(run, resolved);
    expect(run.state).toBe('回传中');
  });
});

describe('异常清单元信息', () => {
  it('转成一行：不可达时展示串与关键词提示都在', async () => {
    const stub = stubFetch({ responses: [], throwOn: 'network' });
    const result = await gatewayWith(stub.impl).attribute(INPUT);
    const resolved = resolveAttribution(result, { alarm_text: INPUT.alarm_text });

    const row = toAttributionRow(resolved);
    expect(row.failure_category).toBe('unknown');
    expect(row.failure_category_label).toBe('未归因（模型不可达）');
    expect(row.attribution_source).toBe('unreachable');
    expect(row.needs_manual).toBe(true);
    expect(row.keyword_hint).toContain('通信中断');
  });

  it('待人工判断的行可被筛出来', async () => {
    const stub = stubFetch({ responses: [], throwOn: 'network' });
    const result = await gatewayWith(stub.impl).attribute(INPUT);
    const rows = [
      toAttributionRow(resolveAttribution(result, { alarm_text: INPUT.alarm_text })),
      toAttributionRow(
        resolveAttribution(
          fakeResult({ attribution: { failure_category: 'comm_lost', confidence: 0.95, evidence_span: 'COMM TIMEOUT', human_hint: '查网线' } }),
          { alarm_text: 'COMM TIMEOUT' },
        ),
      ),
    ];
    expect(rows).toHaveLength(2);
    const manual = selectNeedsManual(rows);
    expect(manual).toHaveLength(1);
    expect(manual[0].failure_category_label).toBe('未归因（模型不可达）');
  });
});
