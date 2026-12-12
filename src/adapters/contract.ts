import type { SourceRef } from '../core/types.ts';
import type { NormalizedObservation } from './types.ts';

/**
 * 取数适配层的**公共契约**（任务 27）。
 *
 * 四条取数路（HL7 报文 / 仪器导出文件 / HIS 只读 HTTP / HIS 只读数据库视图）
 * 拿回来的东西长得完全不一样，但进引擎之后必须是**同一份结构** ——
 * 否则「同一张单，走 HTTP 绑得上、走视图绑不上」这种事在现场根本查不出是哪边错了。
 *
 * 这份契约把「同一份结构」拆成两半，两半的来源是分开的：
 *
 * | 半边 | 谁提供 | 说明 |
 * |---|---|---|
 * | **结果半边** | A（HL7 报文）/ B（仪器导出表） | 结果值、单位、参考区间、异常标志、审核态、四个时刻 |
 * | **绑定半边** | C（HIS HTTP）/ C2（HIS 只读视图）/ 材料自带的标识 | 标本号、申请单号、患者标识、申请单项目集合 |
 *
 * 为什么要拆两半：**HIS 侧的申请单查询压根不返回结果**（院内接口与视图都只给
 * `specimen_no` / `order_no` / `patient_ref` / 项目代码）。硬让四条路各自「产出
 * 一条完整记录」，结果就是 C/C2 两条路必须编造结果字段 —— 那才是真正的不一致。
 *
 * 拆开之后，一致性验收说的仍然是同一句话、而且是**能兑现**的那句：
 * 同一份脱敏样例走 A/B/C/C2 四条路，**合成出来的规范档案逐字段相等**，
 * 差异只允许出现在「来源标记」字段（哪份材料、哪一行）。
 */

/** 绑定半边：这份标本对应哪张申请单、哪位患者、哪些项目 */
export interface SpecimenBinding {
  /** 标本号（字符串域原样，绝不按数值比较） */
  specimen_no: string;
  /** 申请单号 */
  order_no: string;
  /** 患者标识：只存在于内存，落盘前剥离 */
  patient_ref: string;
  /** 申请单上的项目代码集合 */
  test_codes: string[];
}

/**
 * 规范标本档案：**四条取数路合成出来的同一份内部结构**。
 *
 * `results` 是结果半边，`binding` 是绑定半边，`binding_source` 记绑定是从哪儿来的
 * （材料自带 / HIS HTTP / 只读视图）—— 清单里「这条绑定的依据是哪个接口」靠它。
 */
export interface CanonicalSpecimen {
  binding: SpecimenBinding;
  results: NormalizedObservation[];
  binding_source: SourceRef;
}

/** 字段级差异 */
export interface FieldDiff {
  /** 字段路径，如 `results[0].result_value` */
  path: string;
  /** 左侧取值 */
  left: string;
  /** 右侧取值 */
  right: string;
}

/** 一致性比对结果 */
export interface ConformanceReport {
  /** 业务字段是否完全相等 */
  equal: boolean;
  /** 业务字段差异：必须为空，否则说明某条路自带字段映射 */
  diffs: FieldDiff[];
  /** 来源标记差异：允许存在（材料本来就不同） */
  marker_diffs: FieldDiff[];
  /** 业务字段差异的路径清单 */
  differing_paths: string[];
}

/**
 * 参与逐字段比对的观测字段。
 *
 * **显式列出**，不靠 `Object.keys` 反射 —— 反射会把将来新增的字段悄悄带进比对，
 * 也会把 `source` / `rejection` 这种结构体拍平成 `[object Object]`。
 */
const OBSERVATION_FIELDS = [
  'specimen_no',
  'order_no',
  'order_no_secondary',
  'specimen_no_secondary',
  'patient_ref',
  'analyzer_id',
  'test_code',
  'test_name',
  'result_value',
  'unit',
  'ref_range',
  'abnormal_flag',
  'result_status',
  'order_result_status',
  'sampled_at',
  'received_at',
  'reported_at',
  'observed_at',
  'ordering_provider',
  'patient_class',
  'visit_no',
  'bed_no',
  'superseded_count',
  'value_index',
  'value_count',
] as const;

/**
 * 允许出现差异的字段（来源标记类）。
 *
 * 这些字段**按设计就该不同**：
 *
 * - `source.*`：这份记录是从哪份材料、哪一行来的 —— A 路是报文第 7 行，B 路是表格第 2 行；
 * - `rejection.reason / value / field / line / segment`：拒判的原文锚点 ——
 *   HL7 锚的是 `OBX-11`，导出表锚的是「结果状态列」，取值写法也随材料不同。
 *
 * 而 `rejection.code` 与 `rejection.rule_id` **必须相等** ——
 * 结论与依据一致，只是锚点位置不同。
 */
