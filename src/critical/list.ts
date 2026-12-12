import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { decodeBytes } from '../adapters/filedrop/encoding.ts';
import { parseDelimitedWithLines } from '../adapters/filedrop/csv.ts';

/**
 * 院内危急值清单加载。
 *
 * **为什么必须读院内清单**：危急值阈值不是行业统一值 —— 血钾危急值上限
 * 各院不一样，儿科和成人还不一样。所以「什么算危急」只能以**本院清单**为准。
 *
 * **依据**：国卫医发〔2018〕8 号《医疗质量安全核心制度要点》第十四条 危急值报告制度
 * （二）2：「医疗机构应当制定可能危及患者生命的各项检查、检验结果危急值清单并定期调整。」
 *
 * **三条硬纪律**：
 *
 * 1. **清单不可用就不出判定** —— 读不到、解析不了、没覆盖这个项目，
 *    一律判「阈值来源缺失」，**绝不按经验阈值猜**。猜出来的阈值最坏的结果是
 *    让人以为这条已经按本院口径判过了。
 * 2. **清单要版本化** —— 每条危急值记录都写一行「当时按哪一版清单判的」，
 *    事后追责、事后复盘才知道该拿哪一版去对。
 * 3. **清单本身是现场文件** —— 科室用 Excel 维护，列名各家写法不同、
 *    编码可能是 GB18030，所以列名走别名表、编码走探测，不猜不硬编。
 */

/** 危急值清单加载错误码（清单**文件层**的错误，与判定层的 `CRITICAL_ERROR_CODES` 分开） */
export const CRITICAL_LIST_ERROR_CODES = {
  /** 环境变量未配置清单路径 */
  MISSING: 'CRITICAL_LIST_MISSING',
  /** 路径配了但文件不存在 */
  NOT_FOUND: 'CRITICAL_LIST_NOT_FOUND',
  /** 文件读不了（权限不足等） */
  READ_FAILED: 'CRITICAL_LIST_READ_FAILED',
  /** 文件能读但解析不出表头 / 列名对不上 */
  PARSE_FAILED: 'CRITICAL_LIST_PARSE_FAILED',
  /** 解析出来了但一条可用条目都没有 */
  EMPTY: 'CRITICAL_LIST_EMPTY',
} as const;

export type CriticalListErrorCode = (typeof CRITICAL_LIST_ERROR_CODES)[keyof typeof CRITICAL_LIST_ERROR_CODES];

/**
 * 清单里的一条危急值项目。
 *
 * 字段与 `tests/gold/cases.jsonl` 里人工标注用的 `critical_list` 条目同形，
 * 便于金标准对拍时逐字段比。
 */
export interface CriticalValueEntry {
  /** 项目代码（院内项目代码，与 OBX-3 第一组件同域） */
  test_code: string;
  /** 项目名称（院内叫法） */
  test_name: string;
  /** 危急值下限（低于即危急）；null = 该项目只设上限 */
  low: number | null;
  /** 危急值上限（高于即危急）；null = 该项目只设下限 */
  high: number | null;
  /** 单位（与结果单位同域才可比） */
  unit: string;
  /** 该条所属的清单版本（行内版本优先，回落到清单版本） */
  version: string;
  /** 制定科室 */
  source: string;
  /** 下限的比较算子（默认 `<=`；文件里写 `<` 则用严格小于） */
  low_op: '<' | '<=';
  /** 上限的比较算子（默认 `>=`；文件里写 `>` 则用严格大于） */
  high_op: '>' | '>=';
}

/** 加载好的院内危急值清单 */
export interface CriticalValueList {
  /** 清单版本行（写进每条危急值记录） */
  version: string;
  /** 制定科室 */
  source: string;
  /** 清单文件名（回溯「当时用的是哪份文件」） */
  file_ref: string;
  /** 文件编码（现场清单常是 GB18030，写错了会读出乱码） */
  decoded_with: string;
  /** 加载时刻 */
  loaded_at: string;
  /** 条目 */
  entries: CriticalValueEntry[];
}

/** 加载结果：失败时带错误码与中文理由（直接进异常清单） */
export interface CriticalListLoadResult {
  ok: boolean;
  list: CriticalValueList | null;
  error_code: CriticalListErrorCode | null;
  reason: string;
  /** 文件编码（成功时） */
  decoded_with: string | null;
}

