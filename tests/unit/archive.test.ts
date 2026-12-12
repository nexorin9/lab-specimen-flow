import { describe, expect, it, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ARCHIVE_ERROR_CODES,
  ArchiveError,
  archiveCursorOf,
  archiveRun,
  buildArchiveRecord,
  decodeArchiveCursor,
  paginateArchives,
  readArchiveFile,
  rebuildArchives,
  type ArchiveRecord,
} from '../../src/engine/archive.ts';
import { replayStateSequence } from '../../src/engine/audit.ts';
import { RunStore, type RunRecord } from '../../src/engine/store.ts';

const tempDirs: string[] = [];

function newStore(): RunStore {
  const dir = mkdtempSync(join(tmpdir(), 'lab-archive-'));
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

/** 造一条运行并推到指定状态 */
function seedRun(store: RunStore, runId: string, specimenNo: string, path: readonly string[]): RunRecord {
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
      timestamps: { queued_at: '2026-12-09T08:55:00.000Z', started_at: null, ended_at: null },
    },
  });
  let from = '已登记';
  for (const to of path) {
    store.append({
      run_id: runId,
      type: 'run.state_changed',
      payload: { from, to, actor: 'program', reason: '', error_code: '' },
    });
    from = to;
  }
  const record = store.get(runId);
  if (!record) throw new Error('运行未建立');
  return record;
}

/** 造一条已写回并拿到回执的运行 */
function seedWrittenBackRun(store: RunStore, runId: string, specimenNo: string): RunRecord {
  const record = seedRun(store, runId, specimenNo, [
    '已收样',
    '已上机',
    '结果已产出',
    '回传中',
    '已回传',
  ]);
  store.append({
    run_id: runId,
    type: 'receipt.recorded',
    payload: {
      receipt_no: `LIS-R-${runId.slice(-4)}`,
      idempotency_key: `${specimenNo}:v1`,
      at: '2026-12-09T09:00:30.000Z',
    },
  });
  return store.get(runId) as RunRecord;
}

