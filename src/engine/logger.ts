import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { assertKeysWithin, assertNoPatientIdentifiers, stripToAllowlist } from '../core/allowlist.ts';
import { EVENTS_DIR, RUN_LOG_FILE } from '../core/paths.ts';
import { stripPatientIdentifiers } from '../core/privacy.ts';
import type { RunEvent } from './store.ts';

/**
 * 结构化运行日志。
 *
 * 异常清单里那句「失败证据句」必须有出处 —— 出处就是本日志：
 * 每条异常都能顺着「run_id + 步骤 + 时刻」追回到某一行 JSON。
 *
 * 三条纪律：
 *
 * 1. **一行一条 JSON**：不写多行文本，不写半行。崩在写一半时最多丢最后一行，
 *    不会让后面的行全部错位（这是「每行都能被 JSON.parse」这条断言的由来）。
 * 2. **字段固定**：时刻 / 级别 / 类别 / 运行 / 标本 / 步骤 / 错误码 /
 *    失败类别 / 证据句摘要 / 摘要说明 —— 十个字段，机器可解析，
 *    也能直接粘进工单。
 * 3. **与产物同一份白名单**：日志和异常清单、交接班摘要走同一份
 *    `PERSISTED_FIELD_ALLOWLIST`，患者标识（姓名 / 住院号 / 身份证）
 *    **进不来** —— 写日志时若材料里混进了患者标识，直接抛错，
 *    宁可这条日志写不进去，也不让患者明细落到本机磁盘上。
 */

/** 日志级别 */
export type LogLevel = 'info' | 'warn' | 'error';

/** 一条结构化日志（落盘字段） */
export interface RunLogEntry {
  /** 事件时刻（ISO 8601） */
  at: string;
  /** 级别 */
  level: LogLevel;
  /** 日志类别（与事件类型同名，如 run.created / step.finished） */
  event: string;
  /** 运行 ID */
  run_id: string;
  /** 标本号 */
  specimen_no: string;
  /** 步骤名 */
  step_name: string;
  /** 错误码 */
  error_code: string;
  /** 失败类别（受控类别名） */
  error_class: string;
  /** 失败证据句摘要（截断到 200 字符） */
  evidence_span: string;
  /** 一行摘要说明 */
  message: string;
  /**
   * 出站原始响应体（脱敏后）。
   *
   * **只有出站失败才带这个字段** —— 它是厂商工程师要的那份原始凭据
   * （网关错误页、回执缺失的响应体）。没失败时不写这个键，
   * 免得每行日志都多一个空字段。
   */
  raw_body?: string;
}

/** 写一条日志的入参：级别与类别必填，其余按需 */
export interface RunLogInput {
  level: LogLevel;
  /** 日志类别 */
  event: string;
  /** 事件时刻；不传则用日志器自己的时钟 */
  at?: string;
  run_id?: string;
  specimen_no?: string;
  step_name?: string;
  error_code?: string;
  error_class?: string;
  evidence_span?: string;
  message?: string;
  /** 出站原始响应体（脱敏后）；只有出站失败才带 */
  raw_body?: string;
  /**
   * 需要在落盘前隐去的**患者标识值**。
   *
   * 厂商告警与 LIS 错误页里可能把患者标识回显出来（连字段名都没有，就是一串号）。
   * 调用方知道这条标本的患者标识是谁，就把值声明在这里，
   * 写盘前统一按值隐去 —— 字段过滤管得住「键叫 patient_ref」，
   * 管不住「值是一串号混在一句人话里」。
   */
  patient_values?: readonly string[];
}

/** 证据句摘要的最大长度：超了截断，保证一行日志不会横跨几屏 */
export const EVIDENCE_SUMMARY_MAX = 200;

/**
 * 一行运行日志的**允许键集合**（白名单）。
 *
 * 十个固定字段 + 出站失败时才有的 `raw_body`。
 * 键集合是逐字核对的：出现白名单外的键即失败 ——
 * 日志是异常清单证据句的出处，多一列就意味着日志与清单对不上。
 */
export const RUN_LOG_KEYS: readonly string[] = [
  'at',
  'level',
  'event',
  'run_id',
  'specimen_no',
  'step_name',
  'error_code',
  'error_class',
  'evidence_span',
  'message',
  'raw_body',
];

/**
 * 证据句摘要：截断到 200 字符，末尾标「已截断」。
 *
 * 摘要不是脱敏 —— 脱敏靠白名单；这里只负责「一行放得下」。
 */
