import { describe, expect, it } from 'vitest';

import {
  DEGRADE_TEXT_CONFIG,
  DEGRADE_TEXT_PRIVACY,
  DEGRADE_TEXT_SCHEMA,
  DEGRADE_TEXT_UNREACHABLE,
  ModelGateway,
  MODEL_ENV_KEYS,
  buildChatRequestBody,
  buildUserContent,
  digestOf,
  endpointHostOf,
  extractContentText,
  joinModelUrl,
  redactModelSecret,
  resolveModelConfig,
  type AttributionInput,
  type ModelFetch,
  type ModelHttpRequestInit,
} from '../../src/model/gateway.ts';
import {
  ATTRIBUTION_JSON_SCHEMA,
  FAILURE_CATEGORIES,
  parseAttributionContent,
  validateAgainstSchema,
  type JsonSchema,
} from '../../src/model/schema.ts';
import { MODEL_ERROR_CODES } from '../../src/core/codes.ts';

/**
 * 失败归因模型网关测试。
 *
 * 替身只存在于本文件：`fetchImpl` 注入一个按 OpenAI-compatible 约定回包的
 * 本地函数；`src/model/` 下没有任何针对替身的分支判断
 * （任务 36 用 `grep -rn 'localhost\|127.0.0.1' src/model/` 守这条线）。
 *
 * 真实院内模型网关端点本轮**未实连**：这里验证的是协议实现自洽
 * 与错误语义，不是端点可达性。
 */

interface CapturedCall {
  url: string;
  init: ModelHttpRequestInit;
}

interface StubOptions {
  /** 每次调用依次返回的响应（用完则重复最后一个） */
  responses: Array<{ status: number; body: string }>;
  /** 直接抛错（模拟连接失败） */
  throwOn?: 'network' | 'hang';
}

/** 记录每次调用的 URL / 请求头 / 请求体，并按脚本回包 */
function stubFetch(options: StubOptions): { impl: ModelFetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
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
    return Promise.resolve({
      status: response.status,
      text: () => Promise.resolve(response.body),
    });
  };
  return { impl, calls };
}

/** 造一条合规的 OpenAI-compatible 响应 */
function chatResponse(content: string, status = 200): { status: number; body: string } {
  return {
    status,
    body: JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      model: 'hospital-llm',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 128, completion_tokens: 42, total_tokens: 170 },
    }),
  };
}

const SAMPLE_INPUT: AttributionInput = {
  specimen_no: 'SP-20261209-0007',
  analyzer_model: 'AU6800',
  step_name: '回传',
  alarm_text: 'ERROR 1023: communication timeout after 3 retries, link to LIS lost',
  vendor_error_code: 'E1023',
  retries: 3,
  elapsed_ms: 42000,
  rule_hint: 'R7 结果已审核待回传',
};

/** 造网关（凭据位从环境变量读，测试注入替身 fetch） */
function makeGateway(impl: ModelFetch, overrides: Record<string, unknown> = {}) {
  return new ModelGateway({
    baseUrl: 'https://llm-gw.internal.example/v1',
    model: 'hospital-llm',
    apiKey: 'test-key-placeholder-9f3a',
    timeoutMs: 5000,
    fetchImpl: impl,
    sleep: () => Promise.resolve(),
    clock: () => '2026-12-09T10:00:00.000Z',
    ...overrides,
  });
}

