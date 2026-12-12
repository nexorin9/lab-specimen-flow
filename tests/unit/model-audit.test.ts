import { describe, expect, it, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ModelAuditLogger,
  buildAuditRecord,
  digestOf,
  parseUsageTokens,
  type ModelAuditMeta,
  type ModelAuditRecord,
} from '../../src/model/audit.ts';
import { ModelGateway, buildUserContent, type AttributionInput, type ModelFetch } from '../../src/model/gateway.ts';
import { RunStore } from '../../src/engine/store.ts';
import { MODEL_AUDIT_FILE } from '../../src/core/paths.ts';

/**
 * 模型调用审计测试。
 *
 * 替身只存在于本文件：`fetchImpl` 注入一个按 OpenAI-compatible 约定回包的本地函数。
 * 真实院内模型网关端点本轮**未实连** —— 这里验证的是协议实现自洽、审计字段齐备
 * 与凭据不落盘，不是端点可达性。
 */

const API_KEY = 'test-key-placeholder-9f3a';
const BASE_URL = 'https://llm-gw.internal.example/v1';
const MODEL = 'hospital-llm';

const tempDirs: string[] = [];

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lab-model-audit-'));
  tempDirs.push(dir);
  return dir;
}

function newLogger(dir?: string): ModelAuditLogger {
  let tick = 0;
  return new ModelAuditLogger({
    rootDir: dir ?? newDir(),
    clock: () => new Date(Date.UTC(2026, 11, 9, 10, 0, 0, tick++)).toISOString(),
  });
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** 造一条合规的 OpenAI-compatible 响应 */
function chatResponse(
  content: string,
  status = 200,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number },
): { status: number; body: string } {
  return {
    status,
    body: JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      model: MODEL,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      ...(usage ? { usage } : {}),
    }),
  };
}

/** 按脚本回包的 fetch 替身 */
function stubFetch(responses: Array<{ status: number; body: string }>): ModelFetch {
  let index = 0;
  return (_url: string, _init: unknown) => {
    const response = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return Promise.resolve({
      status: response.status,
      text: () => Promise.resolve(response.body),
    });
  };
}

const GOOD_CONTENT = JSON.stringify({
  failure_category: 'comm_lost',
  confidence: 0.86,
  evidence_span: 'communication timeout after 3 retries, link to LIS lost',
  human_hint: '检查 LIS 侧接口进程与交换机链路，确认后重试该批回传',
});

const SAMPLE_INPUT: AttributionInput = {
  specimen_no: 'SP-20261209-0007',
  run_id: 'RUN-0007',
  analyzer_model: 'AU6800',
  step_name: '回传',
  alarm_text: 'ERROR 1023: communication timeout after 3 retries, link to LIS lost',
  vendor_error_code: 'E1023',
  retries: 3,
  elapsed_ms: 42000,
  rule_hint: 'R7 结果已审核待回传',
};

/** 造网关（注入替身 fetch + 审计写入器） */
function makeGateway(impl: ModelFetch, auditLogger?: ModelAuditLogger): ModelGateway {
  return new ModelGateway({
    baseUrl: BASE_URL,
    model: MODEL,
    apiKey: API_KEY,
    timeoutMs: 5000,
    fetchImpl: impl,
    sleep: () => Promise.resolve(),
    clock: () => '2026-12-09T10:00:00.000Z',
    ...(auditLogger ? { auditLogger } : {}),
  });
}

