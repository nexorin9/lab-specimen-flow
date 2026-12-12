/**
 * 《标本流转异常清单》导出 —— 本产品的主产出。
 *
 * 质控岗要拿走的就这一份文件：早交班时念一遍，周质控会时按仪器分组看一遍，
 * 会后可能还要发给厂商工程师。所以它必须同时满足三件事：
 *
 * 1. **字段固定**（白名单 12 列）：科室之间拿同一张表对账，列不能各表各的；
 * 2. **不带患者可识别明细**：姓名、住院号、身份证、patient_ref 一律不出现
 *    —— 清单会进微信群、邮件附件、飞检材料；
 * 3. **每条都能核对**：失败类别配证据句、置信度、重试次数、等待时长、来源行号，
 *    拿到就能问「凭什么这么说」。
 *
 * 两种格式（CSV / XLSX）**字段完全一致**：Excel 里排序筛选用 XLSX，
 * 微信里贴给同事用 CSV，两边看到的列一样，不会「这边有那边没有」。
 *
 * 与界面抽屉里那个兜底 CSV 的区别：抽屉那份是**排查用**的（多带来源文件与
 * 错误码两列，给厂商工程师看）；本模块出的这份是**正式产物**，字段固定 12 列，
 * 进交班会与质控会。
 */
import { assertKeysWithin, assertNoPatientIdentifiers } from '../core/allowlist.ts';
import { sourcePointerText } from '../core/source-text.ts';
import { filterAnomalyRows, filterTextOf, type AnomalyFilter } from '../ui/anomaly-list.ts';
import { UNKNOWN_TEXT } from '../ui/copy.ts';
import type { AnomalyRow } from '../ui/types.ts';
import { buildXlsx, type CellValue } from './xlsx-writer.ts';
import { buildTraceability, type TraceabilityEntry } from './traceability.ts';

/** 清单标题（CSV / XLSX 的第一行都用它） */
export const ANOMALY_LIST_TITLE = '《标本流转异常清单》';

/** 导出列定义：白名单的唯一出处 */
export type AnomalyColumnKind = 'text' | 'int' | 'float';

export interface AnomalyExportColumn {
  /** 行对象的键 */
  key: string;
  /** 表头（院内中文说法） */
  label: string;
  /** 取值形态：文本 / 整数 / 小数 */
  kind: AnomalyColumnKind;
  /** 列宽（字符数） */
  width: number;
}

/**
 * 白名单：13 列，一列不多一列不少。
 *
 * 列名一律用科室里已经在说的说法（「等待时长」「重试次数」「失败证据句」），
 * 不用英文列名 —— 交班会时没人会念 `evidence_span`。
 *
 * 「来源定位」与「来源行号」是**两件事**：前者是给人看的一句话
 * （「export-main.csv 第 47 行」，直接粘给厂商工程师），
 * 后者是给 Excel 排序用的整数。少了前者，拿到清单的人还得自己拼文件名与行号。
 */
export const ANOMALY_EXPORT_COLUMNS: readonly AnomalyExportColumn[] = [
  { key: 'specimen_no', label: '标本号', kind: 'text', width: 20 },
  { key: 'analyzer_id', label: '仪器号', kind: 'text', width: 14 },
  { key: 'test_name', label: '项目名', kind: 'text', width: 14 },
  { key: 'step_name', label: '当前步骤', kind: 'text', width: 14 },
  { key: 'state', label: '状态', kind: 'text', width: 14 },
  { key: 'category_label', label: '失败类别', kind: 'text', width: 20 },
  { key: 'evidence_span', label: '失败证据句', kind: 'text', width: 44 },
  { key: 'attempts', label: '重试次数', kind: 'int', width: 10 },
  { key: 'waiting_text', label: '等待时长', kind: 'text', width: 12 },
  { key: 'receipt_no', label: '回执号', kind: 'text', width: 16 },
  { key: 'source_location', label: '来源定位', kind: 'text', width: 34 },
  { key: 'source_line_ref', label: '来源行号', kind: 'int', width: 10 },
  { key: 'confidence', label: '失败类别置信度', kind: 'float', width: 14 },
] as const;

/** 白名单键集合（落盘前逐行核对用） */
export const ANOMALY_EXPORT_FIELD_KEYS: readonly string[] = ANOMALY_EXPORT_COLUMNS.map(
  (column) => column.key,
);

/** 表头（CSV / XLSX 共用同一份） */
export const ANOMALY_EXPORT_HEADERS: readonly string[] = ANOMALY_EXPORT_COLUMNS.map(
  (column) => column.label,
);

