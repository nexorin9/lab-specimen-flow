import type { RunState, SpecimenRun } from '../core/types.ts';
import { RETURNABLE_STATUSES } from '../adapters/hl7/fields.ts';

/**
 * 标本流转状态机。
 *
 * 状态集合与 `RunState` 联合类型一一对应（主链 7 态 + 分支 3 态）：
 *
 * ```text
 *                     已收样 ──→ 已上机 ──→ 结果已产出 ──→ 回传中 ──→ 已回传 ──→ 已归档
 *                       │           │            │  │            │
 *   已登记 ──────────────┘           │            │  │            │
 *     │                               │            │  │            │
 *     │                     ┌─────────┘            │  │            │
 *     ↓                     ↓                      ↓  ↓            ↓
 *   待人工处理 ←────────────┴────────── 待人工处理  │  待人工处理  待人工处理
 *     │  ↑                                        │
 *     │  └──────────── 已归档（人工判定作废）      ↓
 *     │                                    危急值待确认 ──（双人签字）──→ 危急值已通知
 *     │                                          │                              │
 *     └──────────────────────────────────────────┴──────────────────────────────┘
 * ```
 *
 * 三条硬纪律：
 *
 * 1. **非法迁移一律拒绝并记错误码** —— 不静默改状态。跳步（如「已登记 → 已回传」）
 *    与终态后再迁移都被拒，调用方拿到的是带 `error_code` 的异常。
 * 2. **程序只推进机械步骤，不推进业务结论状态** —— 结论态要么需要**外部凭据**
 *    （LIS 回执号、院内危急值清单版本），要么需要**人工签字**（双人核对）。
 *    程序拿不出凭据时只能停在原地或转「待人工处理」，**绝不本地标成功**。
 * 3. **迁移表显式化** —— 每条迁移写明「从哪态到哪态、触发条件、推进者、前置门禁」，
 *    事后被问到「这条为什么走到这一步」时能逐条说清。
 *
 * 源产品侧的对应能力（见 `spec.md` → `## 开源对照`）：
 * 状态与取值用**显式枚举 + 查找表**，且**未知取值报错不静默通过**
 * （源 `pkg/enums/*_enumer.go` 的 `TraceRunTimeString` 对不属于枚举的值返回 error）；
 * 运行的状态与时刻由事件推进并留痕（源 `pkg/cqrs/connect_history.go` 的
 * `WorkerConnection.Status` + `ConnectedAt` / `LastHeartbeatAt` / `DisconnectedAt`）。
 * 医院侧的落法是把这套「枚举 + 显式迁移 + 未知迁移报错」的纪律搬到标本流转状态上，
 * 并补上源产品没有的**人工确认门禁**（危急值双人核对签字）。
 */

/** 推进者：程序（机械步骤）/ 人工（需要人签字或判断的结论） */
export type StateActor = 'program' | 'human';

/**
 * 迁移门禁。
 *
 * 门禁是「这条迁移凭什么成立」的凭据要求；凭据缺失时迁移被拒并给出对应错误码。
 */
export type TransitionGuard =
  /** 无门禁：机械步骤，程序可推进 */
  | 'none'
  /** 结果须为已审核态且绑定成立（R1 / R2 / R7） */
  | 'reviewed'
  /** 须有 LIS 回执号（没回执号不算写回成功） */
  | 'receipt'
  /** 须有双人核对签字记录（≥2 人 + 签字时刻） */
  | 'dual_signature'
  /** 须带失败错误码（转待人工处理时必须有归因） */
  | 'error_evidence'
  /** 须有院内危急值清单版本行（无清单不出危急值判定） */
  | 'threshold_source';

/**
 * 状态层错误码。
 *
 * 分层的意义：清单的「失败类别」列按码聚合，一个码只对应**一种**原因，
 * 组长一眼能看出「今天全是绑定歧义」还是「今天全是审核态不一致」。
 */