/**
 * 清单里的一条项目阈值（通用行形态）。
 *
 * 院内清单不一定只以 Excel 文件形式存在 —— HIS 接口、只读视图、
 * 科室自维护的对照表都能给出同样形状的行。所以「行」是通用入口，
 * 文件只是其中一种来源。
 */
export interface CriticalValueRow {
  /** 项目代码 */
  test_code: string;
  /** 项目名称（院内叫法） */
  test_name?: string;
  /** 危急值下限（低于即危急）；null = 该项目只设上限 */
  low?: number | null;
  /** 危急值上限（高于即危急）；null = 该项目只设下限 */
  high?: number | null;
  /** 单位 */
  unit?: string;
  /** 该条所属的清单版本 */
  version?: string;
  /** 制定科室 */
  source?: string;
}

/**
 * 由清单行组装成清单对象。
 *
 * 用途：清单来自接口 / 视图 / 夹具时走这条路；文件来源走 `loadCriticalValueList`。
 * 上下限都没有的行**跳过**（不猜阈值），跳过的条数在结果里如实写明。
 *
 * 口径与文件加载保持一致：出来的是同一种 `CriticalValueList`，
 * 判定层分不出「清单是文件来的还是接口来的」—— 分不出来才对。
 */
export function criticalValueListFromRows(
  rows: readonly CriticalValueRow[],
  meta?: {
    version?: string;
    source?: string;
    file_ref?: string;
    decoded_with?: string;
    loaded_at?: string;
  },
): CriticalListLoadResult {
  const entries: CriticalValueEntry[] = [];
  const skipped: string[] = [];

  for (const row of rows) {
    const testCode = (row.test_code ?? '').trim();
    if (testCode === '') continue;
    const low = row.low ?? null;
    const high = row.high ?? null;
    if (low === null && high === null) {
      skipped.push(`${testCode}（上下限都不是数值）`);
      continue;
    }
    entries.push({
      test_code: testCode,
      test_name: row.test_name ?? '',
      low,
      high,
      unit: row.unit ?? '',
      version: row.version ?? meta?.version ?? '未标版本',
      source: row.source ?? meta?.source ?? '',
      low_op: '<=',
      high_op: '>=',
    });
  }

  if (entries.length === 0) {
    return {
      ok: false,
      list: null,
      error_code: CRITICAL_LIST_ERROR_CODES.EMPTY,
      reason: `院内危急值清单里没有一条可用条目${skipped.length > 0 ? `（${skipped.length} 行被跳过：${skipped.join('、')}）` : ''}，阈值来源缺失`,
      decoded_with: meta?.decoded_with ?? null,
    };
  }

  const list: CriticalValueList = {
    version: meta?.version ?? entries[0].version,
    source: meta?.source ?? entries[0].source,
    file_ref: meta?.file_ref ?? '（院内接口 / 视图）',
    decoded_with: meta?.decoded_with ?? 'utf-8',
    loaded_at: meta?.loaded_at ?? new Date().toISOString(),
    entries,
  };

  return {
    ok: true,
    list,
    error_code: null,
    reason: `已加载院内危急值清单 ${list.version}（${entries.length} 条，${list.file_ref}）`,
    decoded_with: list.decoded_with,
  };
}

/** 清单路径的环境变量位 */
export const CRITICAL_LIST_ENV = 'LAB_CRITICAL_LIST';

/**
 * 列名别名表：科室用 Excel 维护清单，列名各写各的。
 *
 * 归一化口径：去空白、转小写、全角括号转半角、中文标点去掉。
 */
const COLUMN_ALIASES: Record<string, readonly string[]> = {
  test_code: ['项目代码', '代码', '项目编码', '检验代码', '项目code', 'testcode', 'itemcode'],
  test_name: ['项目名称', '名称', '项目名', 'testname'],
  low: ['危急值下限', '下限', '低值', '危急低值', 'low', 'lower', '下限值'],
  high: ['危急值上限', '上限', '高值', '危急高值', 'high', 'upper', '上限值'],
  unit: ['单位', 'unit', '计量单位'],
  version: ['清单版本', '版本', 'version', '版本号'],
  source: ['来源', '制定科室', 'source', '科室'],
};

