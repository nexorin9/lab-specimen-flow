import { describe, expect, it, afterEach } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RunStore } from '../../src/engine/store.ts';
import { continueRun, recover, resumePlan, writebackDone, WRITE_BACK_STEP } from '../../src/engine/recovery.ts';
import { pauseRun } from '../../src/engine/pause.ts';

const tempDirs: string[] = [];

function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lab-recovery-'));
  tempDirs.push(dir);
  return dir;
}

function newStore(rootDir: string): RunStore {
  let tick = 0;
  return new RunStore({
    rootDir,
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** 造一条已到「结果已产出」的运行 */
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
      result_value: '5.4',
      unit: 'mmol/L',
      ref_range: '3.9-6.1',
      abnormal_flag: 'H',
      result_status: 'F',
      result_version: 'v1',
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

/** 记一步（`done` / `running`） */
function seedStep(
  store: RunStore,
  runId: string,
  name: string,
  status: 'done' | 'running' | 'pending',
): void {
  store.append({
    run_id: runId,
    type: 'step.recorded',
    payload: {
      step_name: name,
      step_type: 'step.run',
      step_status: status,
      error_class: '',
      evidence_span: '',
      queued_at: '2026-12-09T09:02:00Z',
      started_at: '2026-12-09T09:03:00Z',
      ended_at: status === 'done' ? '2026-12-09T09:10:00Z' : '',
    },
  });
}

describe('崩溃恢复 · 从事件流重建索引', () => {
  it('重建后的索引与崩溃前逐字段一致', () => {
    const root = newRoot();
    const store = newStore(root);
    seedProducedRun(store, 'run-r1', 'LAB20261200101');
    seedStep(store, 'run-r1', '收样', 'done');
    seedStep(store, 'run-r1', '上机', 'done');
    seedStep(store, 'run-r1', '产出与裁决', 'done');

    const before = store.list().map((r) => ({ ...r, steps: [...r.steps] }));

    // 崩溃：换一个进程实例指向同一目录
    const rebuilt = newStore(root);
    const report = recover(rebuilt);

    expect(report.restored_events).toBe(store.totalEvents());
    expect(report.total_runs).toBe(1);
    expect(report.torn_lines).toBe(0);
    expect(report.skipped_lines).toBe(0);

    const after = rebuilt.list().map((r) => ({ ...r, steps: [...r.steps] }));
    expect(after).toEqual(before);
    expect(rebuilt.get('run-r1')?.state).toBe('结果已产出');
    expect(rebuilt.get('run-r1')?.completed_steps).toEqual(['收样', '上机', '产出与裁决']);
  });

  it('崩溃时写了一半的末行：跳过该行并计数，其余事件照常恢复', () => {
    const root = newRoot();
    const store = newStore(root);
    seedProducedRun(store, 'run-r2', 'LAB20261200102');
    seedStep(store, 'run-r2', '收样', 'done');

    // 模拟崩在 appendFileSync 中途：末行是半截 JSON
    appendFileSync(join(root, 'events', 'run-r2.jsonl'), '{"seq":99,"at":"2026-12-09T09:0', 'utf8');

    const rebuilt = newStore(root);
    const report = recover(rebuilt);

    expect(report.torn_lines).toBe(1);
    expect(report.skipped_lines).toBe(0);
    expect(report.restored_events).toBe(store.totalEvents());
    expect(rebuilt.get('run-r2')?.completed_steps).toEqual(['收样']);
    expect(report.warnings.join('')).toContain('写了一半');
  });

  it('中间行损坏：计入无法解析行数并报出，不静默吞掉', () => {
    const root = newRoot();
    const store = newStore(root);
    seedProducedRun(store, 'run-r3', 'LAB20261200103');
    seedStep(store, 'run-r3', '收样', 'done');

    const path = join(root, 'events', 'run-r3.jsonl');
    const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '');
    lines.splice(1, 0, '{"seq": 乱码行');
    appendFileSync(path, `${lines.join('\n')}\n`, 'utf8');

    const rebuilt = newStore(root);
    const report = recover(rebuilt);

    expect(report.torn_lines).toBe(0);
    expect(report.skipped_lines).toBe(1);
    expect(report.warnings.join('')).toContain('无法解析');
    // 其余事件照常恢复
    expect(rebuilt.get('run-r3')?.specimen_no).toBe('LAB20261200103');
  });
});

describe('崩溃恢复 · 从最后一个完成步骤续跑', () => {
  it('已完成的写回不重复调用：LIS 回执已在事件流里，续跑时写回调用次数不变', async () => {
    const root = newRoot();
    const store = newStore(root);
    seedProducedRun(store, 'run-r4', 'LAB20261200104');
    seedStep(store, 'run-r4', '收样', 'done');
    seedStep(store, 'run-r4', '上机', 'done');
    seedStep(store, 'run-r4', '产出与裁决', 'done');
    seedStep(store, 'run-r4', WRITE_BACK_STEP, 'running');

    // 崩前：写回已被 LIS 接受（回执已落盘），本地还没来得及标记该步骤完成
    store.append({
      run_id: 'run-r4',
      type: 'receipt.recorded',
      payload: {
        receipt_no: 'LIS-R-0001',
        idempotency_key: 'LAB20261200104:v1',
        at: '2026-12-09T09:20:00Z',
      },
    });

    let writebackCalls = 0;
    const handlers = {
      [WRITE_BACK_STEP]: () => {
        writebackCalls += 1;
        return { status: 'done' as const, receipt_no: 'LIS-R-0002' };
      },
    };

    // 崩溃 → 重启 → 恢复
    const rebuilt = newStore(root);
    const report = recover(rebuilt);

    expect(report.total_runs).toBe(1);
    expect(report.resumable).toHaveLength(1);
    expect(report.resumable[0].writeback_done).toBe(true);
    expect(report.writeback_skipped).toBe(1);
    expect(report.warnings.join('')).toContain('LIS-R-0001');

    const result = await continueRun(rebuilt, rebuilt.get('run-r4')!, handlers);

    // 写回调用次数不变：崩前 1 次（LIS 已收下），续跑 0 次
    expect(writebackCalls).toBe(0);
    expect(result.writeback_called).toBe(false);
    expect(result.executed).not.toContain(WRITE_BACK_STEP);
    expect(result.skipped).toContain(WRITE_BACK_STEP);
  });

  it('未完成的步骤会被续跑，已完成的步骤跳过', async () => {
    const root = newRoot();
    const store = newStore(root);
    seedProducedRun(store, 'run-r5', 'LAB20261200105');
    seedStep(store, 'run-r5', '收样', 'done');
    seedStep(store, 'run-r5', '上机', 'done');
    seedStep(store, 'run-r5', '产出与裁决', 'running');

    const rebuilt = newStore(root);
    const report = recover(rebuilt);

    expect(report.resumable[0].completed_steps).toEqual(['收样', '上机']);
    expect(report.resumable[0].pending_steps).toEqual(['产出与裁决']);
    expect(report.resumable[0].resume_from).toBe('产出与裁决');

    let adjudicateCalls = 0;
    const result = await continueRun(rebuilt, rebuilt.get('run-r5')!, {
      产出与裁决: () => {
        adjudicateCalls += 1;
        return { status: 'done' as const };
      },
    });

    expect(adjudicateCalls).toBe(1);
    expect(result.executed).toEqual(['产出与裁决']);
    expect(result.skipped).toEqual(['收样', '上机']);
    expect(rebuilt.get('run-r5')?.completed_steps).toEqual(['收样', '上机', '产出与裁决']);
  });

  it('写回步骤未完成时：续跑会发一次，并落回执号', async () => {
    const root = newRoot();
    const store = newStore(root);
    seedProducedRun(store, 'run-r6', 'LAB20261200106');
    seedStep(store, 'run-r6', '收样', 'done');
    seedStep(store, 'run-r6', WRITE_BACK_STEP, 'running');

    const rebuilt = newStore(root);
    recover(rebuilt);

    let writebackCalls = 0;
    const result = await continueRun(rebuilt, rebuilt.get('run-r6')!, {
      [WRITE_BACK_STEP]: () => {
        writebackCalls += 1;
        return { status: 'done' as const, receipt_no: 'LIS-R-0003' };
      },
    });

    expect(writebackCalls).toBe(1);
    expect(result.writeback_called).toBe(true);
    expect(rebuilt.get('run-r6')?.receipt?.receipt_no).toBe('LIS-R-0003');
    expect(writebackDone(rebuilt.get('run-r6')!)).toBe(true);
  });

  it('上层没给处理器的步骤不猜、不代填：直接跳过', async () => {
    const root = newRoot();
    const store = newStore(root);
    seedProducedRun(store, 'run-r7', 'LAB20261200107');
    seedStep(store, 'run-r7', '收样', 'done');
    seedStep(store, 'run-r7', '上机', 'running');

    const rebuilt = newStore(root);
    recover(rebuilt);

    const result = await continueRun(rebuilt, rebuilt.get('run-r7')!, {});
    expect(result.executed).toEqual([]);
    expect(result.skipped).toContain('上机');
  });
});

describe('崩溃恢复 · 挂起中的运行不自动推进', () => {
  it('挂起中的运行单列一桶，不进可续跑名单，等签字段不执行，出站计数为 0', async () => {
    const root = newRoot();
    const store = newStore(root);
    seedProducedRun(store, 'run-r8', 'LAB20261200108');
    pauseRun(store, 'run-r8', {
      wait_key: 'LAB20261200108:v1',
      threshold_source: '院内危急值清单 v2026.03 第 12 行：血钾 > 6.5 mmol/L',
      deadline_at: '2026-12-09T10:00:00Z',
    });

    let criticalCalls = 0;
    const handlers = {
      危急值通知: () => {
        criticalCalls += 1;
        return { status: 'done' as const };
      },
    };

    // 崩溃 → 重启 → 恢复
    const rebuilt = newStore(root);
    const report = recover(rebuilt);

    expect(report.resumable).toHaveLength(0);
    expect(report.awaiting_signoff).toHaveLength(1);
    expect(report.awaiting_signoff[0].run_id).toBe('run-r8');
    expect(report.awaiting_signoff[0].awaiting_signoff).toBe(true);
    expect(report.awaiting_signoff[0].pause_status).toBe('waiting');
    expect(rebuilt.get('run-r8')?.state).toBe('危急值待确认');

    // 续跑不碰等签字段：不绕过人工确认
    const result = await continueRun(rebuilt, rebuilt.get('run-r8')!, handlers);
    expect(criticalCalls).toBe(0);
    expect(result.deferred).toEqual(['危急值通知']);
    expect(result.executed).toEqual([]);
    expect(rebuilt.get('run-r8')?.state).toBe('危急值待确认');
  });

  it('已归档的运行不再续跑', () => {
    const root = newRoot();
    const store = newStore(root);
    seedProducedRun(store, 'run-r9', 'LAB20261200109');
    store.append({
      run_id: 'run-r9',
      type: 'run.archived',
      payload: { final_state: '已归档', duration_ms: 600000, retries_total: '0', receipt_no: '' },
    });

    const rebuilt = newStore(root);
    const report = recover(rebuilt);

    expect(report.finished).toHaveLength(1);
    expect(report.resumable).toHaveLength(0);
    expect(report.awaiting_signoff).toHaveLength(0);
  });
});

describe('崩溃恢复 · 续跑计划', () => {
  it('续跑计划给出已完成 / 待跑 / 续跑起点', () => {
    const root = newRoot();
    const store = newStore(root);
    seedProducedRun(store, 'run-r10', 'LAB20261200110');
    seedStep(store, 'run-r10', '收样', 'done');
    seedStep(store, 'run-r10', '上机', 'done');
    seedStep(store, 'run-r10', WRITE_BACK_STEP, 'running');

    const plan = resumePlan(store.get('run-r10')!);
    expect(plan.completed_steps).toEqual(['收样', '上机']);
    expect(plan.pending_steps).toEqual([WRITE_BACK_STEP]);
    expect(plan.resume_from).toBe(WRITE_BACK_STEP);
    expect(plan.writeback_done).toBe(false);
  });
});
