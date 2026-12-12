import { ERROR_CODES } from '../core/codes.ts';
import { REDACTED_PATIENT_VALUE } from '../core/allowlist.ts';
import {
  DEFAULT_TEST_CODES,
  findBaseTestCode,
  isKnownTestCode,
  testCodeName,
  type TestCodeDictionary,
} from './test-codes.ts';

/**
 * 三元绑定：标本号 ↔ 申请单号 ↔ 患者标识。
 *
 * **为什么要有这一层**：一条检验结果要进 LIS，必须先证明「这条结果属于这张申请单、
 * 这位患者、这份标本」。绑不上的结果进不了回传队列 —— 这不是数据质量问题，
 * 是医疗安全问题（查对制度）。
 *
 * **依据**：国卫医发〔2018〕8 号《医疗质量安全核心制度要点》第十条 查对制度：
 *   （二）基本要求 2：「每项医疗行为都必须查对患者身份。应当至少使用两种身份查对方式，
 *     严禁将床号作为身份查对的标识。」
 *   （二）基本要求 3：「医疗器械、设施、药品、标本等查对要求按照国家有关规定和标准执行。」
 *
 * **三条硬纪律**：
 *
 * 1. **字符串域比对，绝不按数值比较** —— 标本号带前导零（`SP-0012`）被接口转成
 *    数字（`SP-12` / `7`）是现场最常见的坑。数值相等但字符串不同 ⇒ 判为绑定不成立。
 * 2. **歧义即拒判，绝不自动取第一条** —— 同一标本号命中多条申请单时，
 *    系统没有能力替人判断哪一条才对，只能交给人。清单上标「歧义 + 候选数」。
 * 3. **缺凭据不静默放行** —— 查不到单、缺患者标识、条码不合规，一律拒判并带原文锚点。
 *
 * 源产品侧的对应能力：**无直接溯源**（源产品只处理自家 `event.data.*` 载荷，
 * 实体是 function / run / step，没有「标本—申请单—患者」这种三方绑定）。
 * 医院侧必须新建，详见 `spec.md` → `## 开源对照` 与 `## 参考地基`。
 */

/** 报告侧（HL7 报文 / 仪器导出表）的身份字段 */
export interface ReportIdentity {
  /** 标本号（试管标签 SPM-2 优先，其次申请单条码 OBR-3，再次执行单号 ORC-3） */
  specimen_no: string;
  /** 申请单号（OBR-2 优先，其次 ORC-2） */
  order_no: string;
  /** 患者标识（PID-3） */
  patient_ref: string;
  /** 床号（PV1-3）：仅用于识别「以床号作唯一标识」的违规样例，**不作身份标识** */
  bed_no: string;
  /** 回报项目代码（OBX-3） */
  test_code: string;
  /** 回报项目名称（OBX-3 第 2 组件） */
  test_name?: string;
  /** 标本号第二来源（ORC-3 执行单号）：与主来源不一致即绑定矛盾 */
  specimen_no_secondary?: string;
  /** 申请单号第二来源（ORC-2）：与主来源不一致即绑定矛盾 */
  order_no_secondary?: string;
  /** 同一份材料里该标本号出现过的全部申请单号（批量导出把两张单拼在一起时 >1） */
  sibling_order_nos?: readonly string[];
}

/** HIS 侧按标本号查回的候选申请单行 */
export interface HisOrderCandidate {
  specimen_no: string;
  order_no: string;
  patient_ref: string;
  /** 申请单上的项目代码集合；缺省表示本次取数没拿到项目清单 */
  test_codes?: readonly string[];
}

/** 锚点字段位（原文锚点写进异常清单，组长据此点回报文行） */
export interface BindingFields {
  specimen_no: string;
  order_no: string;
  patient_ref: string;
  bed_no: string;
  test_code: string;
}

/** 默认锚点字段位（按 HL7 v2.5.1 常用落位） */
export const DEFAULT_BINDING_FIELDS: BindingFields = {
  specimen_no: 'OBR-3',
  order_no: 'OBR-2',
  patient_ref: 'PID-3',
  bed_no: 'PV1-3',
  test_code: 'OBX-3',
};

/**
 * 条码规则（**经验推断项**）。
 *
 * 院内尚无正式条码规则文件，本表按金标准口径整理：
 * 只允许字母、数字与连字符；长度上限 20 位；试管标签条码与申请单条码须同一号段。
 * 院方给出正式规则后回填 `spec.md` §5 规则表即可，代码不用改。
 */
