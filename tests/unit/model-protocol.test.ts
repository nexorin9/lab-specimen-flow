import { describe, expect, it } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Socket } from 'node:net';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEGRADE_TEXT_SCHEMA,
  DEGRADE_TEXT_UNREACHABLE,
  ModelGateway,
  resolveModelConfig,
  type AttributionInput,
} from '../../src/model/gateway.ts';
import { MODEL_ERROR_CODES, MODEL_ERROR_CODE_META } from '../../src/core/codes.ts';

/**
 * ModelGateway 协议兼容性测试（核心差异化模块 H 的第五半，任务 36）。
 *
 * **这一份测试与 `model-gateway.test.ts` 的分工**：
 *   - `model-gateway.test.ts` 用**注入的 fetch 函数**逐条断言网关的分支语义；
 *   - 本文件起**真实本地 HTTP 服务**（node:http，真实 socket、真实请求体、
 *     真实响应解析），走产品代码里**默认的 `globalThis.fetch` 路径** ——
 *     证明网关说的是**真 OpenAI-compatible 协议**，而不是只会应付测试替身。
 *
 * **替身边界（硬约束）**：协议替身只存在于 `tests/` 目录；
 * `src/` 下没有任何针对替身的分支判断，`src/model/` 里连
 * `localhost` / `127.0.0.1` 都不出现（模型客户端不得默认指向本地替身）。
 * 本文件末尾有自检用例把这条线守住。
 *
 * **真实院内模型网关端点本轮未实连**：这里验证的是协议实现自洽与错误语义，
 * 不是端点可达性；真实端点的凭据位在 `MODEL_BASE_URL` / `MODEL_API_KEY` /
 * `MODEL_NAME`（环境变量），由院内运维配置后同一份代码即可直接对接。
 */

/** 替身服务端收到的一次请求 */
interface ProtocolRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  /** 解析后的请求体（解析失败为 undefined） */
  body: unknown;
}

/** 协议替身服务端 */
interface ProtocolServer {
  /** 端点根地址，形如 http://127.0.0.1:<port>/v1 */
  baseUrl: string;
  /** 收到的请求序列（按到达顺序） */
  requests: ProtocolRequest[];
  close(): Promise<void>;
}

/** 起一个按 OpenAI-compatible 约定回包的本地 HTTP 服务 */
async function startProtocolServer(
  handler: (req: ProtocolRequest, res: ServerResponse) => void,
): Promise<ProtocolServer> {
  const requests: ProtocolRequest[] = [];
  const sockets = new Set<Socket>();

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = undefined;
      }
      const captured: ProtocolRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        rawBody,
        body,
      };
      requests.push(captured);
      handler(captured, res);
    });
  });

  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: async () => {
      // 先断连接再关服务：不这么做，挂着的请求会让 close 迟迟不回调
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

/** 按 OpenAI-compatible 约定造一条响应信封 */
function chatEnvelope(content: string): string {
  return JSON.stringify({
    id: 'chatcmpl-protocol',
    object: 'chat.completion',
    created: 1765300000,
    model: 'hospital-llm',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 128, completion_tokens: 42, total_tokens: 170 },
  });
}

/** 一条合规的归因输出 */
const GOOD_CONTENT = JSON.stringify({
  failure_category: 'comm_lost',
  confidence: 0.86,
  evidence_span: 'communication timeout after 3 retries, link to LIS lost',
  human_hint: '检查 LIS 侧接口进程与交换机链路，确认后重试该批回传',
});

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

/**
 * 造网关：**不注入 fetchImpl** —— 走产品代码默认的 `globalThis.fetch`，
 * 真实发起 HTTP 请求。这是本文件与 `model-gateway.test.ts` 的关键差别。
 */
function makeGateway(baseUrl: string, overrides: Record<string, unknown> = {}): ModelGateway {
  return new ModelGateway({
    baseUrl,
    model: 'hospital-llm',
    apiKey: 'test-key-placeholder-1a2b',
    timeoutMs: 3000,
    // 退避不真睡：退避序列照样可断言，测试不会变慢
    sleep: () => Promise.resolve(),
    clock: () => '2026-12-09T10:00:00.000Z',
    ...overrides,
  });
}

