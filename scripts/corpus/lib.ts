/**
 * 合成语料生成器的工具箱。
 *
 * 四件工具，每一件都为「可复现」服务：
 *
 * 1. **确定性随机**（mulberry32）—— 同 seed 同序列，绝不碰 `Math.random`；
 * 2. **GB18030 编码器** —— 现场导出表有 GBK / GB18030 两种编码，
 *    写不出这两种字节就造不出「真脏数据」（前导零被吃掉、生僻字解错）；
 * 3. **确定性 ZIP / xlsx 写入** —— xlsx 就是 ZIP，ZIP 头里带时间戳，
 *    不固定住就两次跑出两个哈希，「同 seed 产物一致」这条验收就废了；
 * 4. **SHA-256** —— manifest 要能自证「这批产物就是这一份」。
 *
 * 这里**没有任何产品逻辑**：产品模块（`src/adapters/`）是只读的，
 * 生成器只负责造出产品读得懂的原料。
 */
import { createHash } from 'node:crypto';
import { deflateRawSync, crc32 as zlibCrc32 } from 'node:zlib';

/* ------------------------------------------------------------------ *
 * 确定性随机
 * ------------------------------------------------------------------ */

/** 确定性随机源 */
export interface Rng {
  /** [0,1) 的下一个数 */
  next(): number;
  /** [min, max] 闭区间整数 */
  int(min: number, max: number): number;
  /** 从数组里取一个 */
  pick<T>(items: readonly T[]): T;
  /** 以给定概率返回 true */
  bool(probability: number): boolean;
  /** 洗牌（Fisher–Yates，就地） */
  shuffle<T>(items: T[]): T[];
}

/**
 * mulberry32：32 位状态的确定性伪随机数发生器。
 *
 * 选它是因为**短且没有状态迁移** —— 同一 seed 在任何 Node 版本上跑出来的序列一致，
 * 语料因此可以跨机复现（换台机器重跑，产物还是那一份）。
 */
export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rng: Rng = {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T,
    bool: (probability: number) => next() < probability,
    shuffle: <T,>(items: T[]): T[] => {
      for (let index = items.length - 1; index > 0; index -= 1) {
        const swap = Math.floor(next() * (index + 1));
        const tmp = items[index] as T;
        items[index] = items[swap] as T;
        items[swap] = tmp;
      }
      return items;
    },
  };
  return rng;
}

/* ------------------------------------------------------------------ *
 * GB18030 编码
 * ------------------------------------------------------------------ */

/** 码点 → 字节序列 */
type GbByteMap = Map<number, Buffer>;

let twoByteMap: GbByteMap | null = null;
let fourByteMap: GbByteMap | null = null;

/**
 * 建「双字节区」反查表：GBK / GB18030 的 2 字节区（首字节 0x81–0xFE，次字节 0x40–0xFE）。
 *
 * 做法是**拿解码器反推**：把 2 字节空间里每一种字节组合都丢给 GB18030 解码器，
 * 解出哪个码点就登记哪条字节。约 2.4 万条，几十毫秒。
 *
 * 为什么不用现成的编码器：Node 只有 UTF-8 的 `TextEncoder`，
 * 而检验科的老仪器导出的正是 GBK / GB18030 —— 不自己写就没有这类原料。
 */
function buildTwoByteMap(): GbByteMap {
  const map: GbByteMap = new Map();
  const decoder = new TextDecoder('gb18030');
  const bytes = Buffer.alloc(2);
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      if (trail === 0x7f) continue;
      bytes[0] = lead;
      bytes[1] = trail;
      const decoded = decoder.decode(bytes);
      // 注意：补充平面字符在 JS 里占两个 UTF-16 码元，所以用码点数而不是 length 判
      if ([...decoded].length !== 1) continue;
      const point = decoded.codePointAt(0) as number;
      if (point === 0xfffd) continue;
      if (map.has(point)) continue;
      map.set(point, Buffer.from([lead, trail]));
    }
  }
  return map;
}

/**
 * 建「四字节区」反查表：GB18030 相对 GBK 多出来的 4 字节序列
 * （首字节 0x81–0xFE，第二字节 0x30–0x39，第三字节 0x81–0xFE，第四字节 0x30–0x39）。
 *
 * 约 158 万种组合，逐个解码要一百多毫秒 —— 只在真的要写 GB 系文件时才建。
 * 补充平面（生僻字，如 U+20000）就落在这个区，是「老仪器导出表里有生僻字」的来源。
 */
function buildFourByteMap(): GbByteMap {
  const map: GbByteMap = new Map();
  const decoder = new TextDecoder('gb18030');
  const bytes = Buffer.alloc(4);
  for (let l1 = 0x81; l1 <= 0xfe; l1 += 1) {
    for (let d1 = 0x30; d1 <= 0x39; d1 += 1) {
      for (let l2 = 0x81; l2 <= 0xfe; l2 += 1) {
        for (let d2 = 0x30; d2 <= 0x39; d2 += 1) {
          bytes[0] = l1;
          bytes[1] = d1;
          bytes[2] = l2;
          bytes[3] = d2;
          const decoded = decoder.decode(bytes);
          if ([...decoded].length !== 1) continue;
          const point = decoded.codePointAt(0) as number;
          if (point === 0xfffd) continue;
          if (map.has(point)) continue;
          map.set(point, Buffer.from([l1, d1, l2, d2]));
        }
      }
    }
  }
  return map;
}

