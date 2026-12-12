import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, afterEach } from 'vitest';

import {
  IdempotencyError,
  IDEMPOTENCY_ERROR_CODES,
  IdempotencyGuard,
  claimSpecimenRun,
  duplicateMetadata,
  rebuildIdempotencyIndex,
} from '../../src/engine/idempotency.ts';
import { RunStore } from '../../src/engine/store.ts';
import { idempotencyKey, resultVersion, runId } from '../../src/core/ids.ts';
import { OutboundClient, type FetchLike, type HttpRequestInit } from '../../src/outbound/client.ts';
import { MemoryWritebackLedger, storeWritebackLedger, writebackResult } from '../../src/outbound/results.ts';
import type { SpecimenRun } from '../../src/core/types.ts';

/**
 * 幂等保护测试。
 *
 * 替身只存在于本文件：`fetchImpl` 注入一个按 HTTP 约定回包的本地函数，
 * 产品代码里没有任何针对替身的分支判断。
 */

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** 固定时钟：每 tick 走 1 秒，产物可复现 */
function fixedClock(startIso = '2026-12-09T09:00:00Z'): () => string {
  let tick = 0;
  return () => new Date(Date.parse(startIso) + tick++ * 1000).toISOString();
}

function newStore(): RunStore {
  const dir = mkdtempSync(join(tmpdir(), 'lab-idem-'));
  tempDirs.push(dir);
  let tick = 0;
  return new RunStore({
    rootDir: dir,
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

/** 标本号 + 结果版本 → 幂等键 */
function keyFor(specimenNo: string, version = 'a1b2c3d4e5f6'): string {
  return idempotencyKey(specimenNo, version);
}

/** 一条标本运行的载荷（进 run.created 事件） */
function runPayload(specimenNo: string, version = 'a1b2c3d4e5f6') {
  return {
    specimen_no: specimenNo,
    order_no: 'ORD000007',
    analyzer_id: 'BC-6800',
    test_code: 'K',
    test_name: '血钾',
    result_value: '5.4',
    unit: 'mmol/L',
    ref_range: '3.9-6.1',
    abnormal_flag: 'H',
    result_status: 'F',
    result_version: version,
    state: '已登记',
    source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
    timestamps: { queued_at: '2026-12-09T08:55:00Z', started_at: '2026-12-09T09:02:00Z', ended_at: null },
  };
}

/** 一条可供写回的运行（状态已到「回传中」） */
function transmittedRun(specimenNo: string, version = 'a1b2c3d4e5f6'): SpecimenRun {
  return {
    run_id: runId(specimenNo, 'K', version),
    specimen_no: specimenNo,
    order_no: 'ORD000007',
    patient_ref: '',
    analyzer_id: 'BC-6800',
    test_code: 'K',
    result_value: '5.4',
    unit: 'mmol/L',
    ref_range: '3.9-6.1',
    abnormal_flag: 'H',
    result_status: 'F',
    sampled_at: '2026-12-09T08:55:00Z',
    reported_at: '2026-12-09T09:02:00Z',
    result_version: version,
    state: '回传中',
    attempts: 0,
    timestamps: {
      queued_at: '2026-12-09T08:55:00Z',
      started_at: '2026-12-09T09:02:00Z',
      ended_at: null,
    },
    steps: [],
    source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
  };
}

/** 记录出站调用次数并回一个带回执号的响应 */
function countingFetch(): { impl: FetchLike; calls: HttpRequestInit[] } {
  const calls: HttpRequestInit[] = [];
  const impl: FetchLike = async (_url: string, init: HttpRequestInit) => {
    calls.push(init);
    return {
      status: 200,
      text: async () => JSON.stringify({ receipt_no: 'LIS-R-0001' }),
    };
  };
  return { impl, calls };
}

describe('幂等保护 · 并发写冲突与去重', () => {
  it('同幂等键并发 10 次提交只落 1 条运行，后 9 次复用既有运行', async () => {
    const guard = new IdempotencyGuard({ clock: fixedClock() });
    const specimenNo = 'SP-20261209-0007';
    const version = resultVersion({
      specimen_no: specimenNo,
      test_code: 'K',
      result_value: '5.4',
      observed_at: '2026-12-09T09:02:00Z',
    });

    // 10 个并发提交：每个都先 await 一次，让出事件循环，
    // 真正制造「同时到达」的交错
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, async (_unused, index) => {
        await Promise.resolve();
        return guard.claim({
          specimen_no: specimenNo,
          result_version: version,
          run_id: runId(specimenNo, 'K', version),
          source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 + index },
        });
      }),
    );

    const claimed = outcomes.filter((o) => o.claimed);
    const reused = outcomes.filter((o) => !o.claimed);

    expect(claimed).toHaveLength(1);
    expect(reused).toHaveLength(9);
    // 只占了一个键
    expect(guard.size()).toBe(1);
    // 复用到的都是同一条运行
    const runIds = new Set(outcomes.map((o) => o.run_id));
    expect(runIds.size).toBe(1);
    expect(outcomes[0].run_id).toBe(runId(specimenNo, 'K', version));
    // 重复 9 次
    expect(guard.get(keyFor(specimenNo, version))?.duplicate_count).toBe(9);
  });

  it('重复投递挂到既有运行上，不新建运行，事件流留一次「重复投递」事件', () => {
    const store = newStore();
    const guard = new IdempotencyGuard({ clock: fixedClock() });
    const specimenNo = 'SP-20261209-0007';
    const version = 'a1b2c3d4e5f6';
    const runIdValue = runId(specimenNo, 'K', version);

    const first = claimSpecimenRun({
      guard,
      store,
      request: {
        specimen_no: specimenNo,
        result_version: version,
        run_id: runIdValue,
        source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
      },
      run_payload: runPayload(specimenNo, version),
    });
    expect(first.claimed).toBe(true);

    const second = claimSpecimenRun({
      guard,
      store,
      request: {
        specimen_no: specimenNo,
        result_version: version,
        run_id: runIdValue,
        source: { source_kind: 'filedrop', source_ref: 'export-sample.csv', source_line_ref: 3 },
      },
      run_payload: runPayload(specimenNo, version),
    });

    // 复用既有运行，不新建
    expect(second.claimed).toBe(false);
    expect(second.existing_run_id).toBe(runIdValue);
    expect(second.run_id).toBe(runIdValue);
    expect(second.error_code).toBe(IDEMPOTENCY_ERROR_CODES.KEY_TAKEN);

    // 索引里只有一条运行
    expect(store.size()).toBe(1);
    // 事件流：1 条 run.created + 1 条 run.duplicate_delivered
    const events = store.eventsOf(runIdValue);
    expect(events.filter((e) => e.type === 'run.created')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'run.duplicate_delivered')).toHaveLength(1);
  });

  it('重复投递计数与来源进异常清单元信息（质控岗看重复来源）', () => {
    const store = newStore();
    const guard = new IdempotencyGuard({ clock: fixedClock() });
    const specimenNo = 'SP-20261209-0007';
    const version = 'a1b2c3d4e5f6';
    const runIdValue = runId(specimenNo, 'K', version);

    claimSpecimenRun({
      guard,
      store,
      request: {
        specimen_no: specimenNo,
        result_version: version,
        run_id: runIdValue,
        source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
      },
      run_payload: runPayload(specimenNo, version),
    });

    for (const [kind, ref, line] of [
      ['filedrop', 'export-sample.csv', 3],
      ['his_http', 'lab/orders', 1],
    ] as const) {
      claimSpecimenRun({
        guard,
        store,
        request: {
          specimen_no: specimenNo,
          result_version: version,
          run_id: runIdValue,
          source: { source_kind: kind, source_ref: ref, source_line_ref: line },
        },
      });
    }

    const record = store.get(runIdValue);
    expect(record).toBeDefined();
    const meta = duplicateMetadata(record as NonNullable<typeof record>);
    expect(meta.has_duplicates).toBe(true);
    expect(meta.duplicate_count).toBe(2);
    expect(meta.duplicate_sources.map((s) => s.source_kind)).toEqual(['filedrop', 'his_http']);
    expect(meta.duplicate_sources.map((s) => s.source_ref)).toEqual(['export-sample.csv', 'lab/orders']);
    expect(meta.duplicate_sources.map((s) => s.source_line_ref)).toEqual([3, 1]);
    // 每次重复到达都有时刻
    expect(meta.duplicate_sources.every((s) => s.at.length > 0)).toBe(true);
  });

  it('重复导入不产生第二次出站写回', async () => {
    const store = newStore();
    const guard = new IdempotencyGuard({ clock: fixedClock() });
    const specimenNo = 'SP-20261209-0007';
    const version = 'a1b2c3d4e5f6';
    const runIdValue = runId(specimenNo, 'K', version);

    // 首次投递 → 占位成功 → 建运行
    const first = claimSpecimenRun({
      guard,
      store,
      request: {
        specimen_no: specimenNo,
        result_version: version,
        run_id: runIdValue,
        source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
      },
      run_payload: runPayload(specimenNo, version),
    });
    expect(first.claimed).toBe(true);

    const { impl, calls } = countingFetch();
    const client = new OutboundClient({
      baseUrl: 'https://lis.internal.example',
      apiKey: 'test-key',
      fetchImpl: impl,
      sleep: async () => undefined,
      clock: fixedClock(),
    });
    const ledger = storeWritebackLedger(store);

    // 首次写回：真的发一次
    const run = transmittedRun(specimenNo, version);
    const firstWrite = await writebackResult({ client, run, ledger, store });
    expect(firstWrite.success).toBe(true);
    expect(calls).toHaveLength(1);

    // 重复投递 5 次：都复用既有运行，不新建运行
    for (let i = 0; i < 5; i += 1) {
      const again = claimSpecimenRun({
        guard,
        store,
        request: {
          specimen_no: specimenNo,
          result_version: version,
          run_id: runIdValue,
          source: { source_kind: 'filedrop', source_ref: 'export-sample.csv', source_line_ref: 3 + i },
        },
      });
      expect(again.claimed).toBe(false);
    }

    // 重复导入后再走一次写回：幂等台账拦下，**不产生第二次外发**
    const secondRun = transmittedRun(specimenNo, version);
    const secondWrite = await writebackResult({ client, run: secondRun, ledger, store });
    expect(secondWrite.success).toBe(true);
    expect(secondWrite.skipped).toBe(true);
    expect(calls).toHaveLength(1);
    expect(secondWrite.receipt_no).toBe('LIS-R-0001');

    // 仍然只有一条运行
    expect(store.size()).toBe(1);
    expect(duplicateMetadata(store.get(runIdValue) as NonNullable<ReturnType<typeof store.get>>).duplicate_count).toBe(5);
  });

  it('重启后幂等键仍有效：从事件流重建已用键集合', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-idem-'));
    tempDirs.push(dir);
    const specimenNo = 'SP-20261209-0007';
    const version = 'a1b2c3d4e5f6';
    const runIdValue = runId(specimenNo, 'K', version);

    // ---- 第一个进程：占位 + 一次重复投递 ----
    const store = new RunStore({ rootDir: dir, clock: fixedClock() });
    const guard = new IdempotencyGuard({ clock: fixedClock() });
    claimSpecimenRun({
      guard,
      store,
      request: {
        specimen_no: specimenNo,
        result_version: version,
        run_id: runIdValue,
        source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
      },
      run_payload: runPayload(specimenNo, version),
    });
    claimSpecimenRun({
      guard,
      store,
      request: {
        specimen_no: specimenNo,
        result_version: version,
        run_id: runIdValue,
        source: { source_kind: 'filedrop', source_ref: 'export-sample.csv', source_line_ref: 3 },
      },
    });

    // ---- 第二个进程：同一目录重建索引 ----
    const reborn = new RunStore({ rootDir: dir, clock: fixedClock() });
    reborn.restore();
    const rebuilt = rebuildIdempotencyIndex(reborn);

    expect(rebuilt.size()).toBe(1);
    const entry = rebuilt.get(keyFor(specimenNo, version));
    expect(entry).not.toBeNull();
    expect(entry?.run_id).toBe(runIdValue);
    expect(entry?.duplicate_count).toBe(1);

    // 重启后再投递同一个幂等键 → 复用既有运行，不新建
    const outcome = rebuilt.claim({
      specimen_no: specimenNo,
      result_version: version,
      run_id: runIdValue,
      source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
    });
    expect(outcome.claimed).toBe(false);
    expect(outcome.run_id).toBe(runIdValue);
    expect(outcome.error_code).toBe(IDEMPOTENCY_ERROR_CODES.KEY_TAKEN);
    expect(rebuilt.size()).toBe(1);

    // 重启后索引里的运行条数不变（没多出一条）
    expect(reborn.size()).toBe(1);
  });

  it('重启后重复投递次数与来源也复原（异常清单元信息不丢）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-idem-'));
    tempDirs.push(dir);
    const specimenNo = 'SP-20261209-0007';
    const version = 'a1b2c3d4e5f6';
    const runIdValue = runId(specimenNo, 'K', version);

    const store = new RunStore({ rootDir: dir, clock: fixedClock() });
    const guard = new IdempotencyGuard({ clock: fixedClock() });
    claimSpecimenRun({
      guard,
      store,
      request: {
        specimen_no: specimenNo,
        result_version: version,
        run_id: runIdValue,
        source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
      },
      run_payload: runPayload(specimenNo, version),
    });
    for (const [kind, ref, line] of [
      ['filedrop', 'export-sample.csv', 3],
      ['his_http', 'lab/orders', 1],
    ] as const) {
      claimSpecimenRun({
        guard,
        store,
        request: {
          specimen_no: specimenNo,
          result_version: version,
          run_id: runIdValue,
          source: { source_kind: kind, source_ref: ref, source_line_ref: line },
        },
      });
    }

    const reborn = new RunStore({ rootDir: dir, clock: fixedClock() });
    reborn.restore();
    const record = reborn.get(runIdValue);
    const meta = duplicateMetadata(record as NonNullable<typeof record>);
    expect(meta.duplicate_count).toBe(2);
    expect(meta.duplicate_sources.map((s) => s.source_kind)).toEqual(['filedrop', 'his_http']);
  });

  it('结果版本不同 → 不同幂等键 → 两条独立运行（复测要能再写一次）', () => {
    const guard = new IdempotencyGuard({ clock: fixedClock() });
    const specimenNo = 'SP-20261209-0007';

    const first = guard.claim({
      specimen_no: specimenNo,
      result_version: 'v1',
      run_id: runId(specimenNo, 'K', 'v1'),
    });
    const second = guard.claim({
      specimen_no: specimenNo,
      result_version: 'v2',
      run_id: runId(specimenNo, 'K', 'v2'),
    });

    expect(first.claimed).toBe(true);
    expect(second.claimed).toBe(true);
    expect(guard.size()).toBe(2);
  });

  it('缺标本号或结果版本 → 占不了位，错误码明确', () => {
    const guard = new IdempotencyGuard({ clock: fixedClock() });

    const noSpecimen = guard.claim({ specimen_no: '', result_version: 'v1', run_id: 'run-x' });
    expect(noSpecimen.claimed).toBe(false);
    expect(noSpecimen.error_code).toBe(IDEMPOTENCY_ERROR_CODES.INVALID_KEY);
    expect(noSpecimen.idempotency_key).toBe('');

    const noVersion = guard.claim({ specimen_no: 'SP-1', result_version: '', run_id: 'run-y' });
    expect(noVersion.claimed).toBe(false);
    expect(noVersion.error_code).toBe(IDEMPOTENCY_ERROR_CODES.INVALID_KEY);

    // 没占到位：索引仍为空
    expect(guard.size()).toBe(0);
  });

  it('同一幂等键指向另一条运行 → 记冲突，但仍然复用既有运行', () => {
    const guard = new IdempotencyGuard({ clock: fixedClock() });
    const specimenNo = 'SP-20261209-0007';

    const first = guard.claim({ specimen_no: specimenNo, result_version: 'v1', run_id: 'run-A' });
    expect(first.claimed).toBe(true);

    const conflict = guard.claim({ specimen_no: specimenNo, result_version: 'v1', run_id: 'run-B' });
    expect(conflict.claimed).toBe(false);
    expect(conflict.error_code).toBe(IDEMPOTENCY_ERROR_CODES.RUN_CONFLICT);
    // 复用既有运行，不另起一条
    expect(conflict.run_id).toBe('run-A');
    expect(conflict.existing_run_id).toBe('run-A');
    expect(guard.size()).toBe(1);
  });

  it('幂等键与事件流不落患者标识', () => {
    const store = newStore();
    const guard = new IdempotencyGuard({ clock: fixedClock() });
    const specimenNo = 'SP-20261209-0007';
    const version = 'a1b2c3d4e5f6';
    const runIdValue = runId(specimenNo, 'K', version);

    claimSpecimenRun({
      guard,
      store,
      request: {
        specimen_no: specimenNo,
        result_version: version,
        run_id: runIdValue,
        source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
      },
      run_payload: { ...runPayload(specimenNo, version), patient_ref: 'PID-9999', patient_name: '张某某' },
    });

    const raw = readFileSync(store.eventFile(runIdValue), 'utf8');
    expect(raw).not.toContain('patient_ref');
    expect(raw).not.toContain('PID-9999');
    expect(raw).not.toContain('张某某');
    // 幂等键落盘了（重启后认位的凭据）
    expect(raw).toContain(keyFor(specimenNo, version));
  });

  it('幂等异常类带错误码，异常清单可按码聚合', () => {
    const error = new IdempotencyError(IDEMPOTENCY_ERROR_CODES.KEY_TAKEN, '键已被占位');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('IdempotencyError');
    expect(error.error_code).toBe(IDEMPOTENCY_ERROR_CODES.KEY_TAKEN);
  });

  it('内存台账口径一致：同一幂等键在写回台账里也只算一次', () => {
    const ledger = new MemoryWritebackLedger();
    expect(ledger.has('SP-1:v1')).toBe(false);
    ledger.put('run-1', { receipt_no: 'LIS-R-0001', idempotency_key: 'SP-1:v1', at: '2026-12-09T09:00:00Z' });
    expect(ledger.has('SP-1:v1')).toBe(true);
    expect(ledger.get('SP-1:v1')?.receipt_no).toBe('LIS-R-0001');
  });
});
