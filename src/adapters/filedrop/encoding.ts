/**
 * 仪器导出表的编码探测与解码。
 *
 * 现场真相：同一间检验科，5–8 个型号的仪器导出表编码都不一样 ——
 * 老机器导 GBK，新机器导 GB18030，工作站导 UTF-8（有的还带 BOM），
 * 偶尔还有一张纯 ASCII 的。读错编码的后果不是「乱码不好看」，
 * 而是**标本号里少一位前导零、姓名变成问号**，后面所有判定都跟着错。
 *
 * 因此这里做两件事：
 *   1. **逐个候选试解**，并把最终用的是哪个编码记进 `decoded_with`（落盘，进异常清单元信息）；
 *   2. **无损性显式判定** —— 解出替换字符（U+FFFD）就说「有损」，不装作读对了。
 *
 * GBK 与 GB18030 的 2 字节区映射表有差异，但**字节区间完全相同**，
 * 靠字节范围无法区分二者。本产品的判定口径是：
 *   - 出现合法的 GB18030 **4 字节序列** → `gb18030`；
 *   - 否则按 2 字节 GBK 解读 → `gbk`（GBK 是 GB18030 的子集，按 GB18030 解码器解 2 字节序列结果一致）。
 * 这条口径写在这里，是为了让事后有人问「为什么这批文件记成 gbk」时答得上来。
 */

/** 文件编码标签（落盘到 out 产物与异常清单元信息） */
export type FileEncoding =
  | 'utf-8'
  | 'utf-16le'
  | 'utf-16be'
  | 'ascii'
  | 'gb18030'
  | 'gbk'
  | 'gb18030-lossy';

export interface DecodeOutcome {
  /** 解码后的正文 */
  text: string;
  /** 判定出的编码标签 */
  decoded_with: FileEncoding;
  /** 实际用于解码的 TextDecoder 标签 */
  decoder: string;
  /** 试解过的候选（按尝试顺序） */
  candidates: FileEncoding[];
  /** 是否带 BOM（BOM 已在解码时剥掉） */
  bom: boolean;
  /** 是否无损（正文里出现替换字符即为有损） */
  lossy: boolean;
  /** 提示（编码层面的告警） */
  warnings: string[];
}

/** GB 系双字节的首字节范围 */
const GB_LEAD_MIN = 0x81;
const GB_LEAD_MAX = 0xfe;

/** GB 系双字节的次字节范围：0x40–0x7E 与 0x80–0xFE（0x30–0x39 是 ASCII 数字，不是次字节） */
function isGbTrail(byte: number): boolean {
  return (byte >= 0x40 && byte <= 0x7e) || (byte >= 0x80 && byte <= 0xfe);
}

/** GB18030 四字节序列的第二、四字节：ASCII 数字 0x30–0x39 */
function isGbDigit(byte: number): boolean {
  return byte >= 0x30 && byte <= 0x39;
}

export interface GbScanResult {
  /** 是否扫到合法的 GB18030 四字节序列 */
  four_byte_found: boolean;
  /** 扫到的第一个非法字节位置（-1 表示整份文件结构合法） */
  invalid_at: number;
  /** 是否因长度不足而截断 */
  truncated: boolean;
}

/**
 * 按 GB 系编码对齐地扫一遍字节流。
 *
 * 「对齐」是关键：从头按「ASCII 一字节 / GB 双字节 / GB18030 四字节」逐个消费，
 * 于是**合法的 GBK 文件里不会出现四字节误判** —— 双字节次字节不可能是 0x30–0x39，
 * 那些位置只会作为 ASCII 数字被单独消费掉。
 */
export function scanGbFamily(bytes: Uint8Array): GbScanResult {
  let pos = 0;
  let fourByteFound = false;

  while (pos < bytes.length) {
    const lead = bytes[pos];
    if (lead < 0x80) {
      pos += 1;
      continue;
    }
    if (lead < GB_LEAD_MIN || lead > GB_LEAD_MAX) {
      return { four_byte_found: fourByteFound, invalid_at: pos, truncated: false };
    }

    const second = bytes[pos + 1];
    if (second === undefined) {
      return { four_byte_found: fourByteFound, invalid_at: -1, truncated: true };
    }

    // 四字节：首字节 + 数字 + 首字节 + 数字（第二字节是数字，所以不可能被当成双字节消费）
    if (
      isGbDigit(second) &&
      bytes[pos + 2] !== undefined &&
      bytes[pos + 3] !== undefined &&
      bytes[pos + 2] >= GB_LEAD_MIN &&
      bytes[pos + 2] <= GB_LEAD_MAX &&
      isGbDigit(bytes[pos + 3])
    ) {
      fourByteFound = true;
      pos += 4;
      continue;
    }

    // 双字节
    if (isGbTrail(second)) {
      pos += 2;
      continue;
    }

    return { four_byte_found: fourByteFound, invalid_at: pos, truncated: false };
  }

  return { four_byte_found: fourByteFound, invalid_at: -1, truncated: false };
}

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  if (bytes.length < prefix.length) return false;
  return prefix.every((byte, index) => bytes[index] === byte);
}