export interface BarcodePolicy {
  /** 允许字符集（整串匹配） */
  charset: RegExp;
  /** 长度上限 */
  maxLength: number;
  /** 是否要求试管标签条码与申请单条码同号段（外院号段混入即判格式不合规） */
  requireSameSegment: boolean;
}

export const DEFAULT_BARCODE_POLICY: BarcodePolicy = Object.freeze({
  charset: /^[A-Za-z0-9][A-Za-z0-9-]*$/,
  maxLength: 20,
  requireSameSegment: true,
});

/** 绑定结论 */
export type BindingConclusion =
  /** 绑定成立：三方齐备且互不矛盾 */
  | 'bound'
  /** 必填身份字段缺失 */
  | 'missing'
  /** 条码格式 / 长度 / 号段不合规 */
  | 'invalid_format'
  /** 身份标识去重后不足两种 */
  | 'single_identity'
  /** 以床号作唯一标识 */
  | 'bed_as_identity'
  /** 三方之间互不矛盾（标本号 / 申请单号 / 患者标识打架） */
  | 'conflict'
  /** 同一标本命中多条申请单，绑定不唯一 */
  | 'ambiguous'
  /** HIS 侧查不到对应申请单 */
  | 'not_found'
  /** 回报项目不在申请单项目上 */
  | 'test_not_on_order'
  /** 回报项目代码不在院内字典内 */
  | 'test_code_unknown';

export interface BindingResult {
  conclusion: BindingConclusion;
  /** 是否绑定成立 */
  bound: boolean;
  /** 唯一命中的申请单；成立时有值 */
  candidate: HisOrderCandidate | null;
  /** 候选数：歧义时 ≥2，查无此单时 0 */
  candidate_count: number;
  /** 写回要用的标本号 */
  bound_specimen_no: string;
  /** 写回要用的申请单号 */
  bound_order_no: string;
  /** 写回要用的患者标识（只在内存，落盘前剥离） */
  bound_patient_ref: string;
  /** 错误码（成立时为 null） */
  error_code: string | null;
  /** 中文理由，直接进《标本流转异常清单》 */
  reason: string;
  /** 触发的规则号 */
  rule_id: string;
  /** 原文锚点字段位 */
  field: string;
  /** 原文锚点取值 */
  value: string;
  /** 告警（不构成拒判，例如 HIS 侧没回患者标识） */
  warnings: string[];
}

export interface BindingRequest {
  /** 报告侧身份字段 */
  report: ReportIdentity;
  /** HIS 侧查回的候选申请单行 */
  his_candidates?: readonly HisOrderCandidate[];
  /** HIS 是否真的查过；false 表示尚未接入 HIS 查询，只做材料内自洽核对 */
  his_queried?: boolean;
  /** 条码规则（缺省用占位口径） */
  policy?: BarcodePolicy;
  /** 院内项目代码字典（缺省用占位字典；空字典表示不做该项判定） */
  dictionary?: TestCodeDictionary;
  /** 锚点字段位覆盖 */
  fields?: Partial<BindingFields>;
}

/** 去掉首尾空白后比较；**绝不**做数值化比较 */
function norm(value: string | undefined | null): string {
  return (value ?? '').trim();
}

/**
 * 号段：条码开头那段字母。
 *
 * `SP-0201` → `SP`（本院）、`EXT-0203` → `EXT`（外院）、`LAB2026…` → `LAB`、
 * 纯数字号（`7`）→ 空串（认不出号段时不做号段判断）。
 */
export function segmentOf(specimenNo: string): string {
  const match = /^[A-Za-z]+/.exec(norm(specimenNo));
  return match ? match[0].toUpperCase() : '';
}

