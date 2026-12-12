import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  HisOrdersClient,
  isAbortError,
  joinHisUrl,
  redactHisSecret,
  summarizeHisBody,
  type HisFetch,
  type HisHttpRequestInit,
  type HisOrdersResult,
} from '../../src/adapters/his/orders.ts';
import {
  bindWithHisOrders,
  ambiguitySummary,
  isHisUnavailableCode,
} from '../../src/binding/his-bridge.ts';
import { ERROR_CODES, HIS_HTTP_ERROR_CODES } from '../../src/core/codes.ts';
import { advanceState } from '../../src/engine/state-machine.ts';
import type { RunState, SpecimenRun } from '../../src/core/types.ts';

/**
 * HIS 只读 HTTP 查询测试（取数适配层 · 形态 C，任务 25）。
 *
 * 覆盖现场真实会遇到的六类失败 + 四条纪律：
 *   连接超时 / 读超时 / 404（查无此单）/ 5xx（退避重试 ≤3）/ 4xx（不重试）/
 *   200 但返回多条（歧义）/ 非 JSON（协议错）；
 *   纪律：字符串域比对（前导零不失真）、失败可观测（错误码 + 证据句落日志）、
 *   失败不静默变成「绑定不上」、不清空已有数据。
 *
 * 替身只在测试层：`fetchImpl` 注入一个按脚本回包的本地函数；
 * 另有**真实本地 HTTP 服务**（node:http）跑通真实协议路径，
 * 证明适配器说的是真 HTTP 而不是只会应付替身。
 *
 * 真实院内 HIS 端点本轮**未实连**：这里验证的是协议实现自洽与错误语义，
 * 不是端点可达性。
 */

interface CapturedCall {
  url: string;
  init: HisHttpRequestInit;
}

interface StubOptions {
  /** 每次调用依次返回的响应（用完则重复最后一个） */
  responses?: Array<{ status: number; body: string }>;
  /** 直接抛错（模拟连接失败） */
  throwOn?: 'network';
  /** 连接阶段不返回，等 signal 中止（模拟连接超时） */
  hangOnConnect?: boolean;
  /** 响应回来了但正文读不出来，等 signal 中止（模拟读超时） */
  hangOnRead?: boolean;
}

/** 记录每次调用的 URL / 请求头，并按脚本回包 */
function stubFetch(options: StubOptions): { impl: HisFetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  let index = 0;
  const impl: HisFetch = (url: string, init: HisHttpRequestInit) => {
    calls.push({ url, init });
    if (options.throwOn === 'network') {
      return Promise.reject(new Error('ECONNREFUSED 10.0.0.1:9'));
    }
    if (options.hangOnConnect) {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const error = new Error('The operation was aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    }
    const response = (options.responses ?? [{ status: 200, body: '[]' }])[
      Math.min(index, (options.responses?.length ?? 1) - 1)
    ];
    index += 1;
    if (options.hangOnRead) {
      return Promise.resolve({
        status: response.status,
        text: () =>
          new Promise<string>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              const error = new Error('The operation was aborted');
              error.name = 'AbortError';
              reject(error);
            });
          }),
      });
    }
    return Promise.resolve({
      status: response.status,
      text: () => Promise.resolve(response.body),
    });
  };
  return { impl, calls };
}

/** 造一份客户端（默认不真睡、退避序列可断言） */
function makeClient(
  stub: { impl: HisFetch; calls: CapturedCall[] },
  overrides: Partial<ConstructorParameters<typeof HisOrdersClient>[0]> = {},
): {
  client: HisOrdersClient;
  sleeps: number[];
  failures: Array<Record<string, unknown>>;
  calls: CapturedCall[];
} {
  const sleeps: number[] = [];
  const failures: Array<Record<string, unknown>> = [];
  const client = new HisOrdersClient({
    baseUrl: 'https://his.internal.example',
    apiKey: 'his-secret-key-9f2a',
    fetchImpl: stub.impl,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    onFailure: (entry) => {
      failures.push({ ...entry });
    },
    ...overrides,
  });
  return { client, sleeps, failures, calls: stub.calls };
}