describe('ModelGateway · 正常结构化响应', () => {
  it('解析结构化输出并给出受控类别、证据句与置信度', async () => {
    const content = JSON.stringify({
      failure_category: 'comm_lost',
      confidence: 0.86,
      evidence_span: 'communication timeout after 3 retries, link to LIS lost',
      human_hint: '检查 LIS 侧接口进程与交换机链路，确认后重试该批回传',
    });
    const { impl, calls } = stubFetch({ responses: [chatResponse(content)] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(result.validated).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.error_code).toBeNull();
    expect(result.attribution.failure_category).toBe('comm_lost');
    expect(result.attribution.confidence).toBeCloseTo(0.86);
    expect(result.attribution.evidence_span).toContain('communication timeout');
    expect(result.attribution.human_hint).toContain('LIS');
    expect(calls).toHaveLength(1);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0].error_code).toBeNull();
    expect(result.attempts[0].http_status).toBe(200);
  });

  it('请求体符合 OpenAI-compatible 约定（chat/completions + JSON Schema）', async () => {
    const content = JSON.stringify({
      failure_category: 'reagent_exhausted',
      confidence: 0.7,
      evidence_span: 'reagent R2 buffer empty',
      human_hint: '补充试剂后重跑该标本',
    });
    const { impl, calls } = stubFetch({ responses: [chatResponse(content)] });
    const gateway = makeGateway(impl);

    await gateway.attribute(SAMPLE_INPUT);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://llm-gw.internal.example/v1/chat/completions');
    expect(calls[0].init.method).toBe('POST');

    const headers = calls[0].init.headers;
    expect(headers.Authorization).toBe('Bearer test-key-placeholder-9f3a');
    expect(headers['Content-Type']).toContain('application/json');

    const body = JSON.parse(calls[0].init.body as string) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
      response_format: {
        type: string;
        json_schema: { name: string; strict: boolean; schema: { required: string[] } };
      };
      temperature: number;
    };
    expect(body.model).toBe('hospital-llm');
    expect(body.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(body.messages[0].content).toContain('unknown');
    expect(body.messages[1].content).toContain('SP-20261209-0007');
    expect(body.response_format.type).toBe('json_schema');
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.response_format.json_schema.schema.required).toEqual([
      'failure_category',
      'confidence',
      'evidence_span',
      'human_hint',
    ]);
    expect(body.temperature).toBe(0);
  });

  it('请求材料含全部现场字段（标本号 / 仪器型号 / 步骤名 / 告警原文 / 厂商错误码 / 重试次数 / 耗时 / 规则提示）', () => {
    const content = buildUserContent(SAMPLE_INPUT);
    expect(content).toContain('SP-20261209-0007');
    expect(content).toContain('AU6800');
    expect(content).toContain('回传');
    expect(content).toContain('communication timeout');
    expect(content).toContain('E1023');
    expect(content).toContain('"retries": 3');
    expect(content).toContain('"elapsed_ms": 42000');
    expect(content).toContain('R7');
  });

  it('审计元数据不含 api_key，且只留端点主机名', async () => {
    const content = JSON.stringify({
      failure_category: 'comm_lost',
      confidence: 0.5,
      evidence_span: 'link to LIS lost',
      human_hint: '联系信息科核对接口进程',
    });
    const { impl } = stubFetch({ responses: [chatResponse(content)] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);
    const auditText = JSON.stringify(result.audit);

    expect(auditText).not.toContain('test-key-placeholder-9f3a');
    expect(auditText).not.toContain('Bearer');
    expect(result.audit.endpoint_host).toBe('llm-gw.internal.example');
    expect(result.audit.endpoint_host).not.toContain('/v1');
    expect(result.audit.model).toBe('hospital-llm');
    expect(result.audit.request_seq).toBe(1);
    expect(result.audit.parsed).toBe(true);
    expect(result.audit.attempts).toBe(1);
    expect(result.audit.elapsed_ms).toBeGreaterThanOrEqual(0);
    // 输入只落哈希，不落告警原文
    expect(auditText).not.toContain('communication timeout');
    expect(result.audit.input_digest).toMatch(/^[0-9a-f]{16}$/);
  });

  it('端点回显的密钥会被脱敏，不进证据句', async () => {
    const body = JSON.stringify({
      error: { message: 'invalid key test-key-placeholder-9f3a' },
    });
    const { impl } = stubFetch({ responses: [{ status: 401, body }] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(result.error_code).toBe(MODEL_ERROR_CODES.CLIENT_ERROR);
    expect(JSON.stringify(result)).not.toContain('test-key-placeholder-9f3a');
    expect(result.attempts[0].evidence_span).toContain('***');
  });
});

describe('ModelGateway · 结构校验失败重试与降级', () => {
  it('类别不在受控枚举内 → 重试 1 次后降级为 unknown', async () => {
    const bad = JSON.stringify({
      failure_category: 'disk_full',
      confidence: 0.9,
      evidence_span: 'link to LIS lost',
      human_hint: '清磁盘',
    });
    const { impl, calls } = stubFetch({ responses: [chatResponse(bad)] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(calls).toHaveLength(2); // 首次 + 解析失败重试 1 次
    expect(result.validated).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.error_code).toBe(MODEL_ERROR_CODES.SCHEMA_INVALID);
    expect(result.attribution.failure_category).toBe('unknown');
    expect(result.attribution.confidence).toBe(0);
    expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_SCHEMA);
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0].error_code).toBe(MODEL_ERROR_CODES.SCHEMA_INVALID);
    expect(result.attempts[1].error_code).toBe(MODEL_ERROR_CODES.SCHEMA_INVALID);
  });

  it('缺必填字段 → 判不合格并降级', async () => {
    const bad = JSON.stringify({
      failure_category: 'comm_lost',
      confidence: 0.8,
    });
    const { impl, calls } = stubFetch({ responses: [chatResponse(bad)] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(calls).toHaveLength(2);
    expect(result.error_code).toBe(MODEL_ERROR_CODES.SCHEMA_INVALID);
    expect(result.attribution.failure_category).toBe('unknown');
    expect(result.attempts[0].evidence_span).toContain('缺必填字段');
  });

  it('置信度越界 → 判不合格并降级', async () => {
    const bad = JSON.stringify({
      failure_category: 'comm_lost',
      confidence: 1.7,
      evidence_span: 'link to LIS lost',
      human_hint: '看链路',
    });
    const { impl } = stubFetch({ responses: [chatResponse(bad)] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(result.error_code).toBe(MODEL_ERROR_CODES.SCHEMA_INVALID);
    expect(result.attempts[0].evidence_span).toContain('大于上限');
  });

  it('content 不是 JSON → 判响应无效并降级', async () => {
    const { impl, calls } = stubFetch({ responses: [chatResponse('这不是 JSON')] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(calls).toHaveLength(2);
    expect(result.error_code).toBe(MODEL_ERROR_CODES.RESPONSE_INVALID);
    expect(result.attribution.failure_category).toBe('unknown');
    expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_SCHEMA);
  });

  it('choices 结构异常 → 判响应无效并降级', async () => {
    const { impl } = stubFetch({
      responses: [{ status: 200, body: JSON.stringify({ id: 'x', object: 'chat.completion' }) }],
    });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(result.error_code).toBe(MODEL_ERROR_CODES.RESPONSE_INVALID);
    expect(result.attempts[0].evidence_span).toContain('choices');
    expect(result.attribution.failure_category).toBe('unknown');
  });

  it('模型重试后给出合规输出 → 按模型结论入库', async () => {
    const bad = JSON.stringify({ failure_category: 'comm_lost' });
    const good = JSON.stringify({
      failure_category: 'comm_lost',
      confidence: 0.72,
      evidence_span: 'link to LIS lost',
      human_hint: '联系信息科核对 LIS 接口进程',
    });
    const { impl, calls } = stubFetch({ responses: [chatResponse(bad), chatResponse(good)] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(calls).toHaveLength(2);
    expect(result.validated).toBe(true);
    expect(result.degraded).toBe(false);
    expect(result.attribution.failure_category).toBe('comm_lost');
    expect(result.attempts[0].error_code).toBe(MODEL_ERROR_CODES.SCHEMA_INVALID);
    expect(result.attempts[1].error_code).toBeNull();
  });
});

describe('ModelGateway · 端点不可达与错误分级', () => {
  it('5xx → 退避重试（最多 2 次）后降级，不静默改数据', async () => {
    const { impl, calls } = stubFetch({ responses: [{ status: 500, body: 'boom' }] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(calls).toHaveLength(3); // 首次 + 2 次退避重试
    expect(result.degraded).toBe(true);
    expect(result.error_code).toBe(MODEL_ERROR_CODES.SERVER_ERROR);
    expect(result.attribution.failure_category).toBe('unknown');
    expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_UNREACHABLE);
    expect(result.attempts.map((a) => a.backoff_ms)).toEqual([500, 1000, 0]);
  });

  it('4xx → 不重试，直接降级', async () => {
    const { impl, calls } = stubFetch({ responses: [{ status: 400, body: 'bad request' }] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(calls).toHaveLength(1);
    expect(result.error_code).toBe(MODEL_ERROR_CODES.CLIENT_ERROR);
    expect(result.degraded).toBe(true);
    expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_UNREACHABLE);
  });

  it('429 限流 → 归为请求被拒，不重试', async () => {
    const { impl, calls } = stubFetch({ responses: [{ status: 429, body: 'slow down' }] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(calls).toHaveLength(1);
    expect(result.error_code).toBe(MODEL_ERROR_CODES.CLIENT_ERROR);
  });

  it('连接失败 → 降级为「未归因（模型不可达）」', async () => {
    const { impl, calls } = stubFetch({ responses: [], throwOn: 'network' });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(calls.length).toBeGreaterThan(0);
    expect(result.error_code).toBe(MODEL_ERROR_CODES.NETWORK_ERROR);
    expect(result.degraded).toBe(true);
    expect(result.attribution.failure_category).toBe('unknown');
    expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_UNREACHABLE);
  });

  it('请求超时 → 归超时错并降级', async () => {
    const { impl } = stubFetch({ responses: [], throwOn: 'hang' });
    const gateway = makeGateway(impl, { timeoutMs: 10 });

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(result.error_code).toBe(MODEL_ERROR_CODES.TIMEOUT);
    expect(result.degraded).toBe(true);
    expect(result.attempts[0].evidence_span).toContain('请求超时');
  });

  it('未配置端点或模型名 → 不发请求，直接诚实降级', async () => {
    const { impl, calls } = stubFetch({ responses: [chatResponse('{}')] });
    const gateway = makeGateway(impl, { baseUrl: '', model: '' });

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(calls).toHaveLength(0);
    expect(result.error_code).toBe(MODEL_ERROR_CODES.CONFIG_MISSING);
    expect(result.attribution.failure_category).toBe('unknown');
    expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_CONFIG);
  });

  it('材料里混进患者标识 → 拒发，不外传', async () => {
    const { impl, calls } = stubFetch({ responses: [chatResponse('{}')] });
    const gateway = makeGateway(impl);
    const leaky: AttributionInput = { ...SAMPLE_INPUT, rule_hint: 'R7 患者住院号 12345678' };

    const result = await gateway.attribute(leaky);

    expect(calls).toHaveLength(0);
    expect(result.error_code).toBe(MODEL_ERROR_CODES.PRIVACY_VIOLATION);
    expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_PRIVACY);
  });
});

describe('ModelGateway · 结论边界', () => {
  it('归因结果只带元信息，不含任何业务状态推进字段', async () => {
    const content = JSON.stringify({
      failure_category: 'comm_lost',
      confidence: 0.8,
      evidence_span: 'link to LIS lost',
      human_hint: '看链路',
    });
    const { impl } = stubFetch({ responses: [chatResponse(content)] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    // 模型输出不得推进「是否回传」「危急值是否确认」——那是规则与人工签字的事
    expect(Object.keys(result.attribution).sort()).toEqual([
      'confidence',
      'evidence_span',
      'failure_category',
      'human_hint',
    ]);
    expect(result).not.toHaveProperty('state');
    expect(result).not.toHaveProperty('verdict');
    expect(result).not.toHaveProperty('receipt_no');
  });

  it('模型不可达与「模型不确定」是两回事：前者提示未归因，后者保留 unknown', async () => {
    const unknownButDecided = JSON.stringify({
      failure_category: 'unknown',
      confidence: 0.2,
      evidence_span: 'E1023',
      human_hint: '厂商告警语义不明，请查该型号手册',
    });
    const { impl } = stubFetch({ responses: [chatResponse(unknownButDecided)] });
    const gateway = makeGateway(impl);

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(result.degraded).toBe(false);
    expect(result.attribution.failure_category).toBe('unknown');
    expect(result.attribution.human_hint).not.toBe(DEGRADE_TEXT_UNREACHABLE);
  });
});

describe('模型配置与工具函数', () => {
  it('环境变量缺项时列出缺项、超时走默认值', () => {
    const resolved = resolveModelConfig({});
    expect(resolved.missing).toContain(MODEL_ENV_KEYS.baseUrl);
    expect(resolved.missing).toContain(MODEL_ENV_KEYS.model);
    expect(resolved.timeoutMs).toBe(60_000);

    const full = resolveModelConfig({
      MODEL_BASE_URL: 'https://llm-gw.internal.example/v1',
      MODEL_API_KEY: 'test-key-abc',
      MODEL_NAME: 'hospital-llm',
      MODEL_TIMEOUT_MS: '1500',
    });
    expect(full.missing).toHaveLength(0);
    expect(full.timeoutMs).toBe(1500);
    expect(full.apiKey).toBe('test-key-abc');
  });

  it('超时取值非法时按默认值兜底并记进缺项清单', () => {
    const resolved = resolveModelConfig({
      MODEL_BASE_URL: 'https://llm-gw.internal.example/v1',
      MODEL_NAME: 'hospital-llm',
      MODEL_TIMEOUT_MS: 'abc',
    });
    expect(resolved.timeoutMs).toBe(60_000);
    expect(resolved.missing.join()).toContain('MODEL_TIMEOUT_MS');
  });

  it('从环境变量构造网关，凭据不进审计元数据', async () => {
    const content = JSON.stringify({
      failure_category: 'sample_coagulated',
      confidence: 0.4,
      evidence_span: 'clot detected in tube',
      human_hint: '重新采集该标本',
    });
    const { impl } = stubFetch({ responses: [chatResponse(content)] });
    const gateway = ModelGateway.fromEnv(
      {
        MODEL_BASE_URL: 'https://llm-gw.internal.example/v1',
        MODEL_API_KEY: 'test-env-secret-1234',
        MODEL_NAME: 'hospital-llm',
      },
      { fetchImpl: impl, sleep: () => Promise.resolve() },
    );

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(result.validated).toBe(true);
    expect(JSON.stringify(result.audit)).not.toContain('test-env-secret-1234');
    expect(result.audit.model).toBe('hospital-llm');
  });

  it('URL 拼接与主机名派生', () => {
    expect(joinModelUrl('https://gw.example/v1/')).toBe('https://gw.example/v1/chat/completions');
    expect(joinModelUrl('https://gw.example/v1')).toBe('https://gw.example/v1/chat/completions');
    expect(endpointHostOf('https://llm-gw.internal.example/v1')).toBe('llm-gw.internal.example');
    expect(endpointHostOf('not-a-url')).toBe('');
  });

  it('密钥脱敏', () => {
    expect(redactModelSecret('key is test-key-1234 here', 'test-key-1234')).toBe('key is *** here');
    expect(redactModelSecret('nothing', undefined)).toBe('nothing');
  });

  it('输入摘要哈希：同输入同哈希、不同输入不同哈希', () => {
    expect(digestOf('abc')).toBe(digestOf('abc'));
    expect(digestOf('abc')).not.toBe(digestOf('abd'));
    expect(digestOf('abc')).toHaveLength(16);
  });
});

describe('Schema 校验器', () => {
  it('按 schema 校验：枚举、范围、必填、附加字段', () => {
    const schema = ATTRIBUTION_JSON_SCHEMA as unknown as JsonSchema;

    expect(validateAgainstSchema(
      {
        failure_category: 'comm_lost',
        confidence: 0.5,
        evidence_span: 'x',
        human_hint: 'y',
      },
      schema,
    ).ok).toBe(true);

    const badEnum = validateAgainstSchema(
      {
        failure_category: 'not_in_enum',
        confidence: 0.5,
        evidence_span: 'x',
        human_hint: 'y',
      },
      schema,
    );
    expect(badEnum.ok).toBe(false);

    const extra = validateAgainstSchema(
      {
        failure_category: 'comm_lost',
        confidence: 0.5,
        evidence_span: 'x',
        human_hint: 'y',
        surprise: 1,
      },
      schema,
    );
    expect(extra.ok).toBe(false);
  });

  it('受控类别集合就是六个，多一个少一个都不行', () => {
    expect([...FAILURE_CATEGORIES]).toEqual([
      'comm_lost',
      'barcode_mismatch',
      'sample_cup_config',
      'reagent_exhausted',
      'sample_coagulated',
      'unknown',
    ]);
  });

  it('解析 content：JSON 但结构不合规也要判不合格', () => {
    const parsed = parseAttributionContent(JSON.stringify({ failure_category: 'unknown' }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.kind).toBe('schema');
      expect(parsed.issues.length).toBeGreaterThan(0);
    }
  });

  it('请求体构造只走 OpenAI-compatible 一种协议', () => {
    const body = buildChatRequestBody('m', 'sys', 'usr') as {
      response_format: { type: string };
    };
    expect(body.response_format.type).toBe('json_schema');
  });
});