describe('运行归档', () => {
  it('归档事件带终态、耗时、重试总次数与回执号', () => {
    const store = newStore();
    const record = seedWrittenBackRun(store, 'RUN-0001', 'SP-20261209-0007');

    const archive = archiveRun(store, record);
    expect(archive.final_state).toBe('已归档');
    expect(archive.receipt_no).toBe('LIS-R-0001');
    expect(archive.retries_total).toBe(0);
    expect(typeof archive.duration_ms).toBe('number');
    expect(archive.duration_ms as number).toBeGreaterThan(0);
    expect(archive.run_id).toBe('RUN-0001');
    expect(archive.specimen_no).toBe('SP-20261209-0007');
    expect(archive.source_kind).toBe('hl7');
    expect(archive.source_line_ref).toBe(7);

    const archived = store.eventsOf('RUN-0001').find((e) => e.type === 'run.archived');
    expect(archived).toBeDefined();
    expect(archived?.payload.final_state).toBe('已归档');
    expect(archived?.payload.receipt_no).toBe('LIS-R-0001');
    expect(archived?.payload.retries_total).toBe(0);
  });

  it('重试次数按 run.retried 事件累计到归档记录', () => {
    const store = newStore();
    const record = seedWrittenBackRun(store, 'RUN-0002', 'SP-20261209-0008');
    store.append({
      run_id: 'RUN-0002',
      type: 'run.retried',
      payload: {
        step_name: '回传',
        attempt: 2,
        error_code: 'OUTBOUND_SERVER_ERROR',
        error_class: 'server',
        evidence_span: 'HTTP 503',
        waited_ms: 500,
        backoff_ms: 500,
      },
    });
    store.append({
      run_id: 'RUN-0002',
      type: 'run.retried',
      payload: {
        step_name: '回传',
        attempt: 3,
        error_code: 'OUTBOUND_SERVER_ERROR',
        error_class: 'server',
        evidence_span: 'HTTP 503',
        waited_ms: 1000,
        backoff_ms: 1000,
      },
    });

    const archive = archiveRun(store, store.get('RUN-0002') as RunRecord);
    expect(archive.retries_total).toBe(2);
  });

  it('归档后可回放出完整状态序列，且归档文件写下来了', () => {
    const store = newStore();
    const record = seedWrittenBackRun(store, 'RUN-0003', 'SP-20261209-0009');
    const archive = archiveRun(store, record);

    const sequence = replayStateSequence(store.eventsOf('RUN-0003'));
    expect(sequence.map((s) => s.to)).toEqual([
      '已收样',
      '已上机',
      '结果已产出',
      '回传中',
      '已回传',
      '已归档',
    ]);

    const file = readArchiveFile(store.rootDir, 'RUN-0003');
    expect(file).not.toBeNull();
    expect(file?.archive.run_id).toBe('RUN-0003');
    expect(file?.archive.final_state).toBe('已归档');
    expect(file?.state_sequence).toHaveLength(6);
    expect(file?.state_sequence.map((s) => s.to)).toEqual(sequence.map((s) => s.to));
    expect(existsSync(join(store.rootDir, 'archive', 'RUN-0003.json'))).toBe(true);
    expect(archive.cursor).not.toBe('');
  });

  it('归档是幂等的：重复归档不产生第二条归档事件', () => {
    const store = newStore();
    const record = seedWrittenBackRun(store, 'RUN-0004', 'SP-20261209-0010');
    archiveRun(store, record);
    const first = store.eventsOf('RUN-0004').filter((e) => e.type === 'run.archived');
    expect(first).toHaveLength(1);

    const again = archiveRun(store, store.get('RUN-0004') as RunRecord);
    const second = store.eventsOf('RUN-0004').filter((e) => e.type === 'run.archived');
    expect(second).toHaveLength(1);
    expect(again.final_state).toBe('已归档');
    expect(again.receipt_no).toBe('LIS-R-0004');
  });

  it('没写回的标本不许归档：报错、状态不变、事件不写', () => {
    const store = newStore();
    const record = seedRun(store, 'RUN-0005', 'SP-20261209-0011', ['已收样', '已上机', '结果已产出']);

    expect(() => archiveRun(store, record)).toThrow(ArchiveError);
    try {
      archiveRun(store, record);
    } catch (error) {
      expect((error as ArchiveError).error_code).toBe(ARCHIVE_ERROR_CODES.NOT_ARCHIVABLE);
    }
    expect((store.get('RUN-0005') as RunRecord).state).toBe('结果已产出');
    expect(store.eventsOf('RUN-0005').filter((e) => e.type === 'run.archived')).toHaveLength(0);
  });

  it('判定作废的标本须由人工归档：程序推进被拒，人工放行', () => {
    const store = newStore();
    const record = seedRun(store, 'RUN-0006', 'SP-20261209-0012', [
      '已收样',
      '已上机',
      '结果已产出',
      '待人工处理',
    ]);

    try {
      archiveRun(store, record);
      throw new Error('程序推进本应被拒');
    } catch (error) {
      expect((error as ArchiveError).error_code).toBe(ARCHIVE_ERROR_CODES.ACTOR_NOT_ALLOWED);
    }
    expect((store.get('RUN-0006') as RunRecord).state).toBe('待人工处理');

    const archive = archiveRun(store, store.get('RUN-0006') as RunRecord, {
      actor: 'human',
      reason: '组长判定该标本作废，不再回传',
    });
    expect(archive.final_state).toBe('已归档');
    expect((store.get('RUN-0006') as RunRecord).state).toBe('已归档');
  });

  it('归档产物里没有患者标识', () => {
    const store = newStore();
    const record = seedWrittenBackRun(store, 'RUN-0007', 'SP-20261209-0013');
    archiveRun(store, record);

    const raw = readFileSync(join(store.rootDir, 'archive', 'RUN-0007.json'), 'utf8');
    expect(raw).not.toContain('patient_ref');
    expect(raw).not.toContain('住院号');
    expect(raw).not.toContain('身份证');
    expect(raw).not.toContain('姓名');
  });

  it('归档文件是投影：删掉后能从事件流重建', () => {
    const store = newStore();
    const record = seedWrittenBackRun(store, 'RUN-0008', 'SP-20261209-0014');
    const archive = archiveRun(store, record);
    rmSync(join(store.rootDir, 'archive', 'RUN-0008.json'));
    expect(existsSync(join(store.rootDir, 'archive', 'RUN-0008.json'))).toBe(false);

    const result = rebuildArchives(store);
    expect(result.rebuilt).toBe(1);
    expect(result.skipped).toBe(0);
    const rebuilt = readArchiveFile(store.rootDir, 'RUN-0008');
    expect(rebuilt?.archive.final_state).toBe(archive.final_state);
    expect(rebuilt?.archive.receipt_no).toBe(archive.receipt_no);
    expect(rebuilt?.state_sequence).toHaveLength(6);
  });

  it('没归档过的运行重建时跳过', () => {
    const store = newStore();
    seedRun(store, 'RUN-0009', 'SP-20261209-0015', ['已收样']);
    const result = rebuildArchives(store);
    expect(result.rebuilt).toBe(0);
    expect(result.skipped).toBe(1);
    expect(buildArchiveRecord(store.get('RUN-0009') as RunRecord, store.eventsOf('RUN-0009'), '2026-12-09T09:00:00.000Z')).toBeNull();
  });
});