/** 导出的一行：键与白名单一一对应 */
export interface AnomalyExportRow {
  specimen_no: string;
  analyzer_id: string;
  test_name: string;
  step_name: string;
  state: string;
  category_label: string;
  evidence_span: string;
  attempts: number;
  waiting_text: string;
  receipt_no: string;
  /** 来源定位：文件 + 行号（点不回去时带「来源不可回溯」标记） */
  source_location: string;
  source_line_ref: number;
  /** 失败类别置信度 0–1；模型没给结论时为 null（写占位符，不写 0 冒充） */
  confidence: number | null;
}

/** 导出筛选条件：仪器 / 失败类别 / 时间窗，三项都可为空 */
export interface AnomalyExportFilter extends AnomalyFilter {
  /** 时间窗起（含）；ISO 8601 */
  from?: string | null;
  /** 时间窗止（含）；ISO 8601 */
  to?: string | null;
}

/** 导出元信息：写进文件头，事后追查这份清单怎么筛出来的 */
export interface AnomalyExportMeta {
  /** 生成时刻（ISO 8601） */
  generated_at: string;
  /** 筛选条件的人话描述 */
  filter_text: string;
  /** 本次导出的条数 */
  total: number;
  /** 筛选前的异常总条数 */
  source_total: number;
  /** 因缺失败时刻而落不进时间窗、被排除的条数 */
  excluded_no_time: number;
}

/** 筛选结果 + 排除计数 */
export interface AnomalyExportSelection {
  rows: AnomalyRow[];
  excluded_no_time: number;
}

/**
 * 按条件筛选异常清单。
 *
 * 仪器与失败类别两条件复用界面抽屉的同一套判定（`filterAnomalyRows`），
 * 保证「界面上筛出来的」与「导出来的」是同一批条目 —— 两边口径不一致，
 * 交班会上的数字就会被质疑。
 *
 * 时间窗按**失败时刻**筛；缺失败时刻的条目落不进时间窗，
 * 这部分单独计数（`excluded_no_time`），**不静默丢掉**。
 */
export function selectAnomalyRows(
  rows: AnomalyRow[],
  filter: AnomalyExportFilter = {},
): AnomalyExportSelection {
  const base = filterAnomalyRows(rows, {
    analyzer_id: filter.analyzer_id ?? null,
    category_key: filter.category_key ?? null,
  });

  const from = filter.from ? Date.parse(filter.from) : null;
  const to = filter.to ? Date.parse(filter.to) : null;
  const hasWindow = from !== null || to !== null;

  if (!hasWindow) {
    return { rows: base, excluded_no_time: 0 };
  }

  const kept: AnomalyRow[] = [];
  let excluded = 0;
  for (const row of base) {
    const at = row.failed_at ? Date.parse(row.failed_at) : Number.NaN;
    if (!Number.isFinite(at)) {
      excluded += 1;
      continue;
    }
    if (from !== null && at < from) continue;
    if (to !== null && at > to) continue;
    kept.push(row);
  }
  return { rows: kept, excluded_no_time: excluded };
}

/** 筛选条件的人话描述（仪器 · 失败类别 · 时间窗） */
export function anomalyFilterText(filter: AnomalyExportFilter, rows: AnomalyRow[]): string {
  const parts: string[] = [];
  const base = filterTextOf(
    { analyzer_id: filter.analyzer_id ?? null, category_key: filter.category_key ?? null },
    rows,
  );
  if (base && base !== '全部') parts.push(base);
  if (filter.from || filter.to) {
    parts.push(`时间窗 ${filter.from ?? '不限'} ~ ${filter.to ?? '不限'}`);
  }
  return parts.length > 0 ? parts.join(' · ') : '全部';
}

/** 组装元信息 */
export function buildAnomalyExportMeta(options: {
  generated_at: string;
  filter: AnomalyExportFilter;
  selected: AnomalyRow[];
  source_total: number;
  excluded_no_time: number;
}): AnomalyExportMeta {
  return {
    generated_at: options.generated_at,
    filter_text: anomalyFilterText(options.filter, options.selected),
    total: options.selected.length,
    source_total: options.source_total,
    excluded_no_time: options.excluded_no_time,
  };
}

/**
 * 小数的规范文本。
 *
 * CSV 与 XLSX 必须**逐格相等**：CSV 里写「0.80」、XLSX 里存 0.8，
 * 两边读出来就不一样了。所以小数统一按「先定到两位小数、再取规范文本」处理：
 * 定精度在数值侧做一次（两边共用同一个数），文本按这个数的规范写法出。
 */
function canonicalDecimalText(value: number): string {
  return String(Number(value.toFixed(2)));
}

/**
 * 单元格取值（文本形态）。
 *
 * 缺值一律写占位符「—」，**不写 0 冒充**：
 * 「置信度 0.00」会被读成「模型很确定地说不知道」。
 */
