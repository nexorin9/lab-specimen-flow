/**
 * 来源定位的**说法** —— 一处定义，处处照用。
 *
 * 同一件事在三个地方出现：界面上的来源列、导出清单的「来源定位」列、
 * 粘给厂商工程师的那段话。三处写成三种说法，质控岗会以为是三件事
 * （「界面上写着来源不可回溯，导出的表里却有行号」——到底哪个算数？）。
 *
 * 所以定位串的拼法与固定措辞都收在这里：
 * - 界面层（渲染进程）可以直接 import（纯文本，无任何依赖）；
 * - 导出层（`src/export/traceability.ts`）也 import 同一份。
 */

/** 点不回去时写在定位串里的标记 */
export const SOURCE_UNTRACEABLE_TEXT = '来源不可回溯';

/** 没配来源目录、这一轮没核对原文时的标记 */
export const SOURCE_UNVERIFIED_TEXT = '未核对原文';

/** 没记录来源文件时的说法 */
export const NO_SOURCE_TEXT = '（未标注来源）';

/** 本来就没有本地原文行时的说法（HIS 接口 / MLLP 报文） */
export const NO_LOCAL_LINE_TEXT = '（无本地原文行）';

/**
 * 定位串的公共形状：「文件名 第 N 行」。
 *
 * 没有行号时不写「第 0 行」—— 那是个看着像行号的假行号。
 */
export function sourcePointerText(sourceRef: string, lineNo: number): string {
  const name = (sourceRef ?? '').trim();
  if (name.length === 0) return NO_SOURCE_TEXT;
  if (!Number.isFinite(lineNo) || lineNo <= 0) return `${name}（未记录行号）`;
  return `${name} 第 ${lineNo} 行`;
}

/** 粘给厂商工程师那段话的输入 */
export interface SourcePasteInput {
  /** 定位串（「文件名 第 N 行」） */
  location_text: string;
  /** 原文那一行；点得回去才有 */
  line_text: string | null;
  /** 点不回去时的中文理由 */
  reason: string | null;
  /** 标本号 */
  specimen_no?: string | null;
  /** 仪器号 */
  analyzer_id?: string | null;
  /** 失败类别（中文名） */
  category_label?: string | null;
}

/**
 * 粘给厂商工程师的一段话。
 *
 * 格式刻意做成「一行一条事实」：标本号、仪器、来源位置、原文那一行。
 * 对方拿到就能在自己的机器上找到同一行开始查，不必再回问「是哪一条」。
 *
 * 点不回去时给的是「来源 + 为什么点不回去」——
 * 把一句「来源不可回溯」发给厂商，对方会以为程序坏了；
 * 说清「材料已不在原处」，对方才知道该先要哪份文件。
 */
export function sourcePasteText(input: SourcePasteInput): string {
  const lines: string[] = [];

  const facts: string[] = [];
  if (input.specimen_no) facts.push(`标本号 ${input.specimen_no}`);
  if (input.analyzer_id) facts.push(`仪器 ${input.analyzer_id}`);
  if (input.category_label) facts.push(`失败类别 ${input.category_label}`);
  if (facts.length > 0) lines.push(facts.join(' · '));

  lines.push(`来源：${input.location_text}`);
  if (input.line_text) {
    lines.push(`原文：${input.line_text}`);
  } else if (input.reason) {
    lines.push(`说明：${input.reason}`);
  }

  return lines.join('\n');
}