/** 必需列：至少要有项目代码，且上下限至少有一个 */
const REQUIRED_COLUMNS = ['test_code'] as const;

/** 归一化列名（去空白 + 小写 + 去标点） */
function normalizeHeader(raw: string): string {
  return raw
    .replace(/[（）()【】\[\]]/g, '')
    .replace(/[\s　]/g, '')
    .replace(/[:：]/g, '')
    .toLowerCase();
}

const ALIAS_INDEX: Map<string, string> = (() => {
  const index = new Map<string, string>();
  for (const [column, aliases] of Object.entries(COLUMN_ALIASES)) {
    index.set(normalizeHeader(column), column);
    for (const alias of aliases) {
      index.set(normalizeHeader(alias), column);
    }
  }
  return index;
})();

/** 解析一个阈值单元格：`2.8` / `>=2.8` / `<2.8` / 空 → null */
function parseThreshold(raw: string): { value: number; op: '<' | '<=' | '>' | '>=' } | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const match = /^(>=|<=|>|<|=)?\s*(-?\d+(?:\.\d+)?)$/.exec(trimmed);
  if (!match) return null;
  const value = Number(match[2]);
  if (!Number.isFinite(value)) return null;
  const op = match[1] ?? '=';
  if (op === '>') return { value, op: '>' };
  if (op === '<') return { value, op: '<' };
  if (op === '=') return { value, op: '>=' };
  return { value, op: '>=' };
}