describe('模型调用审计 · 元数据齐备', () => {
  it('每次调用落齐九项元数据（模型名 / 主机名 / 请求序号 / 摘要哈希 / 耗时 / tokens / HTTP 状态 / 解析结果 / 重试次数）', async () => {
    const logger = newLogger();
    const gateway = makeGateway(
      stubFetch([
        chatResponse(GOOD_CONTENT, 200, {
          prompt_tokens: 128,
          completion_tokens: 42,
          total_tokens: 170,
        }),
      ]),
      logger,
    );

    await gateway.attribute(SAMPLE_INPUT);

    const { records, skipped_lines } = logger.read();
    expect(skipped_lines).toBe(0);
    expect(records).toHaveLength(1);
    const record = records[0];

    expect(record.model).toBe(MODEL);
    expect(record.endpoint_host).toBe('llm-gw.internal.example');
    expect(record.request_seq).toBe(1);
    expect(record.input_digest).toMatch(/^[0-9a-f]{16}$/);
    expect(record.elapsed_ms).toBeGreaterThanOrEqual(0);
    expect(record.http_status).toBe(200);
    expect(record.parsed).toBe(true);
    expect(record.attempts).toBe(1);
    expect(record.retries).toBe(0);
    expect(record.prompt_tokens).toBe(128);
    expect(record.completion_tokens).toBe(42);
    expect(record.total_tokens).toBe(170);
    // 上下文：按运行 ID / 标本号回放
    expect(record.run_id).toBe('RUN-0007');
    expect(record.specimen_no).toBe('SP-20261209-0007');
    expect(record.failure_category).toBe('comm_lost');
    expect(record.error_code).toBeNull();
    expect(record.degrade_reason).toBeNull();
  });

  it('审计记录落 events/model-audit.jsonl，一行一条 JSON', async () => {
    const dir = newDir();
    const logger = newLogger(dir);
    const gateway = makeGateway(stubFetch([chatResponse(GOOD_CONTENT)]), logger);

    await gateway.attribute(SAMPLE_INPUT);

    const expected = join(dir, 'events', MODEL_AUDIT_FILE);
    expect(logger.filePath).toBe(expected);
    expect(existsSync(expected)).toBe(true);

    const lines = readFileSync(expected, 'utf8').split('\n').filter((line) => line.trim());
    expect(lines).toHaveLength(1);
    expect(() => JSON.parse(lines[0])).not.toThrow();
  });

  it('服务端没报 token 时如实记 null，不按 0 计', async () => {
    const logger = newLogger();
    const gateway = makeGateway(stubFetch([chatResponse(GOOD_CONTENT)]), logger);

    await gateway.attribute(SAMPLE_INPUT);

    const [record] = logger.read().records;
    expect(record.prompt_tokens).toBeNull();
    expect(record.completion_tokens).toBeNull();
    expect(record.total_tokens).toBeNull();
  });

  it('降级路径同样落审计：不可达时状态码为空、解析结果为假、错误码与降级文案齐备', async () => {
    const logger = newLogger();
    const gateway = makeGateway(stubFetch([{ status: 500, body: 'boom' }]), logger);

    const result = await gateway.attribute(SAMPLE_INPUT);

    const { records } = logger.read();
    expect(records).toHaveLength(1);
    const record = records[0];
    expect(record.parsed).toBe(false);
    expect(record.http_status).toBe(500);
    expect(record.error_code).toBe('MODEL_SERVER_ERROR');
    expect(record.degrade_reason).toBe('未归因（模型不可达）');
    expect(record.failure_category).toBe('unknown');
    expect(result.degraded).toBe(true);
  });

  it('5xx 退避重试两次后仍失败：尝试 3 次、重试 2 次，审计如实记', async () => {
    const logger = newLogger();
    const gateway = makeGateway(stubFetch([{ status: 500, body: 'boom' }]), logger);

    await gateway.attribute(SAMPLE_INPUT);

    const [record] = logger.read().records;
    expect(record.attempts).toBe(3);
    expect(record.retries).toBe(2);
  });

  it('未配置端点时零外发，审计仍落一条（配置缺失也要有痕迹）', async () => {
    const logger = newLogger();
    const gateway = new ModelGateway({
      baseUrl: '',
      model: '',
      apiKey: API_KEY,
      fetchImpl: stubFetch([chatResponse(GOOD_CONTENT)]),
      sleep: () => Promise.resolve(),
      clock: () => '2026-12-09T10:00:00.000Z',
      auditLogger: logger,
    });

    await gateway.attribute(SAMPLE_INPUT);

    const { records } = logger.read();
    expect(records).toHaveLength(1);
    expect(records[0].error_code).toBe('MODEL_CONFIG_MISSING');
    expect(records[0].attempts).toBe(1);
  });
});

