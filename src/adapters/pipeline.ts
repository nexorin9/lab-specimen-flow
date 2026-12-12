import { ERROR_CODES } from '../core/codes.ts';
import type { SourceKind, SourceRef, SpecimenRun } from '../core/types.ts';
import { parseOrUR01 } from './hl7/parser.ts';
import { RETURNABLE_STATUSES } from './hl7/fields.ts';
import { ingestFileDropGrid } from './filedrop/reader.ts';
import type { DecodeOutcome } from './filedrop/encoding.ts';
import type { HisOrderRow } from './his/orders-rows.ts';
import { toSpecimenRun } from './normalize.ts';
import type { AdapterOutput, NormalizedObservation, ObservationRejection } from './types.ts';
import type { CanonicalSpecimen, SpecimenBinding } from './contract.ts';

/**
 * 取数层的**统一管道**（任务 27）。
 *
 * 四条取数路（A · HL7 报文 / B · 仪器导出表 / C · HIS 只读 HTTP / C2 · HIS 只读数据库视图）
 * 各自解析自己的原始格式，但**解析完必须走同一条管道**：
 *
 * ```
 * 原始材料 ──解析（各路自己的实现）──▶ 规范化观测 ──统一校验 + 拒判标记──▶ 内部运行
 *                ▲
 *                └── 绑定半边：HIS 侧申请单行 ──▶ 绑定合并 ──▶ 规范档案
 * ```
 *
 * 纪律只有一条，但很硬：**不允许某条路自带字段映射**。
 * 一旦 A 路把「申请单号」映射到 `OBR-2`、B 路映射到「医嘱号」列、C 路映射到 `order_no`，
 * 三份映射就会各自漂移，最后落成「同一张单，走 HTTP 绑得上、走视图绑不上」——
 * 现场根本查不出是哪边错了。所以字段口径集中在管道里，各路只负责「把原文取出来」。
 */

/** 结果半边的原始材料 */
export type ResultMaterial =
  | {
      kind: 'hl7';
      /** 报文正文（已剥掉 MLLP 帧） */
      raw: string;
      /** 来源引用（文件名 / 报文名） */
      source_ref: string;
    }
  | {
      kind: 'filedrop';
      /** 表格网格（行 + 行号） */
      grid: { rows: string[][]; lineNumbers: number[] };
      /** 文件名 */
      file: string;
      /** 解码结论；缺省按 UTF-8 无损处理 */
      decoded?: DecodeOutcome;
    };

/** 绑定半边的原始材料（HIS 两种协议共用同一份行结构） */
export interface BindingMaterial {
  /** 协议标识 */
  kind: 'his_http' | 'his_sql';
  /** 行归一化后的申请单行（HTTP 与视图共用 `orders-rows.ts` 一份实现） */
  rows: HisOrderRow[];
  /** 来源引用（接口名 / 视图名） */
  source_ref: string;
  /** 候选行数 */
  candidate_count: number;
  /** 命中的不同申请单号个数（>1 即歧义） */
  distinct_order_count: number;
  /** 取数是否成功 */
  ok: boolean;
  /** 取数失败时的错误码（取数层给出） */
  error_code: string | null;
}

/** 管道产出（定义在 `types.ts`，与四条取数路共用同一份契约） */

/** 绑定半边的产出 */
export interface BindingOutcome {
  /** 是否拿到唯一一条绑定 */
  bound: boolean;
  /** 绑定；歧义 / 没查到 / 取数失败时为 null */
  binding: SpecimenBinding | null;
  /** 候选数 */
  candidate_count: number;
  /** 错误码：歧义 / 没查到 / 取数失败 */
  error_code: string | null;
  /** 中文理由，直接进异常清单 */
  reason: string;
  /** 来源标记 */
  source: SourceRef;
}

/** 合并结果 */
export interface BindingMerge {
  /** 合并后的观测 */
  results: NormalizedObservation[];
  /** 冲突清单（材料自带值与 HIS 侧不一致） */
  conflicts: string[];
}

function defaultDecodeOutcome(): DecodeOutcome {
  return {
    text: '',
    decoded_with: 'utf-8',
    decoder: 'utf-8',
    candidates: ['utf-8'],
    bom: false,
    lossy: false,
    warnings: [],
  };
}

