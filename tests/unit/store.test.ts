import { describe, expect, it, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RunStore, type RunRepository } from '../../src/engine/store.ts';
import { assertNoPatientIdentifiers, PrivacyViolationError } from '../../src/core/allowlist.ts';
import { idempotencyKey, resultVersion, runId } from '../../src/core/ids.ts';

const tempDirs: string[] = [];

function newStore(): RunStore {
  const dir = mkdtempSync(join(tmpdir(), 'lab-store-'));
  tempDirs.push(dir);
  // 固定时钟：产物可复现，便于逐字段比对
  let tick = 0;
  return new RunStore({
    rootDir: dir,
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

function appendRunEvents(store: RunStore, runIdValue: string, specimenNo: string): void {
  store.append({
    run_id: runIdValue,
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

  for (const [name, status] of [
    ['收样', 'done'],
    ['上机', 'done'],
    ['产出与裁决', 'done'],
  ] as const) {
    store.append({
      run_id: runIdValue,
      type: 'step.recorded',
      payload: {
        step_name: name,
        step_type: 'step.run',
        step_status: status,
        error_class: '',
        evidence_span: '',
        queued_at: '2026-12-09T08:55:00Z',
        started_at: '2026-12-09T09:02:00Z',
        ended_at: '2026-12-09T09:41:00Z',
      },
    });
  }

  for (const next of ['已收样', '已上机', '结果已产出'] as const) {
    store.append({
      run_id: runIdValue,
      type: 'run.state_changed',
      payload: { from: '已登记', to: next, actor: 'program' },
    });
  }

  store.append({
    run_id: runIdValue,
    type: 'run.retried',
    payload: {
      step_name: '产出与裁决',
      attempt: 1,
      error_code: 'LIS_5XX',
      error_class: 'comm_lost',
      evidence_span: 'HTTP 503 from /api/v1/lab/results',
      waited_ms: 1200,
      backoff_ms: 800,
    },
  });

  store.append({
    run_id: runIdValue,
    type: 'receipt.recorded',
    payload: {
      receipt_no: `RCPT-${specimenNo}`,
      idempotency_key: `${specimenNo}:v1`,
      at: '2026-12-09T09:45:00Z',
    },
  });

  store.append({
    run_id: runIdValue,
    type: 'run.archived',
    payload: { final_state: '已归档', duration_ms: 3000000, retries_total: 1, receipt_no: `RCPT-${specimenNo}` },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('事件流仓储 · 追加 1000 条事件', () => {
  it('索引条数与事件条数一致：100 条运行 × 10 条事件 = 1000', () => {
    const store = newStore();
    for (let i = 0; i < 100; i += 1) {
      appendRunEvents(store, `run-${String(i).padStart(4, '0')}`, `LAB2026120${String(i).padStart(4, '0')}`);
    }

    expect(store.size()).toBe(100);
    expect(store.totalEvents()).toBe(1000);

    const record = store.get('run-0000');
    expect(record).toBeDefined();
    expect(record?.event_count).toBe(10);
    expect(record?.steps).toHaveLength(3);
    expect(record?.steps.map((s) => s.name)).toEqual(['收样', '上机', '产出与裁决']);
    expect(record?.steps[0].timestamps.queued_at).toBe('2026-12-09T08:55:00Z');
    expect(record?.attempts).toBe(1);
    expect(record?.state).toBe('已归档');
    expect(record?.archived).toBe(true);
    expect(record?.duration_ms).toBe(3000000);
    expect(record?.receipt?.receipt_no).toBe('RCPT-LAB20261200000');
    expect(record?.last_error?.error_class).toBe('comm_lost');
    expect(record?.source.source_kind).toBe('hl7');
    expect(record?.source.source_line_ref).toBe(7);
  });

  it('事件流文件按运行分文件追加，行数与事件数一致', () => {
    const store = newStore();
    appendRunEvents(store, 'run-0001', 'LAB20261200001');

    const files = readdirSync(store.eventsDir).filter((name) => name.endsWith('.jsonl'));
    expect(files).toEqual(['run-0001.jsonl']);

    const lines = readFileSync(store.eventFile('run-0001'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(10);
    for (const line of lines) {
      const event = JSON.parse(line);
      expect(event.run_id).toBe('run-0001');
      expect(typeof event.seq).toBe('number');
      expect(typeof event.at).toBe('string');
    }
  });

  it('全局序号单调递增，重建索引后按 seq 还原先后顺序', () => {
    const store = newStore();
    appendRunEvents(store, 'run-a', 'LABAAAA000001');
    appendRunEvents(store, 'run-b', 'LABBBBB000002');

    const eventsA = store.eventsOf('run-a');
    const eventsB = store.eventsOf('run-b');
    expect(eventsA[0].seq).toBeLessThan(eventsA[eventsA.length - 1].seq);
    expect(eventsA[eventsA.length - 1].seq).toBeLessThan(eventsB[0].seq);

    const restored = newStore();
    // 用同一个目录重建
    const rebuilt = new RunStore({ rootDir: store.eventsDir.replace(/events$/, '') });
    expect(rebuilt.restore()).toBe(20);
    expect(rebuilt.size()).toBe(2);
    expect(rebuilt.eventsOf('run-a')[0].seq).toBe(1);
    expect(rebuilt.eventsOf('run-b')[0].seq).toBe(11);
  });
});

describe('事件流仓储 · 崩溃恢复重建索引', () => {
  it('从 JSONL 重建的索引与崩溃前一致，且重建幂等', () => {
    const store = newStore();
    appendRunEvents(store, 'run-0000', 'LAB20261200000');
    appendRunEvents(store, 'run-0001', 'LAB20261200001');

    const before = store.list().map((r) => ({ ...r, steps: [...r.steps] }));

    const rebuilt = new RunStore({ rootDir: store.eventsDir.replace(/events$/, '') });
    expect(rebuilt.restore()).toBe(20);
    expect(rebuilt.size()).toBe(2);
    expect(rebuilt.totalEvents()).toBe(20);

    const after = rebuilt.list().map((r) => ({ ...r, steps: [...r.steps] }));
    expect(after).toEqual(before);

    // 幂等：再重建一次，结果一致
    expect(rebuilt.restore()).toBe(20);
    expect(rebuilt.size()).toBe(2);
    expect(rebuilt.get('run-0000')?.state).toBe('已归档');
    expect(rebuilt.get('run-0000')?.receipt?.receipt_no).toBe('RCPT-LAB20261200000');
  });
});

describe('事件流仓储 · 原子快照', () => {
  it('快照落盘为完整 JSON，且不留临时文件', () => {
    const store = newStore();
    appendRunEvents(store, 'run-0000', 'LAB20261200000');

    const path = store.snapshot();
    expect(existsSync(path)).toBe(true);
    expect(path.endsWith('snapshot.json')).toBe(true);

    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as { version: number; runs: unknown[] };
    expect(parsed.version).toBe(1);
    expect(parsed.runs).toHaveLength(1);

    // 临时文件已被 rename 掉，不该残留
    expect(existsSync(`${path}.tmp`)).toBe(false);
    expect(readdirSync(store.eventsDir).filter((n) => n.endsWith('.tmp'))).toHaveLength(0);
  });

  it('快照内容与内存索引一致，可读回', () => {
    const store = newStore();
    appendRunEvents(store, 'run-0000', 'LAB20261200000');
    store.snapshot();

    const snapshot = store.loadSnapshot();
    expect(snapshot).not.toBeNull();
    expect(snapshot?.runs).toHaveLength(store.size());
    expect(snapshot?.runs[0].state).toBe('已归档');
    expect(snapshot?.runs[0].steps).toHaveLength(3);
  });
});

describe('事件流仓储 · 落盘不含患者可识别明细', () => {
  it('患者标识字段即使被传进来也不落盘', () => {
    const store = newStore();
    store.append({
      run_id: 'run-0000',
      type: 'run.created',
      payload: {
        specimen_no: 'LAB20261200000',
        order_no: 'ORD20261200001',
        analyzer_id: 'BC-6800',
        test_code: 'K',
        result_version: 'v1',
        state: '已登记',
        // 以下四项**都不该**落盘
        patient_ref: 'TESTP0001',
        patient_name: '张某某',
        住院号: 'ZY20261209001',
        身份证: '310101199001011234',
      },
    });

    const raw = readFileSync(store.eventFile('run-0000'), 'utf8');
    expect(raw).not.toContain('patient_ref');
    expect(raw).not.toContain('TESTP0001');
    expect(raw).not.toContain('patient_name');
    expect(raw).not.toContain('张某某');
    expect(raw).not.toContain('住院号');
    expect(raw).not.toContain('ZY20261209001');
    expect(raw).not.toContain('身份证');
    expect(raw).not.toContain('310101199001011234');

    // 白名单内的字段照常落盘
    expect(raw).toContain('LAB20261200000');
    expect(raw).toContain('BC-6800');
  });

  it('全量事件文件都 grep 不到姓名与住院号字段', () => {
    const store = newStore();
    for (let i = 0; i < 20; i += 1) {
      appendRunEvents(store, `run-${String(i).padStart(4, '0')}`, `LAB2026120${String(i).padStart(4, '0')}`);
    }

    for (const file of readdirSync(store.eventsDir).filter((n) => n.endsWith('.jsonl'))) {
      const raw = readFileSync(join(store.eventsDir, file), 'utf8');
      expect(raw).not.toContain('patient_ref');
      expect(raw).not.toContain('姓名');
      expect(raw).not.toContain('住院号');
      expect(raw).not.toContain('身份证');
    }
  });

  it('快照里同样不含患者标识', () => {
    const store = newStore();
    appendRunEvents(store, 'run-0000', 'LAB20261200000');
    store.snapshot();
    const raw = readFileSync(join(store.eventsDir, 'snapshot.json'), 'utf8');
    expect(raw).not.toContain('patient_ref');
    expect(raw).not.toContain('住院号');
    expect(raw).not.toContain('身份证');
  });

  it('患者标识断言在实现层拦得住（第二道闸）', () => {
    expect(() => assertNoPatientIdentifiers({ specimen_no: 'LAB1', patient_ref: 'TESTP0001' })).toThrow(
      PrivacyViolationError,
    );
    expect(() => assertNoPatientIdentifiers({ specimen_no: 'LAB1', 住院号: 'ZY001' })).toThrow(
      PrivacyViolationError,
    );
    // 嵌套里藏着中文列名同样拦得住（递归检查嵌套对象）
    expect(() =>
      assertNoPatientIdentifiers({ specimen_no: 'LAB1', evidence_span: { field: 'PID-3', 住院号: 'ZY001' } }),
    ).toThrow(PrivacyViolationError);
    // 嵌套里值里带中文列名也拦得住
    expect(() =>
      assertNoPatientIdentifiers({ specimen_no: 'LAB1', evidence_span: { field: 'PID-3', value: '姓名:张某某' } }),
    ).toThrow(PrivacyViolationError);
    // 合法字段不误伤
    expect(() => assertNoPatientIdentifiers({ specimen_no: 'LAB1', test_name: '血钾' })).not.toThrow();
  });
});

describe('幂等键与运行 ID', () => {
  it('幂等键 = specimen_no + result_version，重放不变', () => {
    const version = resultVersion({
      specimen_no: 'LAB20261200000',
      test_code: 'K',
      result_value: '5.4',
      observed_at: '2026-12-09T09:41:00Z',
    });
    const key = idempotencyKey('LAB20261200000', version);
    expect(key).toBe(`LAB20261200000:${version}`);
    expect(
      resultVersion({
        specimen_no: 'LAB20261200000',
        test_code: 'K',
        result_value: '5.4',
        observed_at: '2026-12-09T09:41:00Z',
      }),
    ).toBe(version);
  });

  it('结果值变了 → 版本号与幂等键都变（视为新一版结果）', () => {
    const base = {
      specimen_no: 'LAB20261200000',
      test_code: 'K',
      observed_at: '2026-12-09T09:41:00Z',
    };
    const v1 = resultVersion({ ...base, result_value: '5.4' });
    const v2 = resultVersion({ ...base, result_value: '6.1' });
    expect(v1).not.toBe(v2);
    expect(idempotencyKey('LAB20261200000', v1)).not.toBe(idempotencyKey('LAB20261200000', v2));
  });

  it('运行 ID 稳定可重放：同样入参推出同样 run_id', () => {
    const a = runId('LAB20261200000', 'K', 'v1');
    const b = runId('LAB20261200000', 'K', 'v1');
    expect(a).toBe(b);
    expect(a).not.toBe(runId('LAB20261200000', 'K', 'v2'));
  });
});

describe('仓储接口隔离', () => {
  it('RunStore 实现 RunRepository，可替换后端', () => {
    const store = newStore();
    const repo: RunRepository = store;
    appendRunEvents(store, 'run-0000', 'LAB20261200000');
    expect(repo.size()).toBe(1);
    expect(repo.list()).toHaveLength(1);
    expect(repo.eventsOf('run-0000')).toHaveLength(10);
    expect(repo.get('run-0000')?.specimen_no).toBe('LAB20261200000');
  });
});
