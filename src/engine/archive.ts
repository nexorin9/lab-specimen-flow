import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { assertNoPatientIdentifiers, stripToAllowlist } from '../core/allowlist.ts';
import { ARCHIVE_DIR } from '../core/paths.ts';
import type { RunState } from '../core/types.ts';
import { replayStateSequence, type StateChange } from './audit.ts';
import {
  checkTransition,
  stateChangePayload,
  type StateActor,
} from './state-machine.ts';
import { durationMs } from './trace-runtime.ts';
import type { RunEvent, RunRecord, RunRepository } from './store.ts';

/**
 * 运行归档。
 *
 * 归档不是「把标本从清单里删掉」，而是给这条标本的整段轨迹**盖一个章**：
 * 终态、总耗时、重试总次数、回执号，外加**完整状态序列**。
 *
 * 三条纪律：
 *
 * 1. **没写回的不许归档** —— 当前状态不在「已回传 / 待人工处理」时直接报错，
 *    状态不变、事件不写。否则一份没进 LIS 的结果会被悄悄归档掉，
 *    清单上看着「都处理完了」，临床那边却什么都没收到。
 * 2. **归档是幂等的** —— 重复归档不产生第二条归档事件，只重建归档记录。
 * 3. **归档记录是投影，不是事实来源** —— 事实来源永远是事件流；
 *    归档文件丢了可以从事件流重建（`rebuildArchives`）。
 *
 * 源产品侧的对应能力（见 `spec.md` → `## 开源对照`）：
 * 源把「一段历史」写成**带状态与三态时刻的历史记录**
 * （`pkg/cqrs/connect_history.go` 的 `WorkerConnection`：
 * `Status` + `ConnectedAt` / `LastHeartbeatAt` / `DisconnectedAt` +
 * `RecordedAt` / `InsertedAt` + `Cursor` 复合游标），
 * 并支持**按游标翻页**取历史（`WorkerConnectionPageCursor`）。
 * 医院侧的落法：一条标本的运行本身就是一段历史，归档记录是它的终局快照，
 * 复合游标用来给《标本流转异常清单》翻页。
 */

/**
 * 归档层错误码。
 *
 * 与审计层、状态层、步骤层都分开：归档失败意味着「这条标本的轨迹盖不了章」，
 * 处置人是要把这条标本接着跑下去的技术组长，不是查记录的信息科。
 */
export const ARCHIVE_ERROR_CODES = {
  /** 当前状态不允许归档（还没写回 / 还没终结） */
  NOT_ARCHIVABLE: 'ARCHIVE_NOT_ARCHIVABLE',
  /** 推进者不符：判定作废的标本须由人工归档 */
  ACTOR_NOT_ALLOWED: 'ARCHIVE_ACTOR_NOT_ALLOWED',
} as const;

export type ArchiveErrorCode = (typeof ARCHIVE_ERROR_CODES)[keyof typeof ARCHIVE_ERROR_CODES];

/** 归档错误码元信息：中文说明 + 归类 */
export const ARCHIVE_ERROR_CODE_META: Record<ArchiveErrorCode, { label: string; category: string }> = {
  [ARCHIVE_ERROR_CODES.NOT_ARCHIVABLE]: { label: '当前状态不可归档', category: '归档' },
  [ARCHIVE_ERROR_CODES.ACTOR_NOT_ALLOWED]: { label: '推进者不符', category: '归档' },
};

/** 归档被拒时抛出的异常：带错误码，调用方据此提示人 */
export class ArchiveError extends Error {
  readonly error_code: ArchiveErrorCode;

  constructor(params: { error_code: ArchiveErrorCode; message: string }) {
    super(params.message);
    this.name = 'ArchiveError';
    this.error_code = params.error_code;
  }
}

