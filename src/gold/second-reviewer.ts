/**
 * 第二标注人复核通道（任务 52）· 独立复读。
 *
 * ## 这段代码是什么
 *
 * 金标准 `tests/gold/cases.jsonl` 的期望值由**一位**标注人按 `tests/gold/ANNOTATION.md`
 * 的口径逐条写就。一个人的金标准只能证明「实现符合这一个人的理解」，
 * 所以要有人**独立复读**一遍同一批材料，看结论是否落回同一个地方。
 *
 * 本文件是那条**独立复读通道**：它拿到一份样例的**材料**（报文、HIS 查回行、
 * 危急值清单、双人核对记录、传递链、仪器告警），按 `ANNOTATION.md` §4 的口径与
 * `spec.md` §5 的规则表**字面**走一遍，给出自己的判定与依据。
 *
 * ## 为什么要写成「另一条读法」
 *
 * 复读通道**不复用**判定内核的实现（`src/adjudicate/verdict.ts`、`src/binding/*`），
 * 自己从原始报文里按 HL7 v2.5.1 字段位取数。这不是洁癖，是这条通道存在的意义：
 * 若复读通道直接调用被判的那套代码，它量的是「代码跑得一致」，不是「口径读得一致」。
 * 两套独立取数 + 独立规则走法，分歧才会落在**规则表述**上，而不是落在同一个 bug 上。
 *
 * ## 盲读保证
 *
 * 入参类型 `BlindInput` 在**结构上**不含第一标注人的任何期望值
 * （`expected_verdict` / `expected_error_code` / `expected_rule_id` / `expected_basis`），
 * 也不含标注人写给自己的注解 `note` 与解析基线 `parse_probe`。
 * `toBlindCase()` 负责把这些字段剥掉，类型系统保证读不到。
 *
 * ## 手册版本
 *
 * `manual: 'v1' | 'v2'` 对应 `ANNOTATION.md` 的两个版本：
 *
 * - **v1** = 复核开始时的手册（§11 记的修订前口径）；
 * - **v2** = 复核过程中**按裁决结果补过口径**后的手册。
 *
 * 口径变了要同步改本文件与 `ANNOTATION.md`，不要只改数据 —— 这是 `ANNOTATION.md` §1
 * 自己写的纪律。两版都留着，是为了让「补口径之前分在哪、补完之后合在哪」可复核。
 *
 * ## 闸门次序（第一遍复读后按裁决固定下来）
 *
 * `失败归因（R8）→ 绑定与身份查对（R1/R2）→ 审核态（R7）→ 危急值（R6/R3/R4/R5）`
 *
 * 仪器报了告警，说明这次运行**没产出可用结果**，绑定与审核态还没轮到判 —— 所以
 * 归因判不出时规则号只列 R8，不把没走到的关卡算进去（`ANNOTATION.md` §11 第 1 条裁决）。
 */

/** 复核结论的四种形态：`unsure` = 按手册读不出唯一结论，需要人裁决 */
export type ReviewVerdict = 'accept' | 'reject' | 'hold' | 'unsure';

/** 手册版本 */
export type ManualVersion = 'v1' | 'v2';

/** 复核人标识：这一轮没有院内第二位人员，用机器化独立复读通道顶位 */
export const REVIEWER_ID = 'second-reviewer/rule-literal';
export const REVIEWER_ROLE =
  '第二标注人（机器化独立复读通道）：只拿材料与手册口径，不接触第一标注人的期望值';

/** 复核标签（第二标注人对一条样例的结论） */
export interface ReviewLabel {
  case_id: string;
  reviewer: string;
  reviewer_role: string;
  reviewed_at: string;
  /** 手册版本 */
  manual: ManualVersion;
  /** 复核结论 */
  verdict: ReviewVerdict;
  /** 错误码；`accept` 时为 null */
  error_code: string | null;
  /** 触发的规则号（放行时列全实际生效的关卡） */
  rule_id: string;
  /** 复核依据（规则陈述 + 依据文件 + 文号 + 条款 + 本例事实） */
  basis: string;
  /** 复核把握度 0–1 */
  confidence: number;
  /** 复核过程触到的待确认口径（`ANNOTATION.md` §8 的条目号） */
  open_items: string[];
  /** 复核意见 */
  notes: string;
  /** 读不出唯一结论时的具体缺口（`unsure` 时非空） */
  uncertainty: string | null;
  /** 复读通道自己取到的字段（用于与标注人的解析基线对照） */
  extracted: {
    specimen_no: string;
    order_no: string;
    patient_ref: string;
    bed_no: string;
    test_code: string;
    result_status: string;
    observation_count: number;
  };
  /** 逐观测结论（`ANNOTATION.md` §4.3：每条观测独立判定、独立决定能否回传） */
  observation_verdicts: { index: number; verdict: ReviewVerdict; error_code: string | null }[];
}

