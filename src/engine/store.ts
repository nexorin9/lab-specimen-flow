import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import type {
  AdjudicationSummary,
  CriticalNoticeIndex,
  DuplicateSource,
  LastError,
  PauseKind,
  PauseRecord,
  PauseStatus,
  PendingWriteback,
  Receipt,
  RunRecord,
  RunState,
  RunStep,
  SourceRef,
} from '../core/types.ts';
import { assertNoPatientIdentifiers } from '../core/allowlist.ts';
import { idempotencyKey } from '../core/ids.ts';
import { stripPatientIdentifiers } from '../core/privacy.ts';
import { EVENTS_DIR, MODEL_AUDIT_FILE, RUN_LOG_FILE } from '../core/paths.ts';

/**
 * append-only 事件流仓储。
 *
 * 落法：**事件流是唯一事实来源，索引是它的内存投影**。
 *
 * - 每条标本的运行事件追加进 `events/<run_id>.jsonl`，一行一条 JSON，**只增不改**；
 * - 内存索引 `run_id → RunRecord` 由事件重放得出，进程重启后可由 JSONL 全量重建；
 * - 快照用「写临时文件 → fsync → rename」落盘，rename 在同一文件系统内是原子的，
 *   崩溃时不会留下半截快照。
 *
 * 为什么不引 SQLite：`better-sqlite3` 是原生模块，Electron 打包要重编译，
 * 装机风险高；日均数百至数千条标本量级下，append-only + 内存索引足够。
 * **升级路径**：仓储接口隔离（`RunRepository`），需要复杂查询时换成
 * `node:sqlite`（Node 22+ 内置）即可，运行引擎与界面层不用动。
 *
 * 隐私：`patient_ref` 只存在于内存中的绑定结果，**不进事件流、不进索引、不进快照**。
 * 事件载荷按事件类型逐字段白名单裁剪，裁剪后再做一次患者标识断言。
 */

/** 事件类型 */
export type EventType =
  | 'run.created'
  | 'run.state_changed'
  | 'step.recorded'
  | 'step.finished'
  | 'run.retried'
  | 'receipt.recorded'
  | 'run.archived'
  | 'run.paused'
  | 'run.resumed'
  | 'run.pause_expired'
  | 'run.duplicate_delivered'
  | 'run.adjudicated'
  | 'queue.priority_applied'
  | 'queue.debounce_merged'
  | 'queue.debounce_conflict'
  | 'queue.throttle_waiting'
  | 'queue.throttle_promoted'
  | 'critical.notice'
  | 'outbound.failed'
  | 'outbound.replayed';

/** 已落盘的事件 */
export interface RunEvent {
  /** 全局单调序号：跨运行文件排序，重放时按它还原先后顺序 */
  seq: number;
  /** 事件时刻（ISO 8601） */
  at: string;
  /** 属于哪条运行 */
  run_id: string;
  /** 事件类型 */
  type: EventType;
  /** 事件载荷（已按白名单裁剪） */
  payload: Record<string, unknown>;
}

/** 待追加的事件（seq 与 at 由仓储补齐） */
export interface NewRunEvent {
  run_id: string;
  type: EventType;
  payload?: Record<string, unknown>;
  /** 指定事件时刻；不传则用仓储时钟 */
  at?: string;
  /**
   * 需要在落盘前隐去的**患者标识值**。
   *
   * 患者标识（主索引号 / PID-3）只在内存里有用，落盘前必须剥掉：
   * 调用方（入站主路径）知道这条标本的患者标识是谁，就把值声明在这里，
   * 仓储在写盘前统一按值隐去 —— 免得它顺着「一句人话」混进 reason 或证据句。
   */
  patient_values?: readonly string[];
}

/**
 * 索引投影类型（`RunRecord` 等）的**定义处在 `src/core/types.ts`**。
 *
 * 这里重新导出，是为了让既有调用方（运行引擎、出站层、导出层）
 * 继续从 store 取类型；同时界面层可以直接从 core/types 取，
 * **不必把 `node:fs` 拖进渲染进程的打包产物**。
 */
export type {
  AdjudicationSummary,
  CriticalNoticeIndex,
  LastError,
  PendingWriteback,
  RunRecord,
} from '../core/types.ts';

/**
 * 恢复诊断信息。
 *
 * 崩溃恢复不能「静默丢数据」：读不出来的事件行要**计数并报出来**，
 * 由恢复报告透传到界面与 `doctor`，而不是装作没发生过。
 */