/** 归档记录：一条运行的终局快照 */
export interface ArchiveRecord {
  run_id: string;
  specimen_no: string;
  order_no: string;
  analyzer_id: string;
  test_code: string;
  /** 终态（归档时为「已归档」） */
  final_state: RunState;
  /**
   * 总耗时（毫秒）：从本机建运行到归档的**处理时长**（不含采样到收样的院内外时间）。
   * 缺失为 null，**不按 0 计**。
   */
  duration_ms: number | null;
  /** 重试总次数 */
  retries_total: number;
  /** LIS 回执号；没有回执号为空串 */
  receipt_no: string;
  /** 归档事件发生的时刻 */
  archived_at: string;
  /** 归档记录写入落盘的时刻（与归档时刻可能相差几毫秒） */
  recorded_at: string;
  source_kind: string;
  source_ref: string;
  source_line_ref: number;
  /** 复合游标（base64），清单按它翻页 */
  cursor: string;
}

/** 归档文件内容：归档记录 + 完整状态序列 */
export interface ArchiveFile {
  version: number;
  archive: ArchiveRecord;
  state_sequence: StateChange[];
}

/** 复合游标：id + 字段值表（与源侧的 `WorkerConnectionPageCursor` 同构） */
export interface ArchiveCursor {
  /** 记录标识（运行 ID） */
  id: string;
  /** 字段 → 值 */
  cursors: Record<string, number>;
}

function toBase64(text: string): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(text, 'utf8').toString('base64');
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)));
}

function fromBase64(raw: string): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(raw, 'base64').toString('utf8');
  return new TextDecoder().decode(Uint8Array.from(atob(raw), (c) => c.charCodeAt(0)));
}

/** 编码复合游标 */
export function encodeArchiveCursor(cursor: ArchiveCursor): string {
  return toBase64(JSON.stringify(cursor));
}

/** 解码复合游标；解不开返回 null（不猜、不静默当成第一页） */
export function decodeArchiveCursor(raw: string): ArchiveCursor | null {
  try {
    const parsed = JSON.parse(fromBase64(raw)) as Partial<ArchiveCursor>;
    if (!parsed || typeof parsed.id !== 'string' || !parsed.cursors) return null;
    const cursors: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed.cursors)) {
      if (typeof value === 'number' && Number.isFinite(value)) cursors[key] = value;
    }
    return { id: parsed.id, cursors };
  } catch {
    return null;
  }
}

/** 由归档记录算出复合游标 */
export function archiveCursorOf(record: ArchiveRecord): ArchiveCursor {
  const at = Date.parse(record.archived_at);
  return {
    id: record.run_id,
    cursors: { archived_at: Number.isNaN(at) ? 0 : at },
  };
}

/** 归档记录上的游标串（可直接存进记录，也可作为翻页参数） */
export function archiveCursorString(record: ArchiveRecord): string {
  return encodeArchiveCursor(archiveCursorOf(record));
}

/** 归档文件路径 */
export function archiveFilePath(rootDir: string, runId: string): string {
  return join(rootDir, ARCHIVE_DIR, `${runId}.json`);
}

/** 归档选项 */
export interface ArchiveOptions {
  /** 推进者：程序归档已回传的标本；人工归档判定作废的标本 */
  actor?: StateActor;
  /** 可注入时钟 */
  clock?: () => string;
  /** 归档说明（进事件流 reason） */
  reason?: string;
}

/**
 * 由事件流重建归档记录。
 *
 * 事件流是唯一事实来源：归档文件丢了、索引重建了，都能从这里把归档记录还原出来。
 * 没有归档事件 → 返回 null（这条标本还没归档）。
 */
