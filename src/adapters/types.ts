import type { SourceKind, SourceRef, SpecimenRun } from '../core/types.ts';

/**
 * 取数适配层的公共契约。
 *
 * 四条取数路（HL7 报文 / 仪器导出文件 / HIS 只读 HTTP / HIS 只读数据库视图）
 * 各自解析自己的原始格式，但**都必须**产出同一个 `NormalizedObservation`，
 * 再走同一条规范化管道成为 `SpecimenRun`。不允许某条路自带字段映射 ——
 * 那正是「四套各写各的」的起点。
 */

/**
 * 报文级拒判标记。
 *
 * 适配层做的是**格式与状态层**的校验：审核态不是 F/C、申请单级状态与结果级状态矛盾、
 * 必填字段缺失。命中即标 `rejected`，这条结果**不进回传队列**，
 * 但拒判理由与原文锚点必须带出来，进《标本流转异常清单》。
 */
export interface ObservationRejection {
  /** 错误码（与判定内核共用同一批码，清单按码聚合不必再做映射） */
  code: string;
  /** 触发的规则号 */
  rule_id: string;
  /** 中文理由，直接进异常清单 */
  reason: string;
  /** 触发的字段位，如 OBX-11 / OBR-25 */
  field: string;
  /** 该字段的取值 */
  value: string;
  /** 原文锚点行号 */
  line: number;
  /** 原始段文本 */
  segment: string;
}

/**
 * 取数来源形态。
 */
export type AdapterSourceKind = SourceKind;

/**
 * 来源标记字段名。
 *
 * 每条记录都带这三个字段，异常清单里才能「点回原始报文行」。
 * 四条取数路产出同一份内部结构时，**允许有差异的只有这三个字段**。
 */
export const SOURCE_MARKER_FIELDS = ['source_kind', 'source_ref', 'source_line_ref'] as const;

export type SourceMarkerField = (typeof SOURCE_MARKER_FIELDS)[number];

/** 来源标记（扁平形态，供清单与一致性测试直接比对） */
export interface SourceMarker {
  source_kind: SourceKind;
  source_ref: string;
  source_line_ref: number;
}

/**
 * 被取代的同项目观测（事实记录，不含判断）。
 */
export interface SupersededResult {
  /** 结果状态（OBX-11 口径） */
  status: string;
  /** 结果值（OBX-5 口径） */
  result_value: string;
  /** 观察时刻（OBX-14 口径）；缺省为 null */
  observed_at: string | null;
}

/**
 * 内部结构：一条规范化观测。
 *
 * 四条取数路产出同一份内部结构，字段逐条相等（差异只允许出现在来源标记字段）。
 */
export interface NormalizedObservation {
  /** 标本号（条码） */
  specimen_no: string;
  /** 申请单号 */
  order_no: string;
  /** 申请单号的第二来源（ORC-2）：与 order_no（OBR-2）不一致即绑定矛盾 */
  order_no_secondary: string;
  /** 标本号的第二来源（ORC-3）：与 specimen_no（OBR-3）不一致即绑定矛盾 */
  specimen_no_secondary: string;
  /** 患者标识：只存在于内存，落盘前剥离 */
  patient_ref: string;
  /** 仪器号 / 采集设备标识 */
  analyzer_id: string;
  /** 项目代码 */
  test_code: string;
  /** 项目名称（院内叫法） */
  test_name: string;
  /** 结果值 */
  result_value: string;
  /** 单位 */
  unit: string;
  /** 参考区间 */
  ref_range: string;
  /** 异常标志 */
  abnormal_flag: string;
  /** 结果状态（HL7 OBX-11 口径） */
  result_status: string;
  /** 申请单级结果状态（HL7 OBR-25 口径），用于与结果状态交叉核对 */
  order_result_status: string;
  /** 采样时间 */
  sampled_at: string | null;
  /** 收样时间 */
  received_at: string | null;
  /** 报告时间 */
  reported_at: string | null;
  /** 观察（检测）时间 */
  observed_at: string | null;
  /** 开单医师 / 开单人 */
  ordering_provider: string;
  /** 患者类别 */
  patient_class: string;
  /** 就诊号 */
  visit_no: string;
  /** 床号：仅用于识别「以床号作唯一标识」的违规样例，不作身份标识 */
  bed_no: string;
  /** 来源标记 */
  source: SourceRef;
  /** 被更高版本结果取代的同项目观测条数 */
  superseded_count: number;
  /**
   * 被取代的同项目观测（状态 + 结果值 + 观察时刻）。
   *
   * 同一项目多次上报时，解析层取生效的那条（已审核态优先），
   * 被取代条的**状态、结果值、观察时刻**记在这里 —— 判定层据此分出
   * 三种**完全不同**的情况：
   *
   * - 初步结果被最终结果取代（`P` → `F`）：正常，只留生效那条；
   * - 完全重复的同一结果（状态 / 值 / 观察时刻全同）：**重复投递**，
   *   按幂等键合并成一次回传；
   * - 两条都是已审核结果但值或观察时刻不同（复检、重跑）：**结果不唯一**，
   *   必须人工判定哪条有效，绝不能自动取第一条回传。
   *
   * 只记条数分不出这三种情况 —— 记事实才分得出。
   */
  superseded: readonly SupersededResult[];
  /**
   * 同一条项目里多值（OBX-5 用重复符给出多次测量值）时的次序，0 基。
   * 单值观测恒为 0。
   */
  value_index: number;
  /** 同一条项目里的多值总数（单值观测恒为 1） */
  value_count: number;
  /**
   * 同一份材料里该标本号出现过的全部申请单号。
   *
   * 批量导出把两张申请单拼进一份材料（报文两段 OBR/ORC、导出表两行）时，
   * 同一个标本号会挂在两张单上 —— 这时**不能**自动取第一条，
   * 绑定层据此判歧义，交给人工确认哪张单才对。
   */
  sibling_order_nos?: readonly string[];
  /** 报文级拒判标记；非空表示这条不进回传队列 */
  rejection: ObservationRejection | null;
}

/** 适配器接口：原始材料 → 规范化观测 */
export interface Adapter<TInput> {
  readonly kind: SourceKind;
  ingest(input: TInput): NormalizedObservation[];
}

/**
 * 管道产出：规范化观测 + 内部运行 + 告警。
 *
 * 四条取数路走同一条管道，产出物就是这一个 —— 引擎只认它，
 * 不认「这是报文来的那条」还是「这是表格来的那条」。
 */
export interface AdapterOutput {
  /** 来源形态 */
  kind: SourceKind;
  /** 规范化观测（结果半边） */
  observations: NormalizedObservation[];
  /** 内部运行结构（四条路共用同一份实现产出） */
  runs: SpecimenRun[];
  /** 告警（不构成失败，但要能看见） */
  warnings: string[];
}

/**
 * 管道适配器：原始材料 → 内部运行（单一入口）。
 *
 * 实现见 `src/adapters/pipeline.ts`：A/B 两路走 `ingestResults`，
 * C/C2 两路走 `ingestBinding`（HIS 侧申请单行 → 绑定半边）。
 */
export interface PipelineAdapter<TInput> {
  readonly kind: SourceKind;
  ingest(input: TInput): AdapterOutput;
}

/** 取出来源标记（扁平形态） */
export function sourceMarkerOf(observation: NormalizedObservation): SourceMarker {
  return {
    source_kind: observation.source.source_kind,
    source_ref: observation.source.source_ref,
    source_line_ref: observation.source.source_line_ref,
  };
}