export const STATE_ERROR_CODES = {
  /** 非法迁移：当前状态到目标状态不在迁移表内 */
  ILLEGAL_TRANSITION: 'ILLEGAL_TRANSITION',
  /** 缺必填字段：迁移所需的关键信息没给 */
  MISSING_REQUIRED_FIELD: 'MISSING_REQUIRED_FIELD',
  /** 审核态不一致：结果不是已审核态（F / C）却被推进 */
  REVIEW_STATE_MISMATCH: 'REVIEW_STATE_MISMATCH',
  /** 绑定歧义：同一标本对应多条申请单 */
  BINDING_AMBIGUOUS: 'BINDING_AMBIGUOUS',
  /** 阈值来源缺失：院内危急值清单不可用（无清单不出危急值判定） */
  THRESHOLD_SOURCE_MISSING: 'THRESHOLD_SOURCE_MISSING',
  /** 缺回执号：没有回执号不算写回成功 */
  RECEIPT_MISSING: 'RECEIPT_MISSING',
  /** 缺双人核对签字记录 */
  CONFIRMATION_MISSING: 'CONFIRMATION_MISSING',
  /** 推进者不符：程序不得推进需人工确认的状态 */
  ACTOR_NOT_ALLOWED: 'ACTOR_NOT_ALLOWED',
} as const;

export type StateErrorCode = (typeof STATE_ERROR_CODES)[keyof typeof STATE_ERROR_CODES];

/** 错误码元信息：中文说明 + 归类（清单按归类聚合） */
export const STATE_ERROR_CODE_META: Record<StateErrorCode, { label: string; category: string }> = {
  ILLEGAL_TRANSITION: { label: '非法状态跃迁', category: '状态迁移' },
  MISSING_REQUIRED_FIELD: { label: '缺必填字段', category: '必填字段' },
  REVIEW_STATE_MISMATCH: { label: '审核态不一致', category: '判定口径' },
  BINDING_AMBIGUOUS: { label: '绑定歧义', category: '绑定' },
  THRESHOLD_SOURCE_MISSING: { label: '阈值来源缺失', category: '阈值来源' },
  RECEIPT_MISSING: { label: '缺回执号', category: '回执' },
  CONFIRMATION_MISSING: { label: '缺双人核对签字', category: '人工确认' },
  ACTOR_NOT_ALLOWED: { label: '推进者不符', category: '状态迁移' },
};

/** 一条合法迁移 */
export interface StateTransition {
  /** 从哪一态 */
  from: RunState;
  /** 到哪一态 */
  to: RunState;
  /** 推进者：程序只推进机械步骤；需人签字的结论由人工推进 */
  actor: StateActor;
  /** 前置门禁 */
  guard: TransitionGuard;
  /** 触发条件（院内说法） */
  trigger: string;
}

/**
 * 迁移表 —— 全量显式列出，不做隐式推导。
 *
 * 主链：登记 → 收样 → 上机 → 产出 → 回传 → 已回传 → 归档
 * 危急值分支：产出 → 危急值待确认 →（双人签字）→ 危急值已通知 → 回传
 * 人工分支：任一在途态 → 待人工处理 →（人工放行 / 重新裁决 / 判定作废）
 */