export interface RestoreDiagnostics {
  /** 成功恢复的事件条数 */
  restored: number;
  /** 崩溃时只写了一半的末行条数（已跳过，不当有效事件） */
  torn_lines: number;
  /** 无法解析或不属于运行事件的行数（非末行损坏 / 运行日志行） */
  skipped_lines: number;
}

/**
 * 仓储接口。
 *
 * 运行引擎、界面与导出层只认这个接口，不认具体实现 —— 换存储后端不用改业务代码。
 */
export interface RunRepository {
  /** 数据根目录：事件流落 `<rootDir>/events/`，归档落 `<rootDir>/archive/` */
  readonly rootDir: string;
  /** 当前时刻（ISO 8601）：与事件流同一只时钟，归档等上层据此取时间 */
  now(): string;
  /** 追加一条事件：先落盘，再更新索引 */
  append(event: NewRunEvent): RunEvent;
  /** 取一条运行的索引记录 */
  get(runId: string): RunRecord | undefined;
  /** 列出全部运行 */
  list(): RunRecord[];
  /** 索引里的运行条数 */
  size(): number;
  /** 已落盘的事件总条数 */
  totalEvents(): number;
  /** 取一条运行的全部事件（按 seq 升序） */
  eventsOf(runId: string): RunEvent[];
  /** 从磁盘重建索引（崩溃恢复入口），返回恢复的事件条数 */
  restore(): number;
  /** 从磁盘重建索引并带回诊断信息（截断行 / 无法解析行），供崩溃恢复报告使用 */
  restoreWithDiagnostics(): RestoreDiagnostics;
  /** 原子快照，返回快照文件路径 */
  snapshot(): string;
}

/** 事件类型 → 载荷允许的键。白名单之外一律丢弃，不猜、不透传。 */
export const EVENT_PAYLOAD_FIELDS: Record<EventType, readonly string[]> = {
  'run.created': [
    'specimen_no',
    'order_no',
    'analyzer_id',
    'test_code',
    'test_name',
    'result_value',
    'unit',
    'ref_range',
    'abnormal_flag',
    'result_status',
    'result_version',
    'idempotency_key',
    'state',
    'source',
    'timestamps',
  ],
  'run.state_changed': ['from', 'to', 'actor', 'reason', 'error_code'],
  'step.recorded': [
    'step_name',
    'step_type',
    'step_status',
    'error_class',
    'evidence_span',
    'queued_at',
    'started_at',
    'ended_at',
  ],
  'run.retried': [
    'step_name',
    'attempt',
    'error_code',
    'error_class',
    'evidence_span',
    'waited_ms',
    'backoff_ms',
  ],
  'receipt.recorded': ['receipt_no', 'idempotency_key', 'at'],
  'run.archived': ['final_state', 'duration_ms', 'retries_total', 'receipt_no'],
  'run.paused': ['wait_key', 'kind', 'paused_at', 'deadline_at', 'threshold_source'],
  'run.resumed': ['wait_key', 'resumed_at', 'confirmed_by', 'signed_at', 'threshold_source', 'receipt_no'],
  'run.pause_expired': ['wait_key', 'expired_at', 'waited_ms'],
  'run.duplicate_delivered': ['idempotency_key', 'duplicate_count', 'source'],
  'run.adjudicated': [
    'verdict',
    'rule_id',
    'reason',
    'error_code',
    'binding_status',
    'binding_bound',
    'candidate_count',
    'threshold_source',
    'critical_threshold',
    'critical_side',
    'evidence',
  ],
  'step.finished': [
    'step_name',
    'step_status',
    'ended_at',
    'error_code',
    'error_class',
    'evidence_span',
  ],
  // 优先级决策：危急值标本插队的依据（提升原因 + 优先级值 + 提前量 + 有效放行时刻）
  'queue.priority_applied': [
    'specimen_no',
    'priority',
    'priority_factor',
    'advance_ms',
    'effective_at',
    'queued_at',
    'reason',
    'release_allowed',
    'phase',
  ],
  // 去抖合并：同批次重复投递并入首次投递（累计合并次数 + 出处）
  'queue.debounce_merged': ['idempotency_key', 'batch_no', 'merged_count', 'source', 'reason'],
  // 去抖冲突：窗口内重复投递但内容不一致，标「内容不一致待人工核对」（差异字段 + 两次出处）
  'queue.debounce_conflict': [
    'idempotency_key',
    'batch_no',
    'differing_fields',
    'source',
    'first_source',
    'reason',
  ],
  // 限速等待：本窗口额度用完，标本转等待（额度水位 + 等待时长 + 挡住它的闸门）
  'queue.throttle_waiting': [
    'analyzer_id',
    'limit',
    'sent',
    'remaining',
    'window_ms',
    'next_free_at',
    'waited_ms',
    'binding',
    'error_code',
    'reason',
  ],
  // 限速放行：窗口腾出名额，等待条目按 FIFO 放行（已等待多久）
  'queue.throttle_promoted': [
    'analyzer_id',
    'limit',
    'sent',
    'remaining',
    'window_ms',
    'waited_ms',
    'binding',
    'reason',
  ],
  // 危急值通知：发出去了 / 通知失败 / 被前置闸门挡下，三种结果同一族事件。
  // 单独一族的原因：危急值通知有自己的幂等键（{标本号}:{通知序号}）与自己的回执，
  // 与结果写回回执不是一回事，混进 `receipt.recorded` 会把两个回执号互相盖掉。
  'critical.notice': [
    'specimen_no',
    'notice_seq',
    'idempotency_key',
    'receipt_no',
    'at',
    'result',
    'error_code',
    'error_class',
    'evidence_span',
    'retries',
    'threshold_source',
    'signed_at',
    'confirmed_by',
    'reason',
  ],
  // 出站写回失败留证：请求体 + 幂等键 + 错误码 + 原始响应体。
  // 留请求体是为了**原样重放**（重放发出去的必须和当初失败的是同一份）。
  'outbound.failed': [
    'specimen_no',
    'order_no',
    'analyzer_id',
    'test_code',
    'idempotency_key',
    'request_body',
    'error_code',
    'error_class',
    'error_bucket',
    'evidence_span',
    'raw_body',
    'attempts',
    'failed_at',
    'reason',
  ],
  // 重放留痕：谁在什么时候重放了哪一条，结果如何
  'outbound.replayed': [
    'specimen_no',
    'analyzer_id',
    'idempotency_key',
    'result',
    'receipt_no',
    'error_code',
    'error_class',
    'error_bucket',
    'evidence_span',
    'attempts',
    'replayed_at',
    'replayed_by',
    'reason',
  ],
};