export function cellText(row: AnomalyExportRow, column: AnomalyExportColumn): string {
  switch (column.key) {
    case 'attempts':
      return String(row.attempts);
    case 'source_line_ref':
      return row.source_line_ref > 0 ? String(row.source_line_ref) : UNKNOWN_TEXT;
    case 'confidence':
      return row.confidence === null ? UNKNOWN_TEXT : canonicalDecimalText(row.confidence);
    default: {
      const value = (row as unknown as Record<string, unknown>)[column.key];
      if (value === null || value === undefined || value === '') return UNKNOWN_TEXT;
      return String(value);
    }
  }
}

/** 单元格取值（xlsx 形态）：整数与小数仍是数字，Excel 里能直接排序求和 */
export function cellValue(row: AnomalyExportRow, column: AnomalyExportColumn): CellValue {
  switch (column.key) {
    case 'attempts':
      return row.attempts;
    case 'source_line_ref':
      return row.source_line_ref > 0 ? row.source_line_ref : UNKNOWN_TEXT;
    case 'confidence':
      // 与 CSV 同一个数（定到两位小数），两边读出来才逐格相等
      return row.confidence === null ? UNKNOWN_TEXT : Number(canonicalDecimalText(row.confidence));
    default:
      return cellText(row, column);
  }
}

/**
 * 清单行 → 导出行（**只取白名单里的键**）。
 *
 * 两道闸：
 * 1. **键白名单**：行里出现白名单外的键直接抛错（不是悄悄丢掉 ——
 *    悄悄丢掉就没人知道清单少了一列）；
 * 2. **值检查**：出现姓名 / 住院号 / 身份证 / patient_ref 直接抛错
 *    （`assertNoPatientIdentifiers`），宁可导出失败也不发出去。
 *
 * 「来源定位」列的取值来自**可回溯结论**（`traces`）：
 * 核对过就写「文件名 第 N 行」；材料不在原处就写
 * 「文件名 第 N 行（来源不可回溯）」——**不静默给空**。
 * 没有给 `traces` 时按来源标记如实写出指向，但不断言能不能点回去。
 */
export function toAnomalyExportRows(
  rows: AnomalyRow[],
  traces?: ReadonlyMap<string, TraceabilityEntry>,
): AnomalyExportRow[] {
  return rows.map((row) => {
    const trace = traces?.get(row.key);
    const out: Record<string, unknown> = {
      specimen_no: row.specimen_no,
      analyzer_id: row.analyzer_id,
      test_name: row.test_name,
      step_name: row.step_name ?? UNKNOWN_TEXT,
      state: row.state,
      category_label: row.category_label,
      evidence_span: row.evidence_span ?? UNKNOWN_TEXT,
      attempts: row.attempts,
      waiting_text: row.waiting_text,
      receipt_no: row.receipt_no ?? UNKNOWN_TEXT,
      source_location:
        trace?.location_text ??
        row.source_location ??
        sourcePointerText(row.source_ref, row.source_line_ref),
      source_line_ref: row.source_line_ref,
      confidence: row.confidence,
    };

    assertKeysWithin(out, ANOMALY_EXPORT_FIELD_KEYS, '《标本流转异常清单》导出行');
    assertNoPatientIdentifiers(out);

    return out as unknown as AnomalyExportRow;
  });
}

/** 单元格里的换行会撑破「一行一条」的约定，统一压成空格 */
function flattenCell(text: string): string {
  return text.replace(/\r\n|\r|\n/g, ' ');
}

