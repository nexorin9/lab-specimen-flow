import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';

import type { NormalizedObservation, ObservationRejection } from '../types.ts';
import { RESULT_STATUS, RETURNABLE_STATUSES } from '../hl7/fields.ts';
import {
  ERROR_CODES,
  FILEDROP_ERROR_CODES,
  missingColumnsReason,
  notFinalReason,
} from '../../core/codes.ts';
import { idempotencyKey, resultVersion } from '../../core/ids.ts';
import { decodeBytes, type DecodeOutcome } from './encoding.ts';
import { resolveColumns, STANDARD_COLUMN_LABELS, type StandardColumn } from './columns.ts';
import { parseDelimitedWithLines } from './csv.ts';
import { readXlsxGrid } from './xlsx.ts';
import { normalizeFileTimestamp } from './time.ts';

/**
 * 仪器导出表投递读取（取数适配层 · 形态 B）。
 *
 * 现场形态：仪器出结果后导表落到共享目录，技术组长把文件拖进窗口，
 * 或者 watcher 捡起目录里的新文件。这条路的难处不在「读表格」，
 * 而在**这份表长什么样全看仪器厂商**：
 *
 *   - 编码：GBK / GB18030 / UTF-8(带 BOM) / 纯 ASCII，逐个候选试解；
 *   - 表头：标题行 + 表头行（有时表头还分两行）、列名各家不同（按别名表映射）；
 *   - 合并单元格：标本号竖着合并三行、一份标本三个项目；
 *   - 脏行：空行、缺标本号的行、Excel 备注行；
 *   - 重复行：同一批导出两次，同一行出现两遍（按幂等键合并）；
 *   - 文件被 Excel 开着，读不了。
 *
 * 处理原则（与 HL7 路径一致）：
 *   **不猜**。列名对不上就报差集；时间认不出来就记告警而不是补一个假时间；
 *   **不丢**。脏行、重复行、合并单元格都有去处，元信息逐条落盘可追回原文。
 */

export class FileDropError extends Error {
  readonly code: string;
  /** 缺列差集（仅 MISSING_COLUMNS 时有值） */
  readonly missing: StandardColumn[];
  constructor(code: string, message: string, missing: StandardColumn[] = []) {
    super(message);
    this.name = 'FileDropError';
    this.code = code;
    this.missing = missing;
  }
}

export interface FileDropOptions {
  /** 读文件字节（可注入，便于测「文件被占用」） */
  readBytes?: (path: string) => Buffer;
}

export interface FileDropSkip {
  /** 原始行号（1 基） */
  row: number;
  /** 跳过原因码 */
  reason: 'blank_row' | 'missing_specimen_no' | 'missing_test_code' | 'missing_result_value';
  /** 中文说明 */
  detail: string;
}

export interface FileDropMeta {
  /** 文件名（来源标记 source_ref） */
  file: string;
  format: 'xlsx' | 'csv';
  /** 判定出的编码标签 */
  decoded_with: string;
  /** 实际用的解码器 */
  decoder: string;
  /** 是否带 BOM */
  bom: boolean;
  /** 解码是否有损 */
  lossy: boolean;
  /** 表头行号（1 基） */
  header_row: number;
  /** 表头占几行 */
  header_span: number;
  /** 工作表名（xlsx 才有） */
  sheet_name: string | null;
  /** 列映射结果 */
  columns: { column: StandardColumn; header: string; index: number }[];
  /** 缺列差集 */
  missing_columns: StandardColumn[];
  /** 认不出来的表头 */
  unknown_headers: string[];
  /** 重复命中的表头 */
  duplicate_headers: string[];
  /** 被跳过的行 */
  skipped_rows: FileDropSkip[];
  /** 按幂等键合并掉的重复行数 */
  merged_duplicates: number;
  /** 合并掉的重复行所在行号 */
  merged_rows: number[];
  /** 被更高版本结果取代的行号（同标本同项目的其他结果版本） */
  superseded_rows: number[];
  /** 空行数 */
  blank_rows: number;
  /** 告警 */
  warnings: string[];
}

export interface FileDropIngestResult {
  observations: NormalizedObservation[];
  meta: FileDropMeta;
}

/**
 * 结果状态别名 → HL7 口径（F/C/P/X/D）。
 *
 * 认不出来的状态**原样保留**：它不在可回传状态里，于是这条结果会被拒判，
 * 带着原值进异常清单 —— 比我们替它猜一个「大概是 F」安全得多。
 */
