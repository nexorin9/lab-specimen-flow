/**
 * 出站调度：把一条已裁决的标本推进到 LIS。
 *
 * 这一层补的是**主路径上原先缺的那一段胶水**：
 * 裁决层把标本判成「可回传」之后，谁负责把它送进回传队列、谁负责把结果 POST 出去、
 * 危急值那张通知又该在什么时���发 —— 这些动作以前散在各处调用方手里，
 * 每处自己拼一遍，拼漏一处就是「结果没进 LIS 但本地看着像成功了」。
 *
 * 现在这一层收口成两条入口：
 *
 * ```
 * 入站裁决（accept）
 *    └─▶ dispatchForWriteback ─▶ 结果已产出/危急值已通知 → 回传中 → POST /results
 * 入站裁决（hold · 命中危急值）
 *    └─▶ dispatchCriticalNotice ─▶ 前置闸门（无双人签字就不发）→ POST /critical-values
 * ```
 *
 * 四条纪律（每一条都对应一次真实翻车）：
 *
 * 1. **状态以事件流为准**：人工双人签字推进只落在事件流里，
 *    内存那份运行是入站时的快照 —— 派发前先按事件流重新对齐起点状态，
 *    对齐之后**每一次推进仍然走迁移表**（不裸赋值）。
 * 2. **门禁凭据不代填**：绑定结论与审核态从事件流里的裁决记录取，
 *    取不到就**不调度**（报「缺裁决记录」），绝不替人补一个「已确认」。
 * 3. **没拿到回执号就不算成功**：这一条由 `writebackResult` 保证，本层不重复实现，
 *    只如实把结果透出去。
 * 4. **患者标识不出本机**：写回请求体由 `buildResultBody` 逐字段挑，
 *    本层不新增任何带患者标识的字段。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：源产品的写出只有
 * 「函数被调完」，**无回执、无幂等键、无人工前置闸门**，本模块为必须新建能力；
 * 源侧「事件到达 → 建运行 → 推进具名步骤」的主路径，本层接在它后面，
 * 把院内那条链补到「LIS 回了回执号」为止。
 */
import type { CriticalChain } from '../critical/trace.ts';
import { FLOW_ERROR_CODES } from '../core/codes.ts';
import type { AdjudicationSummary, RunState, SpecimenRun } from '../core/types.ts';
import { advanceState, StateTransitionError } from '../engine/state-machine.ts';
import type { RunLogger } from '../engine/logger.ts';
import type { RunRepository } from '../engine/store.ts';
import {
  notifyCriticalValue,
  storeCriticalNoticeLedger,
  type CriticalNoticeLedger,
  type CriticalNotifyOutcome,
} from './critical-values.ts';
import type { OutboundAttempt, OutboundClient } from './client.ts';
import { storeWritebackLedger, writebackResult, type WritebackLedger } from './results.ts';

/** 可调度进回传队列的状态 */
export const DISPATCHABLE_STATES: readonly RunState[] = ['结果已产出', '危急值已通知', '回传中'];

/** 调度参数 */
export interface DispatchOptions {
  /** 出站客户端（凭据位在客户端里，从环境变量注入） */
  client: OutboundClient;
  /** 事件流仓储：权威状态与裁决凭据都在这里 */
  store: RunRepository;
  /** 幂等台账；不传则用事件流台账（跨进程重启仍有效） */
  ledger?: WritebackLedger;
  /** 结构化运行日志 */
  logger?: RunLogger;
  /** 可注入的时钟 */
  clock?: () => string;
}

/** 调度结果 */
export interface DispatchOutcome {
  /** 是否真的发起了外发（幂等拦下时为 false） */
  dispatched: boolean;
  /** 是否被幂等拦下：同一幂等键已写回过，本次**未发起**外发 */
  skipped: boolean;
  /** 写回是否成功（**拿到回执号**才算） */
  success: boolean;
  /** 回执号；未成功为 null */
  receipt_no: string | null;
  /** 本次使用的幂等键 */
  idempotency_key: string | null;
  /** 最终错误码；成功为 null */
  error_code: string | null;
  /** 最终失败归类；成功为 null */
  error_class: string | null;
  /** 失败证据句；成功为 null */
  evidence_span: string | null;
  /** 每次尝试的留痕 */
  attempts: OutboundAttempt[];
  /** 调度后的运行状态 */
  state: RunState;
  /** 未外发的原因；外发了为 null */
  blocked_reason: string | null;
  /** 未外发的错误码；外发了为 null */
  blocked_error_code: string | null;
}

/**
 * 绑定凭据：由裁决记录推出状态机门禁要的那一个取值。
 *
 * **不猜、不代填**：裁决记录说绑上了才是 `confirmed`，
 * 说歧义就是 `ambiguous`（门禁会拒绝它进回传队列），
 * 其余一律 `absent`（门禁同样拒绝）。
 */
export function bindingCredentialOf(
  adjudication: AdjudicationSummary | null | undefined,
): 'confirmed' | 'ambiguous' | 'absent' {
  if (!adjudication) return 'absent';
  if (adjudication.binding_bound) return 'confirmed';
  if (adjudication.binding_status === 'ambiguous') return 'ambiguous';
  return 'absent';
}