export const STATE_TRANSITIONS: readonly StateTransition[] = [
  // ---- 主链 -------------------------------------------------------------
  {
    from: '已登记',
    to: '已收样',
    actor: 'program',
    guard: 'none',
    trigger: '标本收样登记完成',
  },
  {
    from: '已收样',
    to: '已上机',
    actor: 'program',
    guard: 'none',
    trigger: '标本上机，开始检测',
  },
  {
    from: '已上机',
    to: '结果已产出',
    actor: 'program',
    guard: 'none',
    trigger: '检测结果产出，三元绑定与审核态裁决通过',
  },
  {
    from: '结果已产出',
    to: '回传中',
    actor: 'program',
    guard: 'reviewed',
    trigger: '结果为已审核态且绑定成立，进入回传队列',
  },
  {
    from: '回传中',
    to: '已回传',
    actor: 'program',
    guard: 'receipt',
    trigger: '收到 LIS 回执号（没有回执号不算写回成功）',
  },
  {
    from: '已回传',
    to: '已归档',
    actor: 'program',
    guard: 'none',
    trigger: '批次关闭，归档留痕',
  },

  // ---- 危急值分支 --------------------------------------------------------
  {
    from: '结果已产出',
    to: '危急值待确认',
    actor: 'program',
    guard: 'threshold_source',
    trigger: '命中院内危急值清单，挂起等双人核对签字',
  },
  {
    from: '危急值待确认',
    to: '危急值已通知',
    actor: 'human',
    guard: 'dual_signature',
    trigger: '双人核对签字确认完成（夜间单人双次须有两次核对记录）',
  },
  {
    from: '危急值已通知',
    to: '回传中',
    actor: 'program',
    guard: 'reviewed',
    trigger: '危急值已通知，进入回传队列',
  },

  // ---- 人工处理分支 ------------------------------------------------------
  {
    from: '已登记',
    to: '待人工处理',
    actor: 'program',
    guard: 'error_evidence',
    trigger: '取数即拒判（缺必填字段 / 绑定歧义）',
  },
  {
    from: '已收样',
    to: '待人工处理',
    actor: 'program',
    guard: 'error_evidence',
    trigger: '拒判或步骤失败，转人工处理',
  },
  {
    from: '已上机',
    to: '待人工处理',
    actor: 'program',
    guard: 'error_evidence',
    trigger: '拒判或步骤失败重试超次，转人工处理',
  },
  {
    from: '结果已产出',
    to: '待人工处理',
    actor: 'program',
    guard: 'error_evidence',
    trigger: '裁决拒判（审核态不一致 / 绑定歧义）',
  },
  {
    from: '回传中',
    to: '待人工处理',
    actor: 'program',
    guard: 'error_evidence',
    trigger: '写回失败重试超次，保留原始响应体',
  },
  {
    from: '危急值待确认',
    to: '待人工处理',
    actor: 'human',
    guard: 'error_evidence',
    trigger: '双人核对结论不一致或长时间未签，转人工处理',
  },
  {
    from: '待人工处理',
    to: '回传中',
    actor: 'human',
    guard: 'reviewed',
    trigger: '人工处理完（改配置 / 联系厂商 / 重放）后放行',
  },
  {
    from: '待人工处理',
    to: '结果已产出',
    actor: 'human',
    guard: 'none',
    trigger: '人工核对无误后重新裁决',
  },
  {
    from: '待人工处理',
    to: '已归档',
    actor: 'human',
    guard: 'none',
    trigger: '人工判定该标本作废不再回传，归档留痕（不静默丢）',
  },
];

/** 迁移表的查找索引 */
const TRANSITION_INDEX = new Map<string, StateTransition>(
  STATE_TRANSITIONS.map((t) => [`${t.from} ${t.to}`, t]),
);

/** 找一条迁移；不存在返回 undefined（调用方据此报非法迁移） */
export function findTransition(from: RunState, to: RunState): StateTransition | undefined {
  return TRANSITION_INDEX.get(`${from} ${to}`);
}

/** 某态的全部出边 */
export function transitionsFrom(from: RunState): StateTransition[] {
  return STATE_TRANSITIONS.filter((t) => t.from === from);
}

/** 某态的全部入边 */
export function transitionsTo(to: RunState): StateTransition[] {
  return STATE_TRANSITIONS.filter((t) => t.to === to);
}

/** 该态是否为终态（无出边） */
export function isTerminalState(state: RunState): boolean {
  return transitionsFrom(state).length === 0;
}

/**
 * 推进上下文 —— 迁移成立所需的凭据。
 *
 * 凭据一律由调用方提供，状态机**不猜、不代填**：
 * 缺什么就报什么错，绝不静默放行。
 */
