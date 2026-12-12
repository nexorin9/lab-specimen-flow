import { CRITICAL_ERROR_CODES } from '../core/codes.ts';
import { findCriticalEntry, thresholdSourceOf, type CriticalValueEntry, type CriticalValueList } from './list.ts';

/**
 * 危急值命中判定。
 *
 * **只回答一个问题**：这条结果按**院内清单**算，是不是危急值。
 *
 * 判定有三条不能破的纪律：
 *
 * 1. **阈值只认本院清单** —— 没有清单就没有判定，不猜阈值。
 * 2. **仪器标的危急标志（HH/LL）不能被清单悄悄抹掉** —— 仪器说危急、清单说不是，
 *    这是两套口径打架，必须转人工，不能自己挑一套信。
 * 3. **单位不一致不比较** —— mmol/L 的 6.2 和 mg/dL 的 6.2 不是一回事，
 *    拿错口径比出来的「危急」是假的。
 */

/**
 * 仪器危急标志（HL7 v2.5.1 OBX-8 异常标志里表示「危急」的那两个）。
 *
 * `H` / `L` 只表示偏高 / 偏低，**不是**危急；只有 `HH`（危急高）与 `LL`（危急低）
 * 才是仪器自己都标了「危急」。
 */
export const CRITICAL_ABNORMAL_FLAGS = ['HH', 'LL'] as const;

/** 仪器是否已标危急 */
export function isCriticalFlag(abnormalFlag: string): boolean {
  const flag = abnormalFlag.trim().toUpperCase();
  return (CRITICAL_ABNORMAL_FLAGS as readonly string[]).includes(flag);
}

/** 命中判定输入 */
export interface CriticalMatchInput {
  /** 项目代码 */
  test_code: string;
  /** 结果值（可能是 "5.4" / ">400" / "阴性"） */
  result_value: string;
  /** 结果单位 */
  unit: string;
  /** 异常标志（OBX-8） */
  abnormal_flag: string;
}

/** 数值化后的结果值 */
export interface NumericValue {
  /** 数值 */
  value: number;
  /** 原始写法里的比较符（`>` / `<` 表示仪器给的是删失值，如 `>400`） */
  censor: '>' | '<' | null;
}

/** 命中判定结果 */
export interface CriticalMatch {
  /** 是否命中危急值（只有 `determinable` 为 true 时才有意义） */
  hit: boolean;
  /** 能否判定：清单不可用 / 值不是数值 / 单位不一致 → 判不了 */
  determinable: boolean;
  /** 是否**必须**做一次危急值判定（仪器已标危急时即便清单不可用也必须判） */
  required: boolean;
  /** 仪器是否已标危急（HH/LL） */
  instrument_flagged: boolean;
  /** 命中的清单条目 */
  entry: CriticalValueEntry | null;
  /** 命中侧 */
  side: 'low' | 'high' | null;
  /** 命中的阈值 */
  threshold: number | null;
  /** 清单版本行（写进记录行；清单不可用时为空） */
  threshold_source: string | null;
  /** 中文理由 */
  reason: string;
  /** 错误码（判不了或口径打架时） */
  error_code: string | null;
  /** 数值化后的结果值 */
  numeric: NumericValue | null;
}

/**
 * 把结果值解析成数值。
 *
 * 仪器写 `>400` 意思是「大于 400，测不出准数」—— 这是**删失值**，
 * 拿它和阈值比的时候要当心：400 高于阈值只能说「一定危急」，
 * 400 低于阈值则**判不了**（真值可能在阈值之上）。
 */
export function parseNumericValue(raw: string): NumericValue | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const match = /^(>=|<=|>|<)?\s*(-?\d+(?:\.\d+)?)$/.exec(trimmed);
  if (!match) return null;
  const value = Number(match[2]);
  if (!Number.isFinite(value)) return null;
  const operator = match[1];
  const censor = operator === '>' || operator === '>=' ? '>' : operator === '<' || operator === '<=' ? '<' : null;
  return { value, censor };
}

/** 单位是否可比（空单位视为可比：清单没写单位时不拦着） */
function unitComparable(resultUnit: string, listUnit: string): boolean {
  const a = resultUnit.trim();
  const b = listUnit.trim();
  if (a === '' || b === '') return true;
  return a === b;
}

/**
 * 危急值命中判定。
 *
 * @param input  结果的项目、值、单位、异常标志
 * @param list   院内危急值清单（null = 不可用）
 * @param options.listError 清单不可用的原因（加载层给的原话，直接进异常清单）
 */