/** 盲读入参：结构上不含第一标注人的期望值 */
export interface BlindInput {
  case_id: string;
  input: {
    hl7: string;
    orders: { specimen_no: string; order_no: string; patient_ref: string; test_codes?: readonly string[] }[];
    critical_list: {
      test_code: string;
      low?: number | null;
      high?: number | null;
      unit?: string;
      version?: string;
      source?: string;
    }[];
    critical_confirmations: { by: string; signed_at: string; round?: number }[];
    critical_chain: {
      noticed_at: string | null;
      notified_at: string | null;
      channel: string | null;
      received_at: string | null;
      received_by: string | null;
      final_state: string | null;
    } | null;
    outsend_flag: boolean;
    alarm: { text: string; code: string; at: string } | null;
    analyzer_model: string | null;
  };
}

// ---------------------------------------------------------------------------
// HL7 复读：自己按 v2.5.1 字段位取数，不调用 src/adapters/hl7/parser.ts
// ---------------------------------------------------------------------------

interface Hl7Segment {
  name: string;
  /** fields[0] = 段名；MSH 的 MSH-1 即分隔符本身，故 MSH-n 取 fields[n-1] */
  fields: string[];
  /** 段在报文里的行号（1 基，可点回原文） */
  line: number;
}

const FIELD_SEPARATOR = '|';
const COMPONENT_SEPARATOR = '^';

export function readSegments(hl7: string): Hl7Segment[] {
  return hl7
    .split(/\r\n|\n|\r/)
    .filter((line) => line.trim().length > 0)
    .map((line, index) => {
      const fields = line.split(FIELD_SEPARATOR);
      return { name: (fields[0] ?? '').trim(), fields, line: index + 1 };
    });
}

/** 取字段位（MSH 段号从 2 起算，其余段从 1 起算） */
function fieldOf(segment: Hl7Segment | undefined, position: number): string {
  if (!segment || position < 1) return '';
  const index = segment.name === 'MSH' ? position - 1 : position;
  return segment.fields[index] ?? '';
}

/** 取组件（组件内部空白保留 —— 「K 」与「K」不是同一个项目代码） */
function componentOf(value: string, index: number): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return '';
  return trimmed.split(COMPONENT_SEPARATOR)[index] ?? '';
}

/** 复读通道观察到的一条观测（一条 OBX） */
interface ReviewObservation {
  index: number;
  test_code: string;
  test_name: string;
  value: string;
  unit: string;
  flags: string;
  status: string;
  observed_at: string;
  line: number;
}

// ---------------------------------------------------------------------------
// 手册口径里的常量
// ---------------------------------------------------------------------------

/**
 * 院内项目代码字典（占位）。
 *
 * 依据：`tests/gold/ANNOTATION.md` §8 第 8 条列出的占位字典
 * （K / NA / GLU / WBC / HGB / PLT / TBIL / CREA / ALT / PT / CRP / TSH / HBA1C / LAC）。
 * 复核通道**不读** `src/binding/test-codes.ts`——那是被复核方的实现，读它就不是独立复读了。
 */
const PROJECT_CODE_DICTIONARY = new Set([
  'K', 'NA', 'GLU', 'WBC', 'HGB', 'PLT', 'TBIL', 'CREA', 'ALT', 'PT', 'CRP', 'TSH', 'HBA1C', 'LAC',
]);

/** 条码字符集与长度上限（`ANNOTATION.md` §8 第 3 条，属经验推断） */
const SPECIMEN_NO_PATTERN = /^[A-Za-z0-9-]+$/;
const SPECIMEN_NO_MAX_LENGTH = 20;

/** 已审核态（HL7 v2.5.1 OBX-11：F = 最终，C = 更正后已审核） */
const FINAL_STATUSES = new Set(['F', 'C']);

/** 仪器自标的危急值标志（OBX-8） */
const CRITICAL_FLAGS = ['HH', 'LL'];

/**
 * 失败归因关键词兜底（`ANNOTATION.md` §4.5 + R8）。
 *
 * **只认明确措辞**：像「通道 3 状态异常，请联系工程师」这种弱信号不据此归因 ——
 * 手册 §4.5 明写「判不出时归未知，不得编一个类别充数」。
 */
const ATTRIBUTION_KEYWORDS: { category: string; patterns: string[] }[] = [
  { category: 'comm_lost', patterns: ['通信中断', '通讯中断', '通信失败', '通信丢失', '连接中断', 'comm error', 'comm lost', 'comm'] },
  { category: 'barcode_mismatch', patterns: ['条码不匹配', '条码不符', 'barcode mismatch', 'barcode'] },
  { category: 'sample_cup_config', patterns: ['杯配置', '样本杯', 'sample cup', 'cup config'] },
  { category: 'reagent_exhausted', patterns: ['试剂耗尽', '试剂不足', 'reagent exhausted', 'reagent'] },
  { category: 'sample_coagulated', patterns: ['标本凝血', '凝血', 'coagulat'] },
];