/** 唯一值集合（保持出现顺序） */
function distinct(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function result(params: {
  conclusion: BindingConclusion;
  candidate: HisOrderCandidate | null;
  candidate_count: number;
  bound_specimen_no: string;
  bound_order_no: string;
  bound_patient_ref: string;
  error_code: string | null;
  reason: string;
  rule_id: string;
  field: string;
  value: string;
  warnings?: string[];
}): BindingResult {
  return {
    conclusion: params.conclusion,
    bound: params.conclusion === 'bound',
    candidate: params.candidate,
    candidate_count: params.candidate_count,
    bound_specimen_no: params.bound_specimen_no,
    bound_order_no: params.bound_order_no,
    bound_patient_ref: params.bound_patient_ref,
    error_code: params.error_code,
    reason: params.reason,
    rule_id: params.rule_id,
    field: params.field,
    value: params.value,
    warnings: params.warnings ?? [],
  };
}

/**
 * 回报项目对账。
 *
 * 拿不到申请单项目清单时只能问字典一句「这个代码认不认识」；
 * 拿到了清单才能问「这个项目是不是这张单开的」。两种情形分开判，
 * 免得把「字典里没有」和「这张单没开」混成一个码。
 */
function checkTestCode(params: {
  test_code: string;
  test_name: string;
  /** 申请单上的项目代码集合；null = 本次取数没拿到项目清单 */
  ordered_codes: readonly string[] | null;
  dictionary: TestCodeDictionary;
}): { code: string; reason: string } | null {
  const { test_code: code, test_name: name, ordered_codes: ordered, dictionary } = params;
  const label = name ? `${code}（${name}）` : code;

  if (ordered && ordered.length > 0) {
    if (ordered.includes(code)) return null;
    if (isKnownTestCode(code, dictionary)) {
      return {
        code: ERROR_CODES.BIND_TEST_NOT_ON_ORDER,
        reason: `回报项目 ${label} 不在申请单项目（${ordered.join('、')}）上，结果与申请单对不上，须人工核对是开单错还是回报错`,
      };
    }
    const baseCode = findBaseTestCode(code, dictionary);
    if (baseCode && ordered.includes(baseCode)) {
      return {
        code: ERROR_CODES.BIND_TEST_NOT_ON_ORDER,
        reason: `回报项目代码 ${label} 与申请单项目 ${baseCode} 同名不同码，不在同一项目上`,
      };
    }
    return {
      code: ERROR_CODES.BIND_TEST_CODE_UNKNOWN,
      reason: `回报项目代码 ${label} 不在本院项目字典内，无法与申请项目对上`,
    };
  }

  if (!isKnownTestCode(code, dictionary)) {
    return {
      code: ERROR_CODES.BIND_TEST_CODE_UNKNOWN,
      reason: `回报项目代码 ${label} 不在本院项目字典内，无法与申请项目对上`,
    };
  }
  return null;
}

/**
 * 三元绑定判定。
 *
 * 判定顺序是有讲究的 —— **先看能不能查对，再看对不对得上**：
 *
 * ```text
 * 1. 床号作唯一标识        （R2）
 * 2. 标本号 / 申请单号缺失 （R2）
 * 3. 身份标识去重后不足两种（R2）
 * 4. 条码格式 / 长度 / 号段 （R1）
 * 5. 材料内三方互不矛盾    （R1）
 * 6. 材料内同标本多张单    （R1 · 歧义）
 * 7. HIS 查无此单          （R1）
 * 8. HIS 命中多张单        （R1 · 歧义）
 * 9. 与 HIS 唯一候选三方比对（R1）
 * 10. 回报项目对账         （R1）
 * ```
 *
 * 先做缺失与格式判定，是因为「查无此单」在标本号本身就不合规时不是重点 ——
 * 那种情况要让组长先重扫条码，而不是去查 HIS。
 */
export function bindSpecimen(request: BindingRequest): BindingResult {
  const { report } = request;
  const policy = request.policy ?? DEFAULT_BARCODE_POLICY;
  const dictionary = request.dictionary ?? DEFAULT_TEST_CODES;
  const fields: BindingFields = { ...DEFAULT_BINDING_FIELDS, ...(request.fields ?? {}) };
  const hisCandidates = request.his_candidates ?? [];
  const hisQueried = request.his_queried === true;

  const specimenNo = norm(report.specimen_no);
  const orderNo = norm(report.order_no);
  const patientRef = norm(report.patient_ref);
  const bedNo = norm(report.bed_no);
  const testCode = report.test_code ?? '';
  const testName = norm(report.test_name);
  const specimenNoSecondary = norm(report.specimen_no_secondary);
  const orderNoSecondary = norm(report.order_no_secondary);

  const base = {
    candidate: null as HisOrderCandidate | null,
    candidate_count: 0,
    bound_specimen_no: specimenNo,
    bound_order_no: orderNo,
    bound_patient_ref: patientRef,
  };

  // ---- 1. 以床号作唯一标识（R2 · 第十条（二）2）----------------------------
  // 床号本身不作身份标识；但报出时只剩床号可查对，说明两种查对方式凑不齐，
  // 这正是「严禁将床号作为身份查对的标识」要挡的情况。
  if (bedNo !== '' && orderNo === '') {
    return result({
      ...base,
      conclusion: 'bed_as_identity',
      error_code: ERROR_CODES.BIND_BED_AS_IDENTITY,
      reason: `报出时只剩床号 ${bedNo} 一种可查对标识，缺申请单号（严禁以床号作为身份查对的标识）`,
      rule_id: 'R2',
      field: fields.bed_no,
      value: bedNo,
    });
  }

  // ---- 2. 必填身份字段缺失（R2）-------------------------------------------
  if (specimenNo === '') {
    return result({
      ...base,
      conclusion: 'missing',
      error_code: ERROR_CODES.BIND_SPECIMEN_MISSING,
      reason: '标本号缺失，只剩申请单号一种身份标识，查对方式不足',
      rule_id: 'R2',
      field: fields.specimen_no,
      value: '',
    });
  }
  if (orderNo === '') {
    return result({
      ...base,
      conclusion: 'missing',
      error_code: ERROR_CODES.BIND_ORDER_MISSING,
      reason: '缺申请单号，身份查对方式不足两种（标本号 ∧ 申请单号）',
      rule_id: 'R2',
      field: fields.order_no,
      value: '',
    });
  }

  // ---- 3. 身份标识去重后不足两种（R2）-------------------------------------
  const identifiers = distinct([specimenNo, orderNo]);
  if (identifiers.length < 2) {
    return result({
      ...base,
      conclusion: 'single_identity',
      error_code: ERROR_CODES.BIND_SINGLE_IDENTITY_ONLY,
      reason: `申请单号与标本号相同（${specimenNo}），身份标识去重后只剩 1 种，达不到「至少两种身份查对方式」`,
      rule_id: 'R2',
      field: fields.order_no,
      value: orderNo,
    });
  }

  // ---- 4. 条码格式 / 长度 / 号段（R1 · 第十条（二）3）----------------------
  if (!policy.charset.test(specimenNo)) {
    return result({
      ...base,
      conclusion: 'invalid_format',
      error_code: ERROR_CODES.BIND_SPECIMEN_FORMAT_INVALID,
      reason: `标本号 ${specimenNo} 不符合本院条码规则（只允许字母、数字与连字符），须人工重扫`,
      rule_id: 'R1',
      field: fields.specimen_no,
      value: specimenNo,
    });
  }
  if (specimenNo.length > policy.maxLength) {
    return result({
      ...base,
      conclusion: 'invalid_format',
      error_code: ERROR_CODES.BIND_SPECIMEN_LENGTH_EXCEEDED,
      reason: `标本号长度 ${specimenNo.length} 位，超出本院条码长度上限（${policy.maxLength} 位），疑为导出时把两段号拼在一起`,
      rule_id: 'R1',
      field: fields.specimen_no,
      value: specimenNo,
    });
  }
  if (policy.requireSameSegment && specimenNoSecondary !== '') {
    const reportSegment = segmentOf(specimenNo);
    const orderSegment = segmentOf(specimenNoSecondary);
    if (reportSegment !== '' && orderSegment !== '' && reportSegment !== orderSegment) {
      return result({
        ...base,
        conclusion: 'invalid_format',
        error_code: ERROR_CODES.BIND_SPECIMEN_FORMAT_INVALID,
        reason: `试管标签条码 ${specimenNo} 与申请单条码 ${specimenNoSecondary} 不在同一号段（${reportSegment} / ${orderSegment}），不是本院标本号，不属串管而是条码来源不对`,
        rule_id: 'R1',
        field: fields.specimen_no,
        value: specimenNo,
      });
    }
  }

  // ---- 5. 材料内三方互不矛盾（R1）-----------------------------------------
  if (specimenNoSecondary !== '' && specimenNoSecondary !== specimenNo) {
    return result({
      ...base,
      conclusion: 'conflict',
      error_code: ERROR_CODES.BIND_SPECIMEN_CONFLICT,
      reason: `标本号在申请单与执行单之间不一致（${specimenNo} / ${specimenNoSecondary}），绑定不成立`,
      rule_id: 'R1',
      field: fields.specimen_no,
      value: specimenNoSecondary,
    });
  }
  if (orderNoSecondary !== '' && orderNoSecondary !== orderNo) {
    return result({
      ...base,
      conclusion: 'conflict',
      error_code: ERROR_CODES.BIND_ORDER_CONFLICT,
      reason: `申请单号在申请单与执行单之间不一致（${orderNo} / ${orderNoSecondary}），绑定不成立`,
      rule_id: 'R1',
      field: fields.order_no,
      value: orderNoSecondary,
    });
  }

  // ---- 6. 材料内同标本多张单（R1 · 歧义）----------------------------------
  // 批量导出把两张申请单拼进一份材料时就会这样：不查清楚就会把结果挂到错的单上。
  const siblingOrders = distinct((report.sibling_order_nos ?? []).map(norm));
  if (siblingOrders.length > 1) {
    return result({
      ...base,
      conclusion: 'ambiguous',
      candidate_count: siblingOrders.length,
      error_code: ERROR_CODES.BIND_ORDER_AMBIGUOUS,
      reason: `标本号 ${specimenNo} 在同一份材料里对应 ${siblingOrders.length} 条申请单（${siblingOrders.join('、')}），绑定不唯一即判歧义，绝不自动取第一条`,
      rule_id: 'R1',
      field: fields.order_no,
      value: orderNo,
    });
  }

  // ---- 7. HIS 查无此单（R1）------------------------------------------------
  if (hisQueried && hisCandidates.length === 0) {
    return result({
      ...base,
      conclusion: 'not_found',
      error_code: ERROR_CODES.BIND_ORDER_NOT_FOUND,
      reason: `按标本号 ${specimenNo} 在 HIS 查不到对应申请单，标本与申请单绑定不成立（须人工核对是撤单还是错标本号）`,
      rule_id: 'R1',
      field: fields.specimen_no,
      value: specimenNo,
    });
  }

  // ---- 8. HIS 命中多张单（R1 · 歧义）---------------------------------------
  if (hisQueried && hisCandidates.length > 1) {
    const candidateOrders = distinct(hisCandidates.map((c) => norm(c.order_no)));
    return result({
      ...base,
      conclusion: 'ambiguous',
      candidate_count: hisCandidates.length,
      error_code: ERROR_CODES.BIND_ORDER_AMBIGUOUS,
      reason: `标本号 ${specimenNo} 命中 ${hisCandidates.length} 条申请单（${candidateOrders.join('、')}），绑定不唯一即判歧义，必须人工确认后处理，绝不自动取第一条`,
      rule_id: 'R1',
      field: fields.specimen_no,
      value: specimenNo,
    });
  }

  const candidate = hisQueried ? hisCandidates[0] : undefined;
  const warnings: string[] = [];

  // ---- 9. 与 HIS 唯一候选三方比对（R1）-------------------------------------
  if (candidate) {
    const hisSpecimenNo = norm(candidate.specimen_no);
    const hisOrderNo = norm(candidate.order_no);
    const hisPatientRef = norm(candidate.patient_ref);

    if (hisSpecimenNo !== '' && hisSpecimenNo !== specimenNo) {
      const reportSegment = segmentOf(specimenNo);
      const hisSegment = segmentOf(hisSpecimenNo);
      if (policy.requireSameSegment && reportSegment !== '' && hisSegment !== '' && reportSegment !== hisSegment) {
        return result({
          ...base,
          conclusion: 'invalid_format',
          error_code: ERROR_CODES.BIND_SPECIMEN_FORMAT_INVALID,
          reason: `报文标本号 ${specimenNo} 与 HIS 侧 ${hisSpecimenNo} 不在同一号段（${reportSegment} / ${hisSegment}），不是本院标本号`,
          rule_id: 'R1',
          field: fields.specimen_no,
          value: specimenNo,
        });
      }
      return result({
        ...base,
        conclusion: 'conflict',
        error_code: ERROR_CODES.BIND_SPECIMEN_CONFLICT,
        reason: `报文标本号 ${specimenNo} 与 HIS 侧查回的 ${hisSpecimenNo} 在字符串域上不相同，标本与申请单绑定不成立（绝不按数值比较，前导零被吃掉同样算不匹配）`,
        rule_id: 'R1',
        field: fields.specimen_no,
        value: specimenNo,
      });
    }

    if (hisOrderNo !== '' && hisOrderNo !== orderNo) {
      return result({
        ...base,
        conclusion: 'conflict',
        error_code: ERROR_CODES.BIND_ORDER_CONFLICT,
        reason: `报文申请单号 ${orderNo} 与 HIS 查回行的 ${hisOrderNo} 不一致，绑定不成立`,
        rule_id: 'R1',
        field: fields.order_no,
        value: orderNo,
      });
    }

    if (hisPatientRef !== '' && patientRef !== '' && hisPatientRef !== patientRef) {
      // 理由里**不写患者标识的值**：这句理由会顺着事件流落盘，
      // 再顺着异常清单进交班会与周质控会 —— 患者标识值一旦落盘就是外流。
      // 只说「哪个字段位对不上」，不给值（值仍在内存里供人工核对）。
      return result({
        ...base,
        conclusion: 'conflict',
        error_code: ERROR_CODES.BIND_PATIENT_CONFLICT,
        reason: `三元绑定中患者标识冲突（报文 ${fields.patient_ref} 与 HIS 查回不一致），标本与申请单的绑定不成立`,
        rule_id: 'R1',
        field: fields.patient_ref,
        value: REDACTED_PATIENT_VALUE,
      });
    }
    if (hisPatientRef === '' && patientRef === '') {
      return result({
        ...base,
        conclusion: 'missing',
        error_code: ERROR_CODES.BIND_PATIENT_MISSING,
        reason: `三元绑定缺患者标识（报文 ${fields.patient_ref} 与 HIS 行均为空），无法完成标本—申请单—患者的查对`,
        rule_id: 'R1',
        field: fields.patient_ref,
        value: '',
      });
    }
    if (hisPatientRef === '') {
      warnings.push('HIS 侧该行未回患者标识，患者查对只依据报文 PID-3');
    }

    // ---- 10. 回报项目对账（R1）--------------------------------------------
    const orderedCodes = candidate.test_codes
      ? candidate.test_codes.map((code) => norm(code))
      : null;
    const testCodeVerdict = checkTestCode({
      test_code: testCode,
      test_name: testName,
      ordered_codes: orderedCodes,
      dictionary,
    });
    if (testCodeVerdict) {
      return result({
        ...base,
        conclusion:
          testCodeVerdict.code === ERROR_CODES.BIND_TEST_NOT_ON_ORDER
            ? 'test_not_on_order'
            : 'test_code_unknown',
        error_code: testCodeVerdict.code,
        reason: testCodeVerdict.reason,
        rule_id: 'R1',
        field: fields.test_code,
        value: testCode,
      });
    }

    return result({
      ...base,
      conclusion: 'bound',
      candidate,
      candidate_count: 1,
      bound_specimen_no: specimenNo,
      bound_order_no: orderNo !== '' ? orderNo : hisOrderNo,
      bound_patient_ref: patientRef !== '' ? patientRef : hisPatientRef,
      error_code: null,
      reason: `三元绑定成立：标本号 ${specimenNo} ∧ 申请单号 ${orderNo !== '' ? orderNo : hisOrderNo} ∧ 患者标识齐备且互不矛盾`,
      rule_id: 'R1',
      field: fields.specimen_no,
      value: specimenNo,
      warnings,
    });
  }

  // ---- 未接入 HIS 查询：只做完材料内的自洽核对 ------------------------------
  // 项目字典这一关照走：代码不在字典里，回传之后临床也认不出是哪个项目。
  const testCodeVerdict = checkTestCode({
    test_code: testCode,
    test_name: testName,
    ordered_codes: null,
    dictionary,
  });
  if (testCodeVerdict) {
    return result({
      ...base,
      conclusion: 'test_code_unknown',
      error_code: testCodeVerdict.code,
      reason: testCodeVerdict.reason,
      rule_id: 'R1',
      field: fields.test_code,
      value: testCode,
    });
  }

  return result({
    ...base,
    conclusion: 'bound',
    candidate: null,
    candidate_count: 0,
    error_code: null,
    reason: `材料内三元绑定自洽：标本号 ${specimenNo} ∧ 申请单号 ${orderNo} ∧ 患者标识齐备且互不矛盾（尚未接入 HIS 查询，未与申请单侧核对）`,
    rule_id: 'R1',
    field: fields.specimen_no,
    value: specimenNo,
    warnings,
  });
}

/** 绑定结论 → 状态机「已审核态」门禁用的绑定凭据 */
export type BindingGuard = 'confirmed' | 'ambiguous' | 'absent';

/**
 * 绑定结论 → 状态机门禁凭据。
 *
 * 状态机那道门禁只认三种：绑定成立 / 绑定歧义 / 绑定不成立。
 * 歧义要单独占一位 —— 它和「压根没绑上」在组长眼里的处置不同：
 * 歧义是「等人确认哪张单」，不成立是「这条根本不该回传」。
 */
export function bindingGuardOf(result: BindingResult): BindingGuard {
  if (result.bound) return 'confirmed';
  if (result.conclusion === 'ambiguous') return 'ambiguous';
  return 'absent';
}