/** 报告侧身份（与 binding 层的 ReportIdentity 对齐） */
const REPORT = {
  specimen_no: 'SP-20261209-0007',
  order_no: 'ORD-20261209-0007',
  patient_ref: 'PID-9999',
  bed_no: '',
  test_code: 'K',
};

/** 造一条运行（只为喂状态机） */
function makeRun(state: RunState): SpecimenRun {
  return {
    run_id: 'run-his-0001',
    specimen_no: 'SP-20261209-0007',
    order_no: 'ORD-20261209-0007',
    patient_ref: 'PID-9999',
    analyzer_id: 'BC-6800',
    test_code: 'K',
    result_value: '5.4',
    unit: 'mmol/L',
    ref_range: '3.9-6.1',
    abnormal_flag: 'H',
    result_status: 'F',
    sampled_at: '2026-12-09T08:55:00Z',
    reported_at: '2026-12-09T09:41:00Z',
    result_version: 'v1',
    state,
    attempts: 0,
    timestamps: { queued_at: '2026-12-09T08:55:00Z', started_at: null, ended_at: null },
    steps: [],
    source: { source_kind: 'his_http', source_ref: 'orders', source_line_ref: 0 },
  };
}

describe('HIS 只读 HTTP 查询 · 正常路径', () => {
  it('查回一条申请单：地址、请求头、候选行逐项可查', async () => {
    const body = JSON.stringify({
      data: [
        {
          specimen_no: 'SP-20261209-0007',
          order_no: 'ORD-20261209-0007',
          patient_ref: 'PID-9999',
          test_codes: ['K', 'NA'],
        },
      ],
    });
    const { client, calls } = makeClient(stubFetch({ responses: [{ status: 200, body }] }));

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.candidate_count).toBe(1);
    expect(result.rows[0]).toMatchObject({
      specimen_no: 'SP-20261209-0007',
      order_no: 'ORD-20261209-0007',
      patient_ref: 'PID-9999',
    });
    expect(result.rows[0].test_codes).toEqual(['K', 'NA']);
    expect(result.error_code).toBeNull();
    expect(result.ambiguous).toBe(false);

    // 请求地址：标本号走查询串，不拼进路径
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://his.internal.example/api/v1/lab/orders?specimen_no=SP-20261209-0007');
    expect(calls[0].init.method).toBe('GET');
    // 凭据在请求头里，且不在证据句里
    expect(calls[0].init.headers.Authorization).toBe('Bearer his-secret-key-9f2a');
    expect(JSON.stringify(result)).not.toContain('his-secret-key-9f2a');
  });

  it('标本号含特殊字符时按 URL 编码拼查询串', async () => {
    const { client, calls } = makeClient(stubFetch({ responses: [{ status: 200, body: '[]' }] }));
    await client.fetchOrders('SP-0012 A&B');
    expect(calls[0].url).toBe(
      'https://his.internal.example/api/v1/lab/orders?specimen_no=SP-0012%20A%26B',
    );
  });

  it('未配置端点：零外发，直接给配置缺项提示', async () => {
    const { client, calls, failures } = makeClient(stubFetch({}), { baseUrl: '' });
    const result = await client.fetchOrders('SP-20261209-0007');
    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(HIS_HTTP_ERROR_CODES.CONFIG_MISSING);
    expect(calls).toHaveLength(0);
    expect(result.attempts).toHaveLength(0);
    expect(failures).toHaveLength(0);
    expect(result.reason).toContain('LAB_HIS_BASE_URL');
  });
});

