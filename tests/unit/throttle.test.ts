import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { THROTTLE_ERROR_CODES } from '../../src/core/codes.ts';
import { auditChain, replayStateSequence } from '../../src/engine/audit.ts';
import { RunStore } from '../../src/engine/store.ts';
import { ConcurrencyLimiter } from '../../src/queue/concurrency.ts';
import {
  CombinedFlowGate,
  DEFAULT_THROTTLE_LIMIT,
  DEFAULT_THROTTLE_WINDOW_MS,
  ThrottleError,
  Throttler,
  toStoreEvent,
  type ThrottleTraceEvent,
} from '../../src/queue/throttle.ts';

/** 可手动推进的时钟：窗口判定与等待时长都可复现 */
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
function traceCollector(): { events: ThrottleTraceEvent[]; sink: { record(event: ThrottleTraceEvent): void } } {
  const events: ThrottleTraceEvent[] = [];
  return { events, sink: { record: (event) => events.push(event) } };
}

describe('队列流控 · 按仪器限速', () => {
  it('单仪器每窗口回传条数不超过配置上限（第 N+1 条被限住）', () => {
    const clock = manualClock();
    const { events, sink } = traceCollector();
    const throttler = new Throttler({ defaultLimit: 3, windowMs: 60_000, clock: clock.now, sink });

    expect(throttler.limitOf('BC-6800')).toBe(3);
    const allowed = [1, 2, 3].map((i) => throttler.consume('BC-6800', `RUN-${i}`, { specimen_no: `SP-${i}` }));
    expect(allowed.every((result) => result.consumed)).toBe(true);
    expect(throttler.stateOf('BC-6800').sent).toBe(3);
    expect(throttler.stateOf('BC-6800').remaining).toBe(0);

    // 第 4 条超限：不消耗名额，报限速错误码
    const denied = throttler.consume('BC-6800', 'RUN-4', { specimen_no: 'SP-4' });
    expect(denied.consumed).toBe(false);
    expect(denied.error_code).toBe(THROTTLE_ERROR_CODES.RATE_LIMIT_REACHED);
    expect(denied.message).toContain('BC-6800');
    // 已发条数没有被这次拒绝推高
    expect(throttler.stateOf('BC-6800').sent).toBe(3);

    // 留痕：3 条放行 + 1 条（等待由 hold 记）——放行条数与实际发送条数相等
    expect(events.filter((event) => event.type === 'queue.throttle_allowed')).toHaveLength(3);
  });

  it('限速窗口是滚动的：窗口翻页后额度恢复，而不是按固定分桶放两倍', () => {
    const clock = manualClock();
    const throttler = new Throttler({ defaultLimit: 2, windowMs: 60_000, clock: clock.now });

    throttler.consume('BC-6800', 'RUN-1');
    clock.advance(1_000);
    throttler.consume('BC-6800', 'RUN-2');
    expect(throttler.canSend('BC-6800')).toBe(false);

    // 窗口刚过一点点：第一条记录出窗（已发 60_000ms），第二条还在窗内（已发 59_000ms）
    // → 只恢复 1 个名额，而不是固定分桶那样一次放行 2 倍
    clock.advance(59_000);
    const state = throttler.stateOf('BC-6800');
    expect(state.sent).toBe(1);
    expect(state.remaining).toBe(1);
    expect(throttler.canSend('BC-6800')).toBe(true);
    expect(throttler.consume('BC-6800', 'RUN-3').consumed).toBe(true);
    // 又满了
    expect(throttler.canSend('BC-6800')).toBe(false);
  });

  it('超限标本进入等待而不是丢弃：等待队列有它、等待时长可查、能追回原始标本号', () => {
    const clock = manualClock();
    const { events, sink } = traceCollector();
    const throttler = new Throttler({ defaultLimit: 1, windowMs: 60_000, clock: clock.now, sink });

    throttler.consume('BC-6800', 'RUN-1');
    const item = throttler.hold('BC-6800', 'RUN-2', {
      binding: 'throttle',
      error_code: THROTTLE_ERROR_CODES.RATE_LIMIT_REACHED,
      reason: '仪器 BC-6800 本窗口额度已用完',
      specimen_no: 'SP-20261209-0002',
    });

    // 标本没丢：等待队列里有它，且带标本号
    const waiting = throttler.waitingFor('BC-6800');
    expect(waiting).toHaveLength(1);
    expect(waiting[0].run_id).toBe('RUN-2');
    expect(waiting[0].specimen_no).toBe('SP-20261209-0002');
    expect(waiting[0].binding).toBe('throttle');
    expect(waiting[0].error_code).toBe(THROTTLE_ERROR_CODES.RATE_LIMIT_REACHED);
    expect(throttler.stuckCount()).toBe(1);
    expect(item.queued_at).toBe('2026-12-09T09:00:00.000Z');

    // 等待时长随时间增长（界面「等待时长」列的来源），不是 0
    expect(waiting[0].waited_ms).toBe(0);
    clock.advance(45_000);
    expect(throttler.waitingFor('BC-6800')[0].waited_ms).toBe(45_000);
    expect(throttler.maxWaitedMs()).toBe(45_000);

    // 留痕：进等待留了痕
    const waitingEvents = events.filter((event) => event.type === 'queue.throttle_waiting');
    expect(waitingEvents).toHaveLength(1);
    expect(waitingEvents[0].analyzer_id).toBe('BC-6800');
    expect(waitingEvents[0].error_code).toBe(THROTTLE_ERROR_CODES.RATE_LIMIT_REACHED);

    // 同一条重复入队幂等：仍是一条，等待时长继续累加
    throttler.hold('BC-6800', 'RUN-2', {
      binding: 'throttle',
      error_code: THROTTLE_ERROR_CODES.RATE_LIMIT_REACHED,
      reason: '仍在等待',
      specimen_no: 'SP-20261209-0002',
    });
    expect(throttler.waitingFor('BC-6800')).toHaveLength(1);
  });

  it('跨仪器限速互不影响：一台机器到顶不影响另一台', () => {
    const clock = manualClock();
    const throttler = new Throttler({ defaultLimit: 1, windowMs: 60_000, clock: clock.now });

    throttler.consume('BC-6800', 'RUN-1');
    expect(throttler.canSend('BC-6800')).toBe(false);
    // 另一台仪器照常发
    expect(throttler.canSend('AU6800')).toBe(true);
    expect(throttler.consume('AU6800', 'RUN-2').consumed).toBe(true);
    expect(throttler.stateOf('AU6800').sent).toBe(1);
    expect(throttler.stateOf('BC-6800').sent).toBe(1);
    // 等待队列也按仪器分开
    throttler.hold('BC-6800', 'RUN-3', { binding: 'throttle', reason: '等窗口' });
    expect(throttler.waitingFor('BC-6800')).toHaveLength(1);
    expect(throttler.waitingFor('AU6800')).toHaveLength(0);
    expect(throttler.stuckCount()).toBe(1);
  });

  it('限速状态可查询：当前窗口已发条数 / 上限 / 剩余 / 下一个名额腾出时刻', () => {
    const clock = manualClock();
    const throttler = new Throttler({ defaultLimit: 5, windowMs: 60_000, clock: clock.now });

    const empty = throttler.stateOf('BC-6800');
    expect(empty).toMatchObject({ key: 'BC-6800', limit: 5, sent: 0, remaining: 5, window_ms: 60_000, waiting: 0 });
    expect(empty.next_free_at).toBeNull();

    clock.advance(1_000);
    throttler.consume('BC-6800', 'RUN-1');
    const one = throttler.stateOf('BC-6800');
    expect(one.sent).toBe(1);
    expect(one.remaining).toBe(4);

    // 填满后能说出「下一个名额什么时候腾出来」
    for (let i = 2; i <= 5; i += 1) {
      clock.advance(100);
      throttler.consume('BC-6800', `RUN-${i}`);
    }
    const full = throttler.stateOf('BC-6800');
    expect(full.sent).toBe(5);
    expect(full.remaining).toBe(0);
    // 第一条是在 09:00:01 发的 → 名额在 09:01:01 腾出
    expect(full.next_free_at).toBe('2026-12-09T09:01:01.000Z');

    // 按仪器覆盖上限可配
    throttler.setLimit('AU6800', 0);
    expect(throttler.limitOf('AU6800')).toBeNull();
    expect(throttler.stateOf('AU6800').remaining).toBeNull();
    expect(throttler.canSend('AU6800')).toBe(true);
  });

  it('限速与限并发叠加时两道闸门都生效、互不覆盖（取更严的那道）', () => {
    const clock = manualClock();
    const concurrency = new ConcurrencyLimiter({ defaultLimit: 2, clock: clock.now });
    const throttler = new Throttler({ defaultLimit: 10, windowMs: 60_000, clock: clock.now });
    const gate = new CombinedFlowGate({ concurrency, throttler, clock: clock.now });

    // 两道闸门都松 → 放行，名额两道一起占
    const first = gate.tryAcquire('BC-6800', 'RUN-1', { specimen_no: 'SP-1' });
    expect(first.allowed).toBe(true);
    expect(first.blocking).toEqual([]);
    expect(first.throttle.sent).toBe(1);
    expect(first.concurrency.in_flight).toBe(1);

    // 并发到顶（limit=2）、限速还很宽 → 更严的是并发
    gate.tryAcquire('BC-6800', 'RUN-2');
    const byConcurrency = gate.tryAcquire('BC-6800', 'RUN-3', { specimen_no: 'SP-3' });
    expect(byConcurrency.allowed).toBe(false);
    expect(byConcurrency.binding).toBe('concurrency');
    expect(byConcurrency.blocking).toEqual(['concurrency']);
    expect(byConcurrency.error_code).toBe('CONCURRENCY_LIMIT_REACHED');
    // 限速名额没被白占（并发挡住的那条没有消耗额度）
    expect(throttler.stateOf('BC-6800').sent).toBe(2);
    expect(byConcurrency.item?.run_id).toBe('RUN-3');
    expect(byConcurrency.waited_ms).toBe(0);

    // 限速到顶、并发已松 → 更严的是限速
    const tight = new Throttler({ defaultLimit: 1, windowMs: 60_000, clock: clock.now });
    const tightGate = new CombinedFlowGate({
      concurrency: new ConcurrencyLimiter({ defaultLimit: 5, clock: clock.now }),
      throttler: tight,
      clock: clock.now,
    });
    tightGate.tryAcquire('BC-6800', 'RUN-1');
    const byThrottle = tightGate.tryAcquire('BC-6800', 'RUN-2', { specimen_no: 'SP-2' });
    expect(byThrottle.allowed).toBe(false);
    expect(byThrottle.binding).toBe('throttle');
    expect(byThrottle.error_code).toBe(THROTTLE_ERROR_CODES.RATE_LIMIT_REACHED);
    expect(byThrottle.blocking).toEqual(['throttle']);
    expect(byThrottle.retry_after_ms).toBe(60_000);

    // 两道都挡：两道都列出来，报更严的限速
    const bothGate = new CombinedFlowGate({
      concurrency: new ConcurrencyLimiter({ defaultLimit: 1, clock: clock.now }),
      throttler: new Throttler({ defaultLimit: 1, windowMs: 60_000, clock: clock.now }),
      clock: clock.now,
    });
    bothGate.tryAcquire('BC-6800', 'RUN-1');
    const both = bothGate.tryAcquire('BC-6800', 'RUN-2', { specimen_no: 'SP-2' });
    expect(both.allowed).toBe(false);
    expect(both.blocking).toEqual(['throttle', 'concurrency']);
    expect(both.binding).toBe('throttle');
  });

  it('组合闸门：并发名额占不上时限速名额退还，不白占额度', () => {
    const clock = manualClock();
    // 并发上限 0 = 不限；先占满再让并发拒绝：用一个「上限 1 且已占满」的限流器
    const concurrency = new ConcurrencyLimiter({ defaultLimit: 1, clock: clock.now });
    const throttler = new Throttler({ defaultLimit: 5, windowMs: 60_000, clock: clock.now });
    const gate = new CombinedFlowGate({ concurrency, throttler, clock: clock.now });

    // 先用并发模块直接占掉唯一的名额（模拟并发这一道先满）
    concurrency.acquire('BC-6800', 'RUN-OTHER');
    const decision = gate.tryAcquire('BC-6800', 'RUN-1', { specimen_no: 'SP-1' });
    expect(decision.allowed).toBe(false);
    expect(decision.binding).toBe('concurrency');
    // 限速额度没被这次失败吃掉
    expect(throttler.stateOf('BC-6800').sent).toBe(0);
    expect(throttler.stateOf('BC-6800').remaining).toBe(5);
  });

  it('窗口腾出名额后，等待条目按先进先出放行（不丢、不乱序）', () => {
    const clock = manualClock();
    const { events, sink } = traceCollector();
    const throttler = new Throttler({ defaultLimit: 1, windowMs: 60_000, clock: clock.now, sink });

    throttler.consume('BC-6800', 'RUN-1');
    throttler.hold('BC-6800', 'RUN-2', { binding: 'throttle', reason: '等窗口', specimen_no: 'SP-2' });
    clock.advance(1_000);
    throttler.hold('BC-6800', 'RUN-3', { binding: 'throttle', reason: '等窗口', specimen_no: 'SP-3' });
    expect(throttler.waitingFor('BC-6800')).toHaveLength(2);

    // 窗口还没翻：一个也放不出来
    expect(throttler.promoteReady('BC-6800')).toHaveLength(0);
    expect(throttler.waitingFor('BC-6800')).toHaveLength(2);

    // 窗口翻页 → 放行队首
    clock.advance(60_001);
    const promoted = throttler.promoteReady('BC-6800');
    expect(promoted).toHaveLength(1);
    expect(promoted[0].run_id).toBe('RUN-2');
    // RUN-2 在 09:00:00 入队，09:01:01 放行 → 等待 61_001ms
    expect(promoted[0].waited_ms).toBe(61_001);
    expect(throttler.waitingFor('BC-6800')).toHaveLength(1);
    expect(throttler.waitingFor('BC-6800')[0].run_id).toBe('RUN-3');

    // 又腾出一个名额 → 放行队首，顺序不乱
    clock.advance(60_001);
    const promotedAgain = throttler.promoteReady('BC-6800');
    expect(promotedAgain.map((item) => item.run_id)).toEqual(['RUN-3']);
    expect(throttler.waitingFor('BC-6800')).toHaveLength(0);

    const promotedEvents = events.filter((event) => event.type === 'queue.throttle_promoted');
    expect(promotedEvents).toHaveLength(2);
    expect(promotedEvents[0].run_id).toBe('RUN-2');
    expect(promotedEvents[1].run_id).toBe('RUN-3');
  });

  it('组合闸门放行等待条目前，两道闸门都会再检查一遍', () => {
    const clock = manualClock();
    const concurrency = new ConcurrencyLimiter({ defaultLimit: 1, clock: clock.now });
    const throttler = new Throttler({ defaultLimit: 5, windowMs: 60_000, clock: clock.now });
    const gate = new CombinedFlowGate({ concurrency, throttler, clock: clock.now });

    gate.tryAcquire('BC-6800', 'RUN-1'); // 占满并发
    gate.tryAcquire('BC-6800', 'RUN-2'); // 并发挡住 → 进等待
    expect(gate.waitingFor('BC-6800')).toHaveLength(1);

    // 并发还占着 → 放行不了，等待条目留在队列里
    expect(gate.promoteReady('BC-6800')).toHaveLength(0);
    expect(gate.waitingFor('BC-6800')).toHaveLength(1);

    // 在途那条结束 → 并发松了，等待条目才放得出来
    gate.release('BC-6800', 'RUN-1', 'success');
    const promoted = gate.promoteReady('BC-6800');
    expect(promoted.map((item) => item.run_id)).toEqual(['RUN-2']);
    expect(gate.waitingFor('BC-6800')).toHaveLength(0);
    expect(gate.stuckCount()).toBe(0);
  });

  it('组合闸门状态可查询：谁在挡、额度水位、在途数、等待条数', () => {
    const clock = manualClock();
    const concurrency = new ConcurrencyLimiter({ defaultLimit: 1, clock: clock.now });
    const throttler = new Throttler({ defaultLimit: 1, windowMs: 60_000, clock: clock.now });
    const gate = new CombinedFlowGate({ concurrency, throttler, clock: clock.now });

    let status = gate.status('BC-6800');
    expect(status.binding).toBeNull();
    expect(status.blocking).toEqual([]);
    expect(status.throttle.remaining).toBe(1);
    expect(status.concurrency.in_flight).toBe(0);
    expect(status.waiting).toBe(0);

    gate.tryAcquire('BC-6800', 'RUN-1');
    gate.tryAcquire('BC-6800', 'RUN-2');
    status = gate.status('BC-6800');
    expect(status.blocking).toEqual(['throttle', 'concurrency']);
    expect(status.binding).toBe('throttle');
    expect(status.waiting).toBe(1);
    expect(status.throttle.sent).toBe(1);
  });

  it('限速配置非法即报错；缺仪器号 / 运行 ID 即报错，不静默放行', () => {
    expect(() => new Throttler({ defaultLimit: -1 })).toThrowError(ThrottleError);
    expect(() => new Throttler({ defaultLimit: 1.5 })).toThrowError(ThrottleError);
    expect(() => new Throttler({ windowMs: 0 })).toThrowError(ThrottleError);
    expect(() => new Throttler({ windowMs: -1 })).toThrowError(ThrottleError);
    try {
      new Throttler({ defaultLimit: -1 });
    } catch (err) {
      expect((err as ThrottleError).error_code).toBe(THROTTLE_ERROR_CODES.INVALID_LIMIT);
    }
    try {
      new Throttler({ windowMs: 0 });
    } catch (err) {
      expect((err as ThrottleError).error_code).toBe(THROTTLE_ERROR_CODES.INVALID_WINDOW);
    }

    const throttler = new Throttler({ defaultLimit: 5 });
    expect(() => throttler.consume('', 'RUN-1')).toThrowError(ThrottleError);
    expect(() => throttler.consume('BC-6800', '')).toThrowError(ThrottleError);
    try {
      throttler.consume('BC-6800', '');
    } catch (err) {
      expect((err as ThrottleError).error_code).toBe(THROTTLE_ERROR_CODES.INVALID_ITEM);
    }
    // 默认值可查
    expect(new Throttler().limitOf('BC-6800')).toBe(DEFAULT_THROTTLE_LIMIT);
    expect(new Throttler().window).toBe(DEFAULT_THROTTLE_WINDOW_MS);
  });

  it('限速留痕进真实事件流后，审计链仍然完整（不被当成状态跃迁）', () => {
    const root = mkdtempSync(join(tmpdir(), 'lab-throttle-audit-'));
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
          specimen_no: 'SP-20261209-0002',
          order_no: 'ORD000002',
          analyzer_id: 'BC-6800',
          test_code: 'K',
          result_status: 'F',
          state: '已登记',
        },
      });

      const clock = manualClock();
      const { events, sink } = traceCollector();
      const throttler = new Throttler({ defaultLimit: 1, windowMs: 60_000, clock: clock.now, sink });
      throttler.consume('BC-6800', 'run-0');
      throttler.hold('BC-6800', 'run-1', {
        binding: 'throttle',
        error_code: THROTTLE_ERROR_CODES.RATE_LIMIT_REACHED,
        reason: '额度用完，等下一个窗口',
        specimen_no: 'SP-20261209-0002',
      });
      clock.advance(60_001);
      throttler.promoteReady('BC-6800');

      for (const event of events) {
        const storeEvent = toStoreEvent(event);
        if (storeEvent) store.append(storeEvent);
      }

      const stored = store.eventsOf('run-1');
      const waiting = stored.filter((event) => event.type === 'queue.throttle_waiting');
      expect(waiting).toHaveLength(1);
      expect(waiting[0].payload.analyzer_id).toBe('BC-6800');
      expect(waiting[0].payload.limit).toBe(1);
      expect(waiting[0].payload.sent).toBe(1);
      expect(waiting[0].payload.remaining).toBe(0);
      expect(waiting[0].payload.binding).toBe('throttle');
      expect(waiting[0].payload.error_code).toBe(THROTTLE_ERROR_CODES.RATE_LIMIT_REACHED);
      expect(waiting[0].payload.waited_ms).toBe(0);
      const promoted = stored.filter((event) => event.type === 'queue.throttle_promoted');
      expect(promoted).toHaveLength(1);
      expect(promoted[0].payload.waited_ms).toBe(60_001);

      // 放行额度那条不进事件流（每次发送都记会把事件流灌成流水账）：
      // 本地留痕里有 2 次占额度（首次发送 + 放行时占位），事件流里一条都没有
      expect(events.filter((event) => event.type === 'queue.throttle_allowed')).toHaveLength(2);
      expect(stored.some((event) => (event.type as string) === 'queue.throttle_allowed')).toBe(false);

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
});
