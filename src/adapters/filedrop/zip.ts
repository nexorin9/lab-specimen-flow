import { inflateRawSync } from 'node:zlib';

/**
 * 最小 ZIP 读取器（只读，不写）。
 *
 * xlsx 就是一个 ZIP 包（`PK\x03\x04`）里装着若干 XML。
 *
 * 为什么自己写而不用第三方库：
 *   - 这个产品要打包成 Electron 桌面应用，多一个带原生依赖的解析库就多一份打包风险；
 *   - 本产品只需要「按名字取出一个条目」，不需要编辑、加密、ZIP64 这些能力；
 *   - 少一个依赖 = 少一个供应链面（院内信息科对这点敏感）。
 *
 * 支持：存储（method 0）与 deflate（method 8）两种压缩方式，UTF-8 文件名。
 * 不支持：加密、ZIP64、多卷归档 —— 遇到时明确报错，不静默返回空。
 */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

export class ZipError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

export interface ZipEntry {
  name: string;
  data: Buffer;
  /** 压缩方式：0 = 存储，8 = deflate */
  method: number;
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 0xffff - 22);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

/**
 * 读出 ZIP 里的全部条目。
 *
 * @throws ZipError 结构不对、加密条目、ZIP64 一律明确报错
 */
export function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  if (buffer.length < 22) {
    throw new ZipError('ZIP_TOO_SHORT', '文件太小，不是一个 ZIP 包');
  }
  const eocd = findEndOfCentralDirectory(buffer);
  if (eocd < 0) {
    throw new ZipError('ZIP_NO_EOCD', '找不到 ZIP 中央目录结束标记，文件可能已损坏');
  }

  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);

  if (centralOffset === 0xffffffff || centralSize === 0xffffffff) {
    throw new ZipError('ZIP64_UNSUPPORTED', '本产品暂不支持 ZIP64 归档');
  }
  if (centralOffset + centralSize > buffer.length) {
    throw new ZipError('ZIP_CORRUPT', 'ZIP 中央目录越界，文件可能已损坏');
  }

  const entries = new Map<string, Buffer>();
  let cursor = centralOffset;

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length) {
      throw new ZipError('ZIP_CORRUPT', 'ZIP 中央目录条目被截断');
    }
    if (buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new ZipError('ZIP_CORRUPT', `ZIP 中央目录条目签名不对（第 ${index + 1} 项）`);
    }

    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    let compressedSize = buffer.readUInt32LE(cursor + 20);
    let uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    let localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);

    if (flags & 0x0001) {
      throw new ZipError('ZIP_ENCRYPTED', `条目 ${name} 是加密的，本产品不解密`);
    }
    if (localOffset === 0xffffffff || compressedSize === 0xffffffff) {
      throw new ZipError('ZIP64_UNSUPPORTED', `条目 ${name} 使用了 ZIP64，本产品暂不支持`);
    }

    cursor += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith('/')) {
      // 目录条目，跳过
      continue;
    }

    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new ZipError('ZIP_CORRUPT', `条目 ${name} 的本地文件头签名不对`);
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;

    if (compressedSize === 0 && uncompressedSize > 0) {
      // 流式写入（data descriptor）：本地头里没写长度，按剩余长度解压
      compressedSize = buffer.length - dataStart;
    }
    if (dataStart + compressedSize > buffer.length) {
      throw new ZipError('ZIP_CORRUPT', `条目 ${name} 的数据区越界`);
    }

    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) {
      entries.set(name, Buffer.from(raw));
    } else if (method === 8) {
      try {
        entries.set(name, inflateRawSync(raw));
      } catch (error) {
        throw new ZipError('ZIP_INFLATE_FAILED', `条目 ${name} 解压失败：${(error as Error).message}`);
      }
    } else {
      throw new ZipError('ZIP_UNSUPPORTED_METHOD', `条目 ${name} 用了不支持的压缩方式（${method}）`);
    }
  }

  return entries;
}
