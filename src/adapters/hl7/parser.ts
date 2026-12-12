import type { NormalizedObservation, ObservationRejection } from '../types.ts';
import type { SourceRef } from '../../core/types.ts';
import { ERROR_CODES, HL7_ERROR_CODES, notFinalReason, statusConflictReason } from '../../core/codes.ts';
import {
  MESSAGE_TYPE_ORU_R01,
  MSH_FIELD,
  OBX_FIELD,
  OBR_FIELD,
  ORC_FIELD,
  PID_FIELD,
  PV1_FIELD,
  SPM_FIELD,
  STANDARD_ENCODING_CHARS,
  RETURNABLE_STATUSES,
} from './fields.ts';

/**
 * HL7 v2.5.1 `ORU^R01` 解析器。
 *
 * 现场真实情况：仪器网关 / LIS 前置机把结果推到本机采集端口，报文里段名齐全但
 * 字段位经常缺、SPM 段常常没有、OBX 同一项目会先来一条 P 再来一条 F、
 * 偶尔还会带上一堆本产品用不上的自定义段。
 *
 * 解析器只做「把报文读成结构化观测」，判定与拒判的业务口径在 `src/adjudicate/` 里做；
 * 但**报文级**的硬校验（审核态不是 F/C、OBR-25 与 OBX-11 矛盾）在这一层就标好，
 * 省得把明显不能回传的结果送进流水线再退回来。
 */

/** 编码字符（取自 MSH-2，四个位置的次序固定） */
export interface Hl7Encoding {
  /** 组件分隔符 */
  component: string;
  /** 重复分隔符 */
  repetition: string;
  /** 转义符 */
  escape: string;
  /** 子组件分隔符 */
  subcomponent: string;
}

export interface ParsedSegment {
  name: string;
  /** values[n] 即 n 号字段（MSH 段已按 fields.ts 的约定重排） */
  values: string[];
  /** 1 基行号（相对整份报文） */
  line: number;
  /** 原始段文本 */
  raw: string;
  /** 同名段重复出现的次序（首次为 0） */
  repetition: number;
}

/** 被跳过的段：未知段跳过，不猜、不报错，但留痕 */
export interface SkippedSegment {
  name: string;
  line: number;
  /** unknown_segment=不认识的自定义段；unused_segment=认识但本产品不用 */
  reason: 'unknown_segment' | 'unused_segment';
}

export interface ParsedMessage {
  messageType: string;
  controlId: string;
  versionId: string;
  sendingApplication: string;
  sendingFacility: string;
  /** 字段分隔符 */
  fieldSeparator: string;
  /** 编码字符原文（MSH-2） */
  encodingChars: string;
  /** 拆开后的四个编码字符 */
  encoding: Hl7Encoding;
  segments: ParsedSegment[];
  skipped: SkippedSegment[];
  /** 报文不完整（缺段 / 末段未终止） */
  incomplete: boolean;
  /** 不完整或不认识的提示 */
  warnings: string[];
}

export class Hl7ParseError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'Hl7ParseError';
    this.code = code;
  }
}

/** 本产品用到的段 */
const USED_SEGMENTS = new Set(['MSH', 'PID', 'PV1', 'ORC', 'OBR', 'OBX', 'SPM']);
/** 认识但本轮不消费的段（留痕跳过，不当未知段报错） */
const UNUSED_SEGMENTS = new Set(['NTE']);

/**
 * 剥掉 MLLP 帧封装（VT 0x0B … FS 0x1C + CR）。
 * 直读文件时通常没有封装，函数是幂等的。
 */
export function stripMllpFraming(raw: string): string {
  let text = raw;
  const vt = text.indexOf('\x0b');
  if (vt >= 0) {
    text = text.slice(vt + 1);
  }
  const fs = text.indexOf('\x1c');
  if (fs >= 0) {
    text = text.slice(0, fs);
  }
  return text.replace(/\r/g, '\n');
}

/** 剥掉 MLLP 封装后的正文（不换行转换），用于判断末段是否以终止符结束 */
function payloadOf(raw: string): string {
  let text = raw;
  const vt = text.indexOf('\x0b');
  if (vt >= 0) {
    text = text.slice(vt + 1);
  }
  const fs = text.indexOf('\x1c');
  if (fs >= 0) {
    text = text.slice(0, fs);
  }
  return text;
}