/** 造一个「端口已被占掉」的地址：先占端口再关掉，连接必被拒 */
async function deadPort(): Promise<number> {
  const probe: Server = createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

describe('ModelGateway · 真 HTTP 协议兼容性', () => {
  it('正常响应：真实 POST /v1/chat/completions，解析出受控类别与证据句', async () => {
    const server = await startProtocolServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(chatEnvelope(GOOD_CONTENT));
    });

    try {
      const gateway = makeGateway(server.baseUrl);
      const result = await gateway.attribute(SAMPLE_INPUT);

      expect(result.validated).toBe(true);
      expect(result.degraded).toBe(false);
      expect(result.error_code).toBeNull();
      expect(result.attribution.failure_category).toBe('comm_lost');
      expect(result.attribution.confidence).toBeCloseTo(0.86);
      expect(result.attribution.evidence_span).toContain('communication timeout');
      expect(result.attribution.human_hint).toContain('LIS');

      // 真实线上只发生了一次调用
      expect(server.requests).toHaveLength(1);
      expect(result.attempts).toHaveLength(1);
      expect(result.attempts[0].http_status).toBe(200);
      expect(result.attempts[0].error_code).toBeNull();

      // token 用量从真实信封里读到
      expect(result.audit.prompt_tokens).toBe(128);
      expect(result.audit.completion_tokens).toBe(42);
      expect(result.audit.total_tokens).toBe(170);
      expect(result.audit.parsed).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('请求体在真实链路上符合 OpenAI-compatible 约定（model / messages / json_schema / temperature）', async () => {
    const server = await startProtocolServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(chatEnvelope(GOOD_CONTENT));
    });

    try {
      await makeGateway(server.baseUrl).attribute(SAMPLE_INPUT);

      expect(server.requests).toHaveLength(1);
      const request = server.requests[0];

      // 路径与方法：客户端自己拼对了端点
      expect(request.method).toBe('POST');
      expect(request.url).toBe('/v1/chat/completions');

      // 头：凭据只在头里，且不在请求体里
      expect(request.headers.authorization).toBe('Bearer test-key-placeholder-1a2b');
      expect(String(request.headers['content-type'])).toContain('application/json');
      expect(request.rawBody).not.toContain('test-key-placeholder-1a2b');

      const body = request.body as {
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
      expect(body.response_format.json_schema.name).toBe('lab_specimen_failure_attribution');
      expect(body.response_format.json_schema.strict).toBe(true);
      expect(body.response_format.json_schema.schema.required).toEqual([
        'failure_category',
        'confidence',
        'evidence_span',
        'human_hint',
      ]);
      expect(body.temperature).toBe(0);

      // 请求材料里不带患者明细
      expect(request.rawBody).not.toContain('住院号');
      expect(request.rawBody).not.toContain('身份证');
    } finally {
      await server.close();
    }
  });

  it('choices 结构异常 → 判响应格式不对，重试一次后降级为未归因', async () => {
    const server = await startProtocolServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ id: 'chatcmpl-protocol', object: 'chat.completion' }));
    });

    try {
      const result = await makeGateway(server.baseUrl).attribute(SAMPLE_INPUT);

      expect(result.validated).toBe(false);
      expect(result.degraded).toBe(true);
      expect(result.error_code).toBe(MODEL_ERROR_CODES.RESPONSE_INVALID);
      expect(result.attempts[0].evidence_span).toContain('choices');
      expect(result.attribution.failure_category).toBe('unknown');
      expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_SCHEMA);
      // 首次 + 解析失败重试 1 次
      expect(server.requests).toHaveLength(2);
      expect(result.attempts).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it('content 非 JSON → 判响应格式不对，重试一次后降级为未归因', async () => {
    const server = await startProtocolServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(chatEnvelope('这不是 JSON'));
    });

    try {
      const result = await makeGateway(server.baseUrl).attribute(SAMPLE_INPUT);

      expect(result.validated).toBe(false);
      expect(result.degraded).toBe(true);
      expect(result.error_code).toBe(MODEL_ERROR_CODES.RESPONSE_INVALID);
      expect(result.attempts[0].evidence_span).toContain('JSON');
      expect(result.attribution.failure_category).toBe('unknown');
      expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_SCHEMA);
      expect(server.requests).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it('HTTP 429 → 判请求被拒，不重试，直接降级', async () => {
    const server = await startProtocolServer((_req, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
    });

    try {
      const result = await makeGateway(server.baseUrl).attribute(SAMPLE_INPUT);

      expect(result.error_code).toBe(MODEL_ERROR_CODES.CLIENT_ERROR);
      expect(result.degraded).toBe(true);
      expect(result.attribution.failure_category).toBe('unknown');
      expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_UNREACHABLE);
      // 429 不重试：真实服务端只收到一次请求
      expect(server.requests).toHaveLength(1);
      expect(result.attempts).toHaveLength(1);
      expect(result.attempts[0].http_status).toBe(429);
      expect(result.attempts[0].backoff_ms).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('HTTP 500 → 判模型服务异常，退避重试 2 次后降级，失败不静默改数据', async () => {
    const server = await startProtocolServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end('boom');
    });

    try {
      const result = await makeGateway(server.baseUrl).attribute(SAMPLE_INPUT);

      expect(result.error_code).toBe(MODEL_ERROR_CODES.SERVER_ERROR);
      expect(result.degraded).toBe(true);
      expect(result.validated).toBe(false);
      expect(result.attribution.failure_category).toBe('unknown');
      expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_UNREACHABLE);
      // 首次 + 2 次退避重试
      expect(server.requests).toHaveLength(3);
      expect(result.attempts.map((a) => a.backoff_ms)).toEqual([500, 1000, 0]);
      expect(result.attempts.every((a) => a.http_status === 500)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('连接被拒 → 判连接失败，降级为「未归因（模型不可达）」', async () => {
    const port = await deadPort();
    const gateway = makeGateway(`http://127.0.0.1:${port}/v1`, {
      maxServerRetries: 0,
      timeoutMs: 2000,
    });

    const result = await gateway.attribute(SAMPLE_INPUT);

    expect(result.error_code).toBe(MODEL_ERROR_CODES.NETWORK_ERROR);
    expect(result.degraded).toBe(true);
    expect(result.validated).toBe(false);
    expect(result.attribution.failure_category).toBe('unknown');
    expect(result.attribution.human_hint).toBe(DEGRADE_TEXT_UNREACHABLE);
    expect(result.attempts[0].evidence_span).toContain('连接失败');
    expect(result.attempts[0].http_status).toBeNull();
  });

  it('请求超时 → 判超时错并降级（端点不回包时靠中止信号收场）', async () => {
    // 收到请求但不回包，连接一直挂着
    const server = await startProtocolServer(() => {
      /* 故意不回包 */
    });

    try {
      const gateway = makeGateway(server.baseUrl, { timeoutMs: 80, maxServerRetries: 0 });
      const result = await gateway.attribute(SAMPLE_INPUT);

      expect(result.error_code).toBe(MODEL_ERROR_CODES.TIMEOUT);
      expect(result.degraded).toBe(true);
      expect(result.validated).toBe(false);
      expect(result.attribution.failure_category).toBe('unknown');
      expect(result.attempts[0].evidence_span).toContain('请求超时');
      expect(result.attempts[0].http_status).toBeNull();
      // 超时值得重试（错误码元信息里已登记）
      expect(MODEL_ERROR_CODE_META[MODEL_ERROR_CODES.TIMEOUT].retryable).toBe(true);
    } finally {
      await server.close();
    }
  });
});

describe('ModelGateway · 替身边界（替身只在 tests/ 目录）', () => {
  const SRC_DIR = resolve(fileURLToPath(new URL('../../src', import.meta.url)));
  const SRC_MODEL_DIR = join(SRC_DIR, 'model');

  /** 递归列出目录下的 .ts 文件 */
  function listTsFiles(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        out.push(...listTsFiles(full));
      } else if (name.endsWith('.ts') || name.endsWith('.tsx')) {
        out.push(full);
      }
    }
    return out;
  }

  it('src/model/ 下不出现 localhost / 127.0.0.1 —— 模型客户端不得默认指向本地替身', () => {
    const offenders: string[] = [];
    for (const file of listTsFiles(SRC_MODEL_DIR)) {
      const content = readFileSync(file, 'utf8');
      if (/localhost|127\.0\.0\.1/.test(content)) {
        offenders.push(file.replace(SRC_DIR, 'src'));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('src/ 下没有任何针对测试替身的分支判断（无 stub / mock / fake / x-test）', () => {
    const offenders: string[] = [];
    for (const file of listTsFiles(SRC_DIR)) {
      const content = readFileSync(file, 'utf8');
      if (/stub|mock|fake|x-test/i.test(content)) {
        offenders.push(file.replace(SRC_DIR, 'src'));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('没配环境变量时端点为空，不会偷偷指向本机替身', () => {
    const resolved = resolveModelConfig({});
    expect(resolved.baseUrl).toBe('');
    expect(resolved.missing).toContain('MODEL_BASE_URL');
    expect(resolved.missing).toContain('MODEL_NAME');

    const gateway = ModelGateway.fromEnv({});
    expect(gateway.baseUrl).toBe('');
    expect(gateway.model).toBe('');
  });
});