export function matchCriticalValue(
  input: CriticalMatchInput,
  list: CriticalValueList | null | undefined,
  options?: { listError?: { error_code: string; reason: string } | null },
): CriticalMatch {
  const instrumentFlagged = isCriticalFlag(input.abnormal_flag);
  const thresholdSource = thresholdSourceOf(list);
  const listError = options?.listError ?? null;

  const base = {
    hit: false,
    determinable: false,
    required: instrumentFlagged,
    instrument_flagged: instrumentFlagged,
    entry: null,
    side: null,
    threshold: null,
    threshold_source: thresholdSource === '' ? null : thresholdSource,
    error_code: null as string | null,
    numeric: null as NumericValue | null,
  };

  // ---- 清单不可用 ---------------------------------------------------------
  if (!list) {
    return {
      ...base,
      reason:
        listError?.reason ??
        `院内危急值清单不可用${thresholdSource === '' ? '' : ''}，阈值来源缺失，不出危急值判定`,
      error_code: CRITICAL_ERROR_CODES.THRESHOLD_SOURCE_MISSING,
    };
  }

  // ---- 清单里没有这个项目 -------------------------------------------------
  const entry = findCriticalEntry(list, input.test_code);
  if (!entry) {
    if (!instrumentFlagged) {
      // 本院清单没把这个项目列为危急值项目 → 不是危急值
      return {
        ...base,
        determinable: true,
        required: false,
        reason: `项目 ${input.test_code} 不在本院危急值清单内（清单 ${thresholdSource}），按非危急值处理`,
      };
    }
    return {
      ...base,
      required: true,
      reason: `仪器已标危急（异常标志 ${input.abnormal_flag}），但院内危急值清单（${thresholdSource}）里没有项目 ${input.test_code}，阈值来源缺失，转人工确认`,
      error_code: CRITICAL_ERROR_CODES.THRESHOLD_SOURCE_MISSING,
    };
  }

  // ---- 单位不一致：两个口径的数不能直接比 ---------------------------------
  if (!unitComparable(input.unit, entry.unit)) {
    return {
      ...base,
      entry,
      required: instrumentFlagged,
      reason: `结果单位 ${input.unit} 与清单单位 ${entry.unit} 不一致，两套口径不能直接比，阈值来源缺失，转人工确认`,
      error_code: CRITICAL_ERROR_CODES.UNIT_MISMATCH,
    };
  }

  // ---- 结果值不是数值 -----------------------------------------------------
  const numeric = parseNumericValue(input.result_value);
  if (!numeric) {
    return {
      ...base,
      entry,
      numeric: null,
      required: instrumentFlagged,
      reason: `结果值「${input.result_value}」不是数值，无法与清单阈值比较，阈值来源缺失，转人工确认`,
      error_code: CRITICAL_ERROR_CODES.VALUE_NOT_NUMERIC,
    };
  }

  // ---- 与上下限比较 -------------------------------------------------------
  const lowHit =
    entry.low !== null &&
    (entry.low_op === '<' ? numeric.value < entry.low : numeric.value <= entry.low);
  const highHit =
    entry.high !== null &&
    (entry.high_op === '>' ? numeric.value > entry.high : numeric.value >= entry.high);

  if (lowHit || highHit) {
    const side = lowHit ? 'low' : 'high';
    const threshold = lowHit ? entry.low : entry.high;
    return {
      ...base,
      hit: true,
      determinable: true,
      required: true,
      entry,
      numeric,
      side,
      threshold,
      reason: `命中院内危急值清单（${thresholdSource}）：${entry.test_name || entry.test_code} ${
        side === 'low' ? '低于' : '高于'
      }危急值 ${threshold} ${entry.unit}`,
    };
  }

  // ---- 没命中，但结果是删失值（`>400` 这种）→ 判不了 ----------------------
  if (numeric.censor === '>' && entry.high !== null && numeric.value < entry.high) {
    return {
      ...base,
      entry,
      numeric,
      required: instrumentFlagged,
      reason: `结果值为删失值「${input.result_value}」，无法排除高于危急值上限 ${entry.high} ${entry.unit}，阈值来源缺失，转人工确认`,
      error_code: CRITICAL_ERROR_CODES.VALUE_NOT_NUMERIC,
    };
  }
  if (numeric.censor === '<' && entry.low !== null && numeric.value > entry.low) {
    return {
      ...base,
      entry,
      numeric,
      required: instrumentFlagged,
      reason: `结果值为删失值「${input.result_value}」，无法排除低于危急值下限 ${entry.low} ${entry.unit}，阈值来源缺失，转人工确认`,
      error_code: CRITICAL_ERROR_CODES.VALUE_NOT_NUMERIC,
    };
  }

  // ---- 没命中 -------------------------------------------------------------
  if (instrumentFlagged) {
    return {
      ...base,
      entry,
      numeric,
      required: true,
      reason: `仪器已标危急（异常标志 ${input.abnormal_flag}），但按院内清单（${thresholdSource}）未命中阈值，两套口径打架，转人工确认`,
      error_code: CRITICAL_ERROR_CODES.FLAG_LIST_MISMATCH,
    };
  }

  return {
    ...base,
    determinable: true,
    required: false,
    entry,
    numeric,
    reason: `按院内危急值清单（${thresholdSource}）未命中：${entry.test_name || entry.test_code} ${numeric.value} ${entry.unit}`,
  };
}