/**
 * 末段是否可能被截断。
 *
 * 只对 **MLLP 帧** 判：帧有 FS + CR 收尾，缺收尾就是真被截断。
 * 普通文本文件缺末尾换行是常态，不据此报警。
 */
function looksTruncated(raw: string): boolean {
  if (raw.indexOf('\x0b') < 0) return false;
  return !/[\r\n]$/.test(payloadOf(raw));
}

/** 解析编码字符（MSH-2）；缺位时回落到标准编码字符 */
export function parseEncodingChars(chars: string): Hl7Encoding {
  const source = chars && chars.length > 0 ? chars : STANDARD_ENCODING_CHARS;
  return {
    component: source[0] ?? '^',
    repetition: source[1] ?? '~',
    escape: source[2] ?? '\\',
    subcomponent: source[3] ?? '&',
  };
}

/**
 * 按重复符拆「同一行里的重复段」。
 *
 * HL7 v2 的段重复有两种落地方式：写成多行，或用重复符 `~` 串在同一行
 * （`OBX|1|…~OBX|1|…`）。本产品两种都要吃下。
 *
 * 判定「重复符后面是段名」而不是「后面是值」：
 * 只有 `重复符 + 3 位大写段名 + 字段分隔符` 才算换段，
 * 否则 OBX-5 里的多值（如 `5.2~5.4`）不会被误拆。
 */
export function splitRepeatedSegments(
  line: string,
  repetitionChar: string,
  fieldSeparator: string,
): string[] {
  if (!repetitionChar) return [line];
  const pieces: string[] = [];
  let start = 0;
  let index = 0;
  while (index < line.length) {
    if (line[index] === repetitionChar) {
      const tail = line.slice(index + 1, index + 5);
      const looksLikeSegment =
        tail.length >= 4 &&
        /^[A-Z]{3}$/.test(tail.slice(0, 3)) &&
        tail[3] === fieldSeparator;
      if (looksLikeSegment) {
        pieces.push(line.slice(start, index));
        start = index + 1;
        index += 1;
        continue;
      }
    }
    index += 1;
  }
  pieces.push(line.slice(start));
  return pieces.filter((piece) => piece.trim().length > 0);
}