/** 嵌套对象各自的允许键（嵌套结构同样逐字段裁剪） */
const NESTED_PAYLOAD_FIELDS: Record<string, readonly string[]> = {
  source: ['source_kind', 'source_ref', 'source_line_ref'],
  first_source: ['source_kind', 'source_ref', 'source_line_ref'],
  timestamps: ['queued_at', 'started_at', 'ended_at'],
  // 原文锚点：字段位 + 取值 + 原始段文本 + 行号（详情面板「点回报文行」的依据）
  evidence: ['field', 'value', 'segment', 'line'],
  // 写回请求体：与 `src/outbound/results.ts` 的 RESULT_BODY_FIELDS 逐字对齐，
  // 落盘时逐字段裁剪 —— 多出来的键（比如 patient_ref）根本进不来。
  request_body: [
    'specimen_no',
    'order_no',
    'test_code',
    'result_value',
    'unit',
    'ref_range',
    'abnormal_flag',
    'result_status',
    'sampled_at',
    'reported_at',
    'analyzer_id',
    'result_version',
  ],
};

const SNAPSHOT_VERSION = 1;
const SNAPSHOT_FILE = 'snapshot.json';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pick(source: Record<string, unknown>, allowed: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      out[key] = source[key];
    }
  }
  return out;
}

/**
 * 按事件类型裁剪载荷。
 *
 * 两道闸，顺序不能换：
 *
 * 1. **剥离患者标识**（`stripPatientIdentifiers`）：患者标识字段直接不落盘，
 *    患者标识**值**按声明隐去 —— 这一步在实现层做，不依赖每个调用方自觉；
 * 2. **逐字段白名单裁剪**：不在白名单里的键一律不落盘 ——
 *    `patient_ref` / `patient_name` / `住院号` 这类键根本不在任何事件的白名单里，
 *    因此不可能落盘。
 *
 * 剥完还要**断言**：剩下患者标识就抛错 —— 宁可让这次落盘失败，
 * 也不让带患者明细的产物落到本机磁盘上。
 */
export function sanitizeEventPayload(
  type: EventType,
  payload: Record<string, unknown>,
  patientValues: readonly string[] = [],
): Record<string, unknown> {
  const allowed = EVENT_PAYLOAD_FIELDS[type];
  const cleaned = stripPatientIdentifiers(payload, patientValues);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cleaned)) {
    if (!allowed.includes(key)) continue;
    const nested = NESTED_PAYLOAD_FIELDS[key];
    out[key] = nested && isPlainObject(value) ? pick(value, nested) : value;
  }
  assertNoPatientIdentifiers(out);
  return out;
}