describe('HIS 只读 HTTP 查询 · 字符串域比对（绝不按数值比较）', () => {
  it('HIS 把前导零吃掉：SP-12 ≠ SP-0012，不匹配但留痕不丢弃', async () => {
    const body = JSON.stringify({
      data: [{ specimen_no: 'SP-12', order_no: 'ORD-1', patient_ref: 'PID-1' }],
    });
    const { client } = makeClient(stubFetch({ responses: [{ status: 200, body }] }));

    const result = await client.fetchOrders('SP-0012');

    expect(result.ok).toBe(true);
    expect(result.candidate_count).toBe(0);
    expect(result.rows).toHaveLength(0);
    // 行没丢：逐条留痕，并说明为什么不匹配
    expect(result.mismatched_rows).toHaveLength(1);
    expect(result.mismatched_rows[0].specimen_no).toBe('SP-12');
    expect(result.mismatched_rows[0].reason).toContain('字符串域');
    expect(result.warnings.join('；')).toContain('前导零');
  });

  it('HIS 回的是数值型标本号：同样按字符串域判不匹配', async () => {
    const body = JSON.stringify({ rows: [{ specimen_no: 12, order_no: 'ORD-1', patient_ref: 'PID-1' }] });
    const { client } = makeClient(stubFetch({ responses: [{ status: 200, body }] }));
    const result = await client.fetchOrders('SP-0012');
    expect(result.candidate_count).toBe(0);
    expect(result.mismatched_rows).toHaveLength(1);
    expect(result.mismatched_rows[0].specimen_no).toBe('12');
  });

  it('字符串域完全相同才匹配（SP-0012 = SP-0012）', async () => {
    const body = JSON.stringify({
      data: [{ specimen_no: 'SP-0012', order_no: 'ORD-1', patient_ref: 'PID-1' }],
    });
    const { client } = makeClient(stubFetch({ responses: [{ status: 200, body }] }));
    const result = await client.fetchOrders('SP-0012');
    expect(result.candidate_count).toBe(1);
    expect(result.mismatched_rows).toHaveLength(0);
  });
});

