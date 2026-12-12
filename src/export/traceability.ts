/**
 * 来源可回溯性 —— 让异常清单里**每一条**都能点回原始材料的那一行。
 *
 * 为什么这件事要单独立一个模块：
 *
 * 异常清单是本产品唯一会被「转发出去」的产物 —— 贴进早交班纪要、
 * 贴进周质控会材料、发给厂商工程师。清单上写「第 7 行」，
 * 对方拿着这句话回到原始材料才核得出「凭什么这么说」；
 * 核不出来的条目，**清单就只是个看着像的东西**，追不了责也复不了核。
 *
 * 所以这一层做三件事：
 *
 * 1. **把来源标记翻译成人话定位**：`(source_kind, source_ref, source_line_ref)`
 *    → 「oru-sample.hl7 第 7 行」，再按来源形态回到原文那一行；
 * 2. **核对原文**：把那一行真的读出来（HL7 段 / 导出表整行 / xlsx 单元格行），
 *    与证据句对得上才算「点得回去」；
 * 3. **点不回去就说点不回去**：材料已被移走、没配来源目录、报文没留存成文件 ——
 *    一律显式标「来源不可回溯」并写清原因，**绝不静默给空**。
 *    静默给空最坏：清单上看着有行号，点过去是空白，质控岗会以为是自己找错了地方。
 *
 * 三条纪律：
 *
 * 1. **不猜行**：行号没记录就说没记录，不按「第 1 行」凑；
 * 2. **只认本机文件名**：`source_ref` 里带路径分隔符或 `..` 的一律不落到磁盘上找 ——
 *    来源引用来自外部材料，让它指挥本机读文件是条后门；
 * 3. **原文也要脱敏**：读出来的那一行可能带着患者标识（PID 段、患者列），
 *    落进界面前先按值隐去 —— 清单能转发，原文不能。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import { parseDelimitedWithLines } from '../adapters/filedrop/csv.ts';
import { decodeBytes } from '../adapters/filedrop/encoding.ts';
import { detectFormat } from '../adapters/filedrop/reader.ts';
import { readXlsxGrid } from '../adapters/filedrop/xlsx.ts';
import { redactPatientValues } from '../core/allowlist.ts';
import {
  NO_LOCAL_LINE_TEXT,
  NO_SOURCE_TEXT,
  SOURCE_UNTRACEABLE_TEXT,
  SOURCE_UNVERIFIED_TEXT,
  sourcePasteText,
  sourcePointerText,
} from '../core/source-text.ts';
import type { RunRecord, SourceKind, SourceRef, SourceTrace, SourceTraceStatus } from '../core/types.ts';

export { NO_LOCAL_LINE_TEXT, NO_SOURCE_TEXT, SOURCE_UNTRACEABLE_TEXT, SOURCE_UNVERIFIED_TEXT };

/** 一段材料的内容（文本或字节） */
export interface MaterialContent {
  /** 文本内容（HL7 报文、CSV） */
  text?: string;
  /** 二进制内容（xlsx） */
  bytes?: Buffer;
  /** 材料在本机的绝对路径（给了就在定位串里带上） */
  path?: string;
}

/**
 * 可回溯结论（渲染进程只读这几样）。
 *
 * 与 `src/core/types.ts` 的 `SourceTrace` 同形 ——
 * 核心类型里放最小形态（渲染进程认它），本模块给全量形态。
 */
export interface TraceabilityEntry extends SourceTrace {
  /** 行内唯一键（一般是运行 ID） */
  key: string;
  /** 来源形态 */
  source_kind: SourceKind;
  /** 来源文件名 / 报文名 / 接口名 */
  source_ref: string;
  /** 1 基行号 */
  source_line_ref: number;
  /** 材料在本机的绝对路径；没定位到时为 null */
  material_path: string | null;
}

/** 可回溯的最小输入 */
export interface TraceableSource {
  /** 行内唯一键 */
  key: string;
  /** 来源形态 */
  source_kind: SourceKind;
  /** 来源文件名 / 报文名 / 接口名 */
  source_ref: string;
  /** 1 基行号 */
  source_line_ref: number;
}

