import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CRITICAL_BODY_FIELDS,
  CRITICAL_VALUES_PATH,
  MemoryCriticalNoticeLedger,
  buildCriticalBody,
  criticalNoticeKey,
  nextCriticalNoticeSeq,
  notifyCriticalValue,
  storeCriticalNoticeLedger,
} from '../../src/outbound/critical-values.ts';
import {
  OutboundClient,
  type FetchLike,
  type HttpRequestInit,
  type HttpResponseLike,
} from '../../src/outbound/client.ts';
import { OUTBOUND_ERROR_CODES } from '../../src/core/codes.ts';
import { pauseRun, resumeRun } from '../../src/engine/pause.ts';
import { RunStore } from '../../src/engine/store.ts';
import type { CriticalChain } from '../../src/critical/trace.ts';

/**
 * 危急值通知出站测试。
 *
 * 替身只存在于本文件：`fetchImpl` 注入一个按 HTTP 约定回包的本地函数，
 * 产品代码里没有任何针对替身的分支判断。
 *
 * 本文件盯住的是三件事：
 * 1. **无双人核对签字时 `/critical-values` 一次都不发**（不是「发了被拒」）；
 * 2. **有签字才按 `Idempotency-Key: {specimen_no}:{notice_seq}` 提交一次并落回执号**；
 * 3. **重放不产生第二次调用**。
 */

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const THRESHOLD_SOURCE = '院内危急值清单 v2026.03 第 12 行：血钾 > 6.5 mmol/L';

interface CapturedCall {
  url: string;
  init: HttpRequestInit;
}