export interface AdvanceContext {
  /** 推进者 */
  actor: StateActor;
  /** 结果状态（门禁 reviewed）：报文 OBX-11 取值 */
  result_status?: string | null;
  /** 绑定结论（门禁 reviewed）：三元绑定是否成立 */
  binding?: 'confirmed' | 'ambiguous' | 'absent' | null;
  /** LIS 回执号（门禁 receipt） */
  receipt_no?: string | null;
  /** 双人核对确认人（门禁 dual_signature）：至少 2 人 */
  confirmed_by?: readonly string[] | null;
  /** 签字时刻（门禁 dual_signature） */
  signed_at?: string | null;
  /** 失败错误码（门禁 error_evidence）：转待人工处理时必填 */
  error_code?: string | null;
  /** 失败证据句：原文摘录，直接粘给厂商工程师 */
  evidence_span?: string | null;
  /** 院内危急值清单版本行（门禁 threshold_source） */
  threshold_source?: string | null;
  /** 迁移原因，进事件流 */
  reason?: string | null;
}

/** 迁移被拒时抛出的异常：带错误码，调用方据此分色与聚合 */
export class StateTransitionError extends Error {
  readonly error_code: StateErrorCode;
  readonly from: RunState;
  readonly to: RunState;
  readonly actor: StateActor;

  constructor(params: {
    error_code: StateErrorCode;
    message: string;
    from: RunState;
    to: RunState;
    actor: StateActor;
  }) {
    super(params.message);
    this.name = 'StateTransitionError';
    this.error_code = params.error_code;
    this.from = params.from;
    this.to = params.to;
    this.actor = params.actor;
  }
}

/** 迁移校验结果 */
export type TransitionCheck =
  | { ok: true; transition: StateTransition }
  | { ok: false; error_code: StateErrorCode; message: string };

function fail(
  error_code: StateErrorCode,
  message: string,
  from: RunState,
  to: RunState,
  actor: StateActor,
): TransitionCheck {
  return { ok: false, error_code, message };
}

/**
 * 校验一条迁移是否成立。
 *
 * 顺序：**先看迁移在不在表里 → 再看推进者对不对 → 最后看门禁凭据齐不齐**。
 * 顺序不能换：不在表里的迁移连「谁该推进」都无从谈起。
 */