/** CSV 单元格转义：含逗号 / 引号 / 换行的字段加引号并把引号翻倍 */
function csvCell(value: string): string {
  const flat = flattenCell(value);
  if (/[",\n\r]/.test(flat)) return `"${flat.replace(/"/g, '""')}"`;
  return flat;
}

/** 元信息四行（CSV 与 XLSX 共用同一批文案，行号也对齐） */
function metaLines(meta: AnomalyExportMeta): string[] {
  return [
    ANOMALY_LIST_TITLE,
    `生成时刻：${meta.generated_at}`,
    `筛选条件：${meta.filter_text}`,
    `导出条数：${meta.total}（筛选前异常 ${meta.source_total} 条）`,
  ];
}

/**
 * 导出行 → CSV 文本。
 *
 * 结构：4 行元信息（井号注释）+ 1 行表头 + N 行明细。
 * **一条异常一行** —— 证据句里的换行会被压成空格，不占额外行。
 */
export function renderAnomalyCsv(rows: AnomalyExportRow[], meta: AnomalyExportMeta): string {
  const lines: string[] = [];
  for (const line of metaLines(meta)) lines.push(`# ${line}`);
  lines.push(ANOMALY_EXPORT_HEADERS.join(','));

  for (const row of rows) {
    lines.push(ANOMALY_EXPORT_COLUMNS.map((column) => csvCell(cellText(row, column))).join(','));
  }

  return `${lines.join('\n')}\n`;
}

/** 解析一行 CSV（支持引号包裹与引号翻倍） */
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (inQuotes) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      continue;
    }
    if (char === ',') {
      cells.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current);
  return cells;
}

/** CSV 解析结果 */
export interface ParsedAnomalyCsv {
  /** 元信息（键值对，来自井号注释行） */
  meta: Record<string, string>;
  /** 表头 */
  headers: string[];
  /** 明细行 */
  rows: string[][];
}

/**
 * CSV 文本 → 结构（回环解析）。
 *
 * 导出出去的 CSV 必须能被自己读回来 —— 否则「导出的清单」和「程序里的清单」
 * 就是两份东西，对不上账也查不出原因。
 */
export function parseAnomalyCsv(text: string): ParsedAnomalyCsv {
  const body = text.startsWith('﻿') ? text.slice(1) : text;
  const lines = body.split(/\r\n|\r|\n/).filter((line) => line.length > 0);

  const meta: Record<string, string> = {};
  let headers: string[] = [];
  const rows: string[][] = [];

  for (const line of lines) {
    if (line.startsWith('#')) {
      const content = line.slice(1).trim();
      const separator = content.indexOf('：');
      if (separator > 0) {
        meta[content.slice(0, separator)] = content.slice(separator + 1).trim();
      } else {
        meta[content] = '';
      }
      continue;
    }
    const cells = parseCsvLine(line);
    if (headers.length === 0) {
      headers = cells;
      continue;
    }
    rows.push(cells);
  }

  return { meta, headers, rows };
}

/**
 * 导出行 → xlsx 字节。
 *
 * 行结构与 CSV 完全一致（元信息 4 行 + 表头 1 行 + 明细 N 行），
 * 表头加粗并冻结，列宽按内容估。
 */
export function renderAnomalyXlsx(rows: AnomalyExportRow[], meta: AnomalyExportMeta): Buffer {
  const table: CellValue[][] = [];

  for (const line of metaLines(meta)) table.push([line]);
  table.push([...ANOMALY_EXPORT_HEADERS]);
  for (const row of rows) {
    table.push(ANOMALY_EXPORT_COLUMNS.map((column) => cellValue(row, column)));
  }

  return buildXlsx({
    rows: table,
    sheetName: '标本流转异常清单',
    columnWidths: ANOMALY_EXPORT_COLUMNS.map((column) => column.width),
    headerRows: 5,
  });
}

/** 导出结果 */
export interface AnomalyExportResult {
  /** 导出用的行（白名单形态） */
  rows: AnomalyExportRow[];
  /** 元信息 */
  meta: AnomalyExportMeta;
  /** CSV 文本 */
  csv: string;
  /** xlsx 字节 */
  xlsx: Buffer;
}

/**
 * 一次导出：筛选 → 白名单 → 两种格式。
 *
 * 两种格式共用同一批行与同一份元信息，**字段必然一致**。
 *
 * `material_roots` 给了就去核对原文（把「来源定位」写成核对过的定位串）；
 * 不给就按来源标记如实写出指向、但标明「未核对原文」——
 * 两者都不假装核过。
 */
export function exportAnomalyList(options: {
  rows: AnomalyRow[];
  filter?: AnomalyExportFilter;
  generated_at?: string;
  /** 来源材料根目录（仪器投递目录 / 报文归档目录） */
  material_roots?: readonly string[];
  /** 已核对好的可回溯结论（不给则按 material_roots 现算） */
  traces?: ReadonlyMap<string, TraceabilityEntry>;
}): AnomalyExportResult {
  const filter = options.filter ?? {};
  const generatedAt = options.generated_at ?? new Date().toISOString();

  const selected = selectAnomalyRows(options.rows, filter);
  const meta = buildAnomalyExportMeta({
    generated_at: generatedAt,
    filter,
    selected: selected.rows,
    source_total: options.rows.length,
    excluded_no_time: selected.excluded_no_time,
  });
  const traces =
    options.traces ??
    buildTraceability(
      selected.rows.map((row) => ({
        key: row.key,
        source_kind: row.source_kind ?? 'filedrop',
        source_ref: row.source_ref,
        source_line_ref: row.source_line_ref,
      })),
      { material_roots: options.material_roots ?? [] },
    );
  const exportRows = toAnomalyExportRows(selected.rows, traces);

  return {
    rows: exportRows,
    meta,
    csv: renderAnomalyCsv(exportRows, meta),
    xlsx: renderAnomalyXlsx(exportRows, meta),
  };
}