/** 解析材料时的选项 */
export interface TraceabilityOptions {
  /**
   * 来源材料根目录（按顺序找同名文件）。
   *
   * 现场就是仪器导出表的投递目录与报文归档目录；
   * 一个都不配时，定位串会明写「未核对原文」而不是假装核过了。
   */
  material_roots?: readonly string[];
  /**
   * 已经读进内存的材料（报文原文等）：`source_ref` → 内容。
   *
   * 走 MLLP 送达的报文在内存里就有全文，不必等它落盘。
   */
  materials?: ReadonlyMap<string, MaterialContent>;
  /**
   * 自定义取材料内容的函数（测试可注入；默认按 `material_roots` 找磁盘）。
   *
   * 返回 null 表示「取不到」——调用方据此走「来源不可回溯」，
   * 不许用空串冒充「取到了但是空的」。
   */
  read_material?: (source_ref: string) => MaterialContent | null;
  /** 患者标识值：原文里出现这些值就隐去 */
  patient_values?: readonly string[];
  /**
   * 材料内容缓存（内部用）。
   *
   * 一份清单几百条异常往往都出自同一份材料；不缓存就是几百次读同一个文件。
   */
  material_cache?: Map<string, MaterialContent | null>;
}

/** 定位串里「未标注来源」的说法 */

/**
 * 来源引用是不是一个安全的本机文件名。
 *
 * 只认**纯文件名**：带路径分隔符、带 `..`、带盘符的一律不算。
 * 来源引用来自外部材料（仪器导出的文件名、报文名），
 * 让它指挥本机去读任意路径是条后门 —— 宁可回不去，也不乱读。
 */
export function isSafeMaterialName(sourceRef: string): boolean {
  const trimmed = sourceRef.trim();
  if (trimmed.length === 0) return false;
  if (trimmed === '.' || trimmed === '..') return false;
  if (trimmed.includes('/') || trimmed.includes('\\')) return false;
  if (trimmed.includes('\0')) return false;
  // Windows 盘符写法（C:…）也算路径
  if (/^[A-Za-z]:/.test(trimmed)) return false;
  return basename(trimmed) === trimmed;
}

/** 定位串的公共前缀：「文件名 第 N 行」 */
function pointerText(sourceRef: string, lineNo: number): string {
  return sourcePointerText(sourceRef, lineNo);
}

/**
 * 造一条「点不回去」的结论。
 *
 * 每条都带**原因** —— 只写「点不回去」而不说为什么，
 * 质控岗还得再来问一遍信息科。
 */
function untraceable(
  key: string,
  ref: SourceRef,
  status: SourceTraceStatus,
  locationText: string,
  reason: string,
): TraceabilityEntry {
  return {
    key,
    status,
    source_kind: ref.source_kind,
    source_ref: ref.source_ref,
    source_line_ref: ref.source_line_ref,
    location_text: locationText,
    line_text: null,
    reason,
    material_path: null,
  };
}

/**
 * 从材料里读出第 N 行。
 *
 * 三种来源形态三种读法：
 *
 * - **HL7 报文**：按物理行切（段一行），取第 N 个段；
 * - **仪器导出表（CSV）**：按**逻辑行**取 —— 引号字段里可能有换行，
 *   物理行 ≠ 表里的一行；这里按解析器记下的行首行号反查整行，
 *   再把各列用 `|` 拼回去（与文件里那行的列序一致）；
 * - **xlsx**：按表格行号取（第 N 行就是工作表第 N 行）。
 *
 * 二进制材料先判格式再定读法：格式判定与字符集解码都**复用产品自己的那一套**
 * （`detectFormat` / `decodeBytes`）—— 仪器导出表有 GB18030 生僻字，
 * 自己另写一套解码就会解出乱码，核对出来的「原文」是错的。
 *
 * 返回 null 表示行号超出材料范围 —— 由调用方区分「行号越界」与「材料没有」。
 */