function blankRecord(runId: string, at: string): RunRecord {
  return {
    run_id: runId,
    specimen_no: '',
    order_no: '',
    analyzer_id: '',
    test_code: '',
    test_name: '',
    result_value: '',
    unit: '',
    ref_range: '',
    abnormal_flag: '',
    result_status: '',
    result_version: '',
    state: '已登记',
    attempts: 0,
    steps: [],
    receipt: null,
    pending_writeback: null,
    critical_notice: null,
    source: { source_kind: 'hl7', source_ref: '', source_line_ref: 0 },
    event_count: 0,
    first_event_at: at,
    last_event_at: at,
    archived: false,
    duration_ms: null,
    last_error: null,
    pause: null,
    completed_steps: [],
    idempotency_key: '',
    duplicate_count: 0,
    duplicate_sources: [],
    adjudication: null,
  };
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 记下「这一步已完成」。
 *
 * 崩溃续跑靠它判断从哪一步接着跑：已完成步骤**不再执行**，
 * 尤其是写回步骤 —— 重写一次会在 LIS 里多出一条结果。
 */
function markStepCompleted(record: RunRecord, stepName: string, status: string): void {
  if (status !== 'done' || !stepName) return;
  if (record.completed_steps.includes(stepName)) return;
  record.completed_steps.push(stepName);
}

/** 判断一行是不是一条运行事件（运行日志行等其它文件会被跳过） */
function isRunEvent(value: unknown): value is RunEvent {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<RunEvent>;
  return (
    typeof candidate.seq === 'number' &&
    Number.isFinite(candidate.seq) &&
    typeof candidate.type === 'string' &&
    typeof candidate.run_id === 'string'
  );
}

/**
 * 按行读一个文件，**内存占用与文件大小无关**。
 *
 * 为什么要分块：崩溃恢复要读**所有**运行的事件流，
 * 一次 `readFileSync` 整个文件再 `split('\n')` 会把整份文件搬进内存 ——
 * 一天下来几个 GB 的事件流会把桌面应用直接顶死。
 *
 * `StringDecoder` 保证多字节字符（标本名里的生僻字）跨块边界不乱码 ——
 * 乱码会让 JSON 解析失败，那一行就会被误判成「崩溃截断的半截行」。
 */
export function* readLines(file: string, chunkSize = 256 * 1024): Generator<string> {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(chunkSize);
    const decoder = new StringDecoder('utf8');
    let carry = '';
    for (;;) {
      const bytes = readSync(fd, buffer, 0, chunkSize, null);
      if (bytes <= 0) break;
      carry += decoder.write(buffer.subarray(0, bytes));
      let index = carry.indexOf('\n');
      while (index !== -1) {
        yield carry.slice(0, index);
        carry = carry.slice(index + 1);
        index = carry.indexOf('\n');
      }
    }
    carry += decoder.end();
    if (carry.length > 0) yield carry;
  } finally {
    closeSync(fd);
  }
}

export interface StoreOptions {
  /** 数据根目录；事件流落 `<rootDir>/events/<run_id>.jsonl` */
  rootDir: string;
  /** 可注入时钟（测试用固定时钟，保证产物可复现） */
  clock?: () => string;
  /**
   * 是否在内存里保留每条运行的事件副本。
   *
   * 默认 `true`：既有调用方（审计链、归档投影、单测）依赖 `eventsOf()` 即时返回。
   *
   * **长时间运行守卫模式置 `false`**：事件只落盘，内存里只留索引投影，
   * 事件随时可由 JSONL 读回 —— 桌面应用连开几天，
   * 内存占用就只随**在跑标本数**走，不随**历史事件数**走。
   *
   * 两种模式的**索引内容完全一致**（同一份事件流重放出同一个投影），
   * 差别只在内存里留不留事件副本 —— 见 `scripts/bench-soak.ts` 的对照测量。
   */
  retainEvents?: boolean;
}

export class RunStore implements RunRepository {
  /** 数据根目录 */
  readonly rootDir: string;
  /** 事件流目录 */
  readonly eventsDir: string;

  private readonly clock: () => string;
  private readonly index = new Map<string, RunRecord>();
  private readonly perRun = new Map<string, RunEvent[]>();
  /** 是否在内存里保留事件副本（长时间运行守卫模式为 false） */
  private readonly retainEvents: boolean;
  /** 内存里保留着的事件副本条数：守卫的观测量 */
  private retainedEvents = 0;
  private seq = 0;

  constructor(options: StoreOptions) {
    this.rootDir = options.rootDir;
    this.eventsDir = join(options.rootDir, EVENTS_DIR);
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.retainEvents = options.retainEvents ?? true;
    mkdirSync(this.eventsDir, { recursive: true });
  }