describe('HIS 只读 HTTP 查询 · 失败路径分类', () => {
  it('连接超时：归为 timeout，退避重试，超次仍失败且理由写明「不等于查无此单」', async () => {
    const { client, sleeps, failures } = makeClient(
      stubFetch({ hangOnConnect: true }),
      { timeoutMs: 20, maxAttempts: 3, retryBaseMs: 500 },
    );

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(HIS_HTTP_ERROR_CODES.TIMEOUT);
    expect(result.error_class).toBe('timeout');
    expect(result.evidence_span).toContain('连接超时');
    expect(result.reason).toContain('不等于查无此单');
    // 5xx/超时这类可重试：最多 3 次尝试，退避序列 [500, 1000]
    expect(result.attempts).toHaveLength(3);
    expect(sleeps).toEqual([500, 1000]);
    expect(result.attempts.map((attempt) => attempt.backoff_ms)).toEqual([500, 1000, 0]);
    // 每次失败都留痕
    expect(failures).toHaveLength(3);
    expect(failures[0].error_code).toBe(HIS_HTTP_ERROR_CODES.TIMEOUT);
    expect(failures[0].evidence_span).toContain('连接超时');
  });

  it('读超时：与连接超时分开归类', async () => {
    const { client } = makeClient(
      stubFetch({ hangOnRead: true }),
      { timeoutMs: 20, maxAttempts: 1 },
    );

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(HIS_HTTP_ERROR_CODES.TIMEOUT);
    expect(result.evidence_span).toContain('读超时');
    expect(result.evidence_span).not.toContain('连接超时');
  });

  it('404：HIS 明确回「没有这张单」，不重试', async () => {
    const { client, calls, sleeps } = makeClient(
      stubFetch({ responses: [{ status: 404, body: '{"message":"specimen not found"}' }] }),
      { maxAttempts: 3 },
    );

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(HIS_HTTP_ERROR_CODES.NOT_FOUND);
    expect(result.error_class).toBe('not_found');
    expect(calls).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
    expect(result.attempts[0].status).toBe(404);
  });

  it('5xx：退避重试 ≤3 次，第 3 次成功即收工', async () => {
    const { client, calls, sleeps } = makeClient(
      stubFetch({
        responses: [
          { status: 503, body: '{"message":"upstream down"}' },
          { status: 503, body: '{"message":"upstream down"}' },
          { status: 200, body: '{"data":[{"specimen_no":"SP-20261209-0007","order_no":"ORD-1","patient_ref":"PID-9999"}]}' },
        ],
      }),
      { maxAttempts: 3, retryBaseMs: 500 },
    );

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([500, 1000]);
    expect(result.attempts.map((attempt) => attempt.error_code)).toEqual([
      HIS_HTTP_ERROR_CODES.SERVER_ERROR,
      HIS_HTTP_ERROR_CODES.SERVER_ERROR,
      null,
    ]);
  });

  it('5xx 持续失败：超次转失败，不本地标成功', async () => {
    const { client } = makeClient(
      stubFetch({ responses: [{ status: 500, body: '{"message":"boom"}' }] }),
      { maxAttempts: 3, retryBaseMs: 500 },
    );

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(HIS_HTTP_ERROR_CODES.SERVER_ERROR);
    expect(result.attempts).toHaveLength(3);
    expect(result.candidate_count).toBe(0);
    expect(result.reason).toContain('未走通 HIS 侧核对');
  });

  it('4xx：请求被拒，不重试', async () => {
    const { client, calls, sleeps } = makeClient(
      stubFetch({ responses: [{ status: 401, body: '{"message":"bad credential"}' }] }),
      { maxAttempts: 3 },
    );

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(HIS_HTTP_ERROR_CODES.CLIENT_ERROR);
    expect(result.error_class).toBe('client');
    expect(calls).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
  });

  it('非 JSON 响应：归为协议错，不重试', async () => {
    const { client, calls } = makeClient(
      stubFetch({ responses: [{ status: 200, body: '<html>502 Bad Gateway</html>' }] }),
      { maxAttempts: 3 },
    );

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(HIS_HTTP_ERROR_CODES.RESPONSE_INVALID);
    expect(result.error_class).toBe('protocol');
    expect(calls).toHaveLength(1);
    expect(result.evidence_span).toContain('响应不是 JSON');
  });

  it('响应结构不认识：报协议错并列出顶层键，不瞎猜', async () => {
    const { client } = makeClient(
      stubFetch({ responses: [{ status: 200, body: '{"unexpected":{"a":1}}' }] }),
      { maxAttempts: 1 },
    );

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.error_code).toBe(HIS_HTTP_ERROR_CODES.RESPONSE_INVALID);
    expect(result.evidence_span).toContain('响应结构不认识');
    expect(result.evidence_span).toContain('unexpected');
  });

  it('连接失败：归为 network，可重试', async () => {
    const { client } = makeClient(stubFetch({ throwOn: 'network' }), {
      maxAttempts: 2,
      retryBaseMs: 100,
    });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.error_code).toBe(HIS_HTTP_ERROR_CODES.NETWORK_ERROR);
    expect(result.error_class).toBe('network');
    expect(result.attempts).toHaveLength(2);
    expect(result.evidence_span).toContain('连接失败');
  });
});