describe('归档翻页游标', () => {
  function makeArchive(runId: string, archivedAt: string): ArchiveRecord {
    return {
      run_id: runId,
      specimen_no: `SP-${runId}`,
      order_no: 'ORD-1',
      analyzer_id: 'BC-6800',
      test_code: 'K',
      final_state: '已归档',
      duration_ms: 100,
      retries_total: 0,
      receipt_no: 'LIS-R-1',
      archived_at: archivedAt,
      recorded_at: archivedAt,
      source_kind: 'hl7',
      source_ref: 'oru-sample.hl7',
      source_line_ref: 7,
      cursor: '',
    };
  }

  it('游标可编解码，解不开返回 null（不静默当成第一页）', () => {
    const record = makeArchive('RUN-1', '2026-12-09T09:00:00.000Z');
    const cursor = archiveCursorOf(record);
    expect(cursor.id).toBe('RUN-1');
    expect(cursor.cursors.archived_at).toBe(Date.parse('2026-12-09T09:00:00.000Z'));

    const encoded = Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64');
    expect(decodeArchiveCursor(encoded)).toEqual(cursor);
    expect(decodeArchiveCursor('这不是游标')).toBeNull();
  });

  it('按游标翻页不重不漏', () => {
    const records = [
      makeArchive('RUN-1', '2026-12-09T09:00:00.000Z'),
      makeArchive('RUN-2', '2026-12-09T09:00:01.000Z'),
      makeArchive('RUN-3', '2026-12-09T09:00:02.000Z'),
    ];

    const first = paginateArchives(records, { limit: 2 });
    expect(first.items.map((r) => r.run_id)).toEqual(['RUN-1', 'RUN-2']);
    expect(first.total).toBe(3);
    expect(first.has_more).toBe(true);
    expect(first.next_cursor).not.toBeNull();

    const second = paginateArchives(records, { limit: 2, cursor: first.next_cursor });
    expect(second.items.map((r) => r.run_id)).toEqual(['RUN-3']);
    expect(second.has_more).toBe(false);
    expect(second.next_cursor).toBeNull();

    // 两页合起来正好覆盖全部，不重不漏
    const all = [...first.items, ...second.items].map((r) => r.run_id);
    expect(new Set(all).size).toBe(records.length);
  });

  it('同一毫秒归档的两条标本也不会被漏掉（两段排序键）', () => {
    const records = [
      makeArchive('RUN-A', '2026-12-09T09:00:00.000Z'),
      makeArchive('RUN-B', '2026-12-09T09:00:00.000Z'),
    ];
    const first = paginateArchives(records, { limit: 1 });
    expect(first.items.map((r) => r.run_id)).toEqual(['RUN-A']);
    const second = paginateArchives(records, { limit: 1, cursor: first.next_cursor });
    expect(second.items.map((r) => r.run_id)).toEqual(['RUN-B']);
  });
});