export function summarizeEvidence(text: string | null | undefined): string {
  if (!text) return '';
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= EVIDENCE_SUMMARY_MAX) return flat;
  return `${flat.slice(0, EVIDENCE_SUMMARY_MAX)}…（已截断）`;
}

/** 日志写入器 */
export interface RunLoggerOptions {
  /** 数据根目录；日志落 `<rootDir>/events/run.log.jsonl` */
  rootDir: string;
  /** 可注入时钟（测试用固定时钟，产物可复现） */
  clock?: () => string;
  /** 可选旁路回调（界面实时流用；不影响落盘） */
  sink?: (entry: RunLogEntry) => void;
}

export class RunLogger {
  /** 日志文件路径 */
  readonly filePath: string;

  private readonly clock: () => string;
  private readonly sink: ((entry: RunLogEntry) => void) | undefined;

  constructor(options: RunLoggerOptions) {
    const dir = join(options.rootDir, EVENTS_DIR);
    mkdirSync(dir, { recursive: true });
    this.filePath = join(dir, RUN_LOG_FILE);
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.sink = options.sink;
  }

  /**
   * 写一条日志。
   *
   * 先过白名单再落盘：不在白名单的键直接丢，混进患者标识则**抛错**。
   */
  log(input: RunLogInput): RunLogEntry {
    const raw: Record<string, unknown> = {
      at: input.at ?? this.clock(),
      level: input.level,
      event: input.event,
      run_id: input.run_id ?? '',
      specimen_no: input.specimen_no ?? '',
      step_name: input.step_name ?? '',
      error_code: input.error_code ?? '',
      error_class: input.error_class ?? '',
      evidence_span: summarizeEvidence(input.evidence_span),
      message: input.message ?? '',
    };
    // 原始响应体只在出站失败时带；没有就不加这个键（每行日志字段数保持一致）
    if (input.raw_body) raw.raw_body = input.raw_body;

    // 落盘前按值隐去患者标识（字段过滤管不住「值混在一句人话里」）
    const redacted = stripPatientIdentifiers(raw, input.patient_values ?? []) as Record<
      string,
      unknown
    >;
    const scrubbed = stripToAllowlist(redacted) as unknown as RunLogEntry;
    assertKeysWithin(scrubbed as unknown as Record<string, unknown>, RUN_LOG_KEYS, '运行日志行');
    assertNoPatientIdentifiers(scrubbed as unknown as Record<string, unknown>);

    appendFileSync(this.filePath, `${JSON.stringify(scrubbed)}\n`, 'utf8');
    this.sink?.(scrubbed);
    return scrubbed;
  }

  info(input: Omit<RunLogInput, 'level'>): RunLogEntry {
    return this.log({ ...input, level: 'info' });
  }

  warn(input: Omit<RunLogInput, 'level'>): RunLogEntry {
    return this.log({ ...input, level: 'warn' });
  }

  error(input: Omit<RunLogInput, 'level'>): RunLogEntry {
    return this.log({ ...input, level: 'error' });
  }

  /**
   * 读回日志。
   *
   * 返回解析出来的条目与**读不出来的行数** —— 后者不为 0 说明日志被外部
   * 改过或崩在写一半，得让人看见，不静默吞掉。
   */
  read(): { entries: RunLogEntry[]; skipped_lines: number } {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch {
      return { entries: [], skipped_lines: 0 };
    }
    const entries: RunLogEntry[] = [];
    let skipped_lines = 0;
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(JSON.parse(trimmed) as RunLogEntry);
      } catch {
        skipped_lines += 1;
      }
    }
    return { entries, skipped_lines };
  }
}

/**
 * 由运行事件生成一条日志。
 *
 * 事件流是事实，日志是它的可读投影：同一件事在两处都能查到，
 * 但日志是给人看的（带级别、带摘要），事件流是给机器回放的。
 */
export function entryFromRunEvent(
  event: RunEvent,
  level: LogLevel = 'info',
  extra: { message?: string; specimen_no?: string } = {},
): RunLogInput {
  const payload = event.payload as Record<string, unknown>;
  const str = (key: string): string => {
    const value = payload[key];
    return typeof value === 'string' ? value : '';
  };
  return {
    level,
    event: event.type,
    at: event.at,
    run_id: event.run_id,
    specimen_no: extra.specimen_no ?? '',
    step_name: str('step_name'),
    error_code: str('error_code'),
    error_class: str('error_class'),
    evidence_span: str('evidence_span'),
    message: extra.message ?? `${event.type} @ ${event.at}`,
  };
}