/**
 * 统一校验 + 拒判标记。
 *
 * 四条路**共用**这一段判定：解析层已经判过的（报文与表格各自带了更具体的锚点）保留原判，
 * 这一层只补它没管的（必填字段缺失、结果值空、状态口径冲突）。
 *
 * 不覆盖已有拒判 —— 更具体的锚点（报文第几行、表格第几行）比这里补的更有用。
 */
export function applySharedValidation(
  observations: readonly NormalizedObservation[],
): NormalizedObservation[] {
  return observations.map((observation) => {
    if (observation.rejection) return observation;

    const anchor = (
      code: string,
      ruleId: string,
      reason: string,
      field: string,
      value: string,
    ): ObservationRejection => ({
      code,
      rule_id: ruleId,
      reason,
      field,
      value,
      line: observation.source.source_line_ref,
      segment: '',
    });

    if (observation.specimen_no.trim() === '') {
      return {
        ...observation,
        rejection: anchor(
          ERROR_CODES.BIND_SPECIMEN_MISSING,
          'R1',
          '缺标本号，这条结果绑不上任何申请单，不进回传队列',
          '标本号',
          '',
        ),
      };
    }

    if (observation.result_value.trim() === '') {
      return {
        ...observation,
        rejection: anchor(
          ERROR_CODES.RESULT_VALUE_MISSING,
          'R7',
          '结果值为空：状态写成已审核也只是一张空报告，不能当已审核结果回传',
          '结果值',
          observation.result_value,
        ),
      };
    }

    if (!RETURNABLE_STATUSES.includes(observation.result_status)) {
      return {
        ...observation,
        rejection: anchor(
          ERROR_CODES.RESULT_NOT_FINAL,
          'R7',
          `结果状态「${observation.result_status}」不是已审核态，不进回传队列`,
          '结果状态',
          observation.result_status,
        ),
      };
    }

    if (
      observation.order_result_status.trim() !== '' &&
      observation.order_result_status.trim() !== observation.result_status.trim()
    ) {
      return {
        ...observation,
        rejection: anchor(
          ERROR_CODES.RESULT_STATUS_CONFLICT,
          'R7',
          `申请单级结果状态「${observation.order_result_status}」与结果级「${observation.result_status}」互相矛盾`,
          '申请单级结果状态',
          observation.order_result_status,
        ),
      };
    }

    return observation;
  });
}

/**
 * 结果半边进管道：原始材料 → 规范化观测 → 内部运行。
 */
export function ingestResults(material: ResultMaterial): AdapterOutput {
  if (material.kind === 'hl7') {
    const observations = parseOrUR01(material.raw, {
      source_kind: 'hl7',
      source_ref: material.source_ref,
      source_line_ref: 0,
    });
    const validated = applySharedValidation(observations);
    return {
      kind: 'hl7',
      observations: validated,
      runs: validated.map((observation) => toSpecimenRun(observation)),
      warnings: [],
    };
  }

  const result = ingestFileDropGrid({
    grid: material.grid,
    file: material.file,
    format: 'csv',
    decoded: material.decoded ?? defaultDecodeOutcome(),
  });
  const validated = applySharedValidation(result.observations);
  return {
    kind: 'filedrop',
    observations: validated,
    runs: validated.map((observation) => toSpecimenRun(observation)),
    warnings: [...result.meta.warnings],
  };
}

/**
 * 绑定半边进管道：HIS 侧申请单行 → 绑定。
 *
 * **HTTP 与只读视图两条协议共用这一段** —— 换协议不必重写绑定层，
 * 也不会出现「同一张单，走 HTTP 绑得上、走视图绑不上」。
 */
