import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  OutboundClient,
  type FetchLike,
  type HttpResponseLike,
  type HttpRequestInit,
} from '../../src/outbound/client.ts';
import {
  RESULTS_PATH,
  RESULT_BODY_FIELDS,
  extractReceiptNo,
  storeWritebackLedger,
  writebackResult,
} from '../../src/outbound/results.ts';
import {
  buildManualQueue,
  findByIdempotencyKey,
  replayFailedWriteback,
} from '../../src/outbound/replay.ts';
import {
  FAILURE_BUCKET_META,
  FAILURE_BUCKETS,
  OUTBOUND_ERROR_CODES,
  REPLAY_ERROR_CODES,
  failureBucketOf,
} from '../../src/core/codes.ts';
import { idempotencyKey } from '../../src/core/ids.ts';
import { RunStore } from '../../src/engine/store.ts';
import { RunLogger } from '../../src/engine/logger.ts';
import { ManualQueuePanel } from '../../src/ui/components/index.ts';
import {
  filterManualQueueRows,
  manualQueueFacets,
  toManualQueueRows,
} from '../../src/ui/manual-queue.ts';
import type { SpecimenRun } from '../../src/core/types.ts';

/**
 * 出站写回失败 · 重放 · 人工处理队列。
 *
 * 替身只存在于本文件：`fetchImpl` 注入一个按 HTTP 约定回包的本地函数，
 * 产品代码里没有任何针对替身的分支判断。
 *
 * 这一组断言守着三件事：
 *   1. 失败**绝不**在本地标成功（没有回执号就是没写进去）；
 *   2. 失败留证（原始响应体脱敏后落运行日志），人能拿去问厂商；
 *   3. 重放**不产生第二次写回**（幂等兜底），且只重发当初失败的那一份请求。
 */

interface CapturedCall {
  url: string;
  init: HttpRequestInit;
}

interface StubOptions {
  /** 每次调用依次返回的响应；用完沿用最后一个 */
  responses: Array<{ status: number; body: string }>;
  /** 网络层直接抛错 */
  throwOn?: 'network';
}