/** 调度未执行时的返回 */
function blocked(
  state: RunState,
  errorCode: string,
  reason: string,
): DispatchOutcome {
  return {
    dispatched: false,
    skipped: false,
    success: false,
    receipt_no: null,
    idempotency_key: null,
    error_code: null,
    error_class: null,
    evidence_span: null,
    attempts: [],
    state,
    blocked_reason: reason,
    blocked_error_code: errorCode,
  };
}

/**
 * 把一条已裁决的标本推进到 LIS。
 *
 * 顺序是硬要求：**先问状态与凭据 → 再进回传队列 → 最后才发**。
 * 任何一步不通过，都**不发起外发**（外发调用次数为 0）。
 */
export async function dispatchForWriteback(
  run: SpecimenRun,
  options: DispatchOptions,
): Promise<DispatchOutcome> {
  const clock = options.clock ?? (() => new Date().toISOString());
  const ledger = options.ledger ?? storeWritebackLedger(options.store);

  const record = options.store.get(run.run_id);
  if (!record) {
    return blocked(
      run.state,
      FLOW_ERROR_CODES.RUN_NOT_FOUND,
      `事件流里找不到运行 ${run.run_id}，不外发`,
    );
  }

  const adjudication = record.adjudication;
  if (!adjudication) {
    return blocked(
      record.state,
      FLOW_ERROR_CODES.ADJUDICATION_MISSING,
      '这条还没有裁决记录，没有裁决结论就不进回传队列',
    );
  }

  // 起点状态以事件流为准：人工双人签字推进只落在事件流里，
  // 内存那份运行是入站时的快照。对齐之后每一次推进仍然走迁移表。
  const dispatchRun: SpecimenRun = { ...run, state: record.state };

  if (dispatchRun.state !== '回传中') {
    if (!DISPATCHABLE_STATES.includes(dispatchRun.state)) {
      return blocked(
        dispatchRun.state,
        FLOW_ERROR_CODES.STATE_NOT_DISPATCHABLE,
        `当前状态「${dispatchRun.state}」不在可调度集合内（${DISPATCHABLE_STATES.join(' / ')}），不外发`,
      );
    }
    const from = dispatchRun.state;
    const reason = '结果已产出，进入回传队列';
    try {
      advanceState(dispatchRun, '回传中', {
        actor: 'program',
        result_status: record.result_status || dispatchRun.result_status,
        binding: bindingCredentialOf(adjudication),
        reason,
      });
    } catch (error) {
      if (error instanceof StateTransitionError) {
        return blocked(from, error.error_code, `进入回传队列被拒：${error.message}`);
      }
      throw error;
    }
    options.store.append({
      run_id: dispatchRun.run_id,
      type: 'run.state_changed',
      payload: {
        from,
        to: dispatchRun.state,
        actor: 'program',
        reason,
        error_code: '',
      },
    });
  }

  const outcome = await writebackResult({
    client: options.client,
    run: dispatchRun,
    ledger,
    store: options.store,
    logger: options.logger,
    clock,
  });

  return {
    dispatched: !outcome.skipped,
    skipped: outcome.skipped,
    success: outcome.success,
    receipt_no: outcome.receipt_no,
    idempotency_key: outcome.idempotency_key,
    error_code: outcome.error_code,
    error_class: outcome.error_class,
    evidence_span: outcome.evidence_span,
    attempts: outcome.attempts,
    state: outcome.state,
    blocked_reason: null,
    blocked_error_code: null,
  };
}

/** 危急值通知的调度参数 */
export interface CriticalDispatchOptions {
  /** 出站客户端 */
  client: OutboundClient;
  /** 事件流仓储 */
  store: RunRepository;
  /** 通知幂等台账；不传则用事件流台账 */
  ledger?: CriticalNoticeLedger;
  /** 危急值传递链六环节（通知渠道 / 接报人 / 接报时刻 / 最终状态） */
  chain?: CriticalChain | null;
  /** 通知序号；不传取 1 */
  notice_seq?: number;
  /** 可注入的时钟 */
  clock?: () => string;
}

/**
 * 发一条危急值通知。
 *
 * **闸门在出站层最前面**：无双人核对签字时 `/critical-values` 一次都不会被调用 ——
 * 不是「发了被拒」，是**根本没发**。这条由 `notifyCriticalValue` 保证。
 *
 * 本层负责的是把「按运行 ID 取回权威记录」这一步接上：
 * 签字之后的确认人、签字时刻、清单版本行都只存在于事件流里，
 * 内存那份快照上没有它们。
 */
export async function dispatchCriticalNotice(
  runId: string,
  options: CriticalDispatchOptions,
): Promise<CriticalNotifyOutcome> {
  const record = options.store.get(runId);
  if (!record) {
    throw new Error(`运行不存在：${runId}`);
  }
  const ledger = options.ledger ?? storeCriticalNoticeLedger(options.store);
  return notifyCriticalValue({
    client: options.client,
    record,
    chain: options.chain ?? null,
    notice_seq: options.notice_seq,
    ledger,
    store: options.store,
    clock: options.clock,
  });
}
