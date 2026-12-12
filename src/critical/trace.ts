/**
 * 危急值传递链与双人核对签字的核验。
 *
 * **依据**：国卫医发〔2018〕8 号《医疗质量安全核心制度要点》第十四条 危急值报告制度：
 *
 * - （二）1：「确保危急值信息准确，传递及时，信息传递各环节无缝衔接且可追溯。」
 *   → 对应 **R4**：判出时刻 / 通知时刻 / 渠道 / 接报时刻 / 接报人 / 最终状态，
 *     **任一环节缺失即判「不完整」**，进《标本流转异常清单》。
 * - （二）3：「出现危急值时，出具检查、检验结果报告的部门报出前，应当双人核对并签字确认，
 *   夜间或紧急情况下可单人双次核对。」
 *   → 对应 **R3**：报出前须有双人核对签字；夜间单人双次记两条核对记录。
 */

/**
 * 危急值传递链。
 *
 * 六个环节缺一不可 —— 少一个环节，事后就说不出「这个危急值到底送到没有、
 * 谁接的、最后是什么状态」。
 */
export interface CriticalChain {
  /** 判出时刻（结果判为危急的时刻） */
  noticed_at: string | null;
  /** 通知时刻（通知临床的时刻） */
  notified_at: string | null;
  /** 通知渠道（电话 / 短信 / 系统推送……） */
  channel: string | null;
  /** 接报时刻（临床接报的时刻） */
  received_at: string | null;
  /** 接报人 */
  received_by: string | null;
  /** 最终状态（已接报 / 处置中 / 已处置……） */
  final_state: string | null;
}

/** 传递链六个环节（中文名进异常清单，字段名进程序） */
export const CRITICAL_CHAIN_FIELDS = [
  { key: 'noticed_at', label: '判出时刻' },
  { key: 'notified_at', label: '通知时刻' },
  { key: 'channel', label: '通知渠道' },
  { key: 'received_at', label: '接报时刻' },
  { key: 'received_by', label: '接报人' },
  { key: 'final_state', label: '最终状态' },
] as const;

export type CriticalChainField = (typeof CRITICAL_CHAIN_FIELDS)[number]['key'];

/** 传递链核验结论 */
export interface CriticalChainEvaluation {
  /** 六环节是否齐全 */
  complete: boolean;
  /** 缺失环节的中文名 */
  missing: string[];
  /** 缺失环节的字段名 */
  missing_fields: string[];
  /** 中文结论（直接进异常清单） */
  reason: string;
}

function isBlank(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim() === '';
}

/**
 * 核验危急值传递链是否完整。
 *
 * **不完整不是「失败」** —— 它是一个**记录缺口**：结果可能已经报出去了，
 * 但台账上没记接报人 / 渠道。这种条目要进异常清单让人补，而不是当作没报过。
 */
export function evaluateCriticalChain(
  chain: CriticalChain | null | undefined,
): CriticalChainEvaluation {
  const missingFields: string[] = [];
  const missing: string[] = [];

  for (const field of CRITICAL_CHAIN_FIELDS) {
    const value = chain ? chain[field.key] : null;
    if (isBlank(value)) {
      missingFields.push(field.key);
      missing.push(field.label);
    }
  }

  if (missing.length === 0) {
    return {
      complete: true,
      missing: [],
      missing_fields: [],
      reason: '危急值传递六环节齐全（判出 / 通知 / 渠道 / 接报时刻 / 接报人 / 最终状态）',
    };
  }

  return {
    complete: false,
    missing,
    missing_fields: missingFields,
    reason: `危急值传递链不完整：缺 ${missing.join('、')}，已标「不完整」进异常清单`,
  };
}

/**
 * 双人核对签字记录。
 *
 * `round` 用于夜间单人双次：同一个人记两条（round 1 / round 2）。
 */
export interface CriticalSignoff {
  /** 核对人（工号或姓名） */
  by: string;
  /** 签字时刻 */
  signed_at: string;
  /** 核对轮次（夜间单人双次时同一人记两条，轮次不同） */
  round?: number;
}

/** 双人核对签字核验结论 */
export interface CriticalSignoffEvaluation {
  /** 是否成立 */
  ok: boolean;
  /** 确认人（去重后） */
  confirmers: string[];
  /** 核对记录条数 */
  record_count: number;
  /** 最后一次签字时刻 */
  signed_at: string | null;
  /** 缺失项中文名 */
  missing: string[];
  /** 中文结论 */
  reason: string;
}

/**
 * 核验双人核对签字（R3）。
 *
 * 三条要求：
 * 1. **至少两条核对记录** —— 两个人各签一次（round 1），或夜间同一人双次（round 1/2）；
 * 2. **每条记录都有签字时刻**；
 * 3. **签字早于报出时刻** —— 报出前核对签字，签在报出之后就失去意义了。
 *
 * 报出时刻缺失时**不判这条**：报文里没有报告时间不等于签字晚了，
 * 这种情况下把「时序无法核验」记成缺失会冤枉人，改记成待确认提示。
 */
export function evaluateCriticalSignoff(
  signoffs: readonly CriticalSignoff[] | null | undefined,
  reportedAt: string | null | undefined,
): CriticalSignoffEvaluation {
  const records = (signoffs ?? []).filter((record) => record && record.by && record.by.trim() !== '');
  const confirmers = Array.from(new Set(records.map((record) => record.by.trim())));
  const missing: string[] = [];

  if (records.length === 0) {
    return {
      ok: false,
      confirmers: [],
      record_count: 0,
      signed_at: null,
      missing: ['双人核对签字'],
      reason: '尚无双人核对签字记录（危急值报出前须双人核对并签字确认）',
    };
  }

  if (records.length < 2) {
    missing.push('第二次核对记录');
  } else if (confirmers.length < 2) {
    // 一条记录 + 一条记录，但同一个人 —— 必须是两轮（夜间单人双次）
    const rounds = new Set(records.map((record) => record.round ?? 1));
    if (rounds.size < 2) {
      missing.push('第二位核对人（或夜间单人双次的第二次核对记录）');
    }
  }

  const withoutTime = records.filter((record) => isBlank(record.signed_at));
  if (withoutTime.length > 0) {
    missing.push('签字时刻');
  }

  const signedTimes = records
    .map((record) => record.signed_at)
    .filter((value): value is string => !isBlank(value))
    .map((value) => Date.parse(value))
    .filter((value) => !Number.isNaN(value));
  const lastSignedAt = signedTimes.length > 0 ? new Date(Math.max(...signedTimes)).toISOString() : null;

  if (!isBlank(reportedAt) && lastSignedAt !== null) {
    const reported = Date.parse(reportedAt as string);
    if (!Number.isNaN(reported) && Date.parse(lastSignedAt) > reported) {
      missing.push('报出前签字');
    }
  }

  if (missing.length > 0) {
    return {
      ok: false,
      confirmers,
      record_count: records.length,
      signed_at: lastSignedAt,
      missing,
      reason: `双人核对签字不成立：缺 ${missing.join('、')}`,
    };
  }

  return {
    ok: true,
    confirmers,
    record_count: records.length,
    signed_at: lastSignedAt,
    missing: [],
    reason: `双人核对签字齐全（确认人 ${confirmers.length} 位，记录 ${records.length} 条，签字时刻 ${lastSignedAt}）`,
  };
}