/** 记录每次调用并按脚本回包 */
function stubFetch(options: StubOptions): { impl: FetchLike; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  let index = 0;
  const impl: FetchLike = async (url: string, init: HttpRequestInit) => {
    calls.push({ url, init });
    if (options.throwOn === 'network') {
      throw new Error('ECONNREFUSED 10.0.0.7:8080');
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

function makeClient(
  responses: Array<{ status: number; body: string }>,
  opts: { throwOn?: 'network' } = {},
) {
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

/** 造一条处于「回传中」的运行记录 */
function makeRun(overrides: Partial<SpecimenRun> = {}): SpecimenRun {
  return {
    run_id: 'run-test-0032',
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

/** 把一条运行写进事件流索引（模拟它已经跑起来了） */
function seedRun(store: RunStore, run: SpecimenRun): void {
  store.append({
    run_id: run.run_id,
    type: 'run.created',
    payload: {
      specimen_no: run.specimen_no,
      order_no: run.order_no,
      analyzer_id: run.analyzer_id,
      test_code: run.test_code,
      test_name: '血钾',
      result_value: run.result_value,
      unit: run.unit,
      ref_range: run.ref_range,
      abnormal_flag: run.abnormal_flag,
      result_status: run.result_status,
      result_version: run.result_version,
      idempotency_key: idempotencyKey(run.specimen_no, run.result_version),
      state: run.state,
      source: {
        source_kind: run.source.source_kind,
        source_ref: run.source.source_ref,
        source_line_ref: run.source.source_line_ref,
      },
    },
  });
}

/** 临时数据目录 + 仓储 + 运行日志 */
function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'lab-replay-'));
  const store = new RunStore({ rootDir: dir, clock: () => '2026-12-09T09:41:03Z' });
  const logger = new RunLogger({ rootDir: dir, clock: () => '2026-12-09T09:41:03Z' });
  return {
    dir,
    store,
    logger,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** 读运行日志（每行一条 JSON） */
function readLogLines(dir: string): Array<Record<string, unknown>> {
  const raw = readFileSync(join(dir, 'events', 'run.log.jsonl'), 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('出站写回失败 · 重试超次转人工处理', () => {
  it('5xx 重试超次：条目转「待人工处理」，本地绝不标「已回传」', async () => {
    const { store, logger, cleanup } = makeStore();
    try {
      const { client, calls, waits } = makeClient([
        { status: 503, body: JSON.stringify({ message: 'LIS 网关正在维护' }) },
      ]);
      const run = makeRun();
      seedRun(store, run);

      const outcome = await writebackResult({ client, run, store, logger });

      expect(calls).toHaveLength(3);
      expect(waits).toEqual([500, 1000]);
      expect(outcome.success).toBe(false);
      expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED);
      expect(outcome.state).toBe('待人工处理');
      // 本地状态不等于「已回传」——没有回执号就是没写进去
      expect(outcome.state).not.toBe('已回传');
      expect(store.get(run.run_id)?.state).toBe('待人工处理');
      expect(store.get(run.run_id)?.receipt).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('原始响应体落进事件流与运行日志（脱敏后），人能拿去问厂商', async () => {
    const { dir, store, logger, cleanup } = makeStore();
    try {
      const { client } = makeClient([
        {
          status: 500,
          body: JSON.stringify({ message: 'test-key-placeholder-1234 上游网关拒绝，请检查写回字段' }),
        },
      ]);
      const run = makeRun();
      seedRun(store, run);

      await writebackResult({ client, run, store, logger });

      // 事件流：留了请求体、错误码、分色与原始响应体
      const failed = store.eventsOf(run.run_id).find((e) => e.type === 'outbound.failed');
      expect(failed).toBeDefined();
      expect(failed?.payload.error_code).toBe(OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED);
      expect(failed?.payload.error_bucket).toBe(FAILURE_BUCKETS.SERVICE);
      expect(failed?.payload.idempotency_key).toBe(
        idempotencyKey(run.specimen_no, run.result_version),
      );
      expect(failed?.payload.raw_body).toContain('上游网关拒绝');
      // 凭据不得出现在落盘文本里
      expect(JSON.stringify(store.eventsOf(run.run_id))).not.toContain('test-key-placeholder-1234');
      // 请求体留的是当初发出去的那一份（12 字段，无患者标识）
      const body = failed?.payload.request_body as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual([...RESULT_BODY_FIELDS].sort());
      expect(body.patient_ref).toBeUndefined();

      // 运行日志：原始响应体在日志里（脱敏后）
      const lines = readLogLines(dir);
      const entry = lines.find((l) => l.event === 'outbound.failed');
      expect(entry).toBeDefined();
      expect(String(entry?.raw_body)).toContain('上游网关拒绝');
      expect(String(entry?.raw_body)).not.toContain('test-key-placeholder-1234');
      expect(entry?.error_code).toBe(OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED);
      expect(entry?.error_class).toBe('server');
    } finally {
      cleanup();
    }
  });

  it('原始响应体里混进患者标识：不落原文，明确标「未留存」', async () => {
    const { dir, store, logger, cleanup } = makeStore();
    try {
      const { client } = makeClient([
        { status: 400, body: JSON.stringify({ message: '住院号 001 与申请单不一致' }) },
      ]);
      const run = makeRun();
      seedRun(store, run);

      await writebackResult({ client, run, store, logger });

      const lines = readLogLines(dir);
      const entry = lines.find((l) => l.event === 'outbound.failed');
      expect(String(entry?.raw_body)).toContain('未留存');
      expect(String(entry?.raw_body)).not.toContain('001');
      // 整个数据目录里都不该有这句原文
      const dumped = JSON.stringify(store.list()) + JSON.stringify(store.eventsOf(run.run_id));
      expect(dumped).not.toContain('住院号');
    } finally {
      cleanup();
    }
  });
});

describe('出站失败的错误码分色（4xx / 5xx / 网络错）', () => {
  it('四类分色各归其类，且处置动作写在元信息里', () => {
    expect(failureBucketOf(OUTBOUND_ERROR_CODES.CLIENT_ERROR, 'client')).toBe(
      FAILURE_BUCKETS.CONFIG,
    );
    expect(failureBucketOf(OUTBOUND_ERROR_CODES.SERVER_ERROR, 'server')).toBe(
      FAILURE_BUCKETS.SERVICE,
    );
    expect(failureBucketOf(OUTBOUND_ERROR_CODES.NETWORK_ERROR, 'network')).toBe(
      FAILURE_BUCKETS.NETWORK,
    );
    expect(failureBucketOf(OUTBOUND_ERROR_CODES.TIMEOUT, 'timeout')).toBe(
      FAILURE_BUCKETS.NETWORK,
    );
    expect(failureBucketOf(OUTBOUND_ERROR_CODES.RECEIPT_MISSING, 'receipt')).toBe(
      FAILURE_BUCKETS.MANUAL,
    );
    // 重试超次本身不带信息量：按归类分色（网络错超次 ≠ 服务异常超次）
    expect(failureBucketOf(OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED, 'network')).toBe(
      FAILURE_BUCKETS.NETWORK,
    );
    expect(failureBucketOf(OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED, 'server')).toBe(
      FAILURE_BUCKETS.SERVICE,
    );
  });

  it('分色元信息写清「该找谁、该不该再试」', () => {
    expect(FAILURE_BUCKET_META[FAILURE_BUCKETS.CONFIG].label).toBe('配置错');
    expect(FAILURE_BUCKET_META[FAILURE_BUCKETS.CONFIG].retryable).toBe(false);
    expect(FAILURE_BUCKET_META[FAILURE_BUCKETS.CONFIG].owner).toBe('信息科');
    expect(FAILURE_BUCKET_META[FAILURE_BUCKETS.SERVICE].label).toBe('服务异常');
    expect(FAILURE_BUCKET_META[FAILURE_BUCKETS.SERVICE].retryable).toBe(true);
    expect(FAILURE_BUCKET_META[FAILURE_BUCKETS.NETWORK].label).toBe('网络错');
    expect(FAILURE_BUCKET_META[FAILURE_BUCKETS.NETWORK].retryable).toBe(true);
    expect(FAILURE_BUCKET_META[FAILURE_BUCKETS.MANUAL].label).toBe('待人工核对');
    // 分色令牌名给界面取色用，不在代码里写死颜色
    for (const meta of Object.values(FAILURE_BUCKET_META)) {
      expect(meta.token.startsWith('--failure-')).toBe(true);
    }
  });

  it('4xx 与 5xx 在队列里分到不同的色', async () => {
    const { store, cleanup } = makeStore();
    try {
      const client4xx = makeClient([{ status: 400, body: '{"message":"字段不被接受"}' }]);
      const run4xx = makeRun({ run_id: 'run-4xx', specimen_no: 'SP-20261209-0001' });
      seedRun(store, run4xx);
      await writebackResult({ client: client4xx.client, run: run4xx, store });

      const client5xx = makeClient([{ status: 500, body: '{"message":"服务异常"}' }]);
      const run5xx = makeRun({ run_id: 'run-5xx', specimen_no: 'SP-20261209-0002' });
      seedRun(store, run5xx);
      await writebackResult({ client: client5xx.client, run: run5xx, store });

      const queue = buildManualQueue(store);
      expect(queue).toHaveLength(2);
      const byKey = new Map(queue.map((item) => [item.specimen_no, item]));
      expect(byKey.get('SP-20261209-0001')?.error_bucket).toBe(FAILURE_BUCKETS.CONFIG);
      expect(byKey.get('SP-20261209-0001')?.error_bucket_token).toBe('--failure-config');
      expect(byKey.get('SP-20261209-0002')?.error_bucket).toBe(FAILURE_BUCKETS.SERVICE);
      expect(byKey.get('SP-20261209-0002')?.error_bucket_token).toBe('--failure-service');
    } finally {
      cleanup();
    }
  });
});

describe('人工处理队列（按仪器 / 错误码筛选）', () => {
  it('只收写回失败、还等着人工处理的条目；拒判类的不混进来', async () => {
    const { store, cleanup } = makeStore();
    try {
      const { client } = makeClient([{ status: 503, body: '{"message":"维护"}' }]);
      const run = makeRun();
      seedRun(store, run);
      await writebackResult({ client, run, store });

      // 一条不是写回失败的「待人工处理」（拒判类，没有留存的写回请求）
      store.append({
        run_id: 'run-reject',
        type: 'run.created',
        payload: {
          specimen_no: 'SP-20261209-0099',
          order_no: 'ORD-20261209-0099',
          analyzer_id: 'AU6800-09',
          test_code: 'NA',
          result_version: 'v-reject',
          idempotency_key: 'SP-20261209-0099:v-reject',
          state: '结果已产出',
        },
      });
      store.append({
        run_id: 'run-reject',
        type: 'run.state_changed',
        payload: {
          from: '结果已产出',
          to: '待人工处理',
          actor: 'program',
          reason: '裁决拒判',
          error_code: 'BIND_ORDER_AMBIGUOUS',
        },
      });

      const queue = buildManualQueue(store);
      expect(queue).toHaveLength(1);
      expect(queue[0].specimen_no).toBe('SP-20261209-0007');
      expect(queue[0].replayable).toBe(true);
      expect(queue[0].state).toBe('待人工处理');
    } finally {
      cleanup();
    }
  });

  it('按仪器号 / 错误码 / 分色三种口径各筛一次', async () => {
    const { store, cleanup } = makeStore();
    try {
      const cases = [
        { runId: 'run-a', specimen: 'SP-20261209-0011', analyzer: 'AU6800-01', status: 503 },
        { runId: 'run-b', specimen: 'SP-20261209-0012', analyzer: 'BC-6800-02', status: 503 },
        { runId: 'run-c', specimen: 'SP-20261209-0013', analyzer: 'AU6800-01', status: 400 },
      ];
      for (const item of cases) {
        const { client } = makeClient([{ status: item.status, body: '{"message":"失败"}' }]);
        const run = makeRun({
          run_id: item.runId,
          specimen_no: item.specimen,
          analyzer_id: item.analyzer,
          result_version: `v-${item.runId}`,
        });
        seedRun(store, run);
        await writebackResult({ client, run, store });
      }

      expect(buildManualQueue(store)).toHaveLength(3);
      // 按仪器筛
      const byAnalyzer = buildManualQueue(store, { analyzer_id: 'AU6800-01' });
      expect(byAnalyzer).toHaveLength(2);
      expect(byAnalyzer.map((i) => i.analyzer_id)).toEqual(['AU6800-01', 'AU6800-01']);
      // 按错误码筛
      const byCode = buildManualQueue(store, {
        error_code: OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED,
      });
      expect(byCode).toHaveLength(2);
      // 按分色筛
      const byBucket = buildManualQueue(store, { error_bucket: FAILURE_BUCKETS.CONFIG });
      expect(byBucket).toHaveLength(1);
      expect(byBucket[0].specimen_no).toBe('SP-20261209-0013');
      // 筛不到时给空数组，不给 null
      expect(buildManualQueue(store, { analyzer_id: '不存在的机器' })).toEqual([]);
    } finally {
      cleanup();
    }
  });
});

describe('单条重放', () => {
  it('重放成功：原样重发当初那份请求，拿到回执号，本地才标「已回传」', async () => {
    const { store, logger, cleanup } = makeStore();
    try {
      const failing = makeClient([{ status: 503, body: '{"message":"维护"}' }]);
      const run = makeRun();
      seedRun(store, run);
      await writebackResult({ client: failing.client, run, store, logger });

      const key = idempotencyKey(run.specimen_no, run.result_version);
      expect(buildManualQueue(store)).toHaveLength(1);

      // LIS 恢复后重放
      const healthy = makeClient([
        { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-9001' }) },
      ]);
      const outcome = await replayFailedWriteback({
        client: healthy.client,
        store,
        logger,
        ledger: storeWritebackLedger(store),
        replayed_by: 'TECH-017',
      }, key);

      expect(outcome.replayed).toBe(true);
      expect(outcome.success).toBe(true);
      expect(outcome.receipt_no).toBe('LIS-R-9001');
      expect(outcome.state).toBe('已回传');

      // 原样重发：请求体与当初失败的那一份逐字段相等
      expect(healthy.calls).toHaveLength(1);
      const replayedBody = JSON.parse(healthy.calls[0].init.body ?? '{}') as Record<string, unknown>;
      const failedEvent = store
        .eventsOf(run.run_id)
        .find((e) => e.type === 'outbound.failed');
      const originalBody = failedEvent?.payload.request_body as Record<string, unknown>;
      expect(replayedBody).toEqual(originalBody);
      expect(healthy.calls[0].init.headers['Idempotency-Key']).toBe(key);

      // 回执号落盘；队列清空（不再待人工处理）
      expect(store.get(run.run_id)?.receipt?.receipt_no).toBe('LIS-R-9001');
      expect(store.get(run.run_id)?.pending_writeback).toBeNull();
      expect(buildManualQueue(store)).toHaveLength(0);

      // 重放留痕
      const replayed = store.eventsOf(run.run_id).find((e) => e.type === 'outbound.replayed');
      expect(replayed?.payload.result).toBe('sent');
      expect(replayed?.payload.receipt_no).toBe('LIS-R-9001');
      expect(replayed?.payload.replayed_by).toBe('TECH-017');
    } finally {
      cleanup();
    }
  });

  it('重放不产生重复写回：已写回过的条目再重放，一次外发都不发起', async () => {
    const { store, logger, cleanup } = makeStore();
    try {
      const healthy = makeClient([
        { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-9002' }) },
      ]);
      const run = makeRun();
      seedRun(store, run);
      const first = await writebackResult({
        client: healthy.client,
        run,
        store,
        logger,
        ledger: storeWritebackLedger(store),
      });
      expect(first.success).toBe(true);
      expect(healthy.calls).toHaveLength(1);

      const key = idempotencyKey(run.specimen_no, run.result_version);
      const outcome = await replayFailedWriteback({
        client: healthy.client,
        store,
        logger,
        ledger: storeWritebackLedger(store),
      }, key);

      expect(outcome.replayed).toBe(false);
      expect(outcome.skipped).toBe(true);
      expect(outcome.success).toBe(true);
      expect(outcome.receipt_no).toBe('LIS-R-9002');
      // 关键：调用计数不变
      expect(healthy.calls).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  it('重放仍失败：留在「待人工处理」，原始响应体刷新，队列条目还在', async () => {
    const { store, logger, cleanup } = makeStore();
    try {
      const failing = makeClient([{ status: 503, body: '{"message":"还在维护"}' }]);
      const run = makeRun();
      seedRun(store, run);
      await writebackResult({ client: failing.client, run, store, logger });

      const key = idempotencyKey(run.specimen_no, run.result_version);
      const outcome = await replayFailedWriteback({
        client: failing.client,
        store,
        logger,
        ledger: storeWritebackLedger(store),
      }, key);

      expect(outcome.replayed).toBe(true);
      expect(outcome.success).toBe(false);
      expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED);
      expect(outcome.error_bucket).toBe(FAILURE_BUCKETS.SERVICE);
      expect(outcome.state).toBe('待人工处理');
      expect(outcome.state).not.toBe('已回传');

      const queue = buildManualQueue(store);
      expect(queue).toHaveLength(1);
      expect(queue[0].attempts).toBe(6);
      expect(queue[0].raw_body).toContain('还在维护');
      expect(store.get(run.run_id)?.receipt).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('重启后重放仍然幂等：重建索引后再重放，不产生第二次写回', async () => {
    const { dir, store, logger, cleanup } = makeStore();
    try {
      const failing = makeClient([{ status: 503, body: '{"message":"维护"}' }]);
      const run = makeRun();
      seedRun(store, run);
      await writebackResult({ client: failing.client, run, store, logger });

      const key = idempotencyKey(run.specimen_no, run.result_version);
      const healthy = makeClient([
        { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-9003' }) },
      ]);
      const first = await replayFailedWriteback({
        client: healthy.client,
        store,
        logger,
        ledger: storeWritebackLedger(store),
      }, key);
      expect(first.success).toBe(true);
      expect(healthy.calls).toHaveLength(1);

      // 模拟进程重启：新建仓储实例并从磁盘重建索引
      const restarted = new RunStore({ rootDir: dir, clock: () => '2026-12-09T09:45:00Z' });
      restarted.restore();
      const second = await replayFailedWriteback({
        client: healthy.client,
        store: restarted,
        ledger: storeWritebackLedger(restarted),
      }, key);

      expect(second.skipped).toBe(true);
      expect(second.receipt_no).toBe('LIS-R-9003');
      expect(healthy.calls).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  it('不是「待人工处理」态的条目不重放，也不外发', async () => {
    const { store, logger, cleanup } = makeStore();
    try {
      const run = makeRun();
      seedRun(store, run);
      const client = makeClient([
        { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-9004' }) },
      ]);

      const key = idempotencyKey(run.specimen_no, run.result_version);
      const outcome = await replayFailedWriteback({
        client: client.client,
        store,
        logger,
        ledger: storeWritebackLedger(store),
      }, key);

      expect(outcome.replayed).toBe(false);
      expect(outcome.blocked_error_code).toBe(REPLAY_ERROR_CODES.STATE_INVALID);
      expect(outcome.blocked_reason).toContain('待人工处理');
      expect(client.calls).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  it('按幂等键找不到条目：阻断，不外发', async () => {
    const { store, logger, cleanup } = makeStore();
    try {
      const client = makeClient([
        { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-9005' }) },
      ]);
      const outcome = await replayFailedWriteback({
        client: client.client,
        store,
        logger,
        ledger: storeWritebackLedger(store),
      }, 'SP-不存在的标本:v-none');

      expect(outcome.blocked_error_code).toBe(REPLAY_ERROR_CODES.NOT_FOUND);
      expect(client.calls).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  it('审核态不通过的重放被门禁拦下：不外发，状态不变', async () => {
    const { store, logger, cleanup } = makeStore();
    try {
      const failing = makeClient([{ status: 503, body: '{"message":"维护"}' }]);
      // 结果状态是待审核（P）—— 人工放行也不能越过审核态门禁
      const run = makeRun({ result_status: 'P' });
      seedRun(store, run);
      await writebackResult({ client: failing.client, run, store, logger });

      const key = idempotencyKey(run.specimen_no, run.result_version);
      const client = makeClient([
        { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-9006' }) },
      ]);
      const outcome = await replayFailedWriteback({
        client: client.client,
        store,
        logger,
        ledger: storeWritebackLedger(store),
      }, key);

      expect(outcome.replayed).toBe(false);
      expect(outcome.blocked_error_code).toBe(REPLAY_ERROR_CODES.BLOCKED);
      expect(client.calls).toHaveLength(0);
      expect(store.get(run.run_id)?.state).toBe('待人工处理');
    } finally {
      cleanup();
    }
  });
});

describe('人工处理队列与重放的落盘边界', () => {
  it('队列条目与事件流里都没有患者标识', async () => {
    const { store, cleanup } = makeStore();
    try {
      const { client } = makeClient([{ status: 503, body: '{"message":"维护"}' }]);
      const run = makeRun();
      seedRun(store, run);
      await writebackResult({ client, run, store });

      const queue = buildManualQueue(store);
      const dumped = JSON.stringify(queue);
      expect(dumped).not.toContain('PAT-REF-ONLY-IN-MEMORY');
      expect(dumped).not.toContain('patient_ref');
      expect(JSON.stringify(store.eventsOf(run.run_id))).not.toContain('PAT-REF-ONLY-IN-MEMORY');
    } finally {
      cleanup();
    }
  });

  it('按幂等键找得到这一条（重放按它认位）', async () => {
    const { store, cleanup } = makeStore();
    try {
      const { client } = makeClient([{ status: 503, body: '{"message":"维护"}' }]);
      const run = makeRun();
      seedRun(store, run);
      await writebackResult({ client, run, store });

      const key = idempotencyKey(run.specimen_no, run.result_version);
      const found = findByIdempotencyKey(store, key);
      expect(found?.run_id).toBe(run.run_id);
      expect(found?.pending_writeback?.idempotency_key).toBe(key);
      expect(findByIdempotencyKey(store, '不存在的键')).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('回执号只认 receipt_no 一个字段名', () => {
    expect(extractReceiptNo({ receipt_no: 'LIS-R-1' })).toBe('LIS-R-1');
    expect(extractReceiptNo({ receiptNo: 'LIS-R-1' })).toBeNull();
  });
});

describe('人工处理队列 · 界面（按仪器 / 错误码筛选 + 单条重放）', () => {
  /** 造两条队列条目（业务层的 ManualQueueItem 形态） */
  function makeItems() {
    return [
      {
        run_id: 'run-ui-1',
        specimen_no: 'SP-20261209-0021',
        order_no: 'ORD-20261209-0021',
        analyzer_id: 'AU6800-01',
        test_code: 'K',
        idempotency_key: 'SP-20261209-0021:v1',
        state: '待人工处理' as const,
        error_code: OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED,
        error_class: 'server',
        error_bucket: FAILURE_BUCKETS.SERVICE,
        error_bucket_label: '服务异常',
        error_bucket_token: '--failure-service',
        retryable: true,
        owner: '厂商 / 信息科',
        hint: 'LIS 侧服务异常，可退避重放。',
        attempts: 3,
        evidence_span: 'HTTP 503 LIS 网关正在维护',
        raw_body: '{"message":"LIS 网关正在维护"}',
        failed_at: '2026-12-09T09:41:03Z',
        replayable: true,
      },
      {
        run_id: 'run-ui-2',
        specimen_no: 'SP-20261209-0022',
        order_no: 'ORD-20261209-0022',
        analyzer_id: 'BC-6800-02',
        test_code: 'NA',
        idempotency_key: 'SP-20261209-0022:v1',
        state: '待人工处理' as const,
        error_code: OUTBOUND_ERROR_CODES.CLIENT_ERROR,
        error_class: 'client',
        error_bucket: FAILURE_BUCKETS.CONFIG,
        error_bucket_label: '配置错',
        error_bucket_token: '--failure-config',
        retryable: false,
        owner: '信息科',
        hint: 'LIS 拒收了这次写回，请信息科核对写回地址、凭据与字段规范。',
        attempts: 1,
        evidence_span: 'HTTP 400 申请单已作废',
        raw_body: '{"message":"申请单已作废"}',
        failed_at: '2026-12-09T09:45:11Z',
        replayable: true,
      },
    ];
  }

  it('筛选是纯函数：按仪器筛、按失败类别筛、筛不到给空数组', () => {
    const rows = toManualQueueRows(makeItems());
    expect(rows).toHaveLength(2);
    expect(filterManualQueueRows(rows, { analyzer_id: 'AU6800-01' })).toHaveLength(1);
    expect(filterManualQueueRows(rows, { failure_bucket: 'config' })[0].specimen_no).toBe(
      'SP-20261209-0022',
    );
    expect(filterManualQueueRows(rows, { error_code: OUTBOUND_ERROR_CODES.CLIENT_ERROR })).toHaveLength(1);
    expect(filterManualQueueRows(rows, { analyzer_id: '不存在的机器' })).toEqual([]);
    // 视图行带上了中文名与色值令牌，界面不自己判断错误码含义
    expect(rows[0].failure_label).toBe('服务异常');
    expect(rows[0].failure_token).toBe('--failure-service');
    expect(rows[0].owner).toBe('厂商 / 信息科');
  });

  it('下拉选项按出现次数统计：仪器、失败类别、错误码各一份', () => {
    const rows = toManualQueueRows(makeItems());
    const facets = manualQueueFacets(rows);
    expect(facets.analyzers).toEqual(['AU6800-01', 'BC-6800-02']);
    expect(facets.buckets.map((b) => b.key).sort()).toEqual(['config', 'service']);
    expect(facets.errorCodes).toHaveLength(2);
  });

  it('面板渲染：两个筛选下拉、每条一行、每行一个重放按钮', () => {
    const rows = toManualQueueRows(makeItems());
    const html = renderToStaticMarkup(h(ManualQueuePanel, { rows }));

    expect(html).toContain('mq__filters');
    expect(html).toContain('id="mq-analyzer"');
    expect(html).toContain('id="mq-bucket"');
    expect(html).toContain('AU6800-01');
    expect(html).toContain('BC-6800-02');
    // 分色徽标
    expect(html).toContain('mq__bucket--service');
    expect(html).toContain('mq__bucket--config');
    expect(html).toContain('服务异常');
    expect(html).toContain('配置错');
    // 该找谁
    expect(html).toContain('厂商 / 信息科');
    expect(html).toContain('信息科');
    // 每行一个重放按钮
    expect(html.match(/>重放</g)?.length ?? 0).toBe(2);
    expect(html).toContain('显示 2 / 2 条');
  });

  it('三态齐备：加载 / 空 / 错', () => {
    const loading = renderToStaticMarkup(h(ManualQueuePanel, { rows: [], state: 'loading' }));
    expect(loading).toContain('skeleton');
    expect(loading).toContain('正在读事件流里的失败条目');

    const empty = renderToStaticMarkup(h(ManualQueuePanel, { rows: [], state: 'empty' }));
    expect(empty).toContain('没有待人工处理的写回');

    const failed = renderToStaticMarkup(
      h(ManualQueuePanel, {
        rows: [],
        state: 'error',
        error: { code: 'EVENT_STREAM_UNREADABLE', title: '事件流读不出来', description: '权限异常' },
      }),
    );
    expect(failed).toContain('EVENT_STREAM_UNREADABLE');
    expect(failed).toContain('事件流读不出来');
  });

  it('重放中的那一行按钮转 loading 并禁用，其余行照常可点', () => {
    const rows = toManualQueueRows(makeItems());
    const html = renderToStaticMarkup(
      h(ManualQueuePanel, { rows, replayingKey: 'SP-20261209-0021:v1' }),
    );
    expect(html).toContain('is-loading');
    expect(html).toContain('aria-busy="true"');
  });
});