/** GB18030 编码器 */
export interface Gb18030Encoder {
  /** 编码一段文本；遇到编不出来的字符直接抛错（不静默替换成问号） */
  encode(text: string): Buffer;
  /** 这个字符能不能编出来 */
  canEncode(char: string): boolean;
  /** 某个码点的字节序列（编不出来返回 null） */
  bytesOf(char: string): Buffer | null;
}

/** 取（或建）GB18030 编码器 */
export function createGb18030Encoder(): Gb18030Encoder {
  const encoder: Gb18030Encoder = {
    canEncode: (char: string) => encoder.bytesOf(char) !== null,
    bytesOf: (char: string): Buffer | null => {
      const points = [...char];
      if (points.length !== 1) return null;
      const point = points[0]!.codePointAt(0) as number;
      if (point < 0x80) return Buffer.from([point]);
      twoByteMap ??= buildTwoByteMap();
      fourByteMap ??= buildFourByteMap();
      // 双字节优先：BMP 里的字先按 GBK 写，只有 GBK 编不出的才走 4 字节
      return twoByteMap.get(point) ?? fourByteMap.get(point) ?? null;
    },
    encode: (text: string): Buffer => {
      const out: number[] = [];
      for (const char of text) {
        const bytes = encoder.bytesOf(char);
        if (!bytes) {
          const point = char.codePointAt(0) as number;
          throw new Error(
            `字符 U+${point.toString(16).toUpperCase().padStart(4, '0')}（${char}）无法用 GB18030 编码`,
          );
        }
        for (const byte of bytes) out.push(byte);
      }
      return Buffer.from(out);
    },
  };
  return encoder;
}

/* ------------------------------------------------------------------ *
 * 确定性 ZIP / xlsx
 * ------------------------------------------------------------------ */

/** ZIP 里的一项 */
export interface ZipEntryInput {
  /** 条目名（ZIP 内路径，用 / 分隔） */
  name: string;
  /** 内容 */
  data: Buffer;
}

/** 固定的 DOS 时间：2026-12-09 08:00:00（ZIP 头里带时间戳，不固定住哈希就不稳定） */
const DOS_TIME = (8 << 11) | (0 << 5) | 0;
/** 固定的 DOS 日期：2026-12-09 */
const DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 9;

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;

/**
 * 写一个 ZIP（xlsx 就是 ZIP）。
 *
 * 只用两种压缩方式：deflate（8）与存储（0）—— 都是确定性的，
 * 同样的输入永远得到同样的字节。
 */
export function buildZip(entries: readonly ZipEntryInput[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = entry.data;
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = zlibCrc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

/** 合并区域（1 基行列，与产品读 xlsx 的口径一致） */
export interface XlsxMerge {
  row1: number;
  col1: number;
  row2: number;
  col2: number;
}

/** 列下标 → 列名（0 → A，26 → AA） */
export function columnRef(index: number): string {
  let value = index;
  let letters = '';
  do {
    letters = String.fromCharCode(65 + (value % 26)) + letters;
    value = Math.floor(value / 26) - 1;
  } while (value >= 0);
  return letters;
}

/** XML 转义 */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 写一个最小 xlsx（单工作表、内联字符串）。
 *
 * 用**内联字符串**（`t="inlineStr"`）而不是共享字符串表：少一个部件、
 * 少一处可能漂移的地方，产品侧的 xlsx 读取器两种都认。
 */
export function buildXlsx(
  rows: readonly (readonly string[])[],
  options: { sheetName: string; merges?: readonly XlsxMerge[] },
): Buffer {
  const sheetData = rows
    .map((row, rowIndex) => {
      const cells = row
        .map((value, colIndex) => {
          const ref = `${columnRef(colIndex)}${rowIndex + 1}`;
          return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
        })
        .join('');
      return `<row r="${rowIndex + 1}">${cells}</row>`;
    })
    .join('');

  const merges = options.merges ?? [];
  const mergeXml =
    merges.length > 0
      ? `<mergeCells count="${merges.length}">${merges
          .map(
            (merge) =>
              `<mergeCell ref="${columnRef(merge.col1 - 1)}${merge.row1}:${columnRef(merge.col2 - 1)}${merge.row2}"/>`,
          )
          .join('')}</mergeCells>`
      : '';

  const sheetXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetData>${sheetData}</sheetData>${mergeXml}</worksheet>`;

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '</Types>';

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets><sheet name="${escapeXml(options.sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
    '</workbook>';

  const workbookRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '</Relationships>';

  return buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRels, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheetXml, 'utf8') },
  ]);
}

/* ------------------------------------------------------------------ *
 * 哈希
 * ------------------------------------------------------------------ */

/** SHA-256（十六进制） */
export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}