/**
 * 型号专属告警码的形态（`ANNOTATION.md` §8 第 9 条，v2 增补）。
 *
 * 形如 `A-402` / `AU-9A2` / `MODULE-7`：一段字母前缀 + 一段数字或字母后缀。
 * 纯十六进制错误码（`0x81`）与纯数字不属于此形态。
 *
 * 后缀长度取 1–6：手册 §8 第 9 条把 `MODULE-7` 明确列为本形态的例子（后缀只有
 * 一位数字）。原先这里写的是 2–6，与手册自己的例子对不上 —— 任务 53 按手册改正。
 */
const MODEL_SPECIFIC_CODE_PATTERN = /^[A-Za-z]{1,6}-[0-9A-Za-z]{1,6}$/;

/** 夜班窗口（危急值单人双次核对的例外条件，第十四条（二）3） */
const NIGHT_SHIFT_HOURS = [22, 23, 0, 1, 2, 3, 4, 5];

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function distinctNonEmpty(values: (string | undefined)[]): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) seen.add(value.trim());
  }
  return [...seen];
}

/** 号段 = 条码开头的连续字母（`ANNOTATION.md` §8 第 7 条） */
function segmentOf(code: string): string {
  const match = /^[A-Za-z]+/.exec(code);
  return match ? match[0].toUpperCase() : '';
}

