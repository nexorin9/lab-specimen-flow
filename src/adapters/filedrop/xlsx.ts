import { readZipEntries, ZipError } from './zip.ts';

/**
 * xlsx 读取（最小实现，只读第一个工作表）。
 *
 * xlsx = ZIP 包里装着 XML。这里只解析本产品用得上的那几样：
 *   - `xl/workbook.xml` + `xl/_rels/workbook.xml.rels`：找到第一个工作表；
 *   - `xl/sharedStrings.xml`：共享字符串表；
 *   - `xl/worksheets/sheetN.xml`：单元格与合并区域。
 *
 * **合并单元格按「锚点值填满整个区域」展开** —— 仪器导出表里
 * 「标本号」竖着合并三行（一份标本三个项目）是常态，不展开就会把后两行的标本号读成空。
 */

export class XlsxError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'XlsxError';
    this.code = code;
  }
}

/** 合并区域（1 基行列） */
export interface MergeRange {
  row1: number;
  col1: number;
  row2: number;
  col2: number;
}

export interface XlsxGrid {
  /** 网格：rows[0] 是第 1 行 */
  rows: string[][];
  /** 合并区域原始列表 */
  merges: MergeRange[];
  /** 工作表名 */
  sheet_name: string;
}

/** XML 实体反转义 */
export function xmlUnescape(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 列引用 → 0 基列下标（A→0，AB→27） */
export function columnIndexOf(ref: string): number {
  const letters = /^([A-Z]+)/.exec(ref.toUpperCase());
  if (!letters) return 0;
  let index = 0;
  for (const char of letters[1]) {
    index = index * 26 + (char.charCodeAt(0) - 64);
  }
  return index - 1;
}

/** 单元格引用 → 1 基行号 */
export function rowIndexOf(ref: string): number {
  const match = /(\d+)/.exec(ref);
  return match ? Number(match[1]) : 1;
}

/** 区域引用 `A1:H1` → 合并区域 */
export function parseRangeRef(ref: string): MergeRange | null {
  const parts = ref.split(':');
  if (parts.length !== 2) return null;
  const start = parts[0];
  const end = parts[1];
  return {
    row1: rowIndexOf(start),
    col1: columnIndexOf(start) + 1,
    row2: rowIndexOf(end),
    col2: columnIndexOf(end) + 1,
  };
}

/** 数字单元格格式化：Excel 里 5.4 可能存成 5.4000000000000004 */
export function formatNumeric(raw: string): string {
  const value = Number(raw);
  if (!Number.isFinite(value)) return raw;
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toPrecision(12)));
}

function readAttr(attrs: string, name: string): string | null {
  const match = new RegExp(`${name}="([^"]*)"`).exec(attrs);
  return match ? match[1] : null;
}

/** 解析 sharedStrings.xml → 字符串数组 */
export function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRe.exec(xml)) !== null) {
    const inner = siMatch[1];
    let value = '';
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(inner)) !== null) {
      value += xmlUnescape(tMatch[1]);
    }
    strings.push(value);
  }
  return strings;
}

/** 解析工作表 XML → 网格 + 合并区域 */
export function parseSheetXml(
  xml: string,
  sharedStrings: string[],
): { rows: string[][]; merges: MergeRange[] } {
  const cells: string[][] = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowAttrs = rowMatch[1];
    const rowBody = rowMatch[2];
    const rowNumber = Number(readAttr(rowAttrs, 'r') ?? cells.length + 1);
    const row: string[] = [];
    let cursor = 0;

    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRe.exec(rowBody)) !== null) {
      const attrs = cellMatch[1];
      const body = cellMatch[2] ?? '';
      const ref = readAttr(attrs, 'r');
      const colIndex = ref ? columnIndexOf(ref) : cursor;
      const type = readAttr(attrs, 't');

      let value = '';
      const valueMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
      if (type === 'inlineStr') {
        const isMatch = /<is\b[^>]*>([\s\S]*?)<\/is>/.exec(body);
        if (isMatch) {
          let text = '';
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
          let tMatch: RegExpExecArray | null;
          while ((tMatch = tRe.exec(isMatch[1])) !== null) {
            text += xmlUnescape(tMatch[1]);
          }
          value = text;
        }
      } else if (valueMatch) {
        const raw = xmlUnescape(valueMatch[1]);
        if (type === 's') {
          const index = Number(raw);
          value = sharedStrings[index] ?? '';
        } else if (type === 'b') {
          value = raw === '1' ? 'TRUE' : 'FALSE';
        } else if (type === 'str' || type === 'e') {
          value = raw;
        } else {
          value = formatNumeric(raw);
        }
      }

      row[colIndex] = value;
      cursor = colIndex + 1;
    }

    while (row.length < cells.length + 1) {
      row.push('');
    }
    cells[rowNumber - 1] = row;
  }

  // 补齐中间的空行
  for (let index = 0; index < cells.length; index += 1) {
    if (!cells[index]) cells[index] = [];
  }

  const merges: MergeRange[] = [];
  const mergeRe = /<mergeCell\b[^>]*ref="([^"]+)"[^>]*\/?>/g;
  let mergeMatch: RegExpExecArray | null;
  while ((mergeMatch = mergeRe.exec(xml)) !== null) {
    const range = parseRangeRef(mergeMatch[1]);
    if (range) merges.push(range);
  }

  return { rows: cells, merges };
}