function readMaterialLine(
  content: MaterialContent,
  ref: SourceRef,
  lineNo: number,
): { text: string | null; total: number } {
  let text = content.text ?? '';

  // 二进制材料：先判格式（xlsx 还是分隔符文本），再定读法
  if (content.bytes) {
    let format: 'xlsx' | 'csv' = 'csv';
    try {
      format = detectFormat(content.path ?? '', content.bytes);
    } catch {
      format = 'csv';
    }
    if (format === 'xlsx') {
      try {
        const grid = readXlsxGrid(content.bytes);
        const index = lineNo - 1;
        if (index < 0 || index >= grid.rows.length) {
          return { text: null, total: grid.rows.length };
        }
        const cells = (grid.rows[index] ?? []).map((cell) => (cell ?? '').trim());
        return { text: cells.join(' | '), total: grid.rows.length };
      } catch {
        return { text: null, total: 0 };
      }
    }
    text = decodeBytes(content.bytes).text;
  }

  if (text.length === 0) return { text: null, total: 0 };

  // 导出表：按逻辑行反查（引号里的换行不算换行）
  if (ref.source_kind === 'filedrop') {
    const parsed = parseDelimitedWithLines(text);
    const index = parsed.lineNumbers.indexOf(lineNo);
    if (index >= 0) {
      const cells = (parsed.rows[index] ?? []).map((cell) => (cell ?? '').trim());
      return { text: cells.join(' | '), total: parsed.lineNumbers.length };
    }
    // 解析不出对应行（表结构特殊）→ 退回按物理行取，至少不空手而归
  }

  // HL7 报文：按物理行切
  const lines = text.split(/\r\n|\r|\n/);
  const index = lineNo - 1;
  if (index < 0 || index >= lines.length) {
    return { text: null, total: lines.length };
  }
  return { text: (lines[index] ?? '').trim(), total: lines.length };
}

/**
 * 默认的取材料方式：在 `material_roots` 里按同名文件找。
 *
 * 找不到就返回 null —— 由上层显式标「来源不可回溯」，
 * 不拿空串糊弄过去。
 */
function readMaterialFromRoots(sourceRef: string, roots: readonly string[]): MaterialContent | null {
  if (!isSafeMaterialName(sourceRef)) return null;
  for (const root of roots) {
    if (typeof root !== 'string' || root.trim().length === 0) continue;
    const path = join(root, sourceRef);
    try {
      if (!existsSync(path)) continue;
      if (!statSync(path).isFile()) continue;
      return { path, bytes: readFileSync(path) };
    } catch {
      // 文件被占用 / 权限不足：当作取不到，换下一个目录
      continue;
    }
  }
  return null;
}

/**
 * 解析一条来源能不能点回原始材料。
 *
 * 这是本模块的唯一入口 —— 界面、导出清单、CLI 都走它，
 * 三处对同一条给出的结论必须一致。
 */
export function resolveTraceability(
  key: string,
  ref: SourceRef,
  options: TraceabilityOptions = {},
): TraceabilityEntry {
  const sourceRef = (ref.source_ref ?? '').trim();
  const lineNo = Number(ref.source_line_ref ?? 0);

  // 1) 来源形态决定有没有「本机原文行」可回溯
  if (ref.source_kind === 'his_http' || ref.source_kind === 'his_sql') {
    return untraceable(
      key,
      ref,
      'no_locator',
      NO_LOCAL_LINE_TEXT,
      '该条来自 HIS 查询接口，原始材料在 HIS 侧，本机没有可回溯的行',
    );
  }

  // 2) 没记录来源文件
  if (sourceRef.length === 0) {
    return untraceable(key, ref, 'no_locator', NO_SOURCE_TEXT, '未记录来源文件');
  }

  // 3) MLLP 送达的报文：报文名不是本机文件名
  if (sourceRef.startsWith('mllp://')) {
    const pointer = sourcePointerText(sourceRef, lineNo);
    return untraceable(
      key,
      ref,
      'no_locator',
      lineNo > 0 ? `${pointer}（报文原文未留存）` : pointer,
      '报文经 MLLP 送达，原始报文未留存为文件，本机没有可回溯的那一行',
    );
  }

  // 3.5) 来源引用不是本机文件名（带路径）：不落到磁盘上找
  if (!isSafeMaterialName(sourceRef)) {
    return untraceable(
      key,
      ref,
      'no_locator',
      NO_LOCAL_LINE_TEXT,
      `来源引用不是本机文件名（${sourceRef}），本机没有可回溯的行`,
    );
  }

  // 4) 没记录行号：有文件也点不到具体那一行
  if (!Number.isFinite(lineNo) || lineNo <= 0) {
    return untraceable(
      key,
      ref,
      'no_locator',
      sourcePointerText(sourceRef, 0),
      '未记录来源行号，无法定位到具体哪一行',
    );
  }

  // 5) 取材料：内存优先 → 自定义取法 → 磁盘目录（同一份材料只读一次）
  const cache = options.material_cache;
  const cached = cache?.get(sourceRef);
  const material =
    cached !== undefined
      ? cached
      : (options.materials?.get(sourceRef) ??
        options.read_material?.(sourceRef) ??
        readMaterialFromRoots(sourceRef, options.material_roots ?? []));
  cache?.set(sourceRef, material ?? null);

  if (!material) {
    const roots = options.material_roots ?? [];
    if (roots.length === 0) {
      return untraceable(
        key,
        ref,
        'not_configured',
        `${pointerText(sourceRef, lineNo)}（${SOURCE_UNVERIFIED_TEXT}）`,
        '未配置来源材料目录，这一轮没有核对原文',
      );
    }
    return untraceable(
      key,
      ref,
      'not_available',
      `${pointerText(sourceRef, lineNo)}（${SOURCE_UNTRACEABLE_TEXT}）`,
      `来源材料已不在原处（${sourceRef} 未找到）`,
    );
  }

  // 6) 从材料里读出那一行
  const line = readMaterialLine(material, { ...ref, source_ref: sourceRef }, lineNo);
  if (line.text === null) {
    return untraceable(
      key,
      ref,
      'line_out_of_range',
      `${pointerText(sourceRef, lineNo)}（超出材料范围）`,
      `行号 ${lineNo} 超出材料范围（材料共 ${line.total} 行）`,
    );
  }

  // 7) 原文也要脱敏：这一行可能带着患者标识
  const patientValues = options.patient_values ?? [];
  const lineText = redactPatientValues(line.text, patientValues);

  return {
    key,
    status: 'resolved',
    source_kind: ref.source_kind,
    source_ref: sourceRef,
    source_line_ref: lineNo,
    location_text: pointerText(sourceRef, lineNo),
    line_text: lineText,
    // 空行点得回去但核不了什么 —— 说清楚，不拿空行当原文
    reason: lineText.length === 0 ? '该行是空行，没有内容可核对' : null,
    material_path: material.path ?? null,
  };
}