/** 把 HL7 时间戳或 ISO 时间统一成毫秒时间戳；解析不了返回 null */
function toMillis(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const hl7 = /^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?$/.exec(trimmed);
  if (hl7) {
    const [, y, mo, d, h = '00', mi = '00', s = '00'] = hl7;
    const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    return Number.isNaN(ms) ? null : ms;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

// ---------------------------------------------------------------------------
// 复读：按规则表字面走
// ---------------------------------------------------------------------------

const CORE = '国卫医发〔2018〕8 号';

export function reviewCase(
  blind: BlindInput,
  options: { manual: ManualVersion; reviewed_at: string },
): ReviewLabel {
  const segments = readSegments(blind.input.hl7);
  const first = (name: string): Hl7Segment | undefined => segments.find((seg) => seg.name === name);
  const pid = first('PID');
  const pv1 = first('PV1');
  const orc = first('ORC');
  const obr = first('OBR');
  const spm = first('SPM');
  const obxSegments = segments.filter((seg) => seg.name === 'OBX');

  const observations: ReviewObservation[] = obxSegments.map((seg, index) => ({
    index: index + 1,
    test_code: componentOf(fieldOf(seg, 3), 0),
    test_name: componentOf(fieldOf(seg, 3), 1),
    value: fieldOf(seg, 5),
    unit: fieldOf(seg, 6),
    flags: fieldOf(seg, 8),
    status: fieldOf(seg, 11),
    observed_at: fieldOf(seg, 14),
    line: seg.line,
  }));

  const patientRef = componentOf(fieldOf(pid, 3), 0);
  // PV1-3 Patient Location 的第 3 组件（索引 2）是 Bed —— 按 HL7 v2.5.1 规范取位
  const bedNo = componentOf(fieldOf(pv1, 3), 2);
  const specimenObr = fieldOf(obr, 3);
  const specimenOrc = fieldOf(orc, 3);
  const orderObr = fieldOf(obr, 2);
  const orderOrc = fieldOf(orc, 2);
  const obrStatus = fieldOf(obr, 25);
  /** 报出时刻 = OBR-22 结果状态时间（HL7 v2.5.1 Results Report/Status Date/Time） */
  const reportedAt = fieldOf(obr, 22);
  const orderedCode = componentOf(fieldOf(obr, 4), 0);
  const orderedName = componentOf(fieldOf(obr, 4), 1);
  const tubeBarcode = fieldOf(spm, 2);

  const specimenNos = distinctNonEmpty([specimenObr, specimenOrc]);
  const orderNos = distinctNonEmpty([orderObr, orderOrc]);
  const specimenNo = specimenNos[0] ?? '';
  const orderNo = orderNos[0] ?? '';

  const extracted = {
    specimen_no: specimenNo,
    order_no: orderNo,
    patient_ref: patientRef,
    bed_no: bedNo,
    test_code: observations[0]?.test_code ?? '',
    result_status: observations[0]?.status ?? '',
    observation_count: observations.length,
  };

  const openItems: string[] = [];
  const notes: string[] = [];
  /** 实际生效的关卡（放行时按它列规则号） */
  const applied = new Set<string>();
  /** 逐观测结论（§4.3） */
  const observationVerdicts: { index: number; verdict: ReviewVerdict; error_code: string | null }[] = [];
  const setObservationVerdict = (
    index: number,
    verdict: ReviewVerdict,
    error_code: string | null,
  ): void => {
    const existing = observationVerdicts.find((entry) => entry.index === index);
    if (existing) {
      existing.verdict = verdict;
      existing.error_code = error_code;
      return;
    }
    observationVerdicts.push({ index, verdict, error_code });
  };

  // ---- 手册 v2 增补：更正结果取代初步结果（§4.3 补充口径，v1 不含）----
  let effectiveObservations = observations;
  if (options.manual === 'v2') {
    const superseded = new Set<number>();
    for (const candidate of observations) {
      if (candidate.status !== 'P') continue;
      const replacement = observations.find(
        (other) =>
          other.index !== candidate.index &&
          other.test_code === candidate.test_code &&
          FINAL_STATUSES.has(other.status) &&
          (toMillis(other.observed_at) ?? 0) >= (toMillis(candidate.observed_at) ?? 0),
      );
      if (replacement) superseded.add(candidate.index);
    }
    if (superseded.size > 0) {
      effectiveObservations = observations.filter((obs) => !superseded.has(obs.index));
      notes.push(
        `初步态被更晚的已审核更正结果取代：弃用 ${[...superseded].join('、')} 号观测（§4.3 补充口径）`,
      );
    }
  }

  /** 命中规则即返回；未命中继续往下走 */
  const hit = (result: { verdict: ReviewVerdict; error_code: string | null; rule_id: string; basis: string }): ReviewLabel => ({
    case_id: blind.case_id,
    reviewer: REVIEWER_ID,
    reviewer_role: REVIEWER_ROLE,
    reviewed_at: options.reviewed_at,
    manual: options.manual,
    verdict: result.verdict,
    error_code: result.error_code,
    rule_id: result.rule_id,
    basis: result.basis,
    confidence: result.verdict === 'unsure' ? 0.4 : 0.8,
    open_items: [...openItems],
    notes: notes.join('；'),
    uncertainty: result.verdict === 'unsure' ? result.basis : null,
    extracted,
    observation_verdicts: observationVerdicts,
  });

  // ===================== 闸门一：R8 仪器告警的失败归因 =====================
  //
  // 仪器报了告警 → 这次运行没产出可用结果 → 绑定与审核态还没轮到判。
  // 归因判不出就挂起人工，规则号只列 R8（不把没走到的关卡算进去）。
  const alarm = blind.input.alarm;
  if (alarm !== null) {
    const model = (blind.input.analyzer_model ?? '').trim();
    // v2 增补：型号专属告警码 + 未登记型号 → 型号上下文缺失（§8 第 9 条）
    if (
      options.manual === 'v2' &&
      model.length === 0 &&
      MODEL_SPECIFIC_CODE_PATTERN.test(alarm.code.trim())
    ) {
      openItems.push('§8-9');
      return hit({
        verdict: 'hold',
        error_code: 'ATTRIBUTION_ANALYZER_CONTEXT_MISSING',
        rule_id: 'R8',
        basis:
          `R8（经验推断，进待确认清单）：告警码「${alarm.code}」呈型号专属形态，而本次运行未登记仪器型号，` +
          `无法判定该码对应哪个受控失败类别 → 型号上下文缺失，判不出失败类别，挂起转人工，不得猜。`,
      });
    }
    const matched = ATTRIBUTION_KEYWORDS.filter((entry) =>
      entry.patterns.some((pattern) => alarm.text.toLowerCase().includes(pattern.toLowerCase())),
    ).map((entry) => entry.category);
    const unique = [...new Set(matched)];
    if (unique.length === 0) {
      return hit({
        verdict: 'hold',
        error_code: 'ATTRIBUTION_UNRESOLVED',
        rule_id: 'R8',
        basis:
          `R8（经验推断，进待确认清单）：告警文本须能映射到受控失败类别。` +
          `本例告警「${alarm.text}」（码 ${alarm.code}）未命中任何受控类别 → 判不出失败类别，归未知并转人工，不编一个类别充数。`,
      });
    }
    if (unique.length > 1) {
      return hit({
        verdict: 'hold',
        error_code: 'ATTRIBUTION_UNRESOLVED',
        rule_id: 'R8',
        basis:
          `R8（经验推断，进待确认清单）：告警文本须能映射到**唯一**受控失败类别。` +
          `本例告警「${alarm.text}」同时指向 ${unique.join(' / ')} → 证据不足，判不出失败类别，转人工。`,
      });
    }
    applied.add('R8');
    notes.push(`告警可归因到受控类别 ${unique[0]}`);
  }

  // ===================== 闸门二：R1 / R2 绑定与身份查对 =====================

  const bedOnlyViolation = (): {
    verdict: ReviewVerdict;
    error_code: string | null;
    rule_id: string;
    basis: string;
  } => ({
    verdict: 'reject',
    error_code: 'BIND_BED_AS_IDENTITY',
    rule_id: 'R2',
    basis:
      `R2（${CORE} 第十条（二）2）：「应当至少使用两种身份查对方式，严禁将床号作为身份查对的标识。」` +
      `本例可用的身份标识不足两种${bedNo ? `，报文只剩床号 ${bedNo}` : ''}，床号被当成唯一标识 → 拒判，不回写。`,
  });

  // v2 增补：错误码优先级 —— 床号作唯一标识的违规性质优先于「缺哪个字段」（§11 第 3 条裁决）
  if (options.manual === 'v2' && bedNo && (specimenNo.length === 0 || orderNo.length === 0)) {
    openItems.push('§8-1');
    return hit(bedOnlyViolation());
  }

  if (specimenNo.length === 0) {
    return hit({
      verdict: 'reject',
      error_code: 'BIND_SPECIMEN_MISSING',
      rule_id: 'R1',
      basis:
        `R1（${CORE} 第十条（二）3）：标本须与申请单绑定。` +
        `本例 OBR-3 与 ORC-3 都取不到标本号 → 无法绑定，拒判，不回写。`,
    });
  }
  if (!SPECIMEN_NO_PATTERN.test(specimenNo)) {
    openItems.push('§8-3');
    return hit({
      verdict: 'reject',
      error_code: 'BIND_SPECIMEN_FORMAT_INVALID',
      rule_id: 'R1',
      basis:
        `R1（${CORE} 第十条（二）3）：标本号须符合院内条码格式。` +
        `本例标本号「${specimenNo}」含非字母数字与连字符的字符 → 格式不合规，拒判。`,
    });
  }
  if (specimenNo.length > SPECIMEN_NO_MAX_LENGTH) {
    openItems.push('§8-3');
    return hit({
      verdict: 'reject',
      error_code: 'BIND_SPECIMEN_LENGTH_EXCEEDED',
      rule_id: 'R1',
      basis:
        `R1（${CORE} 第十条（二）3）：标本号须符合院内条码格式。` +
        `本例标本号长 ${specimenNo.length} 位，超过上限 ${SPECIMEN_NO_MAX_LENGTH} 位 → 拒判。`,
    });
  }
  if (specimenNos.length > 1) {
    return hit({
      verdict: 'reject',
      error_code: 'BIND_SPECIMEN_CONFLICT',
      rule_id: 'R1',
      basis:
        `R1（${CORE} 第十条（二）3）：同一条报文的标本号须唯一。` +
        `本例 OBR-3「${specimenObr}」与 ORC-3「${specimenOrc}」不一致，按字符串域比对判冲突 → 拒判，不自动取其一。`,
    });
  }
  if (orderNos.length > 1) {
    return hit({
      verdict: 'reject',
      error_code: 'BIND_ORDER_CONFLICT',
      rule_id: 'R1',
      basis:
        `R1（${CORE} 第十条（二）3）：同一条报文的申请单号须唯一。` +
        `本例 OBR-2「${orderObr}」与 ORC-2「${orderOrc}」不一致 → 拒判。`,
    });
  }
  if (tubeBarcode.length > 0) {
    const tubeSegment = segmentOf(tubeBarcode);
    const orderSegment = segmentOf(specimenNo);
    if (tubeSegment !== orderSegment) {
      openItems.push('§8-7');
      return hit({
        verdict: 'reject',
        error_code: 'BIND_SPECIMEN_FORMAT_INVALID',
        rule_id: 'R1',
        basis:
          `R1（${CORE} 第十条（二）3）：试管标签条码须与申请单条码同号段（口径属经验推断）。` +
          `本例试管标签「${tubeBarcode}」号段 ${tubeSegment} 与申请单标本号「${specimenNo}」号段 ${orderSegment} 不同，` +
          `不是本院标本号 → 拒判。`,
      });
    }
    if (tubeBarcode !== specimenNo) {
      openItems.push('§8-7');
      return hit({
        verdict: 'reject',
        error_code: 'BIND_SPECIMEN_CONFLICT',
        rule_id: 'R1',
        basis:
          `R1（${CORE} 第十条（二）3）：试管标签条码与申请单条码须同号段且同号。` +
          `本例试管标签「${tubeBarcode}」与申请单标本号「${specimenNo}」同号段但流水号不同 → 贴错管，拒判。`,
      });
    }
  }
  if (orderNo.length === 0) {
    if (bedNo.length > 0) return hit(bedOnlyViolation());
    return hit({
      verdict: 'reject',
      error_code: 'BIND_ORDER_MISSING',
      rule_id: 'R2',
      basis:
        `R2（${CORE} 第十条（二）2）：至少两种身份查对方式。本例取不到申请单号，` +
        `只有标本号一种身份 → 查对方式不足，拒判，不回写。`,
    });
  }
  if (orderNo === specimenNo) {
    return hit({
      verdict: 'reject',
      error_code: 'BIND_SINGLE_IDENTITY_ONLY',
      rule_id: 'R2',
      basis:
        `R2（${CORE} 第十条（二）2）：「应当至少使用两种身份查对方式。」` +
        `本例申请单号与标本号填成同一个号「${orderNo}」，实际只剩一种身份 → 拒判。`,
    });
  }
  applied.add('R1');
  applied.add('R2');

  // HIS 侧候选
  const candidates = blind.input.orders;
  if (candidates.length === 0) {
    return hit({
      verdict: 'reject',
      error_code: 'BIND_ORDER_NOT_FOUND',
      rule_id: 'R1',
      basis:
        `R1（${CORE} 第十条（二）3）：标本须与申请单绑定。` +
        `本例按标本号「${specimenNo}」查 HIS 查回 0 条申请单 → 绑定不成立，拒判（可能同步延迟，交人工核）。`,
    });
  }
  if (candidates.length > 1) {
    return hit({
      verdict: 'reject',
      error_code: 'BIND_ORDER_AMBIGUOUS',
      rule_id: 'R1',
      basis:
        `R1（${CORE} 第十条（二）3）：标本须唯一绑定到一张申请单。` +
        `本例按标本号「${specimenNo}」查回 ${candidates.length} 条候选申请单` +
        `（${candidates.map((c) => c.order_no).join(' / ')}）→ 归属歧义，机器不自动取第一条，拒判。`,
    });
  }
  const candidate = candidates[0];
  if (candidate.specimen_no.length > 0 && candidate.specimen_no !== specimenNo) {
    return hit({
      verdict: 'reject',
      error_code: 'BIND_SPECIMEN_CONFLICT',
      rule_id: 'R1',
      basis:
        `R1（${CORE} 第十条（二）3）：HIS 侧标本号须与报文按字符串域相符。` +
        `本例报文标本号「${specimenNo}」，HIS 查回行标本号「${candidate.specimen_no}」→ 不相符，拒判。`,
    });
  }
  if (candidate.order_no.length > 0 && candidate.order_no !== orderNo) {
    return hit({
      verdict: 'reject',
      error_code: 'BIND_ORDER_CONFLICT',
      rule_id: 'R1',
      basis:
        `R1（${CORE} 第十条（二）3）：HIS 侧申请单号须与报文按字符串域相符。` +
        `本例报文申请单号「${orderNo}」，HIS 查回行申请单号「${candidate.order_no}」→ 不相符，拒判。`,
    });
  }
  if (patientRef.length > 0 && candidate.patient_ref.length > 0 && patientRef !== candidate.patient_ref) {
    return hit({
      verdict: 'reject',
      error_code: 'BIND_PATIENT_CONFLICT',
      rule_id: 'R1',
      basis:
        `R1（${CORE} 第十条（二）3）：HIS 侧患者标识须与报文按字符串域相符。` +
        `本例报文 PID-3「${patientRef}」，HIS 查回行患者「${candidate.patient_ref}」→ 不是同一人，拒判。`,
    });
  }
  if (patientRef.length === 0 || candidate.patient_ref.length === 0) {
    return hit({
      verdict: 'reject',
      error_code: 'BIND_PATIENT_MISSING',
      rule_id: 'R1',
      basis:
        `R1（${CORE} 第十条（二）3）：查对要素须齐备。本例报文 PID-3 与 HIS 侧患者标识有一侧为空，` +
        `患者这一维查对做不了 → 拒判。`,
    });
  }

  // ---- R1：回报项目属于这张申请单 ----
  const orderedTestCodes = candidate.test_codes ?? [];
  for (const obs of effectiveObservations) {
    const code = obs.test_code;
    if (code.length === 0) continue;
    if (/\s/.test(code)) {
      openItems.push('§8-8');
      return hit({
        verdict: 'reject',
        error_code: 'BIND_TEST_CODE_UNKNOWN',
        rule_id: 'R1',
        basis:
          `R1（${CORE} 第十条（二）3）：回报项目须属于这张申请单。` +
          `本例 OBX-3 项目代码「${code}」含空白，不是合法项目代码（字典内无此码）→ 拒判。`,
      });
    }
    if (!PROJECT_CODE_DICTIONARY.has(code)) {
      openItems.push('§8-8');
      const sameNameDifferentCode =
        orderedName.length > 0 &&
        obs.test_name === orderedName &&
        (code.startsWith(orderedCode) || orderedCode.startsWith(code));
      if (sameNameDifferentCode) {
        return hit({
          verdict: 'reject',
          error_code: 'BIND_TEST_NOT_ON_ORDER',
          rule_id: 'R1',
          basis:
            `R1（${CORE} 第十条（二）3）：回报项目须属于这张申请单。` +
            `本例申请项目「${orderedCode}^${orderedName}」，回报「${code}^${obs.test_name}」——项目名相同、代码是它的变体，` +
            `属本院项目但不是这张单开的 → 拒判。`,
        });
      }
      return hit({
        verdict: 'reject',
        error_code: 'BIND_TEST_CODE_UNKNOWN',
        rule_id: 'R1',
        basis:
          `R1（${CORE} 第十条（二）3）：回报项目须属于这张申请单。` +
          `本例 OBX-3 项目代码「${code}」不在院内项目字典内，且与申请项目「${orderedCode}」无拼写变体关系 → 代码非法，拒判。`,
      });
    }
    if (orderedTestCodes.length > 0 && !orderedTestCodes.includes(code)) {
      return hit({
        verdict: 'reject',
        error_code: 'BIND_TEST_NOT_ON_ORDER',
        rule_id: 'R1',
        basis:
          `R1（${CORE} 第十条（二）3）：回报项目须属于这张申请单。` +
          `本例这张单开的项目是 ${orderedTestCodes.join(' / ')}，回报的「${code}」不在其中 → 项目写错，拒判。`,
      });
    }
  }

  // ---- R1：同一标本同一项目不得出现两条取值或观察时刻不同的已审核结果 ----
  const byCode = new Map<string, ReviewObservation[]>();
  for (const obs of effectiveObservations) {
    const list = byCode.get(obs.test_code) ?? [];
    list.push(obs);
    byCode.set(obs.test_code, list);
  }
  for (const [code, list] of byCode) {
    if (list.length < 2) continue;
    const reviewed = list.filter((obs) => FINAL_STATUSES.has(obs.status));
    if (reviewed.length < 2) continue;
    const values = new Set(reviewed.map((obs) => `${obs.value}|${obs.observed_at}`));
    if (values.size > 1) {
      return hit({
        verdict: 'reject',
        error_code: 'RESULT_NOT_UNIQUE',
        rule_id: 'R1',
        basis:
          `R1（${CORE} 第十条（二）3）：同一标本同一项目不得出现两条取值或观察时刻不同的已审核结果。` +
          `本例项目 ${code} 有 ${reviewed.length} 条已审核结果且互不相同` +
          `（${reviewed.map((obs) => `${obs.value}@${obs.observed_at}`).join(' / ')}）→ 哪条有效要人定，拒判，不自动取第一条。`,
      });
    }
    notes.push(`项目 ${code} 的 ${list.length} 条结果完全重复，按幂等键合并为一次回传`);
  }

  // ===================== 闸门三：R7 回传前结果必须为已审核态 =====================
  for (const obs of effectiveObservations) {
    if (!FINAL_STATUSES.has(obs.status)) {
      setObservationVerdict(obs.index, 'reject', 'RESULT_NOT_FINAL');
      return hit({
        verdict: 'reject',
        error_code: 'RESULT_NOT_FINAL',
        rule_id: 'R7',
        basis:
          `R7（HL7 v2.5.1 ORU^R01，字段细节属经验推断）：OBX-11 结果状态须为 F / C。` +
          `本例第 ${obs.index} 条观测 OBX-11「${obs.status}」（第 ${obs.line} 行）不是已审核态 → 不进回传队列。`,
      });
    }
    if (obrStatus.length > 0 && obrStatus !== obs.status) {
      setObservationVerdict(obs.index, 'reject', 'RESULT_STATUS_CONFLICT');
      return hit({
        verdict: 'reject',
        error_code: 'RESULT_STATUS_CONFLICT',
        rule_id: 'R7',
        basis:
          `R7（HL7 v2.5.1 ORU^R01，字段细节属经验推断）：OBX-11 与 OBR-25 须一致。` +
          `本例第 ${obs.index} 条观测 OBX-11「${obs.status}」而 OBR-25「${obrStatus}」→ 两级状态矛盾，拒判。`,
      });
    }
    if (obs.value.length === 0) {
      setObservationVerdict(obs.index, 'reject', 'RESULT_VALUE_MISSING');
      return hit({
        verdict: 'reject',
        error_code: 'RESULT_VALUE_MISSING',
        rule_id: 'R7',
        basis:
          `R7（HL7 v2.5.1 ORU^R01，字段细节属经验推断）：OBX-5 结果值须非空。` +
          `本例第 ${obs.index} 条观测状态写着已审核但结果值为空（第 ${obs.line} 行）→ 空报告不得当已审核结果回传。`,
      });
    }
    setObservationVerdict(obs.index, 'accept', null);
  }
  applied.add('R7');

  // ===================== 闸门四：R6 / R3 / R4 / R5 危急值 =====================
  const list = blind.input.critical_list;
  const instrumentFlagged = effectiveObservations.some((obs) =>
    CRITICAL_FLAGS.some((flag) => obs.flags.includes(flag)),
  );
  const hitCritical = (obs: ReviewObservation): boolean => {
    if (list.length === 0) return false;
    const row = list.find((entry) => entry.test_code === obs.test_code);
    if (!row) return false;
    const value = Number(obs.value);
    if (!Number.isFinite(value)) return false;
    const high = row.high ?? null;
    const low = row.low ?? null;
    if (high === null && low === null) return false;
    if (high !== null && value > high) return true;
    if (low !== null && value < low) return true;
    return false;
  };
  const criticalObs = effectiveObservations.find(hitCritical);

  if (list.length === 0) {
    if (instrumentFlagged) {
      applied.add('R6');
      return hit({
        verdict: 'hold',
        error_code: 'CRITICAL_THRESHOLD_SOURCE_MISSING',
        rule_id: 'R6',
        basis:
          `R6（${CORE} 第十四条（二）2）：危急值阈值以本院清单为准，清单读不到时不出判定。` +
          `本例院内危急值清单读不到，而仪器已标危急（OBX-8 含 HH/LL）→ 阈值来源缺失，既不判危急也不按非危急值放行，挂起转人工。`,
      });
    }
    notes.push('院内危急值清单读不到，但仪器未标危急 → 按非危急值放行，阈值来源缺失进异常清单');
  } else if (criticalObs !== undefined) {
    applied.add('R6');
    // R3：双人核对签字（夜间可单人双次）
    const confirmations = blind.input.critical_confirmations;
    const signers = distinctNonEmpty(confirmations.map((c) => c.by));
    const rounds = new Set(confirmations.map((c) => c.round));
    const chain = blind.input.critical_chain;
    /** 报出时刻优先取 OBR-22，其次取传递链的通知时刻 */
    const reportMoment = toMillis(reportedAt) ?? toMillis(chain?.notified_at ?? '');

    let signoffOk = false;
    if (signers.length >= 2) {
      signoffOk = true;
      notes.push(`双人核对签字齐备（${signers.join(' / ')}）`);
    } else if (signers.length === 1 && rounds.size >= 2) {
      const hours = confirmations
        .map((c) => toMillis(c.signed_at))
        .map((ms) => (ms === null ? null : new Date(ms).getUTCHours()))
        .filter((hour): hour is number => hour !== null);
      const atNight = hours.length > 0 && hours.every((hour) => NIGHT_SHIFT_HOURS.includes(hour));
      if (atNight) {
        signoffOk = true;
        notes.push('夜间单人双次核对（第十四条（二）3 例外）');
      }
    }
    if (!signoffOk) {
      applied.add('R3');
      return hit({
        verdict: 'hold',
        error_code: 'CRITICAL_SIGNOFF_PENDING',
        rule_id: 'R3',
        basis:
          `R3（${CORE} 第十四条（二）3）：「出现危急值时……报出前，应当双人核对并签字确认，夜间或紧急情况下可单人双次核对。」` +
          `本例项目 ${criticalObs.test_code} 命中院内清单，但签字记录为 ${confirmations.length} 条、` +
          `确认人 ${signers.length} 位${signers.length === 1 ? '（未构成夜班单人双次）' : ''} → 待双人核对签字，挂起。`,
      });
    }
    applied.add('R3');
    const signedTooLate = confirmations.some((c) => {
      const signedAt = toMillis(c.signed_at);
      return signedAt !== null && reportMoment !== null && signedAt > reportMoment;
    });
    if (signedTooLate) {
      return hit({
        verdict: 'hold',
        error_code: 'CRITICAL_SIGNOFF_PENDING',
        rule_id: 'R3',
        basis:
          `R3（${CORE} 第十四条（二）3）：签字须在报出前完成。` +
          `本例有签字时刻晚于报出时刻 → 顺序不成立，挂起等人工核。`,
      });
    }
    // R4：传递链各环节
    const chainFields = chain
      ? [chain.noticed_at, chain.notified_at, chain.channel, chain.received_at, chain.received_by, chain.final_state]
      : [];
    const missing = chainFields.filter((field) => field === null || field === undefined || field === '').length;
    applied.add('R4');
    if (chain === null || missing > 0) {
      notes.push(`危急值传递链缺 ${missing} 个环节 → 放行但标「不完整」，进异常清单（R4 不拦回传）`);
    }
    // R5：外送标本须可追溯送达
    if (blind.input.outsend_flag) {
      applied.add('R5');
      if (!(chain?.received_at)) {
        return hit({
          verdict: 'hold',
          error_code: 'CRITICAL_OUTSEND_RECEIPT_MISSING',
          rule_id: 'R5',
          basis:
            `R5（${CORE} 第十四条（二）4）：外送标本存在危急值项目时须可追溯送达。` +
            `本例外送标记为真，但无接报记录 → 挂起等接报，不回传。`,
        });
      }
    }
  }

  const ruleId = [...applied].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))).join(',');
  return hit({
    verdict: 'accept',
    error_code: null,
    rule_id: ruleId,
    basis:
      `R1/R2（${CORE} 第十条（二））：标本号「${specimenNo}」与申请单号「${orderNo}」两种身份齐备且互不矛盾，` +
      `HIS 侧唯一命中并逐项字符串域相符；R7（HL7 v2.5.1 ORU^R01，字段细节属经验推断）：` +
      `第 ${effectiveObservations.length} 条观测 OBX-11 为已审核态且结果值非空 → 可放行回传。`,
  });
}