/** 记录每次调用并按脚本回包 */
function stubFetch(responses: Array<{ status: number; body: string }>): {
  impl: FetchLike;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  let index = 0;
  const impl: FetchLike = async (url: string, init: HttpRequestInit) => {
    calls.push({ url, init });
    const scripted = responses[Math.min(index, responses.length - 1)];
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

function makeClient(responses: Array<{ status: number; body: string }>) {
  const { impl, calls } = stubFetch(responses);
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

function newStore(): RunStore {
  const dir = mkdtempSync(join(tmpdir(), 'lab-critical-out-'));
  tempDirs.push(dir);
  let tick = 0;
  return new RunStore({
    rootDir: dir,
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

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
      result_value: '6.8',
      unit: 'mmol/L',
      ref_range: '3.9-6.1',
      abnormal_flag: 'HH',
      result_status: 'F',
      result_version: 'a1b2c3d4e5f6',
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

/** 挂起并完成双人核对签字：标本进入「危急值已通知」，闸门放行 */
function seedSignedOffRun(store: RunStore, runId: string, specimenNo: string): void {
  seedProducedRun(store, runId, specimenNo);
  pauseRun(store, runId, {
    wait_key: `${specimenNo}:v1`,
    threshold_source: THRESHOLD_SOURCE,
    deadline_at: '2026-12-09T10:00:00Z',
  });
  resumeRun(store, runId, {
    wait_key: `${specimenNo}:v1`,
    confirmed_by: ['TECH-017', 'TECH-042'],
    signed_at: '2026-12-09T09:41:00Z',
    threshold_source: THRESHOLD_SOURCE,
    conclusion: '一致',
  });
}

/** 传递链六环节（通知渠道 / 接报人 / 接报时刻 / 最终状态） */
const CHAIN: CriticalChain = {
  noticed_at: '2026-12-09T09:38:00Z',
  notified_at: '2026-12-09T09:45:00Z',
  channel: '检验科危急值专线',
  received_at: '2026-12-09T09:46:00Z',
  received_by: 'WARD-07',
  final_state: '已接报',
};

describe('危急值通知出站 · 无双人签字时一次都不发', () => {
  it('无双人核对签字记录：/critical-values 调用次数为 0（不是「发了被拒」）', async () => {
    const store = newStore();
    seedProducedRun(store, 'run-c1', 'LAB20261200021');
    pauseRun(store, 'run-c1', {
      wait_key: 'LAB20261200021:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
    });

    const { client, calls } = makeClient([
      { status: 200, body: JSON.stringify({ receipt_no: 'LIS-CV-0001' }) },
    ]);
    const record = store.get('run-c1')!;

    const outcome = await notifyCriticalValue({ client, record, chain: CHAIN });

    // 关键断言：一次都没发出去
    expect(calls).toHaveLength(0);
    expect(outcome.sent).toBe(false);
    expect(outcome.gate_passed).toBe(false);
    expect(outcome.gate_error_code).toBe('SIGNATURE_PENDING');
    expect(outcome.success).toBe(false);
    expect(outcome.receipt_no).toBeNull();
    expect(outcome.attempts).toHaveLength(0);
    // 状态不变：仍在等人签字
    expect(outcome.state).toBe('危急值待确认');
    expect(store.get('run-c1')?.state).toBe('危急值待确认');
    // 也没有任何通知回执落盘
    expect(store.get('run-c1')?.critical_notice).toBeNull();
  });

  it('完全没有挂起记录：闸门问不过，同样一次都不发', async () => {
    const store = newStore();
    seedProducedRun(store, 'run-c2', 'LAB20261200022');

    const { client, calls } = makeClient([
      { status: 200, body: JSON.stringify({ receipt_no: 'LIS-CV-0002' }) },
    ]);
    const record = store.get('run-c2')!;

    const outcome = await notifyCriticalValue({ client, record, chain: CHAIN });

    expect(calls).toHaveLength(0);
    expect(outcome.gate_passed).toBe(false);
    expect(outcome.gate_error_code).toBe('SIGNATURE_MISSING');
  });

  it('挂起超时未签：闸门问不过，一次都不发', async () => {
    const store = newStore();
    seedProducedRun(store, 'run-c3', 'LAB20261200023');
    pauseRun(store, 'run-c3', {
      wait_key: 'LAB20261200023:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
    });
    store.append({
      run_id: 'run-c3',
      type: 'run.pause_expired',
      payload: { wait_key: 'LAB20261200023:v1', expired_at: '2026-12-09T10:30:00Z', waited_ms: 3_600_000 },
    });

    const { client, calls } = makeClient([
      { status: 200, body: JSON.stringify({ receipt_no: 'LIS-CV-0003' }) },
    ]);
    const record = store.get('run-c3')!;

    const outcome = await notifyCriticalValue({ client, record, chain: CHAIN });

    expect(calls).toHaveLength(0);
    expect(outcome.gate_error_code).toBe('SIGNATURE_EXPIRED');
  });
});

describe('危急值通知出站 · 有双人签字才发', () => {
  it('有签字记录：按 Idempotency-Key: {specimen_no}:{notice_seq} 提交一次并落回执号', async () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c4', 'LAB20261200024');
    const { client, calls } = makeClient([
      { status: 200, body: JSON.stringify({ receipt_no: 'LIS-CV-0004', accepted_at: '2026-12-09 09:45:03' }) },
    ]);
    const record = store.get('run-c4')!;

    const outcome = await notifyCriticalValue({
      client,
      record,
      chain: CHAIN,
      notice_seq: 1,
      store,
    });

    expect(outcome.sent).toBe(true);
    expect(outcome.gate_passed).toBe(true);
    expect(outcome.success).toBe(true);
    expect(outcome.receipt_no).toBe('LIS-CV-0004');
    expect(outcome.idempotency_key).toBe('LAB20261200024:1');
    expect(outcome.idempotency_key).toBe(criticalNoticeKey('LAB20261200024', 1));

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toBe(`https://lis.example-hospital.cn${CRITICAL_VALUES_PATH}`);
    expect(call.init.method).toBe('POST');
    expect(call.init.headers['Idempotency-Key']).toBe('LAB20261200024:1');
    expect(call.init.headers.Authorization).toBe('Bearer test-key-placeholder-1234');

    // 请求体：只有规范的 12 个字段，且不含患者标识
    const body = JSON.parse(call.init.body ?? '{}') as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([...CRITICAL_BODY_FIELDS].sort());
    expect(body.specimen_no).toBe('LAB20261200024');
    expect(body.notice_seq).toBe(1);
    expect(body.test_code).toBe('K');
    expect(body.result_value).toBe('6.8');
    expect(body.unit).toBe('mmol/L');
    expect(body.threshold_source).toBe(THRESHOLD_SOURCE);
    expect(body.confirmed_by).toEqual(['TECH-017', 'TECH-042']);
    expect(body.signed_at).toBe('2026-12-09T09:41:00Z');
    expect(body.channel).toBe('检验科危急值专线');
    expect(body.received_by).toBe('WARD-07');
    expect(body.received_at).toBe('2026-12-09T09:46:00Z');
    expect(body.final_state).toBe('已接报');
    expect(Object.keys(body)).not.toContain('patient_ref');
    expect(call.init.body ?? '').not.toContain('PAT-REF-ONLY-IN-MEMORY');
  });

  it('回执号落事件流与索引：异常清单的「回执号」列有来源', async () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c5', 'LAB20261200025');
    const { client } = makeClient([
      { status: 200, body: JSON.stringify({ receipt_no: 'LIS-CV-0005' }) },
    ]);
    const record = store.get('run-c5')!;

    const outcome = await notifyCriticalValue({ client, record, chain: CHAIN, store });

    expect(outcome.success).toBe(true);
    const events = store.eventsOf('run-c5');
    const noticeEvent = events.find((e) => e.type === 'critical.notice');
    expect(noticeEvent).toBeDefined();
    expect(noticeEvent?.payload.result).toBe('sent');
    expect(noticeEvent?.payload.receipt_no).toBe('LIS-CV-0005');
    expect(noticeEvent?.payload.idempotency_key).toBe('LAB20261200025:1');
    expect(noticeEvent?.payload.notice_seq).toBe(1);
    expect(noticeEvent?.payload.threshold_source).toBe(THRESHOLD_SOURCE);
    expect(noticeEvent?.payload.signed_at).toBe('2026-12-09T09:41:00Z');
    // 索引投影出通知回执（与结果回执分开存）
    expect(store.get('run-c5')?.critical_notice?.receipt_no).toBe('LIS-CV-0005');
    expect(store.get('run-c5')?.critical_notice?.notice_seq).toBe(1);
    // 结果回执没有被通知回执顶掉
    expect(store.get('run-c5')?.receipt).toBeNull();
    // 落盘事件不含患者标识
    expect(JSON.stringify(events)).not.toContain('patient_ref');
  });

  it('重放同一次通知：不产生第二次调用，返回既有回执', async () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c6', 'LAB20261200026');
    const { client, calls } = makeClient([
      { status: 200, body: JSON.stringify({ receipt_no: 'LIS-CV-0006' }) },
    ]);
    const ledger = storeCriticalNoticeLedger(store);

    const first = await notifyCriticalValue({
      client,
      record: store.get('run-c6')!,
      chain: CHAIN,
      ledger,
      store,
    });
    const second = await notifyCriticalValue({
      client,
      record: store.get('run-c6')!,
      chain: CHAIN,
      ledger,
      store,
    });

    expect(first.success).toBe(true);
    expect(first.skipped).toBe(false);
    expect(second.success).toBe(true);
    expect(second.skipped).toBe(true);
    expect(second.sent).toBe(false);
    expect(second.receipt_no).toBe('LIS-CV-0006');
    // 只有第一次真的发了出去
    expect(calls).toHaveLength(1);
  });

  it('进程重启后幂等仍有效：重建索引后重放依旧不产生第二次调用', async () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c7', 'LAB20261200027');
    const { client, calls } = makeClient([
      { status: 200, body: JSON.stringify({ receipt_no: 'LIS-CV-0007' }) },
    ]);
    const ledger = storeCriticalNoticeLedger(store);

    const first = await notifyCriticalValue({
      client,
      record: store.get('run-c7')!,
      chain: CHAIN,
      ledger,
      store,
    });
    expect(first.success).toBe(true);

    // 模拟进程重启：新建仓储实例并从磁盘重建索引
    const rootDir = store.eventsDir.replace(/events$/, '');
    const restarted = new RunStore({ rootDir });
    restarted.restore();
    const restartedLedger = storeCriticalNoticeLedger(restarted);

    const second = await notifyCriticalValue({
      client,
      record: restarted.get('run-c7')!,
      chain: CHAIN,
      ledger: restartedLedger,
      store: restarted,
    });

    expect(second.skipped).toBe(true);
    expect(second.receipt_no).toBe('LIS-CV-0007');
    expect(calls).toHaveLength(1);
    // 重启后签字凭据仍在：闸门仍然放行，不是「重启就绕过人工确认」
    expect(second.gate_passed).toBe(true);
  });

  it('内存台账同样拦得住重放：第二次不外发', async () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c8', 'LAB20261200028');
    const { client, calls } = makeClient([
      { status: 200, body: JSON.stringify({ receipt_no: 'LIS-CV-0008' }) },
    ]);
    const ledger = new MemoryCriticalNoticeLedger();

    const first = await notifyCriticalValue({
      client,
      record: store.get('run-c8')!,
      chain: CHAIN,
      ledger,
    });
    const second = await notifyCriticalValue({
      client,
      record: store.get('run-c8')!,
      chain: CHAIN,
      ledger,
    });

    expect(first.success).toBe(true);
    expect(second.skipped).toBe(true);
    expect(second.receipt_no).toBe('LIS-CV-0008');
    expect(calls).toHaveLength(1);
  });
});

describe('危急值通知出站 · 回执语义与失败处置', () => {
  it('缺 receipt_no 不算成功：本地绝不标已通知', async () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c9', 'LAB20261200029');
    const { client, calls } = makeClient([
      { status: 200, body: JSON.stringify({ accepted_at: '2026-12-09 09:45:03' }) },
    ]);
    const record = store.get('run-c9')!;

    const outcome = await notifyCriticalValue({ client, record, chain: CHAIN, store });

    expect(outcome.success).toBe(false);
    expect(outcome.receipt_no).toBeNull();
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.RECEIPT_MISSING);
    expect(outcome.error_class).toBe('receipt');
    expect(calls).toHaveLength(1);
    // 通知回执没有落进索引
    expect(store.get('run-c9')?.critical_notice).toBeNull();
    // 失败事件留痕，带错误码与证据句
    const failed = store.eventsOf('run-c9').find((e) => e.type === 'critical.notice');
    expect(failed?.payload.result).toBe('failed');
    expect(failed?.payload.error_code).toBe(OUTBOUND_ERROR_CODES.RECEIPT_MISSING);
    expect(store.get('run-c9')?.last_error?.error_code).toBe(OUTBOUND_ERROR_CODES.RECEIPT_MISSING);
  });

  it('5xx 退避重试超次：判失败并留原始响应体，绝不标成功', async () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c10', 'LAB20261200030');
    const { client, calls, waits } = makeClient([
      { status: 503, body: JSON.stringify({ message: 'LIS 危急值服务正在维护' }) },
    ]);
    const record = store.get('run-c10')!;

    const outcome = await notifyCriticalValue({ client, record, chain: CHAIN, store });

    expect(calls).toHaveLength(3);
    expect(waits).toEqual([500, 1000]);
    expect(outcome.success).toBe(false);
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED);
    expect(outcome.error_class).toBe('server');
    expect(outcome.raw_body).toContain('LIS 危急值服务正在维护');
    expect(outcome.evidence_span).toContain('LIS 危急值服务正在维护');
    expect(store.get('run-c10')?.critical_notice).toBeNull();
    // 每次失败尝试都进事件流（与结果写回同口径：逐次留痕，末次退避时长为 0）
    const retries = store.eventsOf('run-c10').filter((e) => e.type === 'run.retried');
    expect(retries).toHaveLength(3);
    expect(retries[0]?.payload.step_name).toBe('危急值通知');
    expect(retries.map((e) => e.payload.attempt)).toEqual([1, 2, 3]);
    expect(retries.map((e) => e.payload.backoff_ms)).toEqual([500, 1000, 0]);
    expect(retries[0]?.payload.error_code).toBe(OUTBOUND_ERROR_CODES.SERVER_ERROR);
  });

  it('4xx 不重试：只调用一次直接判失败', async () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c11', 'LAB20261200031');
    const { client, calls, waits } = makeClient([
      { status: 400, body: JSON.stringify({ code: 'NOTICE_REJECTED', message: '危急值通知字段不被接受' }) },
    ]);
    const record = store.get('run-c11')!;

    const outcome = await notifyCriticalValue({ client, record, chain: CHAIN, store });

    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(outcome.success).toBe(false);
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.CLIENT_ERROR);
    expect(outcome.error_class).toBe('client');
    expect(outcome.evidence_span).toContain('危急值通知字段不被接受');
  });

  it('凭据不进证据句与事件流：脱敏后仍留得住失败原因', async () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c12', 'LAB20261200032');
    const { client } = makeClient([
      { status: 400, body: JSON.stringify({ message: 'test-key-placeholder-1234 无权发通知' }) },
    ]);
    const record = store.get('run-c12')!;

    const outcome = await notifyCriticalValue({ client, record, chain: CHAIN, store });

    expect(outcome.success).toBe(false);
    expect(outcome.evidence_span).toContain('无权发通知');
    expect(outcome.evidence_span).not.toContain('test-key-placeholder-1234');
    const dumped = JSON.stringify(store.eventsOf('run-c12'));
    expect(dumped).not.toContain('test-key-placeholder-1234');
  });
});