export function isMarkerPath(path: string): boolean {
  if (path.startsWith('binding_source.')) return true;
  if (path.endsWith('.source.source_kind')) return true;
  if (path.endsWith('.source.source_ref')) return true;
  if (path.endsWith('.source.source_line_ref')) return true;
  if (path.includes('.rejection.reason')) return true;
  if (path.includes('.rejection.value')) return true;
  if (path.includes('.rejection.field')) return true;
  if (path.includes('.rejection.line')) return true;
  if (path.includes('.rejection.segment')) return true;
  return false;
}

function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.join('、');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * 把规范档案摊平成「路径 → 取值」的一张表，便于逐字段对拍。
 */
export function flattenCanonical(specimen: CanonicalSpecimen): Map<string, string> {
  const flat = new Map<string, string>();

  flat.set('binding.specimen_no', specimen.binding.specimen_no);
  flat.set('binding.order_no', specimen.binding.order_no);
  flat.set('binding.patient_ref', specimen.binding.patient_ref);
  flat.set('binding.test_codes', text(specimen.binding.test_codes));

  flat.set('binding_source.source_kind', specimen.binding_source.source_kind);
  flat.set('binding_source.source_ref', specimen.binding_source.source_ref);
  flat.set('binding_source.source_line_ref', text(specimen.binding_source.source_line_ref));

  specimen.results.forEach((observation, index) => {
    const prefix = `results[${index}]`;
    for (const field of OBSERVATION_FIELDS) {
      flat.set(`${prefix}.${field}`, text(observation[field]));
    }

    observation.superseded.forEach((item, order) => {
      flat.set(`${prefix}.superseded[${order}].status`, text(item.status));
      flat.set(`${prefix}.superseded[${order}].result_value`, text(item.result_value));
      flat.set(`${prefix}.superseded[${order}].observed_at`, text(item.observed_at));
    });

    flat.set(`${prefix}.sibling_order_nos`, text(observation.sibling_order_nos ?? []));

    const rejection = observation.rejection;
    flat.set(`${prefix}.rejection.code`, text(rejection?.code));
    flat.set(`${prefix}.rejection.rule_id`, text(rejection?.rule_id));
    flat.set(`${prefix}.rejection.reason`, text(rejection?.reason));
    flat.set(`${prefix}.rejection.value`, text(rejection?.value));
    flat.set(`${prefix}.rejection.field`, text(rejection?.field));
    flat.set(`${prefix}.rejection.line`, text(rejection?.line));
    flat.set(`${prefix}.rejection.segment`, text(rejection?.segment));

    flat.set(`${prefix}.source.source_kind`, observation.source.source_kind);
    flat.set(`${prefix}.source.source_ref`, observation.source.source_ref);
    flat.set(`${prefix}.source.source_line_ref`, text(observation.source.source_line_ref));
  });

  return flat;
}

/**
 * 逐字段比对两份规范档案。
 *
 * 返回的 `diffs` 是**业务字段差异** —— 一条都不该有；
 * `marker_diffs` 是来源标记差异，按设计允许存在。
 */
export function diffCanonical(left: CanonicalSpecimen, right: CanonicalSpecimen): ConformanceReport {
  const leftFlat = flattenCanonical(left);
  const rightFlat = flattenCanonical(right);

  const paths = new Set<string>([...leftFlat.keys(), ...rightFlat.keys()]);
  const diffs: FieldDiff[] = [];
  const markerDiffs: FieldDiff[] = [];

  for (const path of [...paths].sort()) {
    const leftValue = leftFlat.get(path) ?? '';
    const rightValue = rightFlat.get(path) ?? '';
    if (leftValue === rightValue) continue;
    const diff: FieldDiff = { path, left: leftValue, right: rightValue };
    if (isMarkerPath(path)) markerDiffs.push(diff);
    else diffs.push(diff);
  }

  return {
    equal: diffs.length === 0,
    diffs,
    marker_diffs: markerDiffs,
    differing_paths: diffs.map((diff) => diff.path),
  };
}

/**
 * 把比对结果摊成给人看的**逐字段差异清单**。
 *
 * 一致性测试失败时，界面上要能直接看出「是哪个字段错了、两边的值分别是什么」，
 * 而不是只丢一句「不一致」。
 */
export function formatConformanceReport(report: ConformanceReport): string {
  if (report.equal && report.marker_diffs.length === 0) {
    return '一致性通过：四条取数路产出逐字段相等的内部结构（来源标记亦相同）';
  }

  const lines: string[] = [];
  if (report.diffs.length === 0) {
    lines.push('一致性通过：业务字段逐字段相等（仅来源标记不同，按设计允许）');
  } else {
    lines.push(`一致性失败：业务字段有 ${report.diffs.length} 处差异`);
    for (const diff of report.diffs) {
      lines.push(`  - ${diff.path}：左 = ${diff.left || '（空）'} ｜ 右 = ${diff.right || '（空）'}`);
    }
  }

  if (report.marker_diffs.length > 0) {
    lines.push(`来源标记差异 ${report.marker_diffs.length} 处（按设计允许，不计入失败）：`);
    for (const diff of report.marker_diffs) {
      lines.push(`  - ${diff.path}：左 = ${diff.left || '（空）'} ｜ 右 = ${diff.right || '（空）'}`);
    }
  }

  return lines.join('\n');
}