/** 纯 ASCII（每个字节都 < 0x80） */
export function isPureAscii(bytes: Uint8Array): boolean {
  for (const byte of bytes) {
    if (byte >= 0x80) return false;
  }
  return true;
}

/**
 * 解码一段文件字节。
 *
 * 判定顺序：BOM → 纯 ASCII → UTF-8 严格试解 → GB 系（带结构扫描）→ 有损兜底。
 */
export function decodeBytes(bytes: Uint8Array): DecodeOutcome {
  const candidates: FileEncoding[] = [];

  if (bytes.length === 0) {
    return {
      text: '',
      decoded_with: 'ascii',
      decoder: 'utf-8',
      candidates: [],
      bom: false,
      lossy: false,
      warnings: ['文件为空'],
    };
  }

  // ---- BOM ----------------------------------------------------------------
  if (startsWith(bytes, [0xef, 0xbb, 0xbf])) {
    candidates.push('utf-8');
    return {
      text: new TextDecoder('utf-8').decode(bytes.subarray(3)),
      decoded_with: 'utf-8',
      decoder: 'utf-8',
      candidates,
      bom: true,
      lossy: false,
      warnings: [],
    };
  }
  if (startsWith(bytes, [0xff, 0xfe])) {
    candidates.push('utf-16le');
    return {
      text: new TextDecoder('utf-16le').decode(bytes.subarray(2)),
      decoded_with: 'utf-16le',
      decoder: 'utf-16le',
      candidates,
      bom: true,
      lossy: false,
      warnings: [],
    };
  }
  if (startsWith(bytes, [0xfe, 0xff])) {
    candidates.push('utf-16be');
    return {
      text: new TextDecoder('utf-16be').decode(bytes.subarray(2)),
      decoded_with: 'utf-16be',
      decoder: 'utf-16be',
      candidates,
      bom: true,
      lossy: false,
      warnings: [],
    };
  }

  // ---- 纯 ASCII 兜底 ------------------------------------------------------
  if (isPureAscii(bytes)) {
    candidates.push('ascii');
    return {
      text: new TextDecoder('utf-8').decode(bytes),
      decoded_with: 'ascii',
      decoder: 'utf-8',
      candidates,
      bom: false,
      lossy: false,
      warnings: [],
    };
  }

  // ---- UTF-8 严格试解 ------------------------------------------------------
  candidates.push('utf-8');
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return {
      text,
      decoded_with: 'utf-8',
      decoder: 'utf-8',
      candidates,
      bom: false,
      lossy: false,
      warnings: [],
    };
  } catch {
    // 继续试 GB 系
  }

  // ---- GB 系 --------------------------------------------------------------
  candidates.push('gb18030', 'gbk');
  const scan = scanGbFamily(bytes);
  if (scan.invalid_at >= 0) {
    const text = new TextDecoder('gb18030').decode(bytes);
    return {
      text,
      decoded_with: 'gb18030-lossy',
      decoder: 'gb18030',
      candidates,
      bom: false,
      lossy: true,
      warnings: [
        `文件含 GB 系列无法解析的字节（第 ${scan.invalid_at + 1} 字节起），已按有损方式读取`,
      ],
    };
  }

  const label: FileEncoding = scan.four_byte_found ? 'gb18030' : 'gbk';
  const warnings: string[] = [];
  if (scan.truncated) {
    warnings.push('文件末尾字节不完整（疑似导出中断）');
  }
  if (!scan.four_byte_found) {
    warnings.push('未扫到 GB18030 四字节序列，按 GBK 口径解读（两者双字节区结果一致）');
  }

  try {
    const text = new TextDecoder('gb18030', { fatal: true }).decode(bytes);
    return {
      text,
      decoded_with: label,
      decoder: 'gb18030',
      candidates,
      bom: false,
      lossy: false,
      warnings,
    };
  } catch {
    const text = new TextDecoder('gb18030').decode(bytes);
    return {
      text,
      decoded_with: 'gb18030-lossy',
      decoder: 'gb18030',
      candidates,
      bom: false,
      lossy: true,
      warnings: [...warnings, 'GB 系列解码出现替换字符，内容可能已失真'],
    };
  }
}

/** 把一段已解码的正文按行切开（去掉行尾空白，丢掉末尾空行） */
export function splitLines(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line, index, all) => !(index === all.length - 1 && line === ''));
}
