import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DEBOUNCE_ERROR_CODES } from '../../src/core/codes.ts';
import { auditChain, replayStateSequence } from '../../src/engine/audit.ts';
import { RunStore } from '../../src/engine/store.ts';
import {
  DEFAULT_DEBOUNCE_WINDOW_MS,
  DebounceError,
  Debouncer,
  contentFingerprint,
  debounceMergeKey,
  differingFields,
  toStoreEvent,
  type DebounceDelivery,
  type DebounceTraceEvent,
} from '../../src/queue/debounce.ts';

/** 可手动推进的时钟：窗口判定可复现 */
function manualClock(startIso = '2026-12-09T09:00:00.000Z'): {
  now: () => string;
  advance: (ms: number) => void;
} {
  let current = Date.parse(startIso);
  return {
    now: () => new Date(current).toISOString(),
    advance: (ms: number) => {
      current += ms;
    },
  };
}

/** 留痕收集器 */
function traceCollector(): { events: DebounceTraceEvent[]; sink: { record(event: DebounceTraceEvent): void } } {
  const events: DebounceTraceEvent[] = [];
  return { events, sink: { record: (event) => events.push(event) } };
}

/** 一条投递的默认参数 */
function delivery(overrides: Partial<DebounceDelivery> = {}): DebounceDelivery {
  return {
    batch_no: 'B20261209-01',
    idempotency_key: 'SP-20261209-0007:a1b2c3d4e5f6',
    specimen_no: 'SP-20261209-0007',
    result_version: 'a1b2c3d4e5f6',
    run_id: 'run-1',
    content: {
      result_value: '5.4',
      unit: 'mmol/L',
      ref_range: '3.9-6.1',
      abnormal_flag: 'H',
      result_status: 'F',
    },
    source: { source_kind: 'filedrop', source_ref: 'export-B20261209-01.csv', source_line_ref: 12 },
    ...overrides,
  };
}