describe('模型调用审计 · 不落凭据与原文', () => {
  it('审计文件与返回元数据里 grep 不到 api_key 明文', async () => {
    const logger = newLogger();
    const gateway = makeGateway(stubFetch([chatResponse(GOOD_CONTENT)]), logger);

    const result = await gateway.attribute(SAMPLE_INPUT);

    const raw = readFileSync(logger.filePath, 'utf8');
    expect(raw).not.toContain(API_KEY);
    expect(raw).not.toContain('Bearer');
    expect(JSON.stringify(result.audit)).not.toContain(API_KEY);
    expect(JSON.stringify(logger.read().records)).not.toContain(API_KEY);
  });

  it('base_url 只留主机名：路径与查询串都不落盘', async () => {
    const logger = newLogger();
    const gateway = new ModelGateway({
      baseUrl: 'https://llm-gw.internal.example/v1/tenant-42?session=abc',
      model: MODEL,
      apiKey: API_KEY,
      fetchImpl: stubFetch([chatResponse(GOOD_CONTENT)]),
      sleep: () => Promise.resolve(),
      clock: () => '2026-12-09T10:00:00.000Z',
      auditLogger: logger,
    });

    await gateway.attribute(SAMPLE_INPUT);

    const raw = readFileSync(logger.filePath, 'utf8');
    expect(raw).not.toContain('/v1');
    expect(raw).not.toContain('tenant-42');
    expect(raw).not.toContain('session=abc');
    const [record] = logger.read().records;
    expect(record.endpoint_host).toBe('llm-gw.internal.example');
  });

  it('只落输入摘要哈希，不落告警原文', async () => {
    const logger = newLogger();
    const gateway = makeGateway(stubFetch([chatResponse(GOOD_CONTENT)]), logger);

    await gateway.attribute(SAMPLE_INPUT);

    const raw = readFileSync(logger.filePath, 'utf8');
    expect(raw).not.toContain('communication timeout');
    expect(raw).not.toContain('E1023');
    const [record] = logger.read().records;
    expect(record.input_digest).toBe(digestOf(buildUserContent(SAMPLE_INPUT)));
    // 同输入同哈希、不同输入不同哈希：哈希能证明「问的是同一份材料」
    expect(digestOf(buildUserContent(SAMPLE_INPUT))).toBe(
      digestOf(buildUserContent({ ...SAMPLE_INPUT })),
    );
    expect(digestOf(buildUserContent(SAMPLE_INPUT))).not.toBe(
      digestOf(buildUserContent({ ...SAMPLE_INPUT, vendor_error_code: 'E9999' })),
    );
  });

  it('凭据兜底：即便密钥混进记录，落盘前也被抹成 *** 并计数', () => {
    const logger = newLogger();
    const base: ModelAuditMeta = {
      model: MODEL,
      endpoint_host: 'llm-gw.internal.example',
      request_seq: 1,
      input_digest: digestOf('x'),
      elapsed_ms: 12,
      http_status: 200,
      parsed: true,
      attempts: 1,
      prompt_tokens: 1,
      completion_tokens: 1,
      total_tokens: 2,
    };
    const record: ModelAuditRecord = {
      ...base,
      at: '2026-12-09T10:00:00.000Z',
      retries: 0,
      specimen_no: 'SP-20261209-0007',
      run_id: 'RUN-0007',
      failure_category: 'comm_lost',
      error_code: null,
      degrade_reason: null,
    };

    // 模型名里混进密钥（模拟将来有人改了白名单把凭据放进来了）
    const leaky = { ...record, model: `leaked-${API_KEY}` };
    logger.write(leaky, { secrets: [API_KEY] });

    const raw = readFileSync(logger.filePath, 'utf8');
    expect(raw).not.toContain(API_KEY);
    expect(raw).toContain('***');
    expect(logger.scrubbed).toBe(1);
  });
});

