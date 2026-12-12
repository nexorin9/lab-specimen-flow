/**
 * 最小 xlsx 生成器（**产品代码**：异常清单要能直接被 Excel 打开）。
 *
 * xlsx 就是「一个 ZIP 包里装着几个 XML」。本模块按 OOXML 的最小可用子集拼一个
 * 真实文件：
 *
 * ```
 * [Content_Types].xml          内容类型清单
 * _rels/.rels                  包级关系
 * xl/workbook.xml              工作簿（工作表清单 + 工作表名）
 * xl/_rels/workbook.xml.rels   工作簿级关系（工作表 / 样式 / 共享字符串）
 * xl/styles.xml                样式（表头加粗）
 * xl/sharedStrings.xml         共享字符串表
 * xl/worksheets/sheet1.xml     工作表（列宽 / 冻结窗格 / 单元格）
 * ```
 *
 * 与 `src/adapters/filedrop/xlsx.ts`（**读** xlsx）是一对：
 * 本模块写出来的文件能被那个读取器读回，测试就是拿它当「对拍裁判」——
 * 写出去的东西必须能被自己的读取器原样读回来，才算真的 xlsx，
 * 而不是「看着像 xlsx 的 ZIP」。
 *
 * 为什么不用第三方库：院内装机常是离线环境，多一个依赖就多一份装不上的风险；
 * 本产品只需要「一张表 + 表头加粗 + 列宽 + 冻结首行」，自己拼反而更可控。
 */
import { deflateRawSync } from 'node:zlib';

/** 错误码：拼 xlsx 失败时给出的可判定原因 */
export const XLSX_WRITE_ERROR_CODES = {
  /** 行里出现了非字符串 / 非数字的单元格 */
  CELL_TYPE_INVALID: 'XLSX_CELL_TYPE_INVALID',
  /** 行不是数组 */
  ROW_SHAPE_INVALID: 'XLSX_ROW_SHAPE_INVALID',
  /** 工作表名非法（Excel 不接受 \ / ? * [ ] :） */
  SHEET_NAME_INVALID: 'XLSX_SHEET_NAME_INVALID',
} as const;

export class XlsxWriteError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'XlsxWriteError';
    this.code = code;
  }
}

/** CRC32（ZIP 目录项要用） */
function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntryInput {
  name: string;
  data: Buffer;
  /** 是否用 deflate 压缩（默认压） */
  deflate?: boolean;
}

/**
 * 拼一个 ZIP 包。
 *
 * 存盘格式与 Excel 自己写出来的一致：本地文件头 + 中央目录 + 中央目录结束记录。
 */
function buildZip(entries: ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuffer = Buffer.from(entry.name, 'utf8');
    const useDeflate = entry.deflate !== false;
    const payload = useDeflate ? deflateRawSync(entry.data) : entry.data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // 解压所需版本
    local.writeUInt16LE(0, 6); // 通用标志
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // 修改时间
    local.writeUInt16LE(0x0021, 12); // 修改日期（1980-01-01）
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuffer, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // 生成版本（UNIX / 3.0）
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt16LE(0, 30); // 额外字段长度
    central.writeUInt16LE(0, 32); // 注释长度
    central.writeUInt16LE(0, 34); // 磁盘号
    central.writeUInt16LE(0, 36); // 内部属性
    central.writeUInt32LE(0, 38); // 外部属性
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuffer);
    offset += local.length + nameBuffer.length + payload.length;
  }

  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