describe('队列流控 · 同批次重复投递去抖合并', () => {
  it('同批次重复投递 5 次只处理 1 次，后 4 次并入首次投递', () => {
    const clock = manualClock();
    const { events, sink } = traceCollector();
    const debouncer = new Debouncer({ clock: clock.now, sink });

    const outcomes = [];
    for (let i = 0; i < 5; i += 1) {
      clock.advance(500);
      outcomes.push(
        debouncer.submit(
          delivery({
            source: { source_kind: 'filedrop', source_ref: `export-B20261209-01.csv`, source_line_ref: 12 + i },
          }),
        ),
      );
    }

    // 第一次放行处理，后四次合并
    expect(outcomes[0].merged).toBe(false);
    expect(outcomes[0].first_delivery).toBe(true);
    expect(outcomes[0].merged_count).toBe(0);
    for (const outcome of outcomes.slice(1)) {
      expect(outcome.merged).toBe(true);
      expect(outcome.first_delivery).toBe(false);
      expect(outcome.run_id).toBe('run-1');
    }
    expect(outcomes.map((outcome) => outcome.merged_count)).toEqual([0, 1, 2, 3, 4]);

    // 只记住一条首次投递（处理次数 = 1）
    expect(debouncer.size).toBe(1);
    expect(debouncer.mergedCount('B20261209-01', 'SP-20261209-0007:a1b2c3d4e5f6')).toBe(4);

    // 留痕：1 条接收 + 4 条合并
    expect(events.filter((event) => event.type === 'queue.debounce_accepted')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'queue.debounce_merged')).toHaveLength(4);
    expect(events.some((event) => event.type === 'queue.debounce_conflict')).toBe(false);
  });

  it('不同批次不合并：同一份标本出现在两个批次里算两次投递', () => {
    const clock = manualClock();
    const debouncer = new Debouncer({ clock: clock.now });

    const first = debouncer.submit(delivery({ batch_no: 'B20261209-01' }));
    const second = debouncer.submit(delivery({ batch_no: 'B20261209-02' }));

    expect(first.merged).toBe(false);
    expect(first.first_delivery).toBe(true);
    // 批次不同 → 合并判定键不同 → 不合并，也不算窗口过期
    expect(second.merged).toBe(false);
    expect(second.first_delivery).toBe(true);
    expect(second.window_expired).toBe(false);
    expect(second.batch_no).toBe('B20261209-02');
    expect(debouncer.size).toBe(2);
    expect(debouncer.mergedCount('B20261209-02', 'SP-20261209-0007:a1b2c3d4e5f6')).toBe(0);
  });

  it('不同标本号 / 不同结果版本一律不合并（幂等键不同）', () => {
    const clock = manualClock();
    const debouncer = new Debouncer({ clock: clock.now });

    debouncer.submit(delivery());
    const otherSpecimen = debouncer.submit(
      delivery({ specimen_no: 'SP-20261209-0008', idempotency_key: 'SP-20261209-0008:ffffffffffff' }),
    );
    const otherVersion = debouncer.submit(
      delivery({ result_version: 'bbbbbbbbbbbb', idempotency_key: 'SP-20261209-0007:bbbbbbbbbbbb' }),
    );

    expect(otherSpecimen.merged).toBe(false);
    expect(otherSpecimen.first_delivery).toBe(true);
    expect(otherVersion.merged).toBe(false);
    expect(otherVersion.first_delivery).toBe(true);
    expect(debouncer.size).toBe(3);
  });

  it('内容不一致的重复投递不合并，标「内容不一致待人工核对」进异常清单，且能追回原始行', () => {
    const clock = manualClock();
    const { events, sink } = traceCollector();
    const debouncer = new Debouncer({ clock: clock.now, sink });

    debouncer.submit(
      delivery({
        source: { source_kind: 'filedrop', source_ref: 'export-B20261209-01.csv', source_line_ref: 12 },
      }),
    );
    clock.advance(1000);
    const outcome = debouncer.submit(
      delivery({
        content: {
          result_value: '6.2',
          unit: 'mmol/L',
          ref_range: '3.9-6.1',
          abnormal_flag: 'H',
          result_status: 'F',
        },
        source: { source_kind: 'filedrop', source_ref: 'export-B20261209-01-retry.csv', source_line_ref: 31 },
      }),
    );

    // 不合并、不静默吞掉
    expect(outcome.merged).toBe(false);
    expect(outcome.error_code).toBe(DEBOUNCE_ERROR_CODES.CONTENT_MISMATCH);
    expect(outcome.conflict).not.toBeNull();
    expect(outcome.message).toContain('内容不一致');

    // 异常清单条目：差异字段说得出来，两次投递的原始出处都在
    const anomalies = debouncer.anomalies();
    expect(anomalies).toHaveLength(1);
    expect(debouncer.conflictCount()).toBe(1);
    const conflict = anomalies[0];
    expect(conflict.differing_fields).toEqual(['result_value']);
    expect(conflict.first_values.result_value).toBe('5.4');
    expect(conflict.conflict_values.result_value).toBe('6.2');
    expect(conflict.first_source).toEqual({
      source_kind: 'filedrop',
      source_ref: 'export-B20261209-01.csv',
      source_line_ref: 12,
    });
    expect(conflict.conflict_source).toEqual({
      source_kind: 'filedrop',
      source_ref: 'export-B20261209-01-retry.csv',
      source_line_ref: 31,
    });
    expect(conflict.error_code).toBe(DEBOUNCE_ERROR_CODES.CONTENT_MISMATCH);

    // 冲突不计入合并次数（没被当成重复处理掉）
    expect(debouncer.mergedCount('B20261209-01', 'SP-20261209-0007:a1b2c3d4e5f6')).toBe(0);
    expect(events.filter((event) => event.type === 'queue.debounce_conflict')).toHaveLength(1);
  });

  it('合并窗口可配置（默认 5 秒），窗口外到达按新一轮投递处理', () => {
    const clock = manualClock();
    const debouncer = new Debouncer({ clock: clock.now });
    expect(debouncer.window).toBe(DEFAULT_DEBOUNCE_WINDOW_MS);

    debouncer.submit(delivery());
    clock.advance(DEFAULT_DEBOUNCE_WINDOW_MS - 1);
    const inside = debouncer.submit(delivery());
    expect(inside.merged).toBe(true);

    clock.advance(2);
    const outside = debouncer.submit(delivery());
    expect(outside.merged).toBe(false);
    expect(outside.window_expired).toBe(true);
    expect(outside.first_delivery).toBe(false);
    expect(outside.merged_count).toBe(0);

    // 窗口可配：窗口更短时同样按窗口外处理
    const short = new Debouncer({ windowMs: 1000, clock: clock.now });
    short.submit(delivery());
    clock.advance(1001);
    expect(short.submit(delivery()).window_expired).toBe(true);
  });

  it('合并不吞数据：被合并的那次投递的出处仍然留痕（可追回原始行）', () => {
    const clock = manualClock();
    const { events, sink } = traceCollector();
    const debouncer = new Debouncer({ clock: clock.now, sink });

    debouncer.submit(
      delivery({ source: { source_kind: 'filedrop', source_ref: 'export-B20261209-01.csv', source_line_ref: 12 } }),
    );
    clock.advance(800);
    debouncer.submit(
      delivery({ source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 } }),
    );

    const merged = events.filter((event) => event.type === 'queue.debounce_merged');
    expect(merged).toHaveLength(1);
    // 合并事件带的是**这次重复投递**的出处
    expect(merged[0].source).toEqual({ source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 });
    expect(merged[0].merged_count).toBe(1);
    expect(merged[0].batch_no).toBe('B20261209-01');
  });

  it('合并与冲突留痕进真实事件流后，审计链仍然完整（不被当成状态跃迁）', () => {
    const root = mkdtempSync(join(tmpdir(), 'lab-debounce-audit-'));
    try {
      let tick = 0;
      const store = new RunStore({
        rootDir: root,
        clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
      });
      store.append({
        run_id: 'run-1',
        type: 'run.created',
        payload: {
          specimen_no: 'SP-20261209-0007',
          order_no: 'ORD000007',
          analyzer_id: 'BC-6800',
          test_code: 'K',
          result_status: 'F',
          state: '已登记',
        },
      });

      const clock = manualClock();
      const { events, sink } = traceCollector();
      const debouncer = new Debouncer({ clock: clock.now, sink });

      debouncer.submit(delivery());
      clock.advance(500);
      debouncer.submit(delivery());
      clock.advance(500);
      debouncer.submit(
        delivery({
          content: { result_value: '6.2', unit: 'mmol/L' },
          source: { source_kind: 'filedrop', source_ref: 'export-B20261209-01-retry.csv', source_line_ref: 31 },
        }),
      );

      for (const event of events) {
        const storeEvent = toStoreEvent(event);
        if (storeEvent) store.append(storeEvent);
      }

      const stored = store.eventsOf('run-1');
      const merged = stored.filter((event) => event.type === 'queue.debounce_merged');
      const conflicts = stored.filter((event) => event.type === 'queue.debounce_conflict');
      expect(merged).toHaveLength(1);
      expect(merged[0].payload.merged_count).toBe(1);
      expect(merged[0].payload.batch_no).toBe('B20261209-01');
      expect(merged[0].payload.idempotency_key).toBe('SP-20261209-0007:a1b2c3d4e5f6');
      expect(merged[0].payload.source).toMatchObject({ source_ref: 'export-B20261209-01.csv', source_line_ref: 12 });
      expect(conflicts).toHaveLength(1);
      // 冲突这条只带了 result_value / unit 两个字段，缺的三个字段也算差异
      expect(conflicts[0].payload.differing_fields).toEqual([
        'abnormal_flag',
        'ref_range',
        'result_status',
        'result_value',
      ]);
      expect(conflicts[0].payload.source).toMatchObject({
        source_ref: 'export-B20261209-01-retry.csv',
        source_line_ref: 31,
      });
      // 冲突要把两次投递的原始出处都留在事件流里，事后追得回原始行
      expect(conflicts[0].payload.first_source).toMatchObject({
        source_ref: 'export-B20261209-01.csv',
        source_line_ref: 12,
      });

      // 状态推进到归档，审计链仍应判定为完整
      const path = ['已收样', '已上机', '结果已产出', '回传中', '已回传', '已归档'];
      let from = '已登记';
      for (const to of path) {
        store.append({
          run_id: 'run-1',
          type: 'run.state_changed',
          payload: { from, to, actor: 'program', reason: '', error_code: '' },
        });
        from = to;
      }
      store.append({
        run_id: 'run-1',
        type: 'receipt.recorded',
        payload: { receipt_no: 'LIS-R-0001', idempotency_key: 'SP-1:v1', at: '2026-12-09T09:00:09.000Z' },
      });
      store.append({
        run_id: 'run-1',
        type: 'run.archived',
        payload: { final_state: '已归档', duration_ms: 4200, retries_total: 0, receipt_no: 'LIS-R-0001' },
      });

      const report = auditChain(store.eventsOf('run-1'));
      expect(report.issues).toEqual([]);
      expect(report.ok).toBe(true);
      expect(replayStateSequence(store.eventsOf('run-1'))).toHaveLength(6);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('「首次到达」留痕不进事件流（运行本身已记录这条投递存在）', () => {
    const clock = manualClock();
    const { events, sink } = traceCollector();
    const debouncer = new Debouncer({ clock: clock.now, sink });
    debouncer.submit(delivery());

    const accepted = events.find((event) => event.type === 'queue.debounce_accepted');
    expect(accepted).toBeDefined();
    expect(toStoreEvent(accepted!)).toBeNull();
  });

  it('投递缺关键字段即报错，不静默合并；合并窗口配错即报错', () => {
    const clock = manualClock();
    const debouncer = new Debouncer({ clock: clock.now });

    const missing: Array<Partial<DebounceDelivery>> = [
      { batch_no: '' },
      { idempotency_key: '' },
      { specimen_no: '' },
      { result_version: '' },
      { run_id: '' },
    ];
    for (const override of missing) {
      try {
        debouncer.submit(delivery(override));
        throw new Error('应当抛错');
      } catch (err) {
        expect(err).toBeInstanceOf(DebounceError);
        expect((err as DebounceError).error_code).toBe(DEBOUNCE_ERROR_CODES.INVALID_ITEM);
      }
    }
    expect(debouncer.size).toBe(0);

    expect(() => new Debouncer({ windowMs: 0 })).toThrowError(DebounceError);
    expect(() => new Debouncer({ windowMs: -1 })).toThrowError(DebounceError);
    expect(() => new Debouncer({ windowMs: 1.5 })).toThrowError(DebounceError);
    try {
      new Debouncer({ windowMs: 0 });
    } catch (err) {
      expect((err as DebounceError).error_code).toBe(DEBOUNCE_ERROR_CODES.INVALID_WINDOW);
    }
  });

  it('过期条目可清理，但冲突记录（异常清单证据）不清', () => {
    const clock = manualClock();
    const debouncer = new Debouncer({ clock: clock.now });

    debouncer.submit(delivery());
    clock.advance(2000);
    debouncer.submit(
      delivery({
        content: { result_value: '6.2' },
        source: { source_kind: 'filedrop', source_ref: 'export-retry.csv', source_line_ref: 31 },
      }),
    );
    expect(debouncer.conflictCount()).toBe(1);

    clock.advance(DEFAULT_DEBOUNCE_WINDOW_MS + 1);
    expect(debouncer.pruneExpired()).toBe(1);
    expect(debouncer.size).toBe(0);
    expect(debouncer.conflictCount()).toBe(1);
  });

  it('合并判定键与内容指纹：键 = 批次 + 幂等键，指纹按字段排序稳定', () => {
    expect(debounceMergeKey('B01', 'SP-1:v1')).toBe('B01|SP-1:v1');
    expect(debounceMergeKey('B01', 'SP-1:v1')).not.toBe(debounceMergeKey('B02', 'SP-1:v1'));
    expect(contentFingerprint({ a: '1', b: '2' })).toBe(contentFingerprint({ b: '2', a: '1' }));
    expect(contentFingerprint({ a: '1' })).not.toBe(contentFingerprint({ a: '2' }));
    expect(differingFields({ a: '1', b: '2' }, { a: '1', b: '3' })).toEqual(['b']);
    expect(differingFields({ a: '1' }, { a: '1', b: '2' })).toEqual(['b']);
  });
});