const STATUS_ALIASES: Record<string, string> = {
  f: RESULT_STATUS.FINAL,
  final: RESULT_STATUS.FINAL,
  已完成: RESULT_STATUS.FINAL,
  完成: RESULT_STATUS.FINAL,
  已审核: RESULT_STATUS.FINAL,
  审核通过: RESULT_STATUS.FINAL,
  已审核最终: RESULT_STATUS.FINAL,
  true: RESULT_STATUS.FINAL,
  c: RESULT_STATUS.CORRECTED,
  corrected: RESULT_STATUS.CORRECTED,
  已更正: RESULT_STATUS.CORRECTED,
  更正: RESULT_STATUS.CORRECTED,
  p: RESULT_STATUS.PRELIMINARY,
  preliminary: RESULT_STATUS.PRELIMINARY,
  初步: RESULT_STATUS.PRELIMINARY,
  初步结果: RESULT_STATUS.PRELIMINARY,
  待审核: RESULT_STATUS.PRELIMINARY,
  未审核: RESULT_STATUS.PRELIMINARY,
  待审: RESULT_STATUS.PRELIMINARY,
  x: RESULT_STATUS.CANNOT_BE_OBTAINED,
  无法获得: RESULT_STATUS.CANNOT_BE_OBTAINED,
  d: RESULT_STATUS.DELETED,
  deleted: RESULT_STATUS.DELETED,
  作废: RESULT_STATUS.DELETED,
  已作废: RESULT_STATUS.DELETED,
  已删除: RESULT_STATUS.DELETED,
};

/** 归一化结果状态；认不出来就原样返回 */
export function normalizeResultStatus(raw: string): string {
  const value = (raw ?? '').trim();
  if (value === '') return '';
  const key = value.replace(/\s+/g, '').toLowerCase();
  return STATUS_ALIASES[key] ?? value;
}

interface Grid {
  rows: string[][];
  /** 每行的物理行号（1 基） */
  lineNumbers: number[];
}

/** 读出来的一行候选（观测 + 行号 + 幂等键） */
interface FileDropCandidate {
  observation: NormalizedObservation;
  row: number;
  idempotency: string;
}

/**
 * 结果状态优先级：已审核最终 > 已审核更正 > 初步 > 无法获得 > 作废。
 * 与 HL7 路径同一套口径，两条取数路对同一份标本的结果才能逐字段相等。
 */
const STATUS_PREFERENCE: readonly string[] = ['F', 'C', 'P', 'X', 'D'];

/** 同标本同项目里挑生效的那条：先按状态优先级，同优先级取靠前那行 */
function pickEffective(candidates: FileDropCandidate[]): FileDropCandidate {
  const sorted = [...candidates].sort((a, b) => {
    const rankA = STATUS_PREFERENCE.indexOf(a.observation.result_status);
    const rankB = STATUS_PREFERENCE.indexOf(b.observation.result_status);
    const safeA = rankA < 0 ? STATUS_PREFERENCE.length : rankA;
    const safeB = rankB < 0 ? STATUS_PREFERENCE.length : rankB;
    if (safeA !== safeB) return safeA - safeB;
    return a.row - b.row;
  });
  return sorted[0];
}

interface HeaderCandidate {
  /** 1 基行号 */
  startRow: number;
  /** 表头占几行 */
  span: number;
  headers: string[];
  score: number;
}

function combineRows(first: string[], second: string[]): string[] {
  const length = Math.max(first.length, second.length);
  const merged: string[] = [];
  for (let index = 0; index < length; index += 1) {
    const a = (first[index] ?? '').trim();
    const b = (second[index] ?? '').trim();
    merged.push(a && b ? `${a}${b}` : a || b);
  }
  return merged;
}

function scoreHeaders(headers: string[]): number {
  return resolveColumns(headers).matched.length;
}

/**
 * 找表头行。
 *
 * 候选：前 20 行里的每一行，以及每一行与下一行拼起来（两行表头，
 * 上行写「结果」、下行写「值」这种）。按命中列数取最优，同分取靠前的那行。
 */