describe('模型调用审计 · 检索与隔离', () => {
  it('可按 run_id / specimen_no / model 检索', async () => {
    const logger = newLogger();
    const gateway = makeGateway(stubFetch([chatResponse(GOOD_CONTENT)]), logger);

    await gateway.attribute(SAMPLE_INPUT);
    await gateway.attribute({ ...SAMPLE_INPUT, run_id: 'RUN-0008', specimen_no: 'SP-20261209-0008' });

    expect(logger.query({ run_id: 'RUN-0007' })).toHaveLength(1);
    expect(logger.query({ specimen_no: 'SP-20261209-0008' })).toHaveLength(1);
    expect(logger.query({ model: MODEL })).toHaveLength(2);
    expect(logger.query({ run_id: 'RUN-9999' })).toHaveLength(0);
    // 同一标本问过几次，能数出来
    expect(logger.query({ specimen_no: 'SP-20261209-0007' })).toHaveLength(1);
  });

  it('请求序号逐次递增，可据此对账「本机一共问过几次模型」', async () => {
    const logger = newLogger();
    const gateway = makeGateway(stubFetch([chatResponse(GOOD_CONTENT)]), logger);

    await gateway.attribute(SAMPLE_INPUT);
    await gateway.attribute(SAMPLE_INPUT);
    await gateway.attribute(SAMPLE_INPUT);

    const seqs = logger.read().records.map((r) => r.request_seq);
    expect(seqs).toEqual([1, 2, 3]);
  });

  it('审计文件不与运行事件混流：仓储重建索引时不把它当成读不出来的事件', async () => {
    const dir = newDir();
    const logger = newLogger(dir);
    const gateway = makeGateway(stubFetch([chatResponse(GOOD_CONTENT)]), logger);
    await gateway.attribute(SAMPLE_INPUT);

    const store = new RunStore({ rootDir: dir });
    const diagnostics = store.restoreWithDiagnostics();

    expect(diagnostics.skipped_lines).toBe(0);
    expect(diagnostics.torn_lines).toBe(0);
    expect(diagnostics.restored).toBe(0);
    expect(store.size()).toBe(0);
  });

  it('审计记录里不出现患者标识', async () => {
    const logger = newLogger();
    const gateway = makeGateway(stubFetch([chatResponse(GOOD_CONTENT)]), logger);

    await gateway.attribute(SAMPLE_INPUT);

    const raw = readFileSync(logger.filePath, 'utf8');
    expect(raw).not.toContain('patient_ref');
    expect(raw).not.toContain('住院号');
    expect(raw).not.toContain('身份证');
    expect(raw).not.toContain('姓名');
  });

  it('记录缺字段时写盘直接报错，不静默丢字段', () => {
    const logger = newLogger();
    const incomplete = {
      at: '2026-12-09T10:00:00.000Z',
      model: MODEL,
      // 故意缺 total_tokens 等字段
    } as unknown as ModelAuditRecord;

    expect(() => logger.write(incomplete)).toThrow(/缺字段/);
  });
});

describe('token 用量解析', () => {
  it('从 OpenAI-compatible 信封里取 usage', () => {
    const usage = parseUsageTokens({
      usage: { prompt_tokens: 128, completion_tokens: 42, total_tokens: 170 },
    });
    expect(usage).toEqual({
      prompt_tokens: 128,
      completion_tokens: 42,
      total_tokens: 170,
    });
  });

  it('缺 usage / 结构不对 / 非数字 → 全部 null', () => {
    expect(parseUsageTokens({}).total_tokens).toBeNull();
    expect(parseUsageTokens(null).total_tokens).toBeNull();
    expect(parseUsageTokens('x').total_tokens).toBeNull();
    expect(parseUsageTokens({ usage: 'x' }).total_tokens).toBeNull();
    expect(parseUsageTokens({ usage: { prompt_tokens: 'many' } }).prompt_tokens).toBeNull();
  });

  it('只给了 input/output 别名时也能取到；两者齐全时合计可推', () => {
    const aliased = parseUsageTokens({ usage: { input_tokens: 10, output_tokens: 5 } });
    expect(aliased.prompt_tokens).toBe(10);
    expect(aliased.completion_tokens).toBe(5);
    expect(aliased.total_tokens).toBe(15);
  });
});

describe('审计记录构造', () => {
  it('重试次数 = 实际尝试次数 − 1，不为负', () => {
    const meta: ModelAuditMeta = {
      model: MODEL,
      endpoint_host: 'llm-gw.internal.example',
      request_seq: 1,
      input_digest: digestOf('x'),
      elapsed_ms: 5,
      http_status: null,
      parsed: false,
      attempts: 1,
      prompt_tokens: null,
      completion_tokens: null,
      total_tokens: null,
    };
    const record = buildAuditRecord({
      at: '2026-12-09T10:00:00.000Z',
      meta,
      specimen_no: 'SP-20261209-0007',
      run_id: 'RUN-0007',
      failure_category: 'unknown',
      error_code: null,
      degrade_reason: null,
    });
    expect(record.retries).toBe(0);
    expect(record.at).toBe('2026-12-09T10:00:00.000Z');
    expect(record.specimen_no).toBe('SP-20261209-0007');
  });
});