describe('危急值通知出站 · 请求体与序号口径', () => {
  it('请求体逐字段构造：只有规范的 12 个字段，无患者标识', () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c13', 'LAB20261200033');
    const body = buildCriticalBody(store.get('run-c13')!, 2, CHAIN);

    expect(Object.keys(body).sort()).toEqual([...CRITICAL_BODY_FIELDS].sort());
    expect('patient_ref' in body).toBe(false);
    expect('order_no' in body).toBe(false);
    expect(body.notice_seq).toBe(2);
  });

  it('传递链缺失时：对应字段为 null，不编一个渠道出来', () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c14', 'LAB20261200034');
    const body = buildCriticalBody(store.get('run-c14')!, 1, null);

    expect(body.channel).toBeNull();
    expect(body.received_by).toBeNull();
    expect(body.received_at).toBeNull();
    expect(body.final_state).toBeNull();
    // 签字凭据仍在 —— 那是通知的前提，缺了闸门根本不会放行
    expect(body.confirmed_by).toEqual(['TECH-017', 'TECH-042']);
  });

  it('通知序号口径：已成功发出 N 条则下一条为 N+1；失败的不计数', async () => {
    const store = newStore();
    seedSignedOffRun(store, 'run-c15', 'LAB20261200035');
    expect(nextCriticalNoticeSeq(store, 'LAB20261200035')).toBe(1);

    // 先失败一次：失败的不计数，重试仍是同一条通知（同一个幂等键）
    const failing = makeClient([{ status: 500, body: JSON.stringify({ message: 'boom' }) }]);
    const failedOutcome = await notifyCriticalValue({
      client: failing.client,
      record: store.get('run-c15')!,
      chain: CHAIN,
      store,
    });
    expect(failedOutcome.success).toBe(false);
    expect(nextCriticalNoticeSeq(store, 'LAB20261200035')).toBe(1);

    // 再成功一次：成功计数 +1
    const ok = makeClient([{ status: 200, body: JSON.stringify({ receipt_no: 'LIS-CV-0035' }) }]);
    const okOutcome = await notifyCriticalValue({
      client: ok.client,
      record: store.get('run-c15')!,
      chain: CHAIN,
      store,
    });
    expect(okOutcome.success).toBe(true);
    expect(nextCriticalNoticeSeq(store, 'LAB20261200035')).toBe(2);
    // 别的标本互不影响
    expect(nextCriticalNoticeSeq(store, 'LAB20261209999')).toBe(1);
  });
});