/** 解析报文头：确定字段分隔符与编码字符 */
export function parseMessage(raw: string): ParsedMessage {
  const text = stripMllpFraming(raw);
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    throw new Hl7ParseError(HL7_ERROR_CODES.EMPTY, '报文为空');
  }

  const header = lines[0];
  if (!header.startsWith('MSH')) {
    throw new Hl7ParseError(HL7_ERROR_CODES.NO_MSH, `首段不是 MSH：${header.slice(0, 12)}`);
  }
  // MSH-1 是分隔符本身，紧跟 MSH 段名之后
  const fieldSeparator = header.charAt(3);
  if (!fieldSeparator || fieldSeparator === ' ' || /[A-Za-z0-9]/.test(fieldSeparator)) {
    throw new Hl7ParseError(
      HL7_ERROR_CODES.BAD_SEPARATOR,
      `MSH-1 字段分隔符非法：${JSON.stringify(fieldSeparator)}`,
    );
  }
  // 切开后的第 1 段是 MSH-2（编码字符），第 2 段才是 MSH-3
  const headerParts = header.split(fieldSeparator);
  const encodingChars = (headerParts[1] ?? '').trim() || STANDARD_ENCODING_CHARS;
  const encoding = parseEncodingChars(encodingChars);

  const segments: ParsedSegment[] = [];
  const skipped: SkippedSegment[] = [];
  const repetitionCount = new Map<string, number>();

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    // MSH 段里的 `~` 是编码字符本身，不能当重复符拆
    const pieces = line.startsWith('MSH')
      ? [line]
      : splitRepeatedSegments(line, encoding.repetition, fieldSeparator);

    for (const piece of pieces) {
      const parts = piece.split(fieldSeparator);
      const name = (parts[0] ?? '').trim();
      if (!name) continue;

      if (!USED_SEGMENTS.has(name)) {
        skipped.push({
          name,
          line: lineNo,
          reason: UNUSED_SEGMENTS.has(name) ? 'unused_segment' : 'unknown_segment',
        });
        continue;
      }

      const seen = repetitionCount.get(name) ?? 0;
      repetitionCount.set(name, seen + 1);

      // MSH 段重排：values[1]=MSH-1(分隔符)、values[2]=MSH-2(编码字符)、values[3]=MSH-3…
      // 于是所有段统一满足 values[n] 即 n 号字段
      const values = name === 'MSH' ? [name, fieldSeparator, ...parts.slice(1)] : parts;
      segments.push({ name, values, line: lineNo, raw: piece, repetition: seen });
    }
  });

  const msh = segments.find((segment) => segment.name === 'MSH');
  const read = (idx: number): string => (msh ? fieldOf(msh, idx) : '');

  const warnings: string[] = [];
  const messageType = read(MSH_FIELD.MESSAGE_TYPE);
  if (!messageType) {
    throw new Hl7ParseError(
      HL7_ERROR_CODES.TRUNCATED,
      '报文头不完整：缺 MSH-9 消息类型（报文可能被截断）',
    );
  }

  const has = (name: string): boolean => segments.some((segment) => segment.name === name);
  let incomplete = false;
  if (!has('OBR')) {
    incomplete = true;
    warnings.push('报文不完整：缺少 OBR 段');
  }
  if (!has('OBX')) {
    incomplete = true;
    warnings.push('报文不完整：缺少 OBX 段');
  }
  if (looksTruncated(raw)) {
    incomplete = true;
    warnings.push('报文末段可能不完整：未以段终止符结束');
  }


  return {
    messageType,
    controlId: read(MSH_FIELD.MESSAGE_CONTROL_ID),
    versionId: read(MSH_FIELD.VERSION_ID),
    sendingApplication: read(MSH_FIELD.SENDING_APPLICATION),
    sendingFacility: read(MSH_FIELD.SENDING_FACILITY),
    fieldSeparator,
    encodingChars,
    encoding,
    segments,
    skipped,
    incomplete,
    warnings,
  };
}

/** 取某段的某号字段 */
export function fieldOf(segment: ParsedSegment | undefined, index: number): string {
  if (!segment) return '';
  return (segment.values[index] ?? '').trim();
}

/** 复合字段取第一个组件：例 `LAB202609081234^^^HOSP^A` → `LAB202609081234` */
export function firstComponent(value: string, componentSeparator = '^'): string {
  const trimmed = value.trim();
  if (trimmed === '') return '';
  return trimmed.split(componentSeparator)[0] ?? '';
}

/** 复合字段取指定组件（0 基） */
export function component(value: string, index: number, componentSeparator = '^'): string {
  return value.trim().split(componentSeparator)[index] ?? '';
}

/** 按重复符拆字段值：例 `5.2~5.4` → ['5.2', '5.4'] */
export function repetitionsOf(value: string, repetitionSeparator = '~'): string[] {
  const trimmed = value.trim();
  if (trimmed === '') return [''];
  if (!repetitionSeparator) return [trimmed];
  return trimmed.split(repetitionSeparator);
}

