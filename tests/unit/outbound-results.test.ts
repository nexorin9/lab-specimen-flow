import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  OutboundClient,
  maskSecret,
  redactSecret,
  type FetchLike,
  type HttpResponseLike,
  type HttpRequestInit,
} from '../../src/outbound/client.ts';
import {
  MemoryWritebackLedger,
  RESULTS_PATH,
  RESULT_BODY_FIELDS,
  buildResultBody,
  extractReceiptNo,
  storeWritebackLedger,
  writebackResult,
} from '../../src/outbound/results.ts';
import { OUTBOUND_ERROR_CODES } from '../../src/core/codes.ts';
import { idempotencyKey } from '../../src/core/ids.ts';
import { RunStore } from '../../src/engine/store.ts';
import type { SpecimenRun } from '../../src/core/types.ts';

/**
 * 出站写回测试。
 *
 * 替身只存在于本文件：`fetchImpl` 注入一个按 HTTP 约定回包的本地函数，
 * 产品代码里没有任何针对替身的分支判断。
 */

interface CapturedCall {
  url: string;
  init: HttpRequestInit;
}

interface StubOptions {
  /** 每次调用依次返回的响应 */
  responses: Array<{ status: number; body: string }>;
  /** 网络层直接抛错（模拟连接失败） */
  throwOn?: 'network' | 'abort';
}

/** 记录每次调用的 URL / 请求头 / 请求体，并按脚本回包 */
function stubFetch(options: StubOptions): { impl: FetchLike; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  let index = 0;
  const impl: FetchLike = async (url: string, init: HttpRequestInit) => {
    calls.push({ url, init });
    if (options.throwOn === 'network') {
      throw new Error('ECONNREFUSED 127.0.0.1:9');
    }
    if (options.throwOn === 'abort') {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      throw error;
    }
    const scripted = options.responses[Math.min(index, options.responses.length - 1)];
    index += 1;
    const response: HttpResponseLike = {
      status: scripted.status,
      text: async () => scripted.body,
    };
    return response;
  };
  return { impl, calls };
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

/** 造一条处于「回传中」的运行记录 */
function makeRun(overrides: Partial<SpecimenRun> = {}): SpecimenRun {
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
    state: '回传中',
    attempts: 0,
    timestamps: { queued_at: null, started_at: null, ended_at: null },
    steps: [],
    source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
    ...overrides,
  };
}

function makeClient(responses: Array<{ status: number; body: string }>, opts: { throwOn?: 'network' | 'abort' } = {}) {
  const { impl, calls } = stubFetch({ responses, throwOn: opts.throwOn });
  const { sleep, waits } = recordingSleep();
  const client = new OutboundClient({
    baseUrl: 'https://lis.example-hospital.cn',
    apiKey: 'test-key-placeholder-1234',
    maxAttempts: 3,
    retryBaseMs: 500,
    fetchImpl: impl,
    sleep,
  });
  return { client, calls, waits };
}