describe('HIS 只读 HTTP 查询 · 可观测与不丢数据', () => {
  it('失败时错误码与响应体摘要落留痕，凭据与患者标识都不进摘要', async () => {
    const { client, failures } = makeClient(
      stubFetch({
        responses: [
          {
            status: 500,
            body: JSON.stringify({
              message: 'boom',
              patient_ref: 'PID-9999',
              patient_name: '张某某',
              trace: 'abc-123',
            }),
          },
        ],
      }),
      { maxAttempts: 1 },
    );

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(failures).toHaveLength(1);
    const entry = failures[0];
    expect(entry.error_code).toBe(HIS_HTTP_ERROR_CODES.SERVER_ERROR);
    expect(entry.error_class).toBe('server');
    expect(entry.evidence_span).toContain('boom');
    // 患者标识与凭据都不进证据句
    expect(entry.evidence_span).not.toContain('PID-9999');
    expect(entry.evidence_span).not.toContain('张某某');
    expect(entry.evidence_span).not.toContain('his-secret-key-9f2a');
    expect(result.evidence_span).not.toContain('PID-9999');
  });

  it('非 JSON 响应里的长数字串（住院号 / 手机号）被抹掉', () => {
    const summary = summarizeHisBody('error 310012345678 at 13900001111', undefined);
    expect(summary).not.toContain('310012345678');
    expect(summary).not.toContain('13900001111');
  });

  it('一次查询失败不清空已有数据：先前查回的候选行原样还在', async () => {
    const okBody = JSON.stringify({
      data: [{ specimen_no: 'SP-20261209-0007', order_no: 'ORD-1', patient_ref: 'PID-9999' }],
    });
    const stub = stubFetch({
      responses: [
        { status: 200, body: okBody },
        { status: 500, body: '{"message":"boom"}' },
      ],
    });
    const { client } = makeClient(stub, { maxAttempts: 1 });

    const first = await client.fetchOrders('SP-20261209-0007');
    expect(first.candidate_count).toBe(1);
    const kept = [...first.rows];

    const second = await client.fetchOrders('SP-20261209-0007');
    expect(second.ok).toBe(false);
    expect(second.candidate_count).toBe(0);
    // 先前的候选行没有被这次失败清空或改写
    expect(kept).toHaveLength(1);
    expect(kept[0].order_no).toBe('ORD-1');
    expect(first.rows).toEqual(kept);
  });

  it('行级脏数据：缺标本号的行跳过并留痕，不影响其余行', async () => {
    const body = JSON.stringify({
      data: [
        { order_no: 'ORD-1', patient_ref: 'PID-1' },
        { specimen_no: 'SP-20261209-0007', order_no: 'ORD-2', patient_ref: 'PID-9999' },
      ],
    });
    const { client } = makeClient(stubFetch({ responses: [{ status: 200, body }] }));

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.candidate_count).toBe(1);
    expect(result.skipped_rows).toHaveLength(1);
    expect(result.skipped_rows[0].reason).toContain('缺标本号');
  });

  it('完全重复的行合并一次，不算歧义', async () => {
    const body = JSON.stringify({
      data: [
        { specimen_no: 'SP-20261209-0007', order_no: 'ORD-1', patient_ref: 'PID-9999' },
        { specimen_no: 'SP-20261209-0007', order_no: 'ORD-1', patient_ref: 'PID-9999' },
      ],
    });
    const { client } = makeClient(stubFetch({ responses: [{ status: 200, body }] }));

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.candidate_count).toBe(1);
    expect(result.merged_duplicates).toBe(1);
    expect(result.ambiguous).toBe(false);
  });
});