export function buildArchiveRecord(
  record: RunRecord,
  events: readonly RunEvent[],
  recordedAt: string,
): ArchiveRecord | null {
  const archived = events.find((event) => event.type === 'run.archived');
  if (!archived) return null;
  const payload = archived.payload as Record<string, unknown>;
  const str = (key: string): string => {
    const value = payload[key];
    return typeof value === 'string' ? value : '';
  };
  const duration = payload.duration_ms;
  const retries = events.filter((event) => event.type === 'run.retried').length;

  const built: ArchiveRecord = {
    run_id: record.run_id,
    specimen_no: record.specimen_no,
    order_no: record.order_no,
    analyzer_id: record.analyzer_id,
    test_code: record.test_code,
    final_state: (str('final_state') || record.state) as RunState,
    duration_ms: typeof duration === 'number' && Number.isFinite(duration) ? duration : null,
    retries_total: retries,
    receipt_no: record.receipt?.receipt_no ?? str('receipt_no'),
    archived_at: archived.at,
    recorded_at: recordedAt,
    source_kind: record.source.source_kind,
    source_ref: record.source.source_ref,
    source_line_ref: record.source.source_line_ref,
    cursor: '',
  };
  built.cursor = archiveCursorString(built);
  return built;
}

/**
 * 写归档文件。
 *
 * 与日志、异常清单走**同一份字段白名单**（`PERSISTED_FIELD_ALLOWLIST`）：
 * 白名单之外的键一律不落盘，混进患者标识直接抛错。
 */
export function writeArchiveFile(rootDir: string, archive: ArchiveRecord, sequence: readonly StateChange[]): string {
  const dir = join(rootDir, ARCHIVE_DIR);
  mkdirSync(dir, { recursive: true });
  const scrubbed = stripToAllowlist(archive as unknown as Record<string, unknown>);
  const payload: ArchiveFile = {
    version: 1,
    archive: scrubbed as unknown as ArchiveRecord,
    state_sequence: [...sequence],
  };
  assertNoPatientIdentifiers(payload as unknown as Record<string, unknown>);
  const path = archiveFilePath(rootDir, archive.run_id);
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return path;
}

/** 读回归档文件；读不到或坏文件返回 null */
export function readArchiveFile(rootDir: string, runId: string): ArchiveFile | null {
  try {
    const raw = readFileSync(archiveFilePath(rootDir, runId), 'utf8');
    return JSON.parse(raw) as ArchiveFile;
  } catch {
    return null;
  }
}

/**
 * 归档一条运行。
 *
 * 成立则写「状态迁移 → 归档事件」两件事并落归档文件；
 * 不成立则**状态不变、事件不写**，抛 `ArchiveError`（带错误码）。
 *
 * 已经归档过的运行重复调用：**不产生第二条归档事件**，只按事件流重建归档记录。
 */
export function archiveRun(
  store: RunRepository,
  record: RunRecord,
  options: ArchiveOptions = {},
): ArchiveRecord {
  const actor = options.actor ?? 'program';
  // 默认走仓储那只时钟：归档时刻必须与事件流同一只钟，否则归档记录里的
  // 「总耗时」会拿真实时间去减测试时钟，算出一个 0 或一个负数。
  const clock = options.clock ?? (() => store.now());
  const events = store.eventsOf(record.run_id);

  // 幂等：已归档 → 重建归档记录，不追加事件
  if (events.some((event) => event.type === 'run.archived')) {
    const existing = buildArchiveRecord(record, events, clock());
    if (existing) {
      writeArchiveFile(store.rootDir, existing, replayStateSequence(events));
      return existing;
    }
  }

  const from = record.state;
  const to: RunState = '已归档';
  const check = checkTransition(from, to, { actor, reason: options.reason ?? '' });
  if (!check.ok) {
    const code =
      check.error_code === 'ACTOR_NOT_ALLOWED'
        ? ARCHIVE_ERROR_CODES.ACTOR_NOT_ALLOWED
        : ARCHIVE_ERROR_CODES.NOT_ARCHIVABLE;
    throw new ArchiveError({ error_code: code, message: check.message });
  }

  store.append({
    run_id: record.run_id,
    type: 'run.state_changed',
    payload: stateChangePayload(from, to, { actor, reason: options.reason ?? '' }),
  });

  const now = clock();
  const duration = durationMs(record.first_event_at, now);
  const retriesTotal = events.filter((event) => event.type === 'run.retried').length;
  const receiptNo = record.receipt?.receipt_no ?? '';

  store.append({
    run_id: record.run_id,
    type: 'run.archived',
    payload: {
      final_state: to,
      duration_ms: duration ?? 0,
      retries_total: retriesTotal,
      receipt_no: receiptNo,
    },
  });

  const allEvents = store.eventsOf(record.run_id);
  const updated = store.get(record.run_id) ?? record;
  const archive = buildArchiveRecord(updated, allEvents, now);
  if (!archive) {
    throw new ArchiveError({
      error_code: ARCHIVE_ERROR_CODES.NOT_ARCHIVABLE,
      message: '归档事件已写入，但无法从事件流重建归档记录',
    });
  }
  writeArchiveFile(store.rootDir, archive, replayStateSequence(allEvents));
  return archive;
}

