import { describe, expect, it } from 'vitest';

import {
  ConcurrencyError,
  CONCURRENCY_ERROR_CODES,
  ConcurrencyLimiter,
  DEFAULT_CONCURRENCY_LIMIT,
  type QueueTraceEvent,
} from '../../src/queue/concurrency.ts';

/** 固定时钟：每 tick 走 1 秒，等待时长可复现 */
function fixedClock(startIso = '2026-12-09T09:00:00Z'): () => string {
  let tick = 0;
  return () => new Date(Date.parse(startIso) + tick++ * 1000).toISOString();
}

/** 记录占用变化留痕的收集器 */
function traceCollector(): { events: QueueTraceEvent[]; sink: { record(event: QueueTraceEvent): void } } {
  const events: QueueTraceEvent[] = [];
  return { events, sink: { record: (event) => events.push(event) } };
}

describe('队列流控 · 限并发（concurrency key = 仪器号）', () => {
  it('同仪器并发数不超上限：到上限的标本进等待队列，不丢', () => {
    const limiter = new ConcurrencyLimiter({ defaultLimit: 2, clock: fixedClock() });

    const first = limiter.acquire('BC-6800', 'RUN-1');
    const second = limiter.acquire('BC-6800', 'RUN-2');
    const third = limiter.acquire('BC-6800', 'RUN-3');

    expect(first.acquired).toBe(true);
    expect(second.acquired).toBe(true);
    expect(third.acquired).toBe(false);
    expect(third.error_code).toBe(CONCURRENCY_ERROR_CODES.CONCURRENCY_LIMIT_REACHED);
    expect(third.occupancy.in_flight).toBe(2);
    expect(third.occupancy.waiting).toBe(0);

    // 到上限的标本转等待队列，而不是被丢掉
    limiter.enqueue('BC-6800', 'RUN-3');
    const occupancy = limiter.occupancy('BC-6800');
    expect(occupancy.in_flight).toBe(2);
    expect(occupancy.waiting).toBe(1);
    expect(occupancy.waiting_entries.map((e) => e.run_id)).toEqual(['RUN-3']);

    // 在途数始终不超上限
    expect(occupancy.in_flight).toBeLessThanOrEqual(2);
    expect(occupancy.at_limit).toBe(true);
  });

  it('跨仪器互不影响：A 仪器满载时 B 仪器照样能取名额', () => {
    const limiter = new ConcurrencyLimiter({ defaultLimit: 1, clock: fixedClock() });

    expect(limiter.acquire('BC-6800', 'RUN-A1').acquired).toBe(true);
    // 同仪器已满
    expect(limiter.acquire('BC-6800', 'RUN-A2').acquired).toBe(false);
    // 另一台仪器不受影响
    expect(limiter.acquire('AU6800', 'RUN-B1').acquired).toBe(true);

    expect(limiter.occupancy('BC-6800').in_flight).toBe(1);
    expect(limiter.occupancy('AU6800').in_flight).toBe(1);
    expect(limiter.occupancy('BC-6800').limit).toBe(1);
    expect(limiter.occupancy('AU6800').limit).toBe(1);
  });

  it('释放后等待条目按序补位（先进先出，不饿死）', () => {
    const limiter = new ConcurrencyLimiter({ defaultLimit: 2, clock: fixedClock() });

    limiter.acquire('BC-6800', 'RUN-1');
    limiter.acquire('BC-6800', 'RUN-2');
    limiter.enqueue('BC-6800', 'RUN-3');
    limiter.enqueue('BC-6800', 'RUN-4');
    limiter.enqueue('BC-6800', 'RUN-5');

    expect(limiter.waitingFor('BC-6800').map((t) => t.run_id)).toEqual(['RUN-3', 'RUN-4', 'RUN-5']);

    // 释放 RUN-1 → 队首 RUN-3 补位
    const first = limiter.release('BC-6800', 'RUN-1');
    expect(first.released).toBe(true);
    expect(first.promoted?.run_id).toBe('RUN-3');
    expect(first.occupancy.in_flight).toBe(2);
    expect(first.occupancy.waiting).toBe(2);
    expect(limiter.inFlightFor('BC-6800').map((e) => e.run_id)).toEqual(['RUN-2', 'RUN-3']);

    // 释放 RUN-2 → RUN-4 补位
    const second = limiter.release('BC-6800', 'RUN-2');
    expect(second.promoted?.run_id).toBe('RUN-4');
    expect(second.occupancy.waiting).toBe(1);

    // 释放 RUN-3 → RUN-5 补位，等待队列清空
    const third = limiter.release('BC-6800', 'RUN-3');
    expect(third.promoted?.run_id).toBe('RUN-5');
    expect(third.occupancy.waiting).toBe(0);
    expect(third.occupancy.in_flight).toBe(2);

    // 没有等待条目时释放不再补位
    const fourth = limiter.release('BC-6800', 'RUN-4');
    expect(fourth.released).toBe(true);
    expect(fourth.promoted).toBeNull();
    expect(fourth.occupancy.in_flight).toBe(1);
  });

  it('转待人工处理同样释放占用（回传结束即释放，不分成功失败）', () => {
    const limiter = new ConcurrencyLimiter({ defaultLimit: 1, clock: fixedClock() });
    limiter.acquire('BC-6800', 'RUN-1');
    limiter.enqueue('BC-6800', 'RUN-2');

    const released = limiter.release('BC-6800', 'RUN-1', 'manual');
    expect(released.released).toBe(true);
    expect(released.promoted?.run_id).toBe('RUN-2');
    expect(released.occupancy.in_flight).toBe(1);
    expect(released.occupancy.waiting).toBe(0);
  });

  it('占用情况可查：在途数 / 上限 / 等待条数都能查到', () => {
    const limiter = new ConcurrencyLimiter({ defaultLimit: 2, clock: fixedClock() });
    limiter.acquire('BC-6800', 'RUN-1');
    limiter.acquire('BC-6800', 'RUN-2');
    limiter.enqueue('BC-6800', 'RUN-3');

    const occupancy = limiter.occupancy('BC-6800');
    expect(occupancy.key).toBe('BC-6800');
    expect(occupancy.in_flight).toBe(2);
    expect(occupancy.limit).toBe(2);
    expect(occupancy.waiting).toBe(1);
    expect(occupancy.at_limit).toBe(true);
    expect(occupancy.in_flight_entries.map((e) => e.run_id)).toEqual(['RUN-1', 'RUN-2']);
    expect(occupancy.waiting_entries[0].run_id).toBe('RUN-3');

    // 等待时长随时钟推进（缺时刻按未知算，不按 0 计）
    expect(occupancy.waiting_entries[0].waited_ms).not.toBeNull();
    expect(occupancy.waiting_entries[0].waited_ms as number).toBeGreaterThanOrEqual(0);

    // 全量占用可查（界面按仪器列表用）
    const all = limiter.occupancyAll();
    expect(all.map((o) => o.key)).toEqual(['BC-6800']);
    expect(limiter.stuckCount()).toBe(1);
  });

  it('并发上限可配置：按仪器单独设上限，默认每台 2 条在途', () => {
    expect(DEFAULT_CONCURRENCY_LIMIT).toBe(2);

    const limiter = new ConcurrencyLimiter({
      defaultLimit: 2,
      limits: { 'AU6800': 1 },
      clock: fixedClock(),
    });
    expect(limiter.limitOf('BC-6800')).toBe(2);
    expect(limiter.limitOf('AU6800')).toBe(1);

    // 注入的小上限便于断言
    const small = new ConcurrencyLimiter({ defaultLimit: 1, clock: fixedClock() });
    expect(small.acquire('AU6800', 'RUN-1').acquired).toBe(true);
    expect(small.acquire('AU6800', 'RUN-2').acquired).toBe(false);

    // 运行期改上限立即生效
    limiter.setLimit('BC-6800', 1);
    expect(limiter.limitOf('BC-6800')).toBe(1);
  });

  it('上限配 0 表示不限（清除限制），非法上限报错', () => {
    const unlimited = new ConcurrencyLimiter({ defaultLimit: 0, clock: fixedClock() });
    expect(unlimited.limitOf('BC-6800')).toBeNull();
    for (let i = 0; i < 5; i += 1) {
      expect(unlimited.acquire('BC-6800', `RUN-${i}`).acquired).toBe(true);
    }
    expect(unlimited.occupancy('BC-6800').in_flight).toBe(5);
    expect(unlimited.occupancy('BC-6800').at_limit).toBe(false);

    expect(() => new ConcurrencyLimiter({ defaultLimit: -1 })).toThrowError(ConcurrencyError);
    try {
      new ConcurrencyLimiter({ defaultLimit: 1.5 });
    } catch (err) {
      expect((err as ConcurrencyError).error_code).toBe(CONCURRENCY_ERROR_CODES.INVALID_LIMIT);
    }
  });

  it('重复占位与重复入队被识别，不把在途数算重', () => {
    const limiter = new ConcurrencyLimiter({ defaultLimit: 2, clock: fixedClock() });
    expect(limiter.acquire('BC-6800', 'RUN-1').acquired).toBe(true);

    const again = limiter.acquire('BC-6800', 'RUN-1');
    expect(again.acquired).toBe(false);
    expect(again.error_code).toBe(CONCURRENCY_ERROR_CODES.ALREADY_IN_FLIGHT);
    expect(limiter.occupancy('BC-6800').in_flight).toBe(1);

    const ticket = limiter.enqueue('BC-6800', 'RUN-9');
    const same = limiter.enqueue('BC-6800', 'RUN-9');
    expect(same.seq).toBe(ticket.seq);
    expect(limiter.occupancy('BC-6800').waiting).toBe(1);
  });

  it('mustAcquire 到上限抛错，错误码可按类聚合', () => {
    const limiter = new ConcurrencyLimiter({ defaultLimit: 1, clock: fixedClock() });
    limiter.mustAcquire('BC-6800', 'RUN-1');
    try {
      limiter.mustAcquire('BC-6800', 'RUN-2');
      throw new Error('应当抛错');
    } catch (err) {
      expect(err).toBeInstanceOf(ConcurrencyError);
      expect((err as ConcurrencyError).error_code).toBe(CONCURRENCY_ERROR_CODES.CONCURRENCY_LIMIT_REACHED);
    }
  });

  it('释放不存在的在途运行返回错误码，不静默改数据', () => {
    const limiter = new ConcurrencyLimiter({ defaultLimit: 2, clock: fixedClock() });
    const released = limiter.release('BC-6800', 'RUN-NOT-THERE');
    expect(released.released).toBe(false);
    expect(released.error_code).toBe(CONCURRENCY_ERROR_CODES.RUN_NOT_IN_FLIGHT);
    expect(released.occupancy.in_flight).toBe(0);
  });

  it('占用变化留痕：取名额 / 排队 / 释放 / 补位各留一条', () => {
    const { events, sink } = traceCollector();
    const limiter = new ConcurrencyLimiter({ defaultLimit: 1, clock: fixedClock(), sink });

    limiter.acquire('BC-6800', 'RUN-1');
    limiter.enqueue('BC-6800', 'RUN-2');
    limiter.release('BC-6800', 'RUN-1');

    expect(events.map((e) => e.type)).toEqual([
      'queue.acquired',
      'queue.waiting',
      'queue.released',
      'queue.promoted',
    ]);
    expect(events[0].key).toBe('BC-6800');
    expect(events[0].limit).toBe(1);
    expect(events[3].run_id).toBe('RUN-2');
    expect(events[3].in_flight).toBe(1);
  });
});