export function findHeaderRow(rows: string[][], limit = 20): HeaderCandidate | null {
  let best: HeaderCandidate | null = null;

  const scan = Math.min(rows.length, limit);
  for (let index = 0; index < scan; index += 1) {
    const single = rows[index] ?? [];
    const candidates: HeaderCandidate[] = [
      { startRow: index + 1, span: 1, headers: single, score: scoreHeaders(single) },
    ];
    if (index + 1 < rows.length) {
      const combined = combineRows(single, rows[index + 1] ?? []);
      candidates.push({
        startRow: index + 1,
        span: 2,
        headers: combined,
        score: scoreHeaders(combined),
      });
    }

    for (const candidate of candidates) {
      if (best === null) {
        best = candidate;
        continue;
      }
      if (candidate.score > best.score) {
        best = candidate;
        continue;
      }
      if (candidate.score === best.score) {
        // 同分时先看表头占几行（单行表头优于「标题行 + 表头行」的拼合），
        // 再看靠前哪一行 —— 免得把标题行当成表头的一部分
        if (candidate.span < best.span) best = candidate;
        else if (candidate.span === best.span && candidate.startRow < best.startRow) best = candidate;
      }
    }
  }

  if (best === null || best.score < 2) return null;
  return best;
}

/** 表格内容的格式嗅探：先看魔数，再看扩展名 */
export function detectFormat(filePath: string, bytes: Buffer): 'xlsx' | 'csv' {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    return 'xlsx';
  }
  const ext = extname(filePath).toLowerCase();
  if (ext === '.xlsx' || ext === '.xlsm') {
    throw new FileDropError(
      FILEDROP_ERROR_CODES.CORRUPT,
      `文件扩展名是 ${ext}，但内容不是 xlsx（ZIP）格式`,
    );
  }
  if (ext === '.csv' || ext === '.txt' || ext === '.tsv') return 'csv';
  if (bytes.length === 0) {
    throw new FileDropError(FILEDROP_ERROR_CODES.CORRUPT, '文件为空');
  }
  // 认不出扩展名：内容不是 ZIP 就按分隔符文本处理
  return 'csv';
}

function readBytesWithDiagnostics(filePath: string, options?: FileDropOptions): Buffer {
  const reader = options?.readBytes ?? ((path: string) => readFileSync(path));
  try {
    return reader(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EBUSY' || code === 'EPERM' || code === 'ETXTBSY') {
      throw new FileDropError(
        FILEDROP_ERROR_CODES.FILE_BUSY,
        `文件被占用，可能正被 Excel 打开：${basename(filePath)}`,
      );
    }
    throw new FileDropError(
      FILEDROP_ERROR_CODES.READ_FAILED,
      `文件读不到：${basename(filePath)}（${code ?? (error as Error).message}）`,
    );
  }
}

/**
 * 读一份仪器导出表 → 规范化观测列表。
 *
 * @param filePath 文件路径
 * @param options 可注入读字节函数（测试「文件被占用」等失败路径用）
 */
export function readFileDrop(filePath: string, options?: FileDropOptions): FileDropIngestResult {
  const bytes = readBytesWithDiagnostics(filePath, options);
  const format = detectFormat(filePath, bytes);
  const decoded = decodeBytes(bytes);

  if (decoded.lossy) {
    // 有损解码：仍继续读，但把告警带出去，让人知道这份表的内容已经不完全可信
    decoded.warnings.push('文件存在无法解码的字节，部分内容可能失真');
  }

  let grid: Grid;
  let sheetName: string | null = null;

  if (format === 'xlsx') {
    const parsed = readXlsxGrid(bytes);
    grid = {
      rows: parsed.rows,
      lineNumbers: parsed.rows.map((_, index) => index + 1),
    };
    sheetName = parsed.sheet_name;
  } else {
    const parsed = parseDelimitedWithLines(decoded.text);
    grid = parsed;
  }

  return ingestFileDropGrid({
    grid,
    file: basename(filePath),
    format,
    decoded,
    sheetName,
  });
}

export interface FileDropGridInput {
  grid: Grid;
  file: string;
  format: 'xlsx' | 'csv';
  decoded: DecodeOutcome;
  sheetName?: string | null;
}

/**
 * 把一张表（网格）转成规范化观测。
 *
 * 与 HL7 路径共用同一份内部结构与同一条规范化管道 ——
 * 四条取数路最终必须产出逐字段相等的 `SpecimenRun`。
 */
