import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AUDIT_ERROR_CODES,
  auditChain,
  auditStore,
  replayStateSequence,
} from '../../src/engine/audit.ts';
import { RunStore, type EventType, type RunEvent } from '../../src/engine/store.ts';

const tempDirs: string[] = [];

function newStore(): RunStore {
  const dir = mkdtempSync(join(tmpdir(), 'lab-audit-'));
  tempDirs.push(dir);
  let tick = 0;
  return new RunStore({
    rootDir: dir,
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** 造一条运行事件（测试里直接构造，不经仓储，以便造出「坏链」） */
function ev(
  seq: number,
  type: EventType,
  payload: Record<string, unknown> = {},
  at = `2026-12-09T09:00:${String(seq).padStart(2, '0')}.000Z`,
  runId = 'RUN-0001',
): RunEvent {
  return { seq, at, run_id: runId, type, payload };
}

/** 一条健康的主链：登记 → 收样 → 上机 → 产出 → 回传中 → 已回传 → 已归档 */
function healthyChain(): RunEvent[] {
  const chain: RunEvent[] = [
    ev(1, 'run.created', {
      specimen_no: 'SP-20261209-0007',
      order_no: 'ORD000007',
      analyzer_id: 'BC-6800',
      test_code: 'K',
      result_status: 'F',
      state: '已登记',
    }),
  ];
  const path = ['已收样', '已上机', '结果已产出', '回传中', '已回传', '已归档'];
  let from = '已登记';
  path.forEach((to, index) => {
    chain.push(
      ev(index + 2, 'run.state_changed', { from, to, actor: 'program', reason: '', error_code: '' }),
    );
    from = to;
  });
  chain.push(ev(8, 'receipt.recorded', { receipt_no: 'LIS-R-0001', idempotency_key: 'SP-1:v1' }));
  chain.push(
    ev(9, 'run.archived', {
      final_state: '已归档',
      duration_ms: 4200,
      retries_total: 0,
      receipt_no: 'LIS-R-0001',
    }),
  );
  return chain;
}

describe('审计链：重放', () => {
  it('事件链可重放出完整状态序列', () => {
    const sequence = replayStateSequence(healthyChain());
    expect(sequence).toHaveLength(6);
    expect(sequence.map((s) => s.from)).toEqual([
      '已登记',
      '已收样',
      '已上机',
      '结果已产出',
      '回传中',
      '已回传',
    ]);
    expect(sequence.map((s) => s.to)).toEqual([
      '已收样',
      '已上机',
      '结果已产出',
      '回传中',
      '已回传',
      '已归档',
    ]);
    expect(sequence[0].seq).toBe(2);
    expect(sequence[0].actor).toBe('program');
  });

  it('重放按 seq 排序，与事件在文件里的先后无关', () => {
    const chain = healthyChain();
    const shuffled = [chain[3], chain[0], chain[5], chain[1], chain[2], chain[4], chain[6]];
    expect(replayStateSequence(shuffled).map((s) => s.to)).toEqual([
      '已收样',
      '已上机',
      '结果已产出',
      '回传中',
      '已回传',
      '已归档',
    ]);
  });
});

describe('审计链：健康样例', () => {
  it('完整链通过校验：终态已达、无问题', () => {
    const report = auditChain(healthyChain());
    expect(report.ok).toBe(true);
    expect(report.issues).toHaveLength(0);
    expect(report.terminal_reached).toBe(true);
    expect(report.final_state).toBe('已归档');
    expect(report.state_changes).toBe(6);
    expect(report.events).toBe(9);
    expect(report.specimen_no).toBe('SP-20261209-0007');
  });
});

describe('审计链：断链', () => {
  it('状态接不上（上一条的终态不是下一条的起点）被检出', () => {
    const chain = healthyChain();
    chain[3] = ev(4, 'run.state_changed', {
      from: '已登记',
      to: '结果已产出',
      actor: 'program',
      reason: '',
      error_code: '',
    });
    const report = auditChain(chain);
    expect(report.ok).toBe(false);
    const broken = report.issues.filter((i) => i.code === AUDIT_ERROR_CODES.CHAIN_BROKEN);
    expect(broken).toHaveLength(1);
    expect(broken[0].detail.expected_from).toBe('已上机');
    expect(broken[0].detail.actual_from).toBe('已登记');
    expect(broken[0].seq).toBe(4);
    expect(broken[0].label).toBe('审计链断链');
  });

  it('跃迁不在迁移表内被检出（事件流里记了跳步）', () => {
    const chain = healthyChain();
    chain[3] = ev(4, 'run.state_changed', {
      from: '已上机',
      to: '已归档',
      actor: 'program',
      reason: '',
      error_code: '',
    });
    const report = auditChain(chain);
    const broken = report.issues.filter((i) => i.code === AUDIT_ERROR_CODES.CHAIN_BROKEN);
    expect(broken.length).toBeGreaterThan(0);
    expect(broken.some((i) => i.detail.reason === 'transition_not_in_table')).toBe(true);
  });

  it('缺建运行事件被检出', () => {
    const chain = healthyChain().slice(1);
    const report = auditChain(chain);
    expect(report.ok).toBe(false);
    expect(
      report.issues.some(
        (i) => i.code === AUDIT_ERROR_CODES.CHAIN_BROKEN && i.detail.missing === 'run.created',
      ),
    ).toBe(true);
  });

  it('终态是「已归档」却没有归档事件被检出', () => {
    const chain = healthyChain().filter((event) => event.type !== 'run.archived');
    const report = auditChain(chain);
    expect(report.ok).toBe(false);
    expect(
      report.issues.some(
        (i) => i.code === AUDIT_ERROR_CODES.CHAIN_BROKEN && i.detail.missing === 'run.archived',
      ),
    ).toBe(true);
  });
});

describe('审计链：顺序错乱', () => {
  it('事件时刻倒流被检出', () => {
    const chain = healthyChain();
    chain[3] = ev(
      4,
      'run.state_changed',
      { from: '已上机', to: '结果已产出', actor: 'program', reason: '', error_code: '' },
      '2026-12-09T08:00:00.000Z',
    );
    const report = auditChain(chain);
    const ordered = report.issues.filter((i) => i.code === AUDIT_ERROR_CODES.ORDER_VIOLATION);
    expect(ordered.length).toBeGreaterThan(0);
    expect(ordered[0].detail.current_at).toBe('2026-12-09T08:00:00.000Z');
  });

  it('事件序号倒流被检出', () => {
    const chain = healthyChain();
    chain[4] = ev(
      2,
      'run.state_changed',
      { from: '结果已产出', to: '回传中', actor: 'program', reason: '', error_code: '' },
      '2026-12-09T09:00:30.000Z',
    );
    const report = auditChain(chain);
    const ordered = report.issues.filter((i) => i.code === AUDIT_ERROR_CODES.ORDER_VIOLATION);
    expect(ordered.some((i) => i.detail.current_seq === 2)).toBe(true);
  });
});

describe('审计链：缺终态', () => {
  it('链没走到终态「已归档」被检出', () => {
    const chain = healthyChain().filter((event) => event.type !== 'run.archived');
    const partial = chain.filter((event) => {
      if (event.type !== 'run.state_changed') return true;
      return (event.payload as Record<string, unknown>).to !== '已归档';
    });
    const report = auditChain(partial);
    expect(report.ok).toBe(false);
    const missing = report.issues.filter((i) => i.code === AUDIT_ERROR_CODES.TERMINAL_MISSING);
    expect(missing).toHaveLength(1);
    expect(missing[0].detail.expected).toBe('已归档');
    expect(missing[0].detail.final_state).toBe('已回传');
  });

  it('在途标本不要求终态时不算问题（否则每条在途标本都报警）', () => {
    const chain = healthyChain().filter((event) => {
      if (event.type === 'run.archived') return false;
      if (event.type !== 'run.state_changed') return true;
      return (event.payload as Record<string, unknown>).to !== '已归档';
    });
    const report = auditChain(chain, { requireTerminal: false });
    expect(report.issues.filter((i) => i.code === AUDIT_ERROR_CODES.TERMINAL_MISSING)).toHaveLength(0);
    expect(report.terminal_reached).toBe(false);
  });
});

describe('审计链：全库审计', () => {
  it('逐条出报告，问题条目汇总成中文告警', () => {
    const store = newStore();
    store.append({
      run_id: 'RUN-A',
      type: 'run.created',
      payload: {
        specimen_no: 'SP-A',
        order_no: 'ORD-A',
        analyzer_id: 'BC-6800',
        test_code: 'K',
        result_status: 'F',
        state: '已登记',
      },
    });
    store.append({
      run_id: 'RUN-B',
      type: 'run.created',
      payload: {
        specimen_no: 'SP-B',
        order_no: 'ORD-B',
        analyzer_id: 'AU6800',
        test_code: 'NA',
        result_status: 'F',
        state: '已登记',
      },
    });
    store.append({
      run_id: 'RUN-B',
      type: 'run.state_changed',
      payload: { from: '已收样', to: '结果已产出', actor: 'program', reason: '', error_code: '' },
    });

    const summary = auditStore(store, { requireTerminal: false });
    expect(summary.runs).toBe(2);
    expect(summary.failed).toBe(1);
    expect(summary.ok).toBe(1);
    expect(summary.warnings.some((w) => w.includes('SP-B'))).toBe(true);
    expect(summary.warnings.some((w) => w.includes('断链'))).toBe(true);
    expect(summary.reports.find((r) => r.run_id === 'RUN-A')?.issues).toHaveLength(0);
  });
});