export function checkTransition(
  from: RunState,
  to: RunState,
  ctx: AdvanceContext,
): TransitionCheck {
  const actor = ctx.actor;
  const transition = findTransition(from, to);

  if (!transition) {
    return fail(
      STATE_ERROR_CODES.ILLEGAL_TRANSITION,
      `非法状态跃迁：${from} → ${to} 不在迁移表内`,
      from,
      to,
      actor,
    );
  }

  if (transition.actor !== actor) {
    return fail(
      STATE_ERROR_CODES.ACTOR_NOT_ALLOWED,
      `推进者不符：${from} → ${to} 须由${transition.actor === 'human' ? '人工' : '程序'}推进，本次由${
        actor === 'human' ? '人工' : '程序'
      }推进`,
      from,
      to,
      actor,
    );
  }

  switch (transition.guard) {
    case 'none':
      break;

    case 'reviewed': {
      const status = ctx.result_status ?? '';
      if (!status) {
        return fail(
          STATE_ERROR_CODES.MISSING_REQUIRED_FIELD,
          `缺必填字段：${from} → ${to} 须带结果状态`,
          from,
          to,
          actor,
        );
      }
      if (!RETURNABLE_STATUSES.includes(status)) {
        return fail(
          STATE_ERROR_CODES.REVIEW_STATE_MISMATCH,
          `审核态不一致：结果状态 ${status} 不是已审核态（仅 ${RETURNABLE_STATUSES.join(' / ')} 可回传）`,
          from,
          to,
          actor,
        );
      }
      if (ctx.binding === 'ambiguous') {
        return fail(
          STATE_ERROR_CODES.BINDING_AMBIGUOUS,
          '绑定歧义：同一标本对应多条申请单，不进回传队列',
          from,
          to,
          actor,
        );
      }
      if (ctx.binding !== 'confirmed') {
        return fail(
          STATE_ERROR_CODES.MISSING_REQUIRED_FIELD,
          '缺必填字段：三元绑定未确认成立',
          from,
          to,
          actor,
        );
      }
      break;
    }

    case 'receipt': {
      if (!ctx.receipt_no || ctx.receipt_no.trim() === '') {
        return fail(
          STATE_ERROR_CODES.RECEIPT_MISSING,
          '缺回执号：没有 LIS 回执号不算写回成功，本地不标「已回传」',
          from,
          to,
          actor,
        );
      }
      break;
    }

    case 'dual_signature': {
      const confirmers = (ctx.confirmed_by ?? []).filter((name) => name && name.trim() !== '');
      if (confirmers.length < 2) {
        return fail(
          STATE_ERROR_CODES.CONFIRMATION_MISSING,
          `缺双人核对签字：确认人 ${confirmers.length} 人，须至少 2 人`,
          from,
          to,
          actor,
        );
      }
      if (!ctx.signed_at || ctx.signed_at.trim() === '') {
        return fail(
          STATE_ERROR_CODES.CONFIRMATION_MISSING,
          '缺双人核对签字：无签字时刻',
          from,
          to,
          actor,
        );
      }
      break;
    }

    case 'error_evidence': {
      if (!ctx.error_code || ctx.error_code.trim() === '') {
        return fail(
          STATE_ERROR_CODES.MISSING_REQUIRED_FIELD,
          '缺必填字段：转待人工处理须带失败错误码',
          from,
          to,
          actor,
        );
      }
      break;
    }

    case 'threshold_source': {
      if (!ctx.threshold_source || ctx.threshold_source.trim() === '') {
        return fail(
          STATE_ERROR_CODES.THRESHOLD_SOURCE_MISSING,
          '阈值来源缺失：院内危急值清单不可用，不出危急值判定',
          from,
          to,
          actor,
        );
      }
      break;
    }
  }

  return { ok: true, transition };
}

/** 推进前的预检：给界面用（按钮置灰、给出原因），不抛异常 */
export function canAdvance(
  from: RunState,
  to: RunState,
  ctx: AdvanceContext,
): { ok: boolean; error_code: StateErrorCode | null; message: string } {
  const check = checkTransition(from, to, ctx);
  if (check.ok) return { ok: true, error_code: null, message: check.transition.trigger };
  return { ok: false, error_code: check.error_code, message: check.message };
}

/**
 * 推进一条运行的状态。
 *
 * 成立则改 `run.state` 并返回用到的迁移；不成立则**状态不变**并抛
 * `StateTransitionError`（带错误码）—— 失败不静默改数据。
 */
export function advanceState(
  run: SpecimenRun,
  to: RunState,
  ctx: AdvanceContext,
): StateTransition {
  const from = run.state;
  const check = checkTransition(from, to, ctx);
  if (!check.ok) {
    throw new StateTransitionError({
      error_code: check.error_code,
      message: check.message,
      from,
      to,
      actor: ctx.actor,
    });
  }
  run.state = to;
  return check.transition;
}

/**
 * 状态变更事件的载荷。
 *
 * 字段与事件流仓储 `run.state_changed` 的白名单逐字对齐
 * （见 `src/engine/store.ts` 的 `EVENT_PAYLOAD_FIELDS`），
 * 所以状态迁移可以原样进 append-only 事件流，事后逐条回放。
 */
export function stateChangePayload(
  from: RunState,
  to: RunState,
  ctx: AdvanceContext,
): {
  from: RunState;
  to: RunState;
  actor: StateActor;
  reason: string;
  error_code: string;
} {
  const transition = findTransition(from, to);
  return {
    from,
    to,
    actor: ctx.actor,
    reason: ctx.reason?.trim() || transition?.trigger || `${from} → ${to}`,
    error_code: ctx.error_code ?? '',
  };
}