/** HL7 时间戳（YYYYMMDDHHMMSS 或带时区）→ ISO 8601 */
export function normalizeHl7Timestamp(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const digits = trimmed.replace(/[^0-9]/g, '');
  if (digits.length < 8) return null;
  const year = digits.slice(0, 4);
  const month = digits.slice(4, 6);
  const day = digits.slice(6, 8);
  const hour = digits.slice(8, 10) || '00';
  const minute = digits.slice(10, 12) || '00';
  const second = digits.slice(12, 14) || '00';
  const tzMatch = /([+-])(\d{2})(\d{2})$/.exec(trimmed);
  const suffix = tzMatch ? `${tzMatch[1]}${tzMatch[2]}:${tzMatch[3]}` : 'Z';
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}${suffix}`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/** 一个项目在一份报文里可能有多个 OBX（先 P 后 F）：挑出生效的那一条 */
interface ObxCandidate {
  segment: ParsedSegment;
  testCode: string;
  status: string;
  observedAt: string | null;
  order: number;
}

const STATUS_PREFERENCE: readonly string[] = ['F', 'C', 'P', 'X', 'D'];

function pickEffective(candidates: ObxCandidate[]): ObxCandidate | undefined {
  if (candidates.length === 0) return undefined;
  const byPreference = [...candidates].sort((a, b) => {
    const rankA = STATUS_PREFERENCE.indexOf(a.status);
    const rankB = STATUS_PREFERENCE.indexOf(b.status);
    const safeA = rankA < 0 ? STATUS_PREFERENCE.length : rankA;
    const safeB = rankB < 0 ? STATUS_PREFERENCE.length : rankB;
    if (safeA !== safeB) return safeA - safeB;
    return a.order - b.order;
  });
  return byPreference[0];
}

/** 一个 OBR 分组：OBX 归属到它前面那个 OBR（多申请单报文才不会串号） */
interface ObrGroup {
  obr: ParsedSegment | undefined;
  /** 归属到本组的 ORC（执行单）：一份报文里两段 ORC/OBR 是两张申请单，号不能串 */
  orc: ParsedSegment | undefined;
  obx: ParsedSegment[];
}

function groupByObr(segments: ParsedSegment[]): ObrGroup[] {
  const groups: ObrGroup[] = [];
  let current: ObrGroup | undefined;
  let currentOrc: ParsedSegment | undefined;
  for (const segment of segments) {
    if (segment.name === 'ORC') {
      currentOrc = segment;
      continue;
    }
    if (segment.name === 'OBR') {
      current = { obr: segment, orc: currentOrc, obx: [] };
      groups.push(current);
      continue;
    }
    if (segment.name === 'OBX') {
      if (!current) {
        current = { obr: undefined, orc: currentOrc, obx: [] };
        groups.push(current);
      }
      current.obx.push(segment);
    }
  }
  return groups;
}

function segmentOf(segments: ParsedSegment[], name: string): ParsedSegment | undefined {
  return segments.find((segment) => segment.name === name);
}

/**
 * 报文级拒判判定：结果不是已审核态、申请单级状态与结果级状态矛盾。
 *
 * 命中即不进回传队列。理由与原文锚点一并带出，进异常清单。
 */
export function judgeResultStatus(options: {
  resultStatus: string;
  orderResultStatus: string;
  obx: ParsedSegment;
}): ObservationRejection | null {
  const { resultStatus, orderResultStatus, obx } = options;

  if (!RETURNABLE_STATUSES.includes(resultStatus)) {
    return {
      code: ERROR_CODES.RESULT_NOT_FINAL,
      rule_id: 'R7',
      reason: notFinalReason(resultStatus),
      field: 'OBX-11',
      value: resultStatus,
      line: obx.line,
      segment: obx.raw,
    };
  }

  if (
    orderResultStatus &&
    orderResultStatus !== resultStatus &&
    !RETURNABLE_STATUSES.includes(orderResultStatus)
  ) {
    return {
      code: ERROR_CODES.RESULT_STATUS_CONFLICT,
      rule_id: 'R7',
      reason: statusConflictReason(orderResultStatus, resultStatus),
      field: 'OBR-25',
      value: orderResultStatus,
      line: obx.line,
      segment: obx.raw,
    };
  }

  return null;
}

/** 解析结果（含报文级信息与拒判清单） */
export interface Hl7IngestResult {
  message: ParsedMessage;
  observations: NormalizedObservation[];
  /** 报文级拒判（不进回传队列） */
  rejections: ObservationRejection[];
}

/**
 * 解析 ORU^R01 → 规范化观测列表 + 报文级拒判清单。
 *
 * 一个项目一条观测；同一项目重复上报时取生效的那条（已审核态优先），
 * 并把被取代条数记在 `superseded_count` 里（不丢数据，能追回原文）；
 * 同一项目在一条 OBX 里给出多个值（重复符）时按多值展开。
 */
export function parseHl7Message(raw: string, sourceRef: SourceRef): Hl7IngestResult {
  const message = parseMessage(raw);
  if (!message.messageType.startsWith(MESSAGE_TYPE_ORU_R01)) {
    throw new Hl7ParseError(
      HL7_ERROR_CODES.NOT_ORU,
      `消息类型不是 ORU^R01：${message.messageType}`,
    );
  }

  const { encoding } = message;
  const { component: comp, repetition: rep } = encoding;
  const segments = message.segments;

  const pid = segmentOf(segments, 'PID');
  const pv1 = segmentOf(segments, 'PV1');
  const orc = segmentOf(segments, 'ORC');
  const spm = segmentOf(segments, 'SPM');

  const patientIdentifier = fieldOf(pid, PID_FIELD.PATIENT_IDENTIFIER_LIST);
  const patientRef = firstComponent(patientIdentifier, comp);

  const analyzerId =
    firstComponent(message.sendingApplication, comp) || firstComponent(message.sendingFacility, comp);

  const orderingProvider = fieldOf(orc, ORC_FIELD.ORDERING_PROVIDER);
  const patientClass = fieldOf(pv1, PV1_FIELD.PATIENT_CLASS);
  const visitNo = fieldOf(pv1, PV1_FIELD.VISIT_NUMBER);
  const bedNo = component(fieldOf(pv1, PV1_FIELD.ASSIGNED_PATIENT_LOCATION), 3, comp);

  // 第二来源：ORC 落的号，用于与 OBR 交叉核对。
  // 一份报文里两段 ORC/OBR 是**两张申请单**，各自的号必须各归各 ——
  // 拿第一段的 ORC 去比第二段的 OBR，会把正常的双单报文误判成绑定矛盾。
  const orderNoSecondary = firstComponent(fieldOf(orc, ORC_FIELD.PLACER_ORDER_NUMBER), comp);
  const specimenNoSecondary = firstComponent(fieldOf(orc, ORC_FIELD.FILLER_ORDER_NUMBER), comp);

  const observations: NormalizedObservation[] = [];
  const rejections: ObservationRejection[] = [];

  for (const group of groupByObr(segments)) {
    const obr = group.obr;

    // 本组的执行单号（ORC）：双单报文里各归各
    const groupOrderNoSecondary = group.orc
      ? firstComponent(fieldOf(group.orc, ORC_FIELD.PLACER_ORDER_NUMBER), comp)
      : '';
    const groupSpecimenNoSecondary = group.orc
      ? firstComponent(fieldOf(group.orc, ORC_FIELD.FILLER_ORDER_NUMBER), comp)
      : '';

    // 标本号：SPM-2 → OBR-3 → ORC-3（不同厂商落位不同，逐级降级）
    const specimenNo =
      firstComponent(fieldOf(spm, SPM_FIELD.SPECIMEN_ID), comp) ||
      firstComponent(fieldOf(obr, OBR_FIELD.FILLER_ORDER_NUMBER), comp) ||
      groupSpecimenNoSecondary;

    // 申请单号：OBR-2 → ORC-2
    const orderNo =
      firstComponent(fieldOf(obr, OBR_FIELD.PLACER_ORDER_NUMBER), comp) || groupOrderNoSecondary;

    // SPM 缺失时降级到 OBR-7 / OBR-14，不拒收
    const sampledAt =
      normalizeHl7Timestamp(fieldOf(spm, SPM_FIELD.SPECIMEN_COLLECTION_DATETIME)) ||
      normalizeHl7Timestamp(fieldOf(obr, OBR_FIELD.OBSERVATION_DATETIME));
    const receivedAt =
      normalizeHl7Timestamp(fieldOf(spm, SPM_FIELD.SPECIMEN_RECEIVED_DATETIME)) ||
      normalizeHl7Timestamp(fieldOf(obr, OBR_FIELD.SPECIMEN_RECEIVED_DATETIME));
    const reportedAt = normalizeHl7Timestamp(fieldOf(obr, OBR_FIELD.RESULTS_REPORT_DATETIME));

    const orderResultStatus = fieldOf(obr, OBR_FIELD.RESULT_STATUS);
    const serviceId = fieldOf(obr, OBR_FIELD.UNIVERSAL_SERVICE_ID);
    const defaultTestCode = firstComponent(serviceId, comp);
    const defaultTestName = component(serviceId, 1, comp);
    const obrOrderingProvider = fieldOf(obr, OBR_FIELD.ORDERING_PROVIDER);

    // 收集该 OBR 下的 OBX，按项目代码分组
    const groups = new Map<string, ObxCandidate[]>();
    let order = 0;
    for (const segment of group.obx) {
      const identifier = fieldOf(segment, OBX_FIELD.OBSERVATION_IDENTIFIER);
      const testCode = firstComponent(identifier, comp) || defaultTestCode;
      const candidate: ObxCandidate = {
        segment,
        testCode,
        status: fieldOf(segment, OBX_FIELD.STATUS),
        observedAt: normalizeHl7Timestamp(fieldOf(segment, OBX_FIELD.OBSERVATION_DATETIME)),
        order: order++,
      };
      const bucket = groups.get(candidate.testCode);
      if (bucket) bucket.push(candidate);
      else groups.set(candidate.testCode, [candidate]);
    }

    for (const [testCode, candidates] of groups) {
      const effective = pickEffective(candidates);
      if (!effective) continue;
      const obx = effective.segment;
      const identifier = fieldOf(obx, OBX_FIELD.OBSERVATION_IDENTIFIER);
      const status = effective.status;

      const rejection = judgeResultStatus({
        resultStatus: status,
        orderResultStatus,
        obx,
      });

      // OBX-5 可能用重复符给出多个测量值（如复测 5.2~5.4），逐值展开
      const values = repetitionsOf(fieldOf(obx, OBX_FIELD.OBSERVATION_VALUE), rep);
      const valueCount = values.length;

      values.forEach((value, valueIndex) => {
        const observation: NormalizedObservation = {
          specimen_no: specimenNo,
          order_no: orderNo,
          order_no_secondary: groupOrderNoSecondary || orderNoSecondary,
          specimen_no_secondary: groupSpecimenNoSecondary || specimenNoSecondary,
          patient_ref: patientRef,
          analyzer_id: analyzerId,
          test_code: testCode,
          test_name: component(identifier, 1, comp) || defaultTestName,
          result_value: value,
          unit: fieldOf(obx, OBX_FIELD.UNITS),
          ref_range: fieldOf(obx, OBX_FIELD.REFERENCES_RANGE),
          abnormal_flag: fieldOf(obx, OBX_FIELD.ABNORMAL_FLAGS),
          result_status: status,
          order_result_status: orderResultStatus,
          sampled_at: sampledAt,
          received_at: receivedAt,
          reported_at: reportedAt,
          observed_at: effective.observedAt,
          ordering_provider: obrOrderingProvider || orderingProvider,
          patient_class: patientClass,
          visit_no: visitNo,
          bed_no: bedNo,
          source: { ...sourceRef, source_line_ref: obx.line },
          superseded_count: candidates.length - 1,
          superseded: candidates
            .filter((candidate) => candidate !== effective)
            .map((candidate) => ({
              status: candidate.status,
              result_value: fieldOf(candidate.segment, OBX_FIELD.OBSERVATION_VALUE),
              observed_at: candidate.observedAt,
            })),
          value_index: valueIndex,
          value_count: valueCount,
          rejection,
        };
        observations.push(observation);
        if (rejection) rejections.push(rejection);
      });
    }
  }

  // ---- 同标本号在报文里出现过的申请单号 ------------------------------------
  // 批量导出把两张申请单拼进一份报文时（两段 OBR/ORC 共用一个标本号），
  // 同一个号会挂在两张单上。绑定层据此判歧义，绝不自动取第一条。
  const ordersBySpecimen = new Map<string, Set<string>>();
  for (const observation of observations) {
    const bucket = ordersBySpecimen.get(observation.specimen_no) ?? new Set<string>();
    if (observation.order_no) bucket.add(observation.order_no);
    ordersBySpecimen.set(observation.specimen_no, bucket);
  }
  for (const observation of observations) {
    observation.sibling_order_nos = [...(ordersBySpecimen.get(observation.specimen_no) ?? [])];
  }

  return { message, observations, rejections };
}

/**
 * 解析 ORU^R01 → 规范化观测列表。
 *
 * 一个项目一条观测；同一项目重复上报时取生效的那条，并把被取代条数记在
 * `superseded_count` 里（不丢数据，能追回原文）。
 */
export function parseOrUR01(raw: string, sourceRef: SourceRef): NormalizedObservation[] {
  return parseHl7Message(raw, sourceRef).observations;
}