export function ingestFileDropGrid(input: FileDropGridInput): FileDropIngestResult {
  const { grid, file, format, decoded } = input;
  const warnings = [...decoded.warnings];
  const skippedRows: FileDropSkip[] = [];
  const observations: NormalizedObservation[] = [];
  const mergedRows: number[] = [];
  let blankRows = 0;

  const header = findHeaderRow(grid.rows);
  if (!header) {
    throw new FileDropError(
      FILEDROP_ERROR_CODES.HEADER_NOT_FOUND,
      `找不到表头行：${file} 前 20 行里没有一行能匹配出已知列名`,
    );
  }

  const resolution = resolveColumns(header.headers);
  if (resolution.missing.length > 0) {
    throw new FileDropError(
      FILEDROP_ERROR_CODES.MISSING_COLUMNS,
      missingColumnsReason(resolution.missing.map((column) => STANDARD_COLUMN_LABELS[column])),
      resolution.missing,
    );
  }

  const mapping = resolution.mapping;
  /** 患者标识列在表里的下标（证据句落盘前要把这一列脱敏） */
  const patientRefColumn = mapping.patient_ref;
  const readCell = (cells: string[], column: StandardColumn): string => {
    const index = mapping[column];
    if (index === undefined) return '';
    return (cells[index] ?? '').trim();
  };

  const candidates: FileDropCandidate[] = [];

  for (let index = header.startRow - 1 + header.span; index < grid.rows.length; index += 1) {
    const cells = grid.rows[index] ?? [];
    const lineNumber = grid.lineNumbers[index] ?? index + 1;

    if (cells.every((cell) => (cell ?? '').trim() === '')) {
      blankRows += 1;
      continue;
    }

    const specimenNo = readCell(cells, 'specimen_no');
    const testCode = readCell(cells, 'test_code');
    const resultValue = readCell(cells, 'result_value');

    if (specimenNo === '') {
      skippedRows.push({
        row: lineNumber,
        reason: 'missing_specimen_no',
        detail: '缺标本号，整行跳过',
      });
      continue;
    }
    if (testCode === '') {
      skippedRows.push({
        row: lineNumber,
        reason: 'missing_test_code',
        detail: `标本 ${specimenNo} 缺项目代码，整行跳过`,
      });
      continue;
    }
    if (resultValue === '') {
      skippedRows.push({
        row: lineNumber,
        reason: 'missing_result_value',
        detail: `标本 ${specimenNo} 项目 ${testCode} 缺结果值，整行跳过`,
      });
      continue;
    }

    // ---- 时间归一化（认不出来就记告警，不补假时间） --------------------------
    const readTime = (column: StandardColumn, label: string): string | null => {
      const raw = readCell(cells, column);
      if (raw === '') return null;
      const iso = normalizeFileTimestamp(raw);
      if (iso === null) {
        warnings.push(`第 ${lineNumber} 行 ${label}「${raw}」无法解析为时间，按空处理`);
        return null;
      }
      return iso;
    };

    const sampledAt = readTime('sampled_at', '采样时间');
    const receivedAt = readTime('received_at', '收样时间');
    const reportedAt = readTime('reported_at', '报告时间');
    const observedAt = readTime('observed_at', '检测时间');

    // ---- 结果状态与拒判 ------------------------------------------------------
    const rawStatus = readCell(cells, 'result_status');
    const resultStatus = normalizeResultStatus(rawStatus);
    const orderResultStatus = resultStatus;

    const rowText = cells
      .map((cell, cellIndex) => {
        const value = (cell ?? '').trim();
        // 证据句是「粘给厂商工程师看的原文行」——患者标识列必须先脱敏，
        // 否则异常清单一转发就把患者编号带出去了
        if (patientRefColumn !== undefined && cellIndex === patientRefColumn && value !== '') {
          return '（已脱敏）';
        }
        return value;
      })
      .join('|')
      .slice(0, 200);
    let rejection: ObservationRejection | null = null;
    if (!RETURNABLE_STATUSES.includes(resultStatus)) {
      rejection = {
        code: ERROR_CODES.RESULT_NOT_FINAL,
        rule_id: 'R7',
        reason: notFinalReason(rawStatus),
        field: '结果状态列',
        value: rawStatus,
        line: lineNumber,
        segment: rowText,
      };
    }

    const version = resultVersion({
      specimen_no: specimenNo,
      test_code: testCode,
      result_value: resultValue,
      observed_at: observedAt,
    });

    const orderNo = readCell(cells, 'order_no');
    const observation: NormalizedObservation = {
      specimen_no: specimenNo,
      order_no: orderNo,
      order_no_secondary: orderNo,
      specimen_no_secondary: specimenNo,
      patient_ref: readCell(cells, 'patient_ref'),
      analyzer_id: readCell(cells, 'analyzer_id'),
      test_code: testCode,
      test_name: readCell(cells, 'test_name'),
      result_value: resultValue,
      unit: readCell(cells, 'unit'),
      ref_range: readCell(cells, 'ref_range'),
      abnormal_flag: readCell(cells, 'abnormal_flag'),
      result_status: resultStatus,
      order_result_status: orderResultStatus,
      sampled_at: sampledAt,
      received_at: receivedAt,
      reported_at: reportedAt,
      observed_at: observedAt,
      ordering_provider: readCell(cells, 'ordering_provider'),
      patient_class: readCell(cells, 'patient_class'),
      visit_no: readCell(cells, 'visit_no'),
      bed_no: readCell(cells, 'bed_no'),
      source: { source_kind: 'filedrop', source_ref: file, source_line_ref: lineNumber },
      superseded_count: 0,
      superseded: [],
      value_index: 0,
      value_count: 1,
      rejection,
    };
    candidates.push({
      observation,
      row: lineNumber,
      idempotency: idempotencyKey(specimenNo, version),
    });
  }

  // ---- 同批次重复行：按幂等键合并 ------------------------------------------
  // 同一批导出两次 → 同一行出现两遍 → 幂等键相同 → 只处理一次。
  const byKey = new Map<string, FileDropCandidate>();
  for (const candidate of candidates) {
    if (byKey.has(candidate.idempotency)) {
      mergedRows.push(candidate.row);
      continue;
    }
    byKey.set(candidate.idempotency, candidate);
  }

  // ---- 同标本同项目的多版结果：取生效的一条，其余记为被取代 ------------------
  // 语义与 HL7 路径一致：先按审核态优先级（F > C > P > X > D），同优先级取靠前那条。
  const groups = new Map<string, FileDropCandidate[]>();
  for (const candidate of byKey.values()) {
    const key = `${candidate.observation.specimen_no}|${candidate.observation.test_code}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(candidate);
    else groups.set(key, [candidate]);
  }

  const effectiveRows = new Set<number>();
  const supersededRows: number[] = [];
  for (const bucket of groups.values()) {
    const effective = pickEffective(bucket);
    effectiveRows.add(effective.row);
    effective.observation.superseded_count = bucket.length - 1;
    effective.observation.superseded = bucket
      .filter((other) => other.row !== effective.row)
      .map((other) => ({
        status: other.observation.result_status,
        result_value: other.observation.result_value,
        observed_at: other.observation.observed_at,
      }));
    for (const other of bucket) {
      if (other.row !== effective.row) supersededRows.push(other.row);
    }
  }
  supersededRows.sort((a, b) => a - b);

  for (const candidate of byKey.values()) {
    if (effectiveRows.has(candidate.row)) observations.push(candidate.observation);
  }

  // ---- 同标本号在表里出现过的申请单号 --------------------------------------
  // 导出表把两张申请单混在一张表里时（同一标本号两行、两张单），
  // 绑定层据此判歧义，绝不自动取第一条。与 HL7 路径同一口径。
  const ordersBySpecimen = new Map<string, Set<string>>();
  for (const observation of observations) {
    const bucket = ordersBySpecimen.get(observation.specimen_no) ?? new Set<string>();
    if (observation.order_no) bucket.add(observation.order_no);
    ordersBySpecimen.set(observation.specimen_no, bucket);
  }
  for (const observation of observations) {
    observation.sibling_order_nos = [...(ordersBySpecimen.get(observation.specimen_no) ?? [])];
  }

  if (mergedRows.length > 0) {
    warnings.push(`同批次重复行按幂等键合并 ${mergedRows.length} 行（第 ${mergedRows.join('、')} 行）`);
  }
  if (supersededRows.length > 0) {
    warnings.push(
      `同标本同项目存在其他结果版本，保留生效那条，被取代 ${supersededRows.length} 行（第 ${supersededRows.join('、')} 行）`,
    );
  }

  const meta: FileDropMeta = {
    file,
    format,
    decoded_with: decoded.decoded_with,
    decoder: decoded.decoder,
    bom: decoded.bom,
    lossy: decoded.lossy,
    header_row: header.startRow,
    header_span: header.span,
    sheet_name: input.sheetName ?? null,
    columns: resolution.matched.map((match) => ({
      column: match.column,
      header: match.header,
      index: match.index,
    })),
    missing_columns: resolution.missing,
    unknown_headers: resolution.unknown_headers,
    duplicate_headers: resolution.duplicate_headers,
    skipped_rows: skippedRows,
    merged_duplicates: mergedRows.length,
    merged_rows: mergedRows,
    superseded_rows: supersededRows,
    blank_rows: blankRows,
    warnings,
  };

  return { observations, meta };
}
