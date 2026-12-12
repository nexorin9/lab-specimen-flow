import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PRIORITY_ERROR_CODES } from '../../src/core/codes.ts';
import { auditChain, replayStateSequence } from '../../src/engine/audit.ts';
import { RunStore } from '../../src/engine/store.ts';
import {
  DEFAULT_CRITICAL_ADVANCE_MS,
  PRIORITY_FACTORS,
  PRIORITY_REASONS,
  PriorityError,
  PriorityQueue,
  priorityLevelForCriticalHit,
  releaseGateFromVerdict,
  toStoreEvent,
  type PriorityTraceEvent,
} from '../../src/queue/priority.ts';

/** 固定时钟：每 tick 走 1 秒，等待时长可复现 */
function fixedClock(startIso = '2026-12-09T09:00:00Z'): () => string {
  let tick = 0;
  return () => new Date(Date.parse(startIso) + tick++ * 1000).toISOString();
}

/** 记录优先级决策留痕的收集器 */
function traceCollector(): { events: PriorityTraceEvent[]; sink: { record(event: PriorityTraceEvent): void } } {
  const events: PriorityTraceEvent[] = [];
  return { events, sink: { record: (event) => events.push(event) } };
}

describe('队列流控 · 危急值标本优先级插队', () => {
  it('危急值标本先于普通标本出队（有效放行时刻被提前）', () => {
    const queue = new PriorityQueue({ clock: fixedClock() });

    // 同一时刻入队：普通标本先入队，危急值后入队
    queue.enqueue({ run_id: 'RUN-N1', specimen_no: 'SP-001', priority: 'normal', release_allowed: true });
    queue.enqueue({
      run_id: 'RUN-C1',
      specimen_no: 'SP-002',
      priority: 'critical',
      release_allowed: true,
      promotion_reason: PRIORITY_REASONS.CRITICAL,
    });

    const list = queue.list();
    expect(list.map((item) => item.run_id)).toEqual(['RUN-C1', 'RUN-N1']);
    // 危急值的有效放行时刻 = 入队时刻 − 提前量
    expect(list[0].advance_ms).toBe(DEFAULT_CRITICAL_ADVANCE_MS);
    expect(list[0].priority_factor).toBe(PRIORITY_FACTORS.critical);
    expect(Date.parse(list[0].effective_at)).toBe(Date.parse(list[0].queued_at) - DEFAULT_CRITICAL_ADVANCE_MS);
    // 普通标本不提前
    expect(list[1].advance_ms).toBe(0);
    expect(list[1].effective_at).toBe(list[1].queued_at);

    // 放行顺序：危急值先走
    expect(queue.release()?.run_id).toBe('RUN-C1');
    expect(queue.release()?.run_id).toBe('RUN-N1');
    expect(queue.release()).toBeNull();
  });

  it('同优先级内保持 FIFO，不出现饥饿', () => {
    const queue = new PriorityQueue({ clock: fixedClock() });

    for (const id of ['N1', 'N2', 'N3']) {
      queue.enqueue({ run_id: `RUN-${id}`, priority: 'normal', release_allowed: true });
    }
    for (const id of ['C1', 'C2', 'C3']) {
      queue.enqueue({ run_id: `RUN-${id}`, priority: 'critical', release_allowed: true });
    }

    // 危急值三条按入队先后，普通标本三条也按入队先后（组内不插队）
    const released: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const item = queue.release();
      if (item) released.push(item.run_id);
    }
    expect(released).toEqual(['RUN-C1', 'RUN-C2', 'RUN-C3', 'RUN-N1', 'RUN-N2', 'RUN-N3']);
    expect(queue.size).toBe(0);
  });

  it('危急值标本仍须通过审核态校验才进入回传队列（优先级不越过业务闸门）', () => {
    const queue = new PriorityQueue({ clock: fixedClock() });

    // 危急值标本：审核态没过（OBX-11 = P），闸门未过
    queue.enqueue({
      run_id: 'RUN-C1',
      specimen_no: 'SP-002',
      priority: 'critical',
      release_allowed: false,
      blocked_reason: '结果状态为 P，不是已审核态（仅 F / C 可回传）',
      blocked_error_code: 'RESULT_NOT_FINAL',
    });
    // 后面的普通标本：闸门已过
    queue.enqueue({ run_id: 'RUN-N1', priority: 'normal', release_allowed: true });

    // 危急值优先级最高，但闸门没过就不放行
    const released = queue.release();
    expect(released?.run_id).toBe('RUN-N1');
    expect(queue.has('RUN-C1')).toBe(true);
    expect(queue.blockedCount()).toBe(1);

    // 闸门未过的标本不丢：审核态复核通过后可放行，且不重新排队
    const updated = queue.updateGate('RUN-C1', { release_allowed: true, blocked_reason: null });
    expect(updated?.release_allowed).toBe(true);
    expect(updated?.queued_at).toBe(queue.list()[0].queued_at);
    expect(queue.release()?.run_id).toBe('RUN-C1');
  });

  it('普通标本闸门未过时同样不放行（优先级不是放行通行证）', () => {
    const queue = new PriorityQueue({ clock: fixedClock() });
    queue.enqueue({
      run_id: 'RUN-N1',
      priority: 'normal',
      release_allowed: false,
      blocked_reason: '已拒判：绑定不唯一',
      blocked_error_code: 'BIND_ORDER_AMBIGUOUS',
    });
    expect(queue.release()).toBeNull();
    expect(queue.peek()).toBeNull();
    expect(queue.stats().blocked).toBe(1);
    expect(queue.stats().releasable).toBe(0);
  });

  it('裁决结论转闸门：放行 / 挂起 / 拒判三态', () => {
    const accepted = releaseGateFromVerdict({ verdict: 'accept', reason: 'R1,R2,R7', error_code: null });
    expect(accepted.release_allowed).toBe(true);
    expect(accepted.blocked_reason).toBeNull();

    const held = releaseGateFromVerdict({
      verdict: 'hold',
      reason: '命中危急值清单，挂起等双人核对签字',
      error_code: 'CRITICAL_SIGNOFF_PENDING',
    });
    expect(held.release_allowed).toBe(false);
    expect(held.blocked_reason).toContain('挂起等人工确认');
    expect(held.blocked_error_code).toBe('CRITICAL_SIGNOFF_PENDING');

    const rejected = releaseGateFromVerdict({
      verdict: 'reject',
      reason: '同一标本命中多条申请单',
      error_code: 'BIND_ORDER_AMBIGUOUS',
    });
    expect(rejected.release_allowed).toBe(false);
    expect(rejected.blocked_reason).toContain('已拒判');
  });

  it('危急值命中与否决定优先级等级', () => {
    expect(priorityLevelForCriticalHit(true)).toBe('critical');
    expect(priorityLevelForCriticalHit(false)).toBe('normal');
  });

  it('优先级决策留痕：提升原因 + 优先级值 + 提前量 + 有效放行时刻', () => {
    const { events, sink } = traceCollector();
    const queue = new PriorityQueue({ clock: fixedClock(), sink });

    queue.enqueue({
      run_id: 'RUN-C1',
      specimen_no: 'SP-002',
      priority: 'critical',
      release_allowed: true,
      promotion_reason: PRIORITY_REASONS.CRITICAL,
    });
    queue.release();

    const applied = events.find((e) => e.type === 'queue.priority_applied');
    expect(applied).toBeDefined();
    expect(applied?.priority).toBe('critical');
    expect(applied?.priority_factor).toBe(1);
    expect(applied?.advance_ms).toBe(DEFAULT_CRITICAL_ADVANCE_MS);
    expect(applied?.reason).toBe(PRIORITY_REASONS.CRITICAL);
    expect(applied?.effective_at).toBeTruthy();
    expect(applied?.queued_at).toBeTruthy();
    expect(applied?.phase).toBe('applied');
    expect(applied?.release_allowed).toBe(true);

    const released = events.find((e) => e.type === 'queue.priority_released');
    expect(released?.phase).toBe('released');
  });

  it('决策留痕能落进 append-only 事件流（按 run_id 回放得到提升原因与优先级值）', () => {
    const root = mkdtempSync(join(tmpdir(), 'lab-priority-'));
    try {
      const store = new RunStore({ rootDir: root, clock: fixedClock() });
      const { events, sink } = traceCollector();
      const queue = new PriorityQueue({ clock: fixedClock(), sink });

      queue.enqueue({
        run_id: 'RUN-C1',
        specimen_no: 'SP-002',
        priority: 'critical',
        release_allowed: true,
        promotion_reason: PRIORITY_REASONS.CRITICAL,
      });
      for (const event of events) store.append(toStoreEvent(event));

      const stored = store.eventsOf('RUN-C1').filter((e) => e.type === 'queue.priority_applied');
      expect(stored).toHaveLength(1);
      const payload = stored[0].payload as Record<string, unknown>;
      expect(payload.priority).toBe('critical');
      expect(payload.priority_factor).toBe(1);
      expect(payload.advance_ms).toBe(DEFAULT_CRITICAL_ADVANCE_MS);
      expect(payload.reason).toBe(PRIORITY_REASONS.CRITICAL);
      expect(payload.specimen_no).toBe('SP-002');
      expect(payload.release_allowed).toBe(true);
      expect(payload.phase).toBe('applied');

      // 白名单之外的键不落盘
      store.append({
        run_id: 'RUN-C1',
        type: 'queue.priority_applied',
        payload: { priority: 'critical', patient_ref: 'PID-9999', 不存在字段: 'x' },
      });
      const after = store.eventsOf('RUN-C1').filter((e) => e.type === 'queue.priority_applied');
      expect(after).toHaveLength(2);
      expect(Object.keys(after[1].payload as Record<string, unknown>)).toEqual(['priority']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('普通标本不会被饿死：危急值持续插队时，普通标本仍在提前量窗口内被放行', () => {
    const advance = 5 * 60 * 1000;
    const start = Date.parse('2026-12-09T09:00:00Z');
    const queue = new PriorityQueue({ criticalAdvanceMs: advance, clock: () => new Date(start).toISOString() });

    // 普通标本 09:00 入队
    queue.enqueue({
      run_id: 'RUN-N1',
      priority: 'normal',
      release_allowed: true,
      queued_at: '2026-12-09T09:00:00Z',
    });
    // 危急值从 09:01 起每分钟来一条，一直插队到 09:05
    for (let minute = 1; minute <= 5; minute += 1) {
      const at = new Date(start + minute * 60 * 1000).toISOString();
      queue.enqueue({
        run_id: `RUN-C${minute}`,
        priority: 'critical',
        release_allowed: true,
        queued_at: at,
      });
    }

    // 危急值先进（有效放行时刻更早），但 09:05 那条的有效放行时刻 = 09:00，
    // 与普通标本同刻 —— 按入队序号，普通标本更早，仍然先走。
    expect(queue.list().map((item) => item.run_id)).toEqual([
      'RUN-C1',
      'RUN-C2',
      'RUN-C3',
      'RUN-C4',
      'RUN-N1',
      'RUN-C5',
    ]);

    const order: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const item = queue.release();
      if (item) order.push(item.run_id);
    }
    expect(order).toEqual(['RUN-C1', 'RUN-C2', 'RUN-C3', 'RUN-C4', 'RUN-N1', 'RUN-C5']);

    // 上界可证：普通标本 09:00 入队，危急值 09:01–09:04 插到它前面（4 条），
    // 09:05 那条的有效放行时刻已等于普通标本的入队时刻 —— 提前量之外无法再插队。
    expect(advance).toBe(5 * 60 * 1000);
  });

  it('同刻入队时普通标本与危急值标本的先后由入队序号决定（FIFO 不破）', () => {
    const queue = new PriorityQueue({ clock: fixedClock() });
    const at = '2026-12-09T09:00:00Z';

    queue.enqueue({ run_id: 'RUN-N1', priority: 'normal', release_allowed: true, queued_at: at });
    queue.enqueue({ run_id: 'RUN-C1', priority: 'critical', release_allowed: true, queued_at: at });
    queue.enqueue({ run_id: 'RUN-N2', priority: 'normal', release_allowed: true, queued_at: at });

    // 危急值提前 5 分钟 → 一定在最前；两个普通标本之间按入队序号
    expect(queue.list().map((item) => item.run_id)).toEqual(['RUN-C1', 'RUN-N1', 'RUN-N2']);
  });

  it('重复入队幂等：同一条运行不重复排队、不改优先级', () => {
    const queue = new PriorityQueue({ clock: fixedClock() });
    const first = queue.enqueue({ run_id: 'RUN-1', priority: 'normal', release_allowed: true });
    const again = queue.enqueue({ run_id: 'RUN-1', priority: 'critical', release_allowed: true });

    expect(again.seq).toBe(first.seq);
    expect(again.priority).toBe('normal');
    expect(queue.size).toBe(1);
  });

  it('优先级取值非法即报错，不静默按普通标本处理', () => {
    const queue = new PriorityQueue({ clock: fixedClock() });
    try {
      queue.enqueue({
        run_id: 'RUN-1',
        priority: 'critical_value' as never,
        release_allowed: true,
      });
      throw new Error('应当抛错');
    } catch (err) {
      expect(err).toBeInstanceOf(PriorityError);
      expect((err as PriorityError).error_code).toBe(PRIORITY_ERROR_CODES.INVALID_PRIORITY);
    }
    expect(queue.size).toBe(0);
  });

  it('入队条目缺运行 ID 即报错；提前量非法即报错', () => {
    const queue = new PriorityQueue({ clock: fixedClock() });
    try {
      queue.enqueue({ run_id: '', priority: 'normal', release_allowed: true });
      throw new Error('应当抛错');
    } catch (err) {
      expect((err as PriorityError).error_code).toBe(PRIORITY_ERROR_CODES.INVALID_ITEM);
    }
    expect(() => new PriorityQueue({ criticalAdvanceMs: 0 })).toThrowError(PriorityError);
    expect(() => new PriorityQueue({ criticalAdvanceMs: -1 })).toThrowError(PriorityError);
  });

  it('优先级决策进真实运行的事件流后，审计链仍然完整（不被当成状态跃迁）', () => {
    const root = mkdtempSync(join(tmpdir(), 'lab-priority-audit-'));
    try {
      let tick = 0;
      const store = new RunStore({
        rootDir: root,
        clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
      });

      store.append({
        run_id: 'RUN-1',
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

      const { events, sink } = traceCollector();
      const queue = new PriorityQueue({ clock: fixedClock(), sink });
      queue.enqueue({
        run_id: 'RUN-1',
        specimen_no: 'SP-20261209-0007',
        priority: 'critical',
        release_allowed: true,
      });
      for (const event of events) store.append(toStoreEvent(event));

      // 状态推进到归档，审计链仍应判定为完整
      const path = ['已收样', '已上机', '结果已产出', '回传中', '已回传', '已归档'];
      let from = '已登记';
      for (const to of path) {
        store.append({
          run_id: 'RUN-1',
          type: 'run.state_changed',
          payload: { from, to, actor: 'program', reason: '', error_code: '' },
        });
        from = to;
      }
      store.append({
        run_id: 'RUN-1',
        type: 'receipt.recorded',
        payload: { receipt_no: 'LIS-R-0001', idempotency_key: 'SP-1:v1', at: '2026-12-09T09:00:09.000Z' },
      });
      store.append({
        run_id: 'RUN-1',
        type: 'run.archived',
        payload: { final_state: '已归档', duration_ms: 4200, retries_total: 0, receipt_no: 'LIS-R-0001' },
      });

      const report = auditChain(store.eventsOf('RUN-1'));
      expect(report.issues).toEqual([]);
      expect(report.ok).toBe(true);
      // 优先级决策事件确实在流里，且状态重放不受影响
      expect(store.eventsOf('RUN-1').filter((e) => e.type === 'queue.priority_applied')).toHaveLength(1);
      expect(replayStateSequence(store.eventsOf('RUN-1'))).toHaveLength(6);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('移除（转待人工处理）后不再放行；占用情况与等待时长可查', () => {
    const { events, sink } = traceCollector();
    const queue = new PriorityQueue({ clock: fixedClock(), sink });

    queue.enqueue({ run_id: 'RUN-C1', priority: 'critical', release_allowed: true });
    queue.enqueue({ run_id: 'RUN-N1', priority: 'normal', release_allowed: true });

    expect(queue.stats()).toMatchObject({ total: 2, critical: 1, normal: 1, releasable: 2, blocked: 0 });
    expect(queue.stats().max_waited_ms).not.toBeNull();

    expect(queue.remove('RUN-C1', '标本转待人工处理')).toBe(true);
    expect(queue.has('RUN-C1')).toBe(false);
    expect(queue.remove('RUN-NOT-THERE')).toBe(false);
    expect(queue.release()?.run_id).toBe('RUN-N1');
    expect(events.some((e) => e.type === 'queue.priority_removed')).toBe(true);
  });
});