/**
 * 从事件流重建全部归档文件。
 *
 * 归档文件是投影，投影丢了可以从事实来源重建 —— 崩在「事件写了、文件没写」
 * 这个缝上时跑一遍即可，不必手工补。
 */
export function rebuildArchives(
  store: RunRepository,
  options: { clock?: () => string } = {},
): { rebuilt: number; skipped: number } {
  const clock = options.clock ?? (() => store.now());
  let rebuilt = 0;
  let skipped = 0;
  for (const record of store.list()) {
    const events = store.eventsOf(record.run_id);
    const archive = buildArchiveRecord(record, events, clock());
    if (!archive) {
      skipped += 1;
      continue;
    }
    writeArchiveFile(store.rootDir, archive, replayStateSequence(events));
    rebuilt += 1;
  }
  return { rebuilt, skipped };
}

/** 归档清单的一页 */
export interface ArchivePage {
  /** 本页记录 */
  items: ArchiveRecord[];
  /** 下一页游标；没有下一页为 null */
  next_cursor: string | null;
  /** 总条数 */
  total: number;
  /** 是否还有下一页 */
  has_more: boolean;
}

/**
 * 按复合游标翻页。
 *
 * 排序键是「归档时刻 + 运行 ID」两段 —— 单靠时刻不够：同一毫秒归档的两条
 * 标本会被漏掉或重复。翻页**不重不漏**：下一页严格大于上一页的游标。
 */
export function paginateArchives(
  records: readonly ArchiveRecord[],
  options: { cursor?: string | null; limit?: number } = {},
): ArchivePage {
  const limit = Math.max(1, options.limit ?? 50);
  const sorted = records
    .slice()
    .sort((a, b) => {
      const at = Date.parse(a.archived_at);
      const bt = Date.parse(b.archived_at);
      const av = Number.isNaN(at) ? 0 : at;
      const bv = Number.isNaN(bt) ? 0 : bt;
      if (av !== bv) return av - bv;
      return a.run_id < b.run_id ? -1 : a.run_id > b.run_id ? 1 : 0;
    });

  let start = 0;
  const raw = options.cursor ?? null;
  if (raw) {
    const cursor = decodeArchiveCursor(raw);
    if (cursor) {
      const cursorAt = cursor.cursors.archived_at ?? 0;
      start = sorted.findIndex((record) => {
        const at = Date.parse(record.archived_at);
        const value = Number.isNaN(at) ? 0 : at;
        if (value !== cursorAt) return value > cursorAt;
        return record.run_id > cursor.id;
      });
      if (start < 0) start = sorted.length;
    }
  }

  const items = sorted.slice(start, start + limit);
  const hasMore = start + items.length < sorted.length;
  const last = items[items.length - 1];
  return {
    items,
    next_cursor: hasMore && last ? archiveCursorString(last) : null,
    total: sorted.length,
    has_more: hasMore,
  };
}