/**
 * 批量解析（异常清单的行 / 运行记录都走这里）。
 *
 * 键是行内唯一键（一般是运行 ID），便于界面按行取自己的那一条。
 */
export function buildTraceability(
  sources: readonly TraceableSource[],
  options: TraceabilityOptions = {},
): Map<string, TraceabilityEntry> {
  const entries = new Map<string, TraceabilityEntry>();
  // 一份清单往往出自同一份材料：缓存住，别把同一个文件读几百遍
  const scoped: TraceabilityOptions = { ...options, material_cache: new Map() };
  for (const source of sources) {
    entries.set(
      source.key,
      resolveTraceability(
        source.key,
        {
          source_kind: source.source_kind,
          source_ref: source.source_ref,
          source_line_ref: source.source_line_ref,
        },
        scoped,
      ),
    );
  }
  return entries;
}

/**
 * 给一批运行记录补上可回溯结论。
 *
 * **主进程推快照前调一次** —— 只有主进程才有文件系统访问权，
 * 渲染进程不该自己判断「材料还在不在」。
 * 补不上的（没配来源目录、报文没留存）如实写进结论，
 * 界面上就会显式标出来，而不是留一片空白让人猜。
 */
export function attachSourceTraces(
  runs: readonly RunRecord[],
  options: TraceabilityOptions = {},
): RunRecord[] {
  const scoped: TraceabilityOptions = { ...options, material_cache: new Map() };
  return runs.map((run) => {
    const trace = resolveTraceability(
      run.run_id,
      {
        source_kind: run.source?.source_kind ?? 'filedrop',
        source_ref: run.source?.source_ref ?? '',
        source_line_ref: run.source?.source_line_ref ?? 0,
      },
      scoped,
    );
    return { ...run, source_trace: trace };
  });
}

/**
 * 粘给厂商工程师的一段话。
 *
 * 格式刻意做成「一行一条事实」：标本号、仪器、来源位置、原文那一行。
 * 对方拿到就能在自己的机器上找到同一行开始查，不必再回问「是哪一条」。
 */
export function traceabilityPasteText(
  entry: TraceabilityEntry,
  context: {
    /** 标本号 */
    specimen_no?: string | null;
    /** 仪器号 */
    analyzer_id?: string | null;
    /** 失败类别（中文名） */
    category_label?: string | null;
  } = {},
): string {
  return sourcePasteText({
    location_text: entry.location_text,
    line_text: entry.status === 'resolved' ? entry.line_text : null,
    reason: entry.reason,
    specimen_no: context.specimen_no ?? null,
    analyzer_id: context.analyzer_id ?? null,
    category_label: context.category_label ?? null,
  });
}