  /** 某条运行的事件流文件路径 */
  eventFile(runId: string): string {
    return join(this.eventsDir, `${runId}.jsonl`);
  }

  /** 追加一条事件：先落盘（append-only），再更新内存索引 */
  append(event: NewRunEvent): RunEvent {
    const payload = sanitizeEventPayload(event.type, event.payload ?? {}, event.patient_values ?? []);
    const full: RunEvent = {
      seq: ++this.seq,
      at: event.at ?? this.clock(),
      run_id: event.run_id,
      type: event.type,
      payload,
    };
    // 只增不改：O_APPEND 追加一行，已有行永不改写
    appendFileSync(this.eventFile(full.run_id), `${JSON.stringify(full)}\n`, 'utf8');
    this.apply(full);
    return full;
  }

  get(runId: string): RunRecord | undefined {
    return this.index.get(runId);
  }

  /** 当前时刻：与事件流同一只时钟 */
  now(): string {
    return this.clock();
  }

  list(): RunRecord[] {
    return [...this.index.values()];
  }

  /**
   * 取一条运行的全部事件（按 seq 升序）。
   *
   * 保留模式直接给内存里的副本；不保留模式**按需从 JSONL 读回** ——
   * 对调用方契约不变（拿到的还是这条运行的事件），只是多一次磁盘读。
   */
  eventsOf(runId: string): RunEvent[] {
    const cached = this.perRun.get(runId);
    if (cached) return cached;
    if (!this.retainEvents) return this.readEventsFromDisk(runId);
    return [];
  }

  /**
   * 内存里保留着的事件副本条数。
   *
   * **这就是长时间运行守卫的观测量**：
   * 事件数涨到几万条时，这个数不涨 = 内存占用不随历史事件数走。
   */
  retainedEventCount(): number {
    return this.retainedEvents;
  }