describe('出站写回 · 结果 POST（LIS）', () => {
  it('写回成功：请求头带 Idempotency-Key，请求体字段齐全且不含患者标识', async () => {
    const { client, calls } = makeClient([
      { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-0001', accepted_at: '2026-12-09 09:41:03' }) },
    ]);
    const run = makeRun();

    const outcome = await writebackResult({ client, run });

    expect(outcome.success).toBe(true);
    expect(outcome.receipt_no).toBe('LIS-R-0001');
    expect(outcome.idempotency_key).toBe(`${run.specimen_no}:${run.result_version}`);
    expect(outcome.error_code).toBeNull();

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toBe(`https://lis.example-hospital.cn${RESULTS_PATH}`);
    expect(call.init.method).toBe('POST');
    expect(call.init.headers['Idempotency-Key']).toBe('SP-20261209-0007:a1b2c3d4e5f6');
    expect(call.init.headers.Authorization).toBe('Bearer test-key-placeholder-1234');

    const body = JSON.parse(call.init.body ?? '{}') as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([...RESULT_BODY_FIELDS].sort());
    expect(body.specimen_no).toBe('SP-20261209-0007');
    expect(body.result_value).toBe('5.4');
    expect(body.result_status).toBe('F');
    // 患者标识不出本机
    expect(Object.keys(body)).not.toContain('patient_ref');
    expect(call.init.body ?? '').not.toContain('PAT-REF-ONLY-IN-MEMORY');
  });

  it('重放同批不产生重复写回：调用计数不变，返回既有回执', async () => {
    const { client, calls } = makeClient([
      { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-0002' }) },
    ]);
    const ledger = new MemoryWritebackLedger();
    const run = makeRun();

    const first = await writebackResult({ client, run, ledger });
    const second = await writebackResult({ client, run, ledger });

    expect(first.success).toBe(true);
    expect(first.skipped).toBe(false);
    expect(second.success).toBe(true);
    expect(second.skipped).toBe(true);
    expect(second.receipt_no).toBe('LIS-R-0002');
    // 只有第一次真的发了出去
    expect(calls).toHaveLength(1);
  });

  it('缺 receipt_no 不算成功：本地绝不标「已回传」', async () => {
    const { client, calls } = makeClient([
      { status: 200, body: JSON.stringify({ accepted_at: '2026-12-09 09:41:03' }) },
    ]);
    const run = makeRun();

    const outcome = await writebackResult({ client, run });

    expect(outcome.success).toBe(false);
    expect(outcome.receipt_no).toBeNull();
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.RECEIPT_MISSING);
    // 状态不能是「已回传」
    expect(outcome.state).not.toBe('已回传');
    expect(outcome.state).toBe('待人工处理');
    expect(calls).toHaveLength(1);

    // 字段名对不上（别名）也不作数
    expect(extractReceiptNo({ receiptNo: 'X' })).toBeNull();
    expect(extractReceiptNo({ receipt_no: '  ' })).toBeNull();
    expect(extractReceiptNo({ receipt_no: 'OK' })).toBe('OK');
  });

  it('5xx 退避重试：最多 3 次尝试，退避序列 500/1000ms，仍失败则转待人工处理', async () => {
    const { client, calls, waits } = makeClient([
      { status: 503, body: JSON.stringify({ message: 'LIS 正在维护' }) },
    ]);
    const run = makeRun();

    const outcome = await writebackResult({ client, run });

    expect(calls).toHaveLength(3);
    expect(waits).toEqual([500, 1000]);
    expect(outcome.success).toBe(false);
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED);
    expect(outcome.error_class).toBe('server');
    expect(outcome.state).toBe('待人工处理');
    expect(outcome.raw_body).toContain('LIS 正在维护');
    // 每次尝试都留痕
    expect(outcome.attempts).toHaveLength(3);
    expect(outcome.attempts.map((a) => a.attempt)).toEqual([1, 2, 3]);
    expect(outcome.attempts[0].backoff_ms).toBe(500);
    expect(outcome.attempts[1].backoff_ms).toBe(1000);
    expect(outcome.attempts[2].backoff_ms).toBe(0);
  });

  it('5xx 后成功：中途恢复只留一次回执，前一次失败有留痕', async () => {
    const { client, calls, waits } = makeClient([
      { status: 500, body: JSON.stringify({ message: 'boom' }) },
      { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-0003' }) },
    ]);
    const run = makeRun();

    const outcome = await writebackResult({ client, run });

    expect(outcome.success).toBe(true);
    expect(outcome.receipt_no).toBe('LIS-R-0003');
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([500]);
    expect(outcome.attempts).toHaveLength(2);
    expect(outcome.attempts[0].error_code).toBe(OUTBOUND_ERROR_CODES.SERVER_ERROR);
    expect(outcome.attempts[1].error_code).toBeNull();
  });

  it('4xx 不重试：只调用一次，直接转待人工处理', async () => {
    const { client, calls, waits } = makeClient([
      { status: 400, body: JSON.stringify({ code: 'ORDER_NOT_WRITABLE', message: '申请单已作废' }) },
    ]);
    const run = makeRun();

    const outcome = await writebackResult({ client, run });

    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(outcome.success).toBe(false);
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.CLIENT_ERROR);
    expect(outcome.error_class).toBe('client');
    expect(outcome.state).toBe('待人工处理');
    expect(outcome.evidence_span).toContain('申请单已作废');
  });

  it('网络错按步重试；超次转待人工处理并留存原始响应体', async () => {
    const { client, calls, waits } = makeClient([{ status: 200, body: '{}' }], { throwOn: 'network' });
    const run = makeRun();

    const outcome = await writebackResult({ client, run });

    expect(calls).toHaveLength(3);
    expect(waits).toEqual([500, 1000]);
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED);
    expect(outcome.evidence_span).toContain('连接失败');
  });

  it('响应不是 JSON：判协议错，不重试', async () => {
    const { client, calls } = makeClient([{ status: 200, body: '<html>网关错误页</html>' }]);
    const run = makeRun();

    const outcome = await writebackResult({ client, run });

    expect(calls).toHaveLength(1);
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.RESPONSE_INVALID);
    expect(outcome.error_class).toBe('protocol');
  });

  it('回执号落事件流与索引：异常清单的「回执号」列有来源', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-outbound-'));
    try {
      const store = new RunStore({ rootDir: dir, clock: () => '2026-12-09T09:41:03Z' });
      const { client } = makeClient([
        { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-0004' }) },
      ]);
      const run = makeRun();

      const outcome = await writebackResult({ client, run, store });

      expect(outcome.success).toBe(true);
      const events = store.eventsOf(run.run_id);
      const receiptEvent = events.find((e) => e.type === 'receipt.recorded');
      expect(receiptEvent).toBeDefined();
      expect(receiptEvent?.payload.receipt_no).toBe('LIS-R-0004');
      expect(receiptEvent?.payload.idempotency_key).toBe(
        idempotencyKey(run.specimen_no, run.result_version),
      );
      // 索引投影出回执号
      expect(store.get(run.run_id)?.receipt?.receipt_no).toBe('LIS-R-0004');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('失败留痕：事件流里有失败步骤与错误码，原始响应体已脱敏', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-outbound-'));
    try {
      const store = new RunStore({ rootDir: dir, clock: () => '2026-12-09T09:41:03Z' });
      const { client } = makeClient([
        { status: 400, body: JSON.stringify({ message: 'test-key-placeholder-1234 无权写回' }) },
      ]);
      const run = makeRun();

      const outcome = await writebackResult({ client, run, store });

      expect(outcome.success).toBe(false);
      const events = store.eventsOf(run.run_id);
      const failed = events.find((e) => e.type === 'step.finished');
      expect(failed?.payload.step_name).toBe('回传');
      expect(failed?.payload.step_status).toBe('failed');
      expect(failed?.payload.error_code).toBe(OUTBOUND_ERROR_CODES.CLIENT_ERROR);
      // 凭据不得出现在任何落盘文本里
      const dumped = JSON.stringify(events);
      expect(dumped).not.toContain('test-key-placeholder-1234');
      expect(dumped).toContain('无权写回');
      // 状态转待人工处理并留痕
      const changed = events.find((e) => e.type === 'run.state_changed');
      expect(changed?.payload.to).toBe('待人工处理');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('事件流台账：回执落 events 后，重启（重建索引）幂等仍有效', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-outbound-'));
    try {
      const store = new RunStore({ rootDir: dir, clock: () => '2026-12-09T09:41:03Z' });
      const ledger = storeWritebackLedger(store);
      const { client, calls } = makeClient([
        { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-0005' }) },
      ]);
      const run = makeRun();

      const first = await writebackResult({ client, run, store, ledger });
      expect(first.success).toBe(true);

      // 模拟进程重启：新建仓储实例并从磁盘重建索引
      const restarted = new RunStore({ rootDir: dir, clock: () => '2026-12-09T09:41:03Z' });
      restarted.restore();
      const restartedLedger = storeWritebackLedger(restarted);

      const second = await writebackResult({ client, run, store: restarted, ledger: restartedLedger });
      expect(second.skipped).toBe(true);
      expect(second.receipt_no).toBe('LIS-R-0005');
      expect(calls).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('凭据不进证据句：脱敏与掩码两个口径都对', async () => {
    expect(redactSecret('key=test-key-abc123', 'test-key-abc123')).toBe('key=***');
    expect(redactSecret('key=test-key-abc123', undefined)).toBe('key=test-key-abc123');
    expect(maskSecret('test-key-placeholder-1234')).toBe('已配置（末 4 位：1234）');
    expect(maskSecret(undefined)).toBe('未配置');
  });

  it('请求体逐字段构造：不带任何额外字段', () => {
    const body = buildResultBody(makeRun());
    expect(Object.keys(body)).toEqual([...RESULT_BODY_FIELDS]);
    expect('patient_ref' in body).toBe(false);
  });
});