/** 元信息行：`# 清单版本: 危急值清单 v2026-03` */
function readMeta(lines: readonly string[]): { version: string; source: string } {
  let version = '';
  let source = '';
  for (const line of lines) {
    if (!line.startsWith('#')) continue;
    const body = line.replace(/^#\s*/, '');
    const match = /^([^:：]+)[:：]\s*(.+)$/.exec(body);
    if (!match) continue;
    const key = normalizeHeader(match[1]);
    const value = match[2].trim();
    if (key.includes('版本')) version = value;
    else if (key.includes('科室') || key.includes('来源')) source = value;
  }
  return { version, source };
}

/**
 * 加载院内危急值清单。
 *
 * 路径优先取参数，其次取环境变量 `LAB_CRITICAL_LIST`。
 * **任何一步失败都不抛异常**，而是返回带错误码与中文理由的结果 ——
 * 清单读不到是一个**常态**（科室还没配），不是一个崩溃。
 */
export function loadCriticalValueList(options?: {
  path?: string;
  env?: Record<string, string | undefined>;
  now?: string;
}): CriticalListLoadResult {
  const env = options?.env ?? process.env;
  const path = (options?.path ?? env[CRITICAL_LIST_ENV] ?? '').trim();

  if (path === '') {
    return {
      ok: false,
      list: null,
      error_code: CRITICAL_LIST_ERROR_CODES.MISSING,
      reason: `院内危急值清单未配置（环境变量 ${CRITICAL_LIST_ENV} 为空），阈值来源缺失`,
      decoded_with: null,
    };
  }

  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {
        ok: false,
        list: null,
        error_code: CRITICAL_LIST_ERROR_CODES.NOT_FOUND,
        reason: `院内危急值清单文件不存在：${path}，阈值来源缺失`,
        decoded_with: null,
      };
    }
    return {
      ok: false,
      list: null,
      error_code: CRITICAL_LIST_ERROR_CODES.READ_FAILED,
      reason: `院内危急值清单读取失败：${path}（${code ?? '未知错误'}），阈值来源缺失`,
      decoded_with: null,
    };
  }

  const decoded = decodeBytes(bytes);
  const { rows, lineNumbers } = parseDelimitedWithLines(decoded.text);

  // 元信息行（# 开头）与空行先剔掉，剩下的第一行当表头
  const metaLines = decoded.text
    .split(/\r\n|\r|\n/)
    .filter((line) => line.trim().startsWith('#'));
  const meta = readMeta(metaLines);

  let headerIndex = -1;
  const headerMap = new Map<number, string>();
  for (let i = 0; i < rows.length; i += 1) {
    const cells = rows[i].map((cell) => cell.trim());
    if (cells.every((cell) => cell === '')) continue;
    const mapped = new Map<number, string>();
    cells.forEach((cell, columnIndex) => {
      const column = ALIAS_INDEX.get(normalizeHeader(cell));
      if (column) mapped.set(columnIndex, column);
    });
    // 表头判定看的是**映射后的标准列名**，不是列序号
    if (Array.from(mapped.values()).includes('test_code')) {
      headerIndex = i;
      for (const [columnIndex, column] of mapped) headerMap.set(columnIndex, column);
      break;
    }
  }

  if (headerIndex < 0) {
    return {
      ok: false,
      list: null,
      error_code: CRITICAL_LIST_ERROR_CODES.PARSE_FAILED,
      reason: `院内危急值清单解析失败：${path} 找不到含「项目代码」的表头行，阈值来源缺失`,
      decoded_with: decoded.decoded_with,
    };
  }

  const missing = REQUIRED_COLUMNS.filter((column) => !Array.from(headerMap.values()).includes(column));
  if (missing.length > 0) {
    return {
      ok: false,
      list: null,
      error_code: CRITICAL_LIST_ERROR_CODES.PARSE_FAILED,
      reason: `院内危急值清单解析失败：${path} 缺必需列 ${missing.join('、')}（按别名表也匹配不上，不猜列），阈值来源缺失`,
      decoded_with: decoded.decoded_with,
    };
  }

  const entries: CriticalValueEntry[] = [];
  const skipped: string[] = [];

  for (let i = headerIndex + 1; i < rows.length; i += 1) {
    const cells = rows[i];
    const row = new Map<string, string>();
    for (const [columnIndex, column] of headerMap) {
      row.set(column, (cells[columnIndex] ?? '').trim());
    }
    const testCode = (row.get('test_code') ?? '').trim();
    if (testCode === '') continue;

    const low = parseThreshold(row.get('low') ?? '');
    const high = parseThreshold(row.get('high') ?? '');
    if (!low && !high) {
      skipped.push(`第 ${lineNumbers[i] ?? i + 1} 行 ${testCode}（上下限都不是数值）`);
      continue;
    }

    entries.push({
      test_code: testCode,
      test_name: row.get('test_name') ?? '',
      low: low?.value ?? null,
      high: high?.value ?? null,
      unit: row.get('unit') ?? '',
      version: row.get('version') || meta.version || '未标版本',
      source: row.get('source') || meta.source || '',
      low_op: low?.op === '<' ? '<' : '<=',
      high_op: high?.op === '>' ? '>' : '>=',
    });
  }

  if (entries.length === 0) {
    return {
      ok: false,
      list: null,
      error_code: CRITICAL_LIST_ERROR_CODES.EMPTY,
      reason: `院内危急值清单里没有一条可用条目：${path}${skipped.length > 0 ? `（${skipped.length} 行被跳过）` : ''}，阈值来源缺失`,
      decoded_with: decoded.decoded_with,
    };
  }

  const list: CriticalValueList = {
    version: meta.version || entries[0].version,
    source: meta.source || entries[0].source,
    file_ref: basename(path),
    decoded_with: decoded.decoded_with,
    loaded_at: options?.now ?? new Date().toISOString(),
    entries,
  };

  return {
    ok: true,
    list,
    error_code: null,
    reason: `已加载院内危急值清单 ${list.version}（${entries.length} 条，${list.file_ref}）`,
    decoded_with: decoded.decoded_with,
  };
}

/**
 * 清单版本行 —— 写进每条危急值记录的那一行。
 *
 * 事后回溯「当时按哪一版清单判的」靠的就是它，所以**不能为空**：
 * 为空时调用方应当按「阈值来源缺失」处理。
 */
export function thresholdSourceOf(list: CriticalValueList | null | undefined): string {
  if (!list) return '';
  const version = list.version.trim();
  if (version === '') return '';
  const source = list.source.trim();
  return source === '' ? version : `${version}（${source}）`;
}

/** 在清单里按项目代码找条目（大小写与空白不敏感） */
export function findCriticalEntry(
  list: CriticalValueList | null | undefined,
  testCode: string,
): CriticalValueEntry | null {
  if (!list) return null;
  const wanted = testCode.trim().toUpperCase();
  if (wanted === '') return null;
  for (const entry of list.entries) {
    if (entry.test_code.trim().toUpperCase() === wanted) return entry;
  }
  return null;
}