export function ingestBinding(material: BindingMaterial): BindingOutcome {
  const source: SourceRef = {
    source_kind: material.kind,
    source_ref: material.source_ref,
    source_line_ref: 0,
  };

  if (!material.ok) {
    return {
      bound: false,
      binding: null,
      candidate_count: material.candidate_count,
      error_code: material.error_code,
      reason: `HIS 侧取数没走通（${material.error_code ?? '未知原因'}），这条标本的绑定未走 HIS 侧核对`,
      source,
    };
  }

  if (material.rows.length === 0) {
    return {
      bound: false,
      binding: null,
      candidate_count: 0,
      error_code: ERROR_CODES.BIND_ORDER_NOT_FOUND,
      reason: 'HIS 侧没有这张标本对应的申请单',
      source,
    };
  }

  if (material.distinct_order_count > 1 || material.candidate_count > 1) {
    return {
      bound: false,
      binding: null,
      candidate_count: material.candidate_count,
      error_code: ERROR_CODES.BIND_ORDER_AMBIGUOUS,
      reason: `HIS 侧命中 ${material.candidate_count} 条申请单，绑定不唯一，等人工确认哪张单才对`,
      source,
    };
  }

  const row = material.rows[0];
  return {
    bound: true,
    binding: {
      specimen_no: row.specimen_no,
      order_no: row.order_no,
      patient_ref: row.patient_ref,
      test_codes: [...row.test_codes],
    },
    candidate_count: material.candidate_count,
    error_code: null,
    reason: 'HIS 侧唯一命中一张申请单',
    source,
  };
}

/**
 * 把 HIS 侧绑定并进结果半边（**唯一一份合并实现**）。
 *
 * 材料自带的标识与 HIS 侧不一致时**不覆盖**材料值 —— 冲突要留给人看，
 * 静默改数会让「HIS 把前导零吃了」这类问题彻底消失。
 */
export function mergeBinding(
  results: readonly NormalizedObservation[],
  binding: SpecimenBinding,
): BindingMerge {
  const conflicts: string[] = [];

  const merged = results.map((observation) => {
    const next = { ...observation };

    if (observation.order_no.trim() === '') {
      next.order_no = binding.order_no;
    } else if (binding.order_no !== '' && observation.order_no !== binding.order_no) {
      conflicts.push(
        `申请单号不一致：材料写的是 ${observation.order_no}，HIS 侧是 ${binding.order_no}（按材料原值保留，等人工核对）`,
      );
    }

    if (observation.patient_ref.trim() === '') {
      next.patient_ref = binding.patient_ref;
    } else if (
      binding.patient_ref !== '' &&
      observation.patient_ref !== binding.patient_ref
    ) {
      conflicts.push(
        `患者标识不一致：材料写的是 ${observation.patient_ref}，HIS 侧是 ${binding.patient_ref}（按材料原值保留，等人工核对）`,
      );
    }

    return next;
  });

  return { results: merged, conflicts };
}

/** 从结果半边推导绑定半边（材料自带标识时的推导口径） */
export function deriveBinding(results: readonly NormalizedObservation[]): SpecimenBinding {
  const first = results[0];
  const testCodes: string[] = [];
  for (const observation of results) {
    if (observation.test_code !== '' && !testCodes.includes(observation.test_code)) {
      testCodes.push(observation.test_code);
    }
  }
  return {
    specimen_no: first?.specimen_no ?? '',
    order_no: first?.order_no ?? '',
    patient_ref: first?.patient_ref ?? '',
    test_codes: testCodes,
  };
}

/** 规范档案组装参数 */
export interface CanonicalizeOptions {
  /** 结果半边 */
  results: readonly NormalizedObservation[];
  /** 绑定半边；缺省时从结果半边推导 */
  binding?: SpecimenBinding | null;
  /** 绑定半边的来源标记；缺省时取第一条观测的来源 */
  binding_source?: SourceRef | null;
}

/**
 * 组装规范档案：**四条取数路最终对拍的就是这一个结构**。
 *
 * 绑定给了就用给的（HIS 侧是绑定的权威来源），
 * 没给就从结果半边推导（材料自带标识的情形）。
 */
export function canonicalize(options: CanonicalizeOptions): CanonicalSpecimen {
  const { binding, binding_source } = options;
  const merged = binding ? mergeBinding(options.results, binding).results : [...options.results];
  const derived = deriveBinding(merged);

  return {
    binding: binding ?? derived,
    results: merged,
    binding_source:
      binding_source ??
      merged[0]?.source ?? { source_kind: 'hl7', source_ref: '', source_line_ref: 0 },
  };
}