  /** 按需从磁盘读回一条运行的事件（不保留模式用） */
  private readEventsFromDisk(runId: string): RunEvent[] {
    const file = this.eventFile(runId);
    if (!existsSync(file)) return [];
    const events: RunEvent[] = [];
    for (const line of readLines(file)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRunEvent(parsed)) events.push(parsed);
      } catch {
        // 读不出来的行由 restoreWithDiagnostics 计数报出；这里是按需读，不重复计数
      }
    }
    events.sort((a, b) => a.seq - b.seq);
    return events;
  }

  /** 索引里的运行条数 */
  size(): number {
    return this.index.size;
  }

  /** 已落盘的事件总条数 */
  totalEvents(): number {
    let total = 0;
    for (const record of this.index.values()) total += record.event_count;
    return total;
  }

  /**
   * 从磁盘重建索引（崩溃恢复入口）。
   *
   * 先清空再按 `seq` 全局排序重放 —— 事件流是唯一事实来源，
   * 索引只是它的投影，重建结果必须与崩溃前一致。
   */
  restore(): number {
    return this.restoreWithDiagnostics().restored;
  }

  /**
   * 从磁盘重建索引并带回诊断信息。
   *
   * 崩溃时最常见的现场是「最后一行只写了一半」—— 进程在 `appendFileSync`
   * 中途被杀。末行解析失败按**截断行**跳过（那一行本来就没写完，不算丢数据）；
   * 中间行解析失败则计入 `skipped_lines`，由恢复报告报出来，**不静默吞掉**：
   * 桌面常驻产品必须能起来，但信息科也要看得见「事件流有 N 行读不出来」。
   *
   * **重建是流式的**：一个文件一个文件读、读完一个应用一个，
   * 峰值内存只有「最大单文件 + 索引」，而不是「全部事件」。
   * 一天下来几个 GB 的事件流，一次性读进内存会把桌面应用直接顶死。
   *
   * 跨文件的全局 seq 排序不再需要：索引是**逐条运行**的投影，
   * 每条运行的事件在自己的文件里本来就是 seq 升序，
   * 逐文件重放与全局排序重放得到的索引**完全一致**。
   */
  restoreWithDiagnostics(): RestoreDiagnostics {
    this.index.clear();
    this.perRun.clear();
    this.retainedEvents = 0;
    this.seq = 0;

    let restored = 0;
    let torn_lines = 0;
    let skipped_lines = 0;

    for (const file of this.eventFiles()) {
      // 连续解析失败的行数：末尾那一行是崩在半截的半截行，前面几行是中间行损坏
      let badRun = 0;
      for (const line of readLines(file)) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        let parsed: unknown;
        let parse_failed = false;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          parse_failed = true;
        }

        if (parse_failed) {
          badRun += 1;
          continue;
        }
        if (!isRunEvent(parsed)) {
          // 解析得出来但不是运行事件（内容问题，不是截断）：直接计为跳过
          skipped_lines += 1;
          continue;
        }
        if (badRun > 0) {
          // 坏行后面还有好行 → 这些坏行不在文件末尾，是中间行损坏
          skipped_lines += badRun;
          badRun = 0;
        }
        this.seq = Math.max(this.seq, parsed.seq);
        this.apply(parsed);
        restored += 1;
      }
      if (badRun > 0) {
        // 文件末尾的坏行：崩在 appendFileSync 中途，只写了一半
        skipped_lines += badRun - 1;
        torn_lines += 1;
      }
    }
    return { restored, torn_lines, skipped_lines };
  }

  /**
   * 原子快照：写临时文件 → fsync → rename 覆盖正式文件。
   *
   * rename 在同一文件系统内是原子操作：崩溃时要么是旧的完整快照，要么是新的完整快照，
   * 不会出现半截文件被当成有效快照读进去。
   */
  snapshot(): string {
    const target = join(this.eventsDir, SNAPSHOT_FILE);
    const tmp = `${target}.tmp`;
    const payload = {
      version: SNAPSHOT_VERSION,
      at: this.clock(),
      seq: this.seq,
      runs: [...this.index.values()],
    };
    const fd = openSync(tmp, 'w');
    try {
      writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
    return target;
  }

  /** 读回快照（供自检与恢复兜底） */
  loadSnapshot(): { version: number; at: string; seq: number; runs: RunRecord[] } | null {
    const path = join(this.eventsDir, SNAPSHOT_FILE);
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch {
      return null;
    }
    return JSON.parse(raw) as { version: number; at: string; seq: number; runs: RunRecord[] };
  }

  private eventFiles(): string[] {
    return readdirSync(this.eventsDir)
      .filter((name) => name.endsWith('.jsonl'))
      // 运行日志与模型审计都不是运行事件：整份跳过，
      // 否则每一行都会被计成「读不出来的运行事件」，白白吓人
      .filter((name) => name !== RUN_LOG_FILE && name !== MODEL_AUDIT_FILE)
      .sort()
      .map((name) => join(this.eventsDir, name));
  }

  /** 把一条事件应用到内存索引 */
  private apply(event: RunEvent): void {
    const payload = event.payload;
    let record = this.index.get(event.run_id);
    if (!record) {
      record = blankRecord(event.run_id, event.at);
      this.index.set(event.run_id, record);
    }

    switch (event.type) {
      case 'run.created': {
        record.specimen_no = asString(payload.specimen_no);
        record.order_no = asString(payload.order_no);
        record.analyzer_id = asString(payload.analyzer_id);
        record.test_code = asString(payload.test_code);
        record.test_name = asString(payload.test_name);
        record.result_value = asString(payload.result_value);
        record.unit = asString(payload.unit);
        record.ref_range = asString(payload.ref_range);
        record.abnormal_flag = asString(payload.abnormal_flag);
        record.result_status = asString(payload.result_status);
        record.result_version = asString(payload.result_version);
        // 幂等键优先取事件里带的；老事件没带就从标本号 + 结果版本推导
        record.idempotency_key =
          asString(payload.idempotency_key) ||
          (record.specimen_no && record.result_version
            ? idempotencyKey(record.specimen_no, record.result_version)
            : '');
        record.state = (asString(payload.state, '已登记') || '已登记') as RunState;
        if (isPlainObject(payload.source)) {
          record.source = {
            source_kind: asString(payload.source.source_kind, 'hl7') as SourceRef['source_kind'],
            source_ref: asString(payload.source.source_ref),
            source_line_ref: asNumber(payload.source.source_line_ref) ?? 0,
          };
        }
        break;
      }
      case 'run.state_changed': {
        const next = asString(payload.to);
        if (next) record.state = next as RunState;
        if (payload.error_code !== undefined) {
          record.last_error = {
            error_code: asString(payload.error_code) || null,
            error_class: record.last_error?.error_class ?? null,
            evidence_span: record.last_error?.evidence_span ?? null,
          };
        }
        break;
      }
      case 'step.recorded': {
        record.steps.push({
          name: asString(payload.step_name),
          type: (asString(payload.step_type, 'step.run') || 'step.run') as RunStep['type'],
          timestamps: {
            queued_at: asString(payload.queued_at) || null,
            started_at: asString(payload.started_at) || null,
            ended_at: asString(payload.ended_at) || null,
          },
          status: (asString(payload.step_status, 'pending') || 'pending') as RunStep['status'],
          error_class: asString(payload.error_class) || null,
          evidence_span: asString(payload.evidence_span) || null,
        });
        markStepCompleted(record, asString(payload.step_name), asString(payload.step_status));
        break;
      }
      case 'step.finished': {
        const name = asString(payload.step_name);
        const status = asString(payload.step_status, 'pending') || 'pending';
        const endedAt = asString(payload.ended_at) || null;
        const existing = record.steps.find((s) => s.name === name);
        if (existing) {
          existing.status = status as RunStep['status'];
          existing.timestamps.ended_at = endedAt ?? existing.timestamps.ended_at;
          if (payload.error_class !== undefined) {
            existing.error_class = asString(payload.error_class) || null;
          }
          if (payload.evidence_span !== undefined) {
            existing.evidence_span = asString(payload.evidence_span) || null;
          }
        } else {
          record.steps.push({
            name,
            type: 'step.run',
            timestamps: { queued_at: null, started_at: null, ended_at: endedAt },
            status: status as RunStep['status'],
            error_class: asString(payload.error_class) || null,
            evidence_span: asString(payload.evidence_span) || null,
          });
        }
        markStepCompleted(record, name, status);
        break;
      }
      case 'run.paused': {
        record.pause = {
          run_id: event.run_id,
          wait_key: asString(payload.wait_key),
          kind: (asString(payload.kind, 'critical-signoff') || 'critical-signoff') as PauseKind,
          status: 'waiting',
          paused_at: asString(payload.paused_at, event.at),
          deadline_at: asString(payload.deadline_at),
          threshold_source: asString(payload.threshold_source),
          resumed_at: null,
          confirmed_by: [],
          signed_at: null,
          expired_at: null,
        };
        break;
      }
      case 'run.resumed': {
        const pause = record.pause;
        if (pause) {
          pause.status = 'resumed' as PauseStatus;
          pause.resumed_at = asString(payload.resumed_at, event.at);
          pause.signed_at = asString(payload.signed_at) || null;
          pause.threshold_source = asString(payload.threshold_source) || pause.threshold_source;
          pause.confirmed_by = Array.isArray(payload.confirmed_by)
            ? payload.confirmed_by.filter((v): v is string => typeof v === 'string')
            : [];
        }
        break;
      }
      case 'run.pause_expired': {
        const pause = record.pause;
        if (pause) {
          pause.status = 'timed_out' as PauseStatus;
          pause.expired_at = asString(payload.expired_at, event.at);
        }
        break;
      }
      case 'run.retried': {
        record.attempts = asNumber(payload.attempt) ?? record.attempts;
        record.last_error = {
          error_code: asString(payload.error_code) || null,
          error_class: asString(payload.error_class) || null,
          evidence_span: asString(payload.evidence_span) || null,
        };
        break;
      }
      case 'receipt.recorded': {
        record.receipt = {
          receipt_no: asString(payload.receipt_no),
          idempotency_key: asString(payload.idempotency_key),
          at: asString(payload.at, event.at),
        };
        // 拿到回执 = 这条写回成了：待重放请求作废，清掉，
        // 否则重放时会被幂等台账拦下却在队列里显示「仍待处理」。
        record.pending_writeback = null;
        break;
      }
      case 'outbound.failed': {
        // 写回失败留证：把「当初发的那一份请求」留在本机，供人工重放。
        // 尝试次数是**累计**的：重放又失败一轮 → 6 次，而不是又从 3 算起。
        const previous = record.pending_writeback;
        record.pending_writeback = {
          idempotency_key: asString(payload.idempotency_key),
          request_body: isPlainObject(payload.request_body)
            ? (payload.request_body as Record<string, string | null>)
            : {},
          error_code: asString(payload.error_code),
          error_class: asString(payload.error_class),
          error_bucket: asString(payload.error_bucket),
          evidence_span: asString(payload.evidence_span) || null,
          raw_body: asString(payload.raw_body) || null,
          attempts: (previous?.attempts ?? 0) + (asNumber(payload.attempts) ?? 0),
          failed_at: asString(payload.failed_at, event.at),
        };
        record.last_error = {
          error_code: asString(payload.error_code) || null,
          error_class: asString(payload.error_class) || null,
          evidence_span: asString(payload.evidence_span) || null,
        };
        break;
      }
      case 'outbound.replayed': {
        // 重放留痕：成功时回执由 receipt.recorded 投影；失败时归因挂 last_error。
        if (asString(payload.result) === 'failed') {
          record.last_error = {
            error_code: asString(payload.error_code) || null,
            error_class: asString(payload.error_class) || null,
            evidence_span: asString(payload.evidence_span) || null,
          };
        }
        break;
      }
      case 'run.archived': {
        const finalState = asString(payload.final_state);
        if (finalState) record.state = finalState as RunState;
        record.archived = true;
        record.duration_ms = asNumber(payload.duration_ms);
        break;
      }
      case 'run.duplicate_delivered': {
        // 重复投递：次数累加，来源逐条留痕。
        // 事件流里带的是**累计**次数，重建时按事件顺序累加即可复原。
        record.duplicate_count = asNumber(payload.duplicate_count) ?? record.duplicate_count + 1;
        if (isPlainObject(payload.source)) {
          record.duplicate_sources.push({
            at: event.at,
            source_kind: asString(payload.source.source_kind, 'hl7') as SourceRef['source_kind'],
            source_ref: asString(payload.source.source_ref),
            source_line_ref: asNumber(payload.source.source_line_ref) ?? 0,
          });
        }
        break;
      }
      case 'run.adjudicated': {
        // 裁决摘要：详情面板要回答的三个问题（为什么判成这样 / 绑没绑上 /
        // 危急值按哪版清单判的）的答案，只有裁决那一刻产生 —— 落进索引，
        // 界面随时可取，进程重启后也能从事件流重建。
        record.adjudication = {
          verdict: (asString(payload.verdict, 'accept') || 'accept') as AdjudicationSummary['verdict'],
          rule_id: asString(payload.rule_id),
          reason: asString(payload.reason),
          error_code: asString(payload.error_code) || null,
          binding_status: asString(payload.binding_status),
          binding_bound: payload.binding_bound === true,
          candidate_count: asNumber(payload.candidate_count) ?? 0,
          threshold_source: asString(payload.threshold_source) || null,
          critical_threshold: asNumber(payload.critical_threshold) ?? null,
          critical_side:
            payload.critical_side === 'low' || payload.critical_side === 'high'
              ? payload.critical_side
              : null,
          evidence: isPlainObject(payload.evidence)
            ? {
                field: asString(payload.evidence.field),
                value: asString(payload.evidence.value),
                segment: asString(payload.evidence.segment),
                line: asNumber(payload.evidence.line) ?? 0,
              }
            : null,
        };
        break;
      }
      case 'queue.priority_applied': {
        // 优先级决策只留痕，不改运行索引：
        // 「这条为什么插队」是一条决策事实（提升原因 + 优先级值 + 提前量），
        // 查审计链时按 run_id 回放事件流即可，不在索引上另存一份状态。
        break;
      }
      case 'queue.debounce_merged': {
        // 去抖合并只留痕，不改运行索引：
        // 合并的是**投递**，不是运行 —— 运行只有一条（本就该有一条）。
        break;
      }
      case 'queue.debounce_conflict': {
        // 内容不一致同样只留痕：异常清单按 run_id 回放事件流即可取到差异字段。
        break;
      }
      case 'queue.throttle_waiting': {
        // 限速等待只留痕，不改运行索引：
        // 「这条为什么等」是一条调度事实（额度水位 + 等待时长），
        // 查审计链时按 run_id 回放事件流即可，不在索引上另存一份状态。
        break;
      }
      case 'queue.throttle_promoted': {
        // 限速放行同样只留痕。
        break;
      }
      case 'critical.notice': {
        // 危急值通知：发出去了就把通知回执投影到索引（与结果回执分开存）；
        // 通知失败把失败归因挂到 last_error，界面上「卡住」那一列直接能显示原因；
        // 被前置闸门挡下（无双人签字）只是留痕 —— 标本本来就在等人签字，不是错误。
        if (asString(payload.result) === 'sent') {
          record.critical_notice = {
            receipt_no: asString(payload.receipt_no),
            idempotency_key: asString(payload.idempotency_key),
            notice_seq: asNumber(payload.notice_seq) ?? 0,
            at: asString(payload.at, event.at),
          };
        } else if (asString(payload.result) === 'failed') {
          record.last_error = {
            error_code: asString(payload.error_code) || null,
            error_class: asString(payload.error_class) || null,
            evidence_span: asString(payload.evidence_span) || null,
          };
        }
        break;
      }
    }

    record.event_count += 1;
    record.last_event_at = event.at;

    if (this.retainEvents) {
      const list = this.perRun.get(event.run_id);
      if (list) list.push(event);
      else this.perRun.set(event.run_id, [event]);
      this.retainedEvents += 1;
    }
  }
}