describe('HIS 查询 → 三元绑定桥', () => {
  it('命中多条申请单：判歧义，候选数如实带出，不进回传队列', async () => {
    const body = JSON.stringify({
      data: [
        { specimen_no: 'SP-20261209-0007', order_no: 'ORD-A', patient_ref: 'PID-9999' },
        { specimen_no: 'SP-20261209-0007', order_no: 'ORD-B', patient_ref: 'PID-9999' },
      ],
    });
    const { client } = makeClient(stubFetch({ responses: [{ status: 200, body }] }));

    const result = await client.fetchOrders('SP-20261209-0007');
    expect(result.ambiguous).toBe(true);
    expect(result.candidate_count).toBe(2);

    const outcome = bindWithHisOrders(REPORT, result);
    expect(outcome.status).toBe('ambiguous');
    expect(outcome.binding?.conclusion).toBe('ambiguous');
    expect(outcome.binding?.error_code).toBe(ERROR_CODES.BIND_ORDER_AMBIGUOUS);
    expect(outcome.candidate_count).toBe(2);
    expect(outcome.guard).toBe('ambiguous');
    expect(ambiguitySummary(outcome)).toContain('2 条候选');

    // 状态机那道门禁据此拒绝放行：歧义不进回传队列
    const run = makeRun('结果已产出');
    expect(() =>
      advanceState(run, '回传中', {
        actor: 'program',
        result_status: 'F',
        binding: outcome.guard,
      }),
    ).toThrowError(/绑定歧义/);
    // 状态不变（失败不静默改数据）
    expect(run.state).toBe('结果已产出');
  });

  it('取数失败（超时）：结论是「取数不可用」，绝不静默变成「绑定不上」', async () => {
    const { client } = makeClient(stubFetch({ hangOnConnect: true }), {
      timeoutMs: 20,
      maxAttempts: 1,
    });

    const result = await client.fetchOrders('SP-20261209-0007');
    const outcome = bindWithHisOrders(REPORT, result);

    expect(outcome.status).toBe('unavailable');
    // 没走到绑定判定这一步：绑定结论为 null，不伪造一个「查无此单」
    expect(outcome.binding).toBeNull();
    expect(outcome.his_queried).toBe(false);
    expect(outcome.error_code).toBe(HIS_HTTP_ERROR_CODES.TIMEOUT);
    expect(isHisUnavailableCode(outcome.error_code)).toBe(true);
    // 门禁仍不放行：不进回传队列
    expect(outcome.guard).toBe('absent');
  });

  it('HIS 明确回 404：结论是「查无此单」，与取数失败分得开', async () => {
    const { client } = makeClient(
      stubFetch({ responses: [{ status: 404, body: '{"message":"not found"}' }] }),
      { maxAttempts: 1 },
    );

    const result = await client.fetchOrders('SP-20261209-0007');
    const outcome = bindWithHisOrders(REPORT, result);

    expect(outcome.status).toBe('not_found');
    expect(outcome.binding?.conclusion).toBe('not_found');
    expect(outcome.binding?.error_code).toBe(ERROR_CODES.BIND_ORDER_NOT_FOUND);
    expect(outcome.his_error_code).toBe(HIS_HTTP_ERROR_CODES.NOT_FOUND);
    expect(isHisUnavailableCode(outcome.error_code)).toBe(false);
  });

  it('查回一条且三方一致：绑定成立，门禁凭据为 confirmed', async () => {
    const body = JSON.stringify({
      data: [
        {
          specimen_no: 'SP-20261209-0007',
          order_no: 'ORD-20261209-0007',
          patient_ref: 'PID-9999',
          test_codes: ['K'],
        },
      ],
    });
    const { client } = makeClient(stubFetch({ responses: [{ status: 200, body }] }));

    const result = await client.fetchOrders('SP-20261209-0007');
    const outcome = bindWithHisOrders(REPORT, result);

    expect(outcome.status).toBe('bound');
    expect(outcome.guard).toBe('confirmed');
    expect(outcome.binding?.bound_order_no).toBe('ORD-20261209-0007');
    expect(outcome.candidate_count).toBe(1);
  });

  it('材料本身缺申请单号：结论是「绑定不成立」，不是「查无此单」', async () => {
    const body = JSON.stringify({
      data: [
        {
          specimen_no: 'SP-20261209-0007',
          order_no: 'ORD-20261209-0007',
          patient_ref: 'PID-9999',
          test_codes: ['K'],
        },
      ],
    });
    const { client } = makeClient(stubFetch({ responses: [{ status: 200, body }] }));

    const result = await client.fetchOrders('SP-20261209-0007');
    const outcome = bindWithHisOrders(
      { ...REPORT, order_no: '' },
      result,
    );

    // HIS 明明查到了这张单 —— 说它「查无此单」是冤枉 HIS
    expect(outcome.status).toBe('rejected');
    expect(outcome.status).not.toBe('not_found');
    expect(outcome.binding?.conclusion).toBe('missing');
    expect(outcome.error_code).toBe(ERROR_CODES.BIND_ORDER_MISSING);
    expect(outcome.guard).toBe('absent');
  });
});