/** 把合并区域按锚点值填满 */
export function expandMergedCells(rows: string[][], merges: MergeRange[]): string[][] {
  const grid = rows.map((row) => [...row]);
  for (const merge of merges) {
    const anchorRow = grid[merge.row1 - 1];
    if (!anchorRow) continue;
    const anchor = anchorRow[merge.col1 - 1] ?? '';
    if (anchor === '') continue;
    for (let row = merge.row1; row <= merge.row2; row += 1) {
      if (!grid[row - 1]) grid[row - 1] = [];
      for (let col = merge.col1; col <= merge.col2; col += 1) {
        grid[row - 1][col - 1] = anchor;
      }
    }
  }
  return grid;
}

/** 找到第一个工作表的 XML 路径 */
export function resolveFirstSheetPath(entries: Map<string, Buffer>): string {
  const workbook = entries.get('xl/workbook.xml');
  const rels = entries.get('xl/_rels/workbook.xml.rels');

  if (workbook) {
    const sheetMatch = /<sheet\b[^>]*\/>/.exec(workbook.toString('utf8'));
    const relId = sheetMatch ? readAttr(sheetMatch[0], 'r:id') : null;
    if (relId && rels) {
      const relsXml = rels.toString('utf8');
      const relRe = /<Relationship\b[^>]*\/>/g;
      let relMatch: RegExpExecArray | null;
      while ((relMatch = relRe.exec(relsXml)) !== null) {
        if (readAttr(relMatch[0], 'Id') === relId) {
          const target = readAttr(relMatch[0], 'Target');
          if (target) {
            const normalized = target.startsWith('/')
              ? target.slice(1)
              : `xl/${target.replace(/^\.\//, '')}`;
            if (entries.has(normalized)) return normalized;
          }
        }
      }
    }
  }

  // 兜底：按文件名找第一个工作表
  const candidates = [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort();
  if (candidates.length > 0) return candidates[0];

  throw new XlsxError('XLSX_NO_SHEET', 'xlsx 里找不到工作表');
}

/** 读工作表名（读不到就用文件名顶上） */
export function resolveSheetName(entries: Map<string, Buffer>, sheetPath: string): string {
  const workbook = entries.get('xl/workbook.xml');
  if (!workbook) return sheetPath;
  const match = /<sheet\b[^>]*\/>/.exec(workbook.toString('utf8'));
  return (match && readAttr(match[0], 'name')) || sheetPath;
}

/**
 * 读 xlsx → 网格。
 *
 * @throws XlsxError / ZipError 文件结构不对时明确报错，不静默返回空表
 */
export function readXlsxGrid(buffer: Buffer): XlsxGrid {
  let entries: Map<string, Buffer>;
  try {
    entries = readZipEntries(buffer);
  } catch (error) {
    if (error instanceof ZipError) {
      throw new XlsxError('XLSX_BAD_ZIP', `xlsx 解包失败：${error.message}`);
    }
    throw error;
  }

  const sheetPath = resolveFirstSheetPath(entries);
  const sheetXml = entries.get(sheetPath);
  if (!sheetXml) {
    throw new XlsxError('XLSX_NO_SHEET', `工作表 ${sheetPath} 读不到`);
  }

  const sharedStrings = entries.has('xl/sharedStrings.xml')
    ? parseSharedStrings(entries.get('xl/sharedStrings.xml')!.toString('utf8'))
    : [];

  const parsed = parseSheetXml(sheetXml.toString('utf8'), sharedStrings);
  const rows = expandMergedCells(parsed.rows, parsed.merges);

  return {
    rows,
    merges: parsed.merges,
    sheet_name: resolveSheetName(entries, sheetPath),
  };
}