/** XML 实体转义 */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 0 基列下标 → 列字母（A / AB / BA） */
export function columnLetters(index: number): string {
  let letters = '';
  let n = index + 1;
  while (n > 0) {
    const remainder = (n - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/** 单元格的值：字符串或数字 */
export type CellValue = string | number;

/** 一张表的规格 */
export interface XlsxSheetSpec {
  /** 表格内容（第一行是表头） */
  rows: CellValue[][];
  /** 工作表名（Excel 不接受 \ / ? * [ ] :） */
  sheetName?: string;
  /** 每列宽度（字符数）；缺省按内容长度估 */
  columnWidths?: number[];
  /** 表头占几行（这几行加粗并参与冻结） */
  headerRows?: number;
}

/** Excel 不接受的工作表名字符 */
const INVALID_SHEET_NAME = /[\\/?*[\]:]/;

function sheetNameOf(spec: XlsxSheetSpec): string {
  const name = spec.sheetName ?? 'Sheet1';
  if (name.length === 0 || INVALID_SHEET_NAME.test(name)) {
    throw new XlsxWriteError(
      XLSX_WRITE_ERROR_CODES.SHEET_NAME_INVALID,
      `工作表名「${name}」含 Excel 不接受的字符`,
    );
  }
  return name;
}

/** 数字单元格：只接受有限数（NaN / Infinity 一律当字符串处理） */
function isNumericCell(value: CellValue): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 列宽：按内容估（中文按 2 个字符宽算），上限 60 */
function estimateWidths(rows: CellValue[][]): number[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((value, index) => {
      const text = typeof value === 'number' ? String(value) : value;
      // 中文与全角字符占两列宽
      let width = 0;
      for (const char of text) {
        width += char.charCodeAt(0) > 0x2e80 ? 2 : 1;
      }
      widths[index] = Math.max(widths[index] ?? 0, width);
    });
  }
  return widths.map((width) => Math.min(Math.max(width + 2, 8), 60));
}

/**
 * 生成一个真实 ZIP 结构的 xlsx。
 *
 * @throws XlsxWriteError 单元格类型不对或工作表名非法时明确报错
 */
export function buildXlsx(spec: XlsxSheetSpec): Buffer {
  const sheetName = sheetNameOf(spec);
  const headerRows = Math.max(0, spec.headerRows ?? 1);

  if (!Array.isArray(spec.rows)) {
    throw new XlsxWriteError(XLSX_WRITE_ERROR_CODES.ROW_SHAPE_INVALID, 'rows 不是数组');
  }

  // 共享字符串表：文本单元格走这里（Excel 的默认做法）
  const shared: string[] = [];
  const sharedIndex = new Map<string, number>();
  const textCell = (value: string): number => {
    let index = sharedIndex.get(value);
    if (index === undefined) {
      index = shared.length;
      shared.push(value);
      sharedIndex.set(value, index);
    }
    return index;
  };

  const rowXml = spec.rows
    .map((row, rowIndex) => {
      if (!Array.isArray(row)) {
        throw new XlsxWriteError(
          XLSX_WRITE_ERROR_CODES.ROW_SHAPE_INVALID,
          `第 ${rowIndex + 1} 行不是数组`,
        );
      }
      const cells = row
        .map((value, colIndex) => {
          if (value === '' || value === null || value === undefined) return '';
          if (typeof value !== 'string' && typeof value !== 'number') {
            throw new XlsxWriteError(
              XLSX_WRITE_ERROR_CODES.CELL_TYPE_INVALID,
              `第 ${rowIndex + 1} 行第 ${colIndex + 1} 列不是字符串或数字`,
            );
          }
          const ref = `${columnLetters(colIndex)}${rowIndex + 1}`;
          if (isNumericCell(value)) {
            return `<c r="${ref}"><v>${value}</v></c>`;
          }
          return `<c r="${ref}" t="s"><v>${textCell(value)}</v></c>`;
        })
        .join('');
      const style = rowIndex < headerRows ? ' s="1"' : '';
      return `<row r="${rowIndex + 1}"${style}>${cells}</row>`;
    })
    .join('');

  const widths = spec.columnWidths ?? estimateWidths(spec.rows);
  const colsXml =
    widths.length > 0
      ? `<cols>${widths
          .map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`)
          .join('')}</cols>`
      : '';

  // 冻结：表头行往下滚动时表头不动
  const paneXml =
    headerRows > 0
      ? `<pane ySplit="${headerRows}" topLeftCell="A${headerRows + 1}" activePane="bottomLeft" state="frozen"/>` +
        `<selection pane="bottomLeft" activeCell="A${headerRows + 1}" sqref="A${headerRows + 1}"/>`
      : '';

  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetViews><sheetView workbookViewId="0">${paneXml}</sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="16.5"/>` +
    colsXml +
    `<sheetData>${rowXml}</sheetData>` +
    `</worksheet>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
    `</workbook>`;

  const workbookRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
    `</Relationships>`;

  const sharedXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">` +
    shared.map((value) => `<si><t xml:space="preserve">${escapeXml(value)}</t></si>`).join('') +
    `</sst>`;

  // 样式：0 = 常规，1 = 表头（加粗）
  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="2">` +
    `<font><sz val="11"/><name val="Microsoft YaHei"/><family val="2"/></font>` +
    `<font><b/><sz val="11"/><name val="Microsoft YaHei"/><family val="2"/></font>` +
    `</fonts>` +
    `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="2">` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
    `</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `</styleSheet>`;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const entries: ZipEntryInput[] = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8'), deflate: false },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRelsXml, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
    { name: 'xl/sharedStrings.xml', data: Buffer.from(sharedXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml, 'utf8') },
  ];

  return buildZip(entries);
}