describe('HIS 只读 HTTP 查询 · 真实本地 HTTP 服务（真协议路径）', () => {
  /** 起一个真实的本机 HTTP 服务，走完整 HTTP 协议 */
  async function withServer(
    handler: (url: string) => { status: number; body: string },
    run: (baseUrl: string) => Promise<void>,
  ): Promise<void> {
    const server: Server = createServer((req, res) => {
      const result = handler(req.url ?? '');
      res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(result.body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await run(`http://127.0.0.1:${port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('真 HTTP 请求：查回申请单，查询串与服务端收到的一致', async () => {
    const seen: string[] = [];
    await withServer(
      (url) => {
        seen.push(url);
        return {
          status: 200,
          body: JSON.stringify({
            data: [
              {
                specimen_no: 'SP-20261209-0007',
                order_no: 'ORD-20261209-0007',
                patient_ref: 'PID-9999',
                test_codes: ['K'],
              },
            ],
          }),
        };
      },
      async (baseUrl) => {
        // 用真实 fetch（不注入替身）
        const real = new HisOrdersClient({ baseUrl, timeoutMs: 5000, maxAttempts: 1 });
        const result = await real.fetchOrders('SP-20261209-0007');
        expect(result.ok).toBe(true);
        expect(result.candidate_count).toBe(1);
        expect(result.rows[0].order_no).toBe('ORD-20261209-0007');
      },
    );
    expect(seen[0]).toBe('/api/v1/lab/orders?specimen_no=SP-20261209-0007');
  });

  it('真 HTTP 请求：5xx 走真实退避重试，第 3 次成功', async () => {
    let hits = 0;
    await withServer(
      () => {
        hits += 1;
        if (hits < 3) return { status: 503, body: '{"message":"upstream down"}' };
        return {
          status: 200,
          body: JSON.stringify({
            data: [{ specimen_no: 'SP-20261209-0007', order_no: 'ORD-1', patient_ref: 'PID-9999' }],
          }),
        };
      },
      async (baseUrl) => {
        const sleeps: number[] = [];
        const client = new HisOrdersClient({
          baseUrl,
          timeoutMs: 5000,
          maxAttempts: 3,
          retryBaseMs: 10,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        });
        const result = await client.fetchOrders('SP-20261209-0007');
        expect(result.ok).toBe(true);
        expect(hits).toBe(3);
        expect(sleeps).toEqual([10, 20]);
      },
    );
  });

  it('真 HTTP 请求：404 直接归类为查无此单', async () => {
    await withServer(
      () => ({ status: 404, body: '{"message":"specimen not found"}' }),
      async (baseUrl) => {
        const client = new HisOrdersClient({ baseUrl, timeoutMs: 5000, maxAttempts: 2 });
        const result = await client.fetchOrders('SP-20261209-0007');
        expect(result.ok).toBe(false);
        expect(result.error_code).toBe(HIS_HTTP_ERROR_CODES.NOT_FOUND);
        expect(result.attempts).toHaveLength(1);
      },
    );
  });
});

describe('小工具', () => {
  it('地址拼接不留双斜杠', () => {
    expect(joinHisUrl('https://his.internal.example/', '/api/v1/lab/orders')).toBe(
      'https://his.internal.example/api/v1/lab/orders',
    );
  });

  it('凭据脱敏把密钥抹成 ***', () => {
    expect(redactHisSecret('key=abc123 & x', 'abc123')).toBe('key=*** & x');
  });

  it('中止错误识别', () => {
    const error = new Error('aborted');
    error.name = 'AbortError';
    expect(isAbortError(error)).toBe(true);
    expect(isAbortError(new Error('ECONNREFUSED'))).toBe(false);
  });
});
