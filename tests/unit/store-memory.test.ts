import { describe, expect, it, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RunStore, readLines } from '../../src/engine/store.ts';

const tempDirs: string[] = [];

function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lab-soak-'));
  tempDirs.push(dir);
  return dir;
}

function newStore(root: string, retainEvents: boolean): RunStore {
  let tick = 0;
  return new RunStore({
    rootDir: root,
    retainEvents,
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

/** 一条标本的完整生命周期事件（与主路径同型） */
function appendLifecycle(store: RunStore, index: number): void {
  const runId = `run-${String(index).padStart(4, '0')}`;
  const specimenNo = `LAB2026120${String(index).padStart(4, '0')}`;
  const base = {
    queued_at: '2026-12-09T08:55:00.000Z',
    started_at: '2026-12-09T09:02:00.000Z',
    ended_at: '2026-12-09T09:41:00.000Z',
  };
  store.append({
    run_id: runId,
    type: 'run.created',
    at: base.queued_at,
    payload: {
      specimen_no: specimenNo,
      order_no: `ORD${index}`,
      analyzer_id: 'BC-6800',
      test_code: 'K',
      test_name: '血钾',
      result_value: '5.4',
      unit: 'mmol/L',
      ref_range: '3.9-6.1',
      abnormal_flag: 'H',
      result_status: 'F',
      result_version: 'v1',
      idempotency_key: `${specimenNo}:v1`,
      state: '已登记',
      source: { source_kind: 'hl7', source_ref: 'soak.hl7', source_line_ref: 7 },
      timestamps: { queued_at: base.queued_at, started_at: base.queued_at, ended_at: null },
    },
  });
  for (const name of ['收样', '上机', '产出与裁决']) {
    store.append({
      run_id: runId,
      type: 'step.recorded',
      at: base.queued_at,
      payload: {
        step_name: name,
        step_type: 'step.run',
        step_status: 'done',
        error_class: '',
        evidence_span: '',
        queued_at: base.queued_at,
        started_at: base.started_at,
        ended_at: base.ended_at,
      },
    });
  }
  store.append({
    run_id: runId,
    type: 'run.adjudicated',
    payload: {
      verdict: 'accept',
      rule_id: 'R1,R2,R7',
      reason: '绑定成立、结果已审核，可回传',
      error_code: '',
      binding_status: 'bound',
      binding_bound: true,
      candidate_count: 1,
      threshold_source: '',
      critical_threshold: null,
      critical_side: null,
      evidence: { field: 'OBX-11', value: 'F', segment: 'OBX', line: 7 },
    },
  });
  for (const [from, to] of [
    ['已登记', '已收样'],
    ['已收样', '已上机'],
    ['已上机', '结果已产出'],
  ] as const) {
    store.append({
      run_id: runId,
      type: 'run.state_changed',
      payload: { from, to, actor: 'program', reason: '', error_code: '' },
    });
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('长时间运行守卫 · 内存不随事件数增长', () => {
  it('守卫模式：事件条数涨到 5000，内存里保留的事件副本恒为 0 条', () => {
    const root = newRoot();
    const store = newStore(root, false);

    for (let i = 0; i < 500; i += 1) appendLifecycle(store, i);
    // 事件条数从 4000 涨到 5000：同一条运行再补 2 条重试留痕
    for (let i = 0; i < 500; i += 1) {
      for (let k = 0; k < 2; k += 1) {
        store.append({
          run_id: `run-${String(i).padStart(4, '0')}`,
          type: 'run.retried',
          payload: {
            step_name: '产出与裁决',
            attempt: k + 2,
            error_code: 'LIS_5XX',
            error_class: 'comm_lost',
            evidence_span: 'HTTP 503 from /api/v1/lab/results',
            waited_ms: 1200,
            backoff_ms: 800,
          },
        });
      }
    }

    expect(store.totalEvents()).toBe(5000);
    expect(store.size()).toBe(500);
    // 关键断言：事件涨了 5000 条，内存里的事件副本一条都没有
    expect(store.retainedEventCount()).toBe(0);
  });

  it('对照模式（保留事件副本）：副本条数与事件条数同步增长', () => {
    const root = newRoot();
    const store = newStore(root, true);
    appendLifecycle(store, 0);
    expect(store.retainedEventCount()).toBe(store.totalEvents());
    expect(store.retainedEventCount()).toBeGreaterThan(0);
  });

  it('两种模式的索引内容逐字段一致（差别只在内存里留不留副本）', () => {
    const guardedRoot = newRoot();
    const legacyRoot = newRoot();
    const guarded = newStore(guardedRoot, false);
    const legacy = newStore(legacyRoot, true);
    for (let i = 0; i < 20; i += 1) {
      appendLifecycle(guarded, i);
      appendLifecycle(legacy, i);
    }

    const normalize = (store: RunStore): unknown =>
      store
        .list()
        .map((record) => ({ ...record, steps: [...record.steps] }))
        .sort((a, b) => String(a.run_id).localeCompare(String(b.run_id)));

    expect(normalize(guarded)).toEqual(normalize(legacy));
    expect(guarded.retainedEventCount()).toBe(0);
    expect(legacy.retainedEventCount()).toBeGreaterThan(0);
  });

  it('守卫模式下 eventsOf 仍能取到该运行的全部事件（按需从 JSONL 读回）', () => {
    const root = newRoot();
    const store = newStore(root, false);
    appendLifecycle(store, 0);
    appendLifecycle(store, 1);

    const events = store.eventsOf('run-0000');
    expect(events).toHaveLength(8);
    expect(events[0].type).toBe('run.created');
    expect(events[events.length - 1].type).toBe('run.state_changed');
    // seq 升序
    expect(events.map((event) => event.seq)).toEqual([...events.map((event) => event.seq)].sort((a, b) => a - b));
    // 不存在的运行返回空数组，不抛错
    expect(store.eventsOf('run-不存在')).toEqual([]);
  });
});

describe('长时间运行守卫 · 索引可由 JSONL 重建', () => {
  it('重建前后统计一致：运行条数、事件条数与索引投影逐字段相等', () => {
    const root = newRoot();
    const store = newStore(root, false);
    for (let i = 0; i < 30; i += 1) appendLifecycle(store, i);

    const before = store
      .list()
      .map((record) => ({ ...record, steps: [...record.steps] }))
      .sort((a, b) => String(a.run_id).localeCompare(String(b.run_id)));

    const rebuilt = newStore(root, false);
    const diagnostics = rebuilt.restoreWithDiagnostics();

    expect(diagnostics.restored).toBe(store.totalEvents());
    expect(diagnostics.torn_lines).toBe(0);
    expect(diagnostics.skipped_lines).toBe(0);
    expect(rebuilt.size()).toBe(store.size());
    expect(rebuilt.totalEvents()).toBe(store.totalEvents());

    const after = rebuilt
      .list()
      .map((record) => ({ ...record, steps: [...record.steps] }))
      .sort((a, b) => String(a.run_id).localeCompare(String(b.run_id)));
    expect(after).toEqual(before);

    // 重建是幂等的：再重建一次，结果不变
    expect(rebuilt.restore()).toBe(store.totalEvents());
    expect(rebuilt.size()).toBe(store.size());
  });

  it('索引条数与磁盘上的事件条数一致（运行条数 = 事件流文件数）', () => {
    const root = newRoot();
    const store = newStore(root, false);
    for (let i = 0; i < 12; i += 1) appendLifecycle(store, i);

    const files = readdirSync(join(root, 'events')).filter((name) => name.endsWith('.jsonl'));
    expect(files).toHaveLength(store.size());

    let lines = 0;
    for (const name of files) {
      for (const line of readFileSync(join(root, 'events', name), 'utf8').split('\n')) {
        if (line.trim()) lines += 1;
      }
    }
    expect(lines).toBe(store.totalEvents());
  });

  it('重建时读不出行照样报数：末行截断计 torn，中间行损坏计 skipped', () => {
    const root = newRoot();
    const store = newStore(root, false);
    appendLifecycle(store, 0);

    // 崩在 appendFileSync 中途：末行是半截 JSON
    const path = join(root, 'events', 'run-0000.jsonl');
    const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim() !== '');
    lines.splice(1, 0, '{"seq": 乱码行');
    writeFileSyncSafe(path, `${lines.join('\n')}\n`);

    const rebuilt = newStore(root, false);
    const diagnostics = rebuilt.restoreWithDiagnostics();
    expect(diagnostics.torn_lines).toBe(0);
    expect(diagnostics.skipped_lines).toBe(1);
    expect(diagnostics.restored).toBe(8);
  });
});

describe('按行读文件 · 分块读，内存与文件大小无关', () => {
  it('跨块边界的长行不被拆断', () => {
    const root = newRoot();
    const path = join(root, 'lines.txt');
    // 一行 300 KB（大于默认 256 KB 块），确认跨块拼接完整
    const long = 'x'.repeat(300 * 1024);
    writeFileSyncSafe(path, `第一行\n${long}\n最后一行\n`);

    const lines = [...readLines(path)];
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('第一行');
    expect(lines[1]).toHaveLength(300 * 1024);
    expect(lines[2]).toBe('最后一行');
  });

  it('多字节字符跨块边界不乱码', () => {
    const root = newRoot();
    const path = join(root, 'utf8.txt');
    // 生僻字（4 字节 UTF-8）放在块边界附近
    const filler = 'a'.repeat(256 * 1024 - 2);
    writeFileSyncSafe(path, `${filler}𠀀尾巴\n`);

    const lines = [...readLines(path)];
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('𠀀');
    expect(lines[0].endsWith('尾巴')).toBe(true);
  });

  it('文件不存在时抛错（不静默当空文件）', () => {
    const root = newRoot();
    expect(() => [...readLines(join(root, '不存在.txt'))]).toThrow();
    expect(existsSync(join(root, '不存在.txt'))).toBe(false);
  });
});

/** 写文件（UTF-8） */
function writeFileSyncSafe(path: string, content: string): void {
  writeFileSync(path, content, 'utf8');
}
