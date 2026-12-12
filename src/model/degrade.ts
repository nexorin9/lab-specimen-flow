import {
  MODEL_DEGRADE_ERROR_CODES,
  MODEL_ERROR_CODES,
  MODEL_ERROR_CODE_META,
  type ModelDegradeErrorCode,
  type ModelErrorCode,
} from '../core/codes.ts';
import type { RunState } from '../core/types.ts';
import { checkTransition, type StateActor } from '../engine/state-machine.ts';
import {
  DEFAULT_STEP_RETRY_POLICY,
  shouldRetryStep,
  type RetryPolicy,
  type StepFailureKind,
} from '../engine/retry.ts';
import {
  DEGRADE_TEXT_CONFIG,
  DEGRADE_TEXT_PRIVACY,
  DEGRADE_TEXT_SCHEMA,
  DEGRADE_TEXT_UNREACHABLE,
  type AttributionInput,
  type AttributionResult,
  type ModelAttempt,
  type ModelGateway,
} from './gateway.ts';
import { resolveAttribution, type ResolvedAttribution } from './fallback.ts';

/**
 * 模型不可达时的降级处置。
 *
 * 模型是主路径的一等能力 —— 但**模型挂了不能把标本流转一起带停**。
 * 这一模块把「模型这一腿出问题了」拆成**逐类不同处理**的八种降级类，
 * 每类写清：值不值得退避重试、最多几次、要不要进关键词兜底、
 * 要不要转人工、落哪条运行日志。
 *
 * 五条硬纪律（每一条都对应一次真实翻车）：
 *
 * 1. **逐类不同处理**：
 *    - 连接失败 / 读超时 / 5xx —— 端点侧问题，**指数退避重试 ≤2 次**；
 *    - 4xx —— 请求本身被拒（凭据不对、模型名不存在、限流），
 *      **重试没有意义**，一次都不多试；
 *    - 响应不可解析 / 结构校验失败 —— 端点回了但说的不对，
 *      **解析重试 1 次**（首轮 + 1 次 = 2 次尝试），仍不合规则降级；
 *    - 未配置端点 —— **零外发**，直接诚实降级；
 *    - 材料含患者标识 —— **零外发**，拒发。
 * 2. **降级不阻塞流水线**：退避重试用尽 → 关键词兜底（`src/model/fallback.ts`）
 *    → **回传步骤照常按 `shouldRetryStep` 的口径重试**。
 *    归因这一腿挂在「回传失败之后」，它挂了只影响清单上那一列文案，
 *    不影响回传本身该不该再试。
 * 3. **模型输出绝不推进需人工确认的状态**：
 *    「危急值待确认」只能由**双人核对签字回执**解除（迁移表里 `actor = human`）。
 *    归因结论再自信也只是元信息 —— `business_conclusion` 恒为 `null`，
 *    护栏 `degradeAdvanceGuard` 对任何状态都返回「不允许」。
 * 4. **降级事件落运行日志**（级别 `warn`，带降级原因）：
 *    「模型为什么没给出结论」本身就是最该被看见的那类事 ——
 *    周质控会上问「这周为什么这么多未归因」，日志里就有答案。
 * 5. **不静默**：重试预算、实际重试次数、处置动作都在结论里带着，
 *    超出预算当场报出来，不悄悄多试。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：源产品只判定
 * retryable / non-retryable，**不给业务归因**，本模块连同
 * `src/model/gateway.ts`、`src/model/fallback.ts` 均为必须新建能力。
 */

/** 降级类：模型这一腿出问题的八种成因 */
export const DEGRADE_CLASSES = {
  /** 连接失败：端点连不上（拒绝连接、DNS 失败、链路断） */
  NETWORK_UNREACHABLE: 'MODEL_DEGRADE_NETWORK',
  /** 读超时：请求发出去了，端点没在时限内回话 */
  TIMEOUT: 'MODEL_DEGRADE_TIMEOUT',
  /** 请求被拒（4xx）：凭据不对、模型名不存在、限流 */
  CLIENT_REJECTED: 'MODEL_DEGRADE_CLIENT',
  /** 服务异常（5xx）：端点侧服务异常 */
  SERVER_ERROR: 'MODEL_DEGRADE_SERVER',
  /** 响应不可解析：不是 OpenAI-compatible 约定的信封，或 content 不是 JSON */
  RESPONSE_UNPARSABLE: 'MODEL_DEGRADE_RESPONSE',
  /** 输出未过结构校验：字段缺失 / 类型不对 / 类别不在受控枚举内 */
  SCHEMA_INVALID: 'MODEL_DEGRADE_SCHEMA',
  /** 未配置模型端点（端点或模型名为空） */
  NOT_CONFIGURED: 'MODEL_DEGRADE_CONFIG',
  /** 待归因材料里混进了患者标识，拒发 */
  PRIVACY_BLOCKED: 'MODEL_DEGRADE_PRIVACY',
} as const;

export type DegradeClass = (typeof DEGRADE_CLASSES)[keyof typeof DEGRADE_CLASSES];

/** 一类降级的处置口径 */
export interface DegradePolicy {
  /** 中文名（进日志与清单） */
  label: string;
  /** 归类：网络 / 请求 / 服务 / 协议 / 配置 / 合规 */
  category: string;
  /** 传输层退避重试上限（不含首次）；0 = 不重试 */
  transportRetries: number;
  /** 解析 / 结构校验重试上限（不含首次）；0 = 不重试 */
  parseRetries: number;
  /** 是否进关键词兜底 */
  keywordFallback: boolean;
  /** 是否转人工 */
  escalateToManual: boolean;
  /** 落运行日志的事件名 */
  logEvent: string;
  /** 给检验科的一句处置提示 */
  hint: string;
}

/**
 * 逐类处置口径表。
 *
 * 两列重试上限分开写，是因为它们是**两种不同的重试**：
 * 传输层重试（网络 / 超时 / 5xx）打的是同一个端点，
 * 解析重试打的是「端点回了但说得不对」—— 后者重试一次是给端点一次改口的机会，
 * 给多了就是拿回传窗口赌一个不听话的服务端。
 */
export const DEGRADE_POLICIES: Record<DegradeClass, DegradePolicy> = {
  [DEGRADE_CLASSES.NETWORK_UNREACHABLE]: {
    label: '模型端点连不上',
    category: '网络',
    transportRetries: 2,
    parseRetries: 0,
    keywordFallback: true,
    escalateToManual: true,
    logEvent: 'model.degraded.network',
    hint: '端点连不上（网络或链路侧），退避重试用尽后按关键词兜底，回传不受影响',
  },
  [DEGRADE_CLASSES.TIMEOUT]: {
    label: '模型端点读超时',
    category: '网络',
    transportRetries: 2,
    parseRetries: 0,
    keywordFallback: true,
    escalateToManual: true,
    logEvent: 'model.degraded.timeout',
    hint: '端点在时限内没回话，退避重试用尽后按关键词兜底，回传不受影响',
  },
  [DEGRADE_CLASSES.CLIENT_REJECTED]: {
    label: '模型请求被拒',
    category: '请求',
    // 4xx 重试没有意义：凭据不对、模型名不存在、限流 —— 再试一百次结果一样
    transportRetries: 0,
    parseRetries: 0,
    keywordFallback: true,
    escalateToManual: true,
    logEvent: 'model.degraded.client',
    hint: '请求被端点拒绝（4xx），不重试；请检查端点地址、凭据与模型名',
  },
  [DEGRADE_CLASSES.SERVER_ERROR]: {
    label: '模型服务异常',
    category: '服务',
    transportRetries: 2,
    parseRetries: 0,
    keywordFallback: true,
    escalateToManual: true,
    logEvent: 'model.degraded.server',
    hint: '端点侧服务异常（5xx），退避重试用尽后按关键词兜底，回传不受影响',
  },
  [DEGRADE_CLASSES.RESPONSE_UNPARSABLE]: {
    label: '模型响应不可解析',
    category: '协议',
    transportRetries: 0,
    parseRetries: 1,
    keywordFallback: true,
    escalateToManual: true,
    logEvent: 'model.degraded.response',
    hint: '端点回的不是约定的信封，解析重试 1 次后降级，请让人核对端点实现',
  },
  [DEGRADE_CLASSES.SCHEMA_INVALID]: {
    label: '模型输出未过结构校验',
    category: '协议',
    transportRetries: 0,
    parseRetries: 1,
    keywordFallback: true,
    escalateToManual: true,
    logEvent: 'model.degraded.schema',
    hint: '模型输出字段/类型/类别不合规，解析重试 1 次后降级，不入库',
  },
  [DEGRADE_CLASSES.NOT_CONFIGURED]: {
    label: '未配置模型端点',
    category: '配置',
    transportRetries: 0,
    parseRetries: 0,
    keywordFallback: true,
    escalateToManual: true,
    logEvent: 'model.degraded.config',
    hint: '端点或模型名没配，本次零外发；请信息科补 MODEL_BASE_URL 与 MODEL_NAME',
  },
  [DEGRADE_CLASSES.PRIVACY_BLOCKED]: {
    label: '材料含患者标识，拒发',
    category: '合规',
    transportRetries: 0,
    parseRetries: 0,
    // 材料本身混进了患者标识：**不再拿它去做关键词兜底** ——
    // 兜底结论会带着原文片段进异常清单，等于把患者明细抄一遍。
    keywordFallback: false,
    escalateToManual: true,
    logEvent: 'model.degraded.privacy',
    hint: '待归因材料里混进了患者标识，本次零外发；请检查告警原文来源',
  },
};

/** 错误码 → 降级类 */
const CLASS_BY_ERROR_CODE: Record<ModelErrorCode, DegradeClass> = {
  [MODEL_ERROR_CODES.NETWORK_ERROR]: DEGRADE_CLASSES.NETWORK_UNREACHABLE,
  [MODEL_ERROR_CODES.TIMEOUT]: DEGRADE_CLASSES.TIMEOUT,
  [MODEL_ERROR_CODES.CLIENT_ERROR]: DEGRADE_CLASSES.CLIENT_REJECTED,
  [MODEL_ERROR_CODES.SERVER_ERROR]: DEGRADE_CLASSES.SERVER_ERROR,
  [MODEL_ERROR_CODES.RESPONSE_INVALID]: DEGRADE_CLASSES.RESPONSE_UNPARSABLE,
  [MODEL_ERROR_CODES.SCHEMA_INVALID]: DEGRADE_CLASSES.SCHEMA_INVALID,
  [MODEL_ERROR_CODES.CONFIG_MISSING]: DEGRADE_CLASSES.NOT_CONFIGURED,
  [MODEL_ERROR_CODES.PRIVACY_VIOLATION]: DEGRADE_CLASSES.PRIVACY_BLOCKED,
};

/** 传输层失败码（连接失败 / 超时 / 5xx） */
const TRANSPORT_ERROR_CODES: readonly ModelErrorCode[] = [
  MODEL_ERROR_CODES.NETWORK_ERROR,
  MODEL_ERROR_CODES.TIMEOUT,
  MODEL_ERROR_CODES.SERVER_ERROR,
];

/** 解析层失败码（响应不可解析 / 结构校验失败） */
const PARSE_ERROR_CODES: readonly ModelErrorCode[] = [
  MODEL_ERROR_CODES.RESPONSE_INVALID,
  MODEL_ERROR_CODES.SCHEMA_INVALID,
];

/**
 * 需人工确认才能推进的状态。
 *
 * 只有「危急值待确认」—— 它只能由**双人核对签字回执**解除。
 * 模型归因说什么都不算。
 */
export const MANUAL_CONFIRMATION_STATES: readonly RunState[] = ['危急值待确认'];

/** 处置动作：这次降级最后由谁兜的底 */
export type DegradationHandler =
  /** 没降级：模型给了合规且够自信的结论 */
  | 'none'
  /** 关键词兜底命中 */
  | 'keyword_fallback'
  /** 没有任何兜底可用，转人工 */
  | 'manual_review';

/** 推进守卫结论 */
export interface AdvanceGuard {
  /** 是否允许凭这条归因推进状态：恒为 false */
  allowed: false;
  /** 错误码 */
  error_code: ModelDegradeErrorCode;
  /** 中文说明 */
  message: string;
}

/** 一条降级日志（字段与结构化运行日志对齐） */
export interface DegradeLogEntry {
  /** 日志类别（与事件类型同名，便于按事件筛日志） */
  event: string;
  /** 事件时刻（ISO 8601） */
  at?: string;
  /** 运行 ID */
  run_id?: string;
  /** 标本号 */
  specimen_no?: string;
  /** 步骤名 */
  step_name?: string;
  /** 错误码 */
  error_code?: string;
  /** 失败类别（受控类别名） */
  error_class?: string;
  /** 失败证据句摘要 */
  evidence_span?: string;
  /** 一行摘要说明 */
  message?: string;
}

/**
 * 最小日志写入器（结构化类型）。
 *
 * 刻意**不 import** engine 层的 `RunLogger`：模型层只认「能收一条 warn 记录」这件事，
 * 不该把引擎的依赖拖进来。`RunLogger` 天然满足这个接口。
 */
export interface DegradeLogSink {
  warn(entry: DegradeLogEntry): unknown;
}

/** 观察到的重试次数 */
export interface ObservedRetries {
  /** 传输类尝试次数（连接失败 / 超时 / 5xx） */
  transport: number;
  /** 解析类尝试次数（响应不可解析 / 结构校验失败） */
  parse: number;
  /** 合计尝试次数 */
  total: number;
}

/** 重试预算核对结果 */
export interface RetryBudgetCheck {
  /** 实际尝试次数有没有超出该失败类型的处置口径 */
  within_budget: boolean;
  /** 实际观察到的次数 */
  observed: ObservedRetries;
  /** 超标说明（未超标为 null） */
  violation: string | null;
}

/** 降级处置结论 */
export interface DegradationOutcome {
  /** 已统一裁决的归因结论（元信息，业务结论恒为 null） */
  resolved: ResolvedAttribution;
  /** 降级类；未降级为 null */
  degrade_class: DegradeClass | null;
  /** 处置动作 */
  handled_by: DegradationHandler;
  /** 实际发生的退避重试次数（不含首次尝试） */
  retries: number;
  /** 该降级类的重试口径 */
  retry_budget: { transport: number; parse: number };
  /** 实际尝试次数是否守住了口径 */
  within_budget: boolean;
  /** 是否阻塞流水线：恒为 false */
  pipeline_blocked: false;
  /** 业务状态推进：恒为 'none' */
  state_advancement: 'none';
  /** 回传是否照常按规则重试：恒为 true */
  writeback_retry_unaffected: true;
  /** 降级原因（中文，直接进异常清单）；未降级为 null */
  degrade_reason: string | null;
  /** 推进守卫：模型输出不能作为任何人工确认状态的推进凭据 */
  advance_guard: AdvanceGuard;
  /** 待落运行日志的一条 warn 记录；未降级为 null */
  log_entry: DegradeLogEntry | null;
  /** 网关原始结果（审计与排障用） */
  result: AttributionResult;
}

/** 归因时可选参数 */
export interface DegradeOptions {
  /** 置信度阈值（透传给统一裁决） */
  minConfidence?: number;
  /** 运行日志写入器：给了就把降级事件落进运行日志（级别 warn） */
  logger?: DegradeLogSink;
  /** 日志上下文 */
  context?: {
    run_id?: string;
    specimen_no?: string;
    step_name?: string;
    at?: string;
    /** 该标本当前所处状态（推进护栏用；缺省按「不推进任何状态」处理） */
    state?: RunState;
  };
}

/**
 * 判定一次归因结果属于哪条降级路径。
 *
 * 先看错误码（最准），错误码缺失时退到降级文案（次准），
 * 两条都对不上就是「没降级」。
 */
export function classifyDegrade(result: AttributionResult): DegradeClass | null {
  if (!result.degraded) return null;
  if (result.error_code && CLASS_BY_ERROR_CODE[result.error_code]) {
    return CLASS_BY_ERROR_CODE[result.error_code];
  }
  switch (result.degrade_reason) {
    case DEGRADE_TEXT_CONFIG:
      return DEGRADE_CLASSES.NOT_CONFIGURED;
    case DEGRADE_TEXT_PRIVACY:
      return DEGRADE_CLASSES.PRIVACY_BLOCKED;
    case DEGRADE_TEXT_SCHEMA:
      return DEGRADE_CLASSES.SCHEMA_INVALID;
    case DEGRADE_TEXT_UNREACHABLE:
      return DEGRADE_CLASSES.NETWORK_UNREACHABLE;
    default:
      return DEGRADE_CLASSES.NETWORK_UNREACHABLE;
  }
}

/** 取某类的处置口径 */
export function degradePolicy(degradeClass: DegradeClass): DegradePolicy {
  return DEGRADE_POLICIES[degradeClass];
}

/** 统计实际尝试次数：传输层与解析层分开数 */
export function observeRetries(attempts: readonly ModelAttempt[]): ObservedRetries {
  let transport = 0;
  let parse = 0;
  for (const attempt of attempts) {
    if (!attempt.error_code) continue;
    if (TRANSPORT_ERROR_CODES.includes(attempt.error_code)) transport += 1;
    else if (PARSE_ERROR_CODES.includes(attempt.error_code)) parse += 1;
  }
  return { transport, parse, total: attempts.length };
}

/**
 * 核对实际尝试次数有没有超出处置口径。
 *
 * 口径按**每种失败类型**算：该类型允许「首次 + 退避重试 N 次」，
 * 同一类型出现超过 N+1 次就是超预算 —— 当场报出来，不悄悄多试。
 */
export function checkRetryBudget(attempts: readonly ModelAttempt[]): RetryBudgetCheck {
  const observed = observeRetries(attempts);
  const counts = new Map<ModelErrorCode, number>();
  for (const attempt of attempts) {
    if (!attempt.error_code) continue;
    counts.set(attempt.error_code, (counts.get(attempt.error_code) ?? 0) + 1);
  }

  for (const [code, count] of counts) {
    const policy = DEGRADE_POLICIES[CLASS_BY_ERROR_CODE[code]];
    const budget = policy.transportRetries > 0 ? policy.transportRetries : policy.parseRetries;
    if (count > budget + 1) {
      return {
        within_budget: false,
        observed,
        violation: `${MODEL_ERROR_CODE_META[code].label}尝试 ${count} 次，超出处置口径 ${budget + 1} 次`,
      };
    }
  }
  return { within_budget: true, observed, violation: null };
}

/**
 * 证据句落日志前的安全化。
 *
 * 命中患者标识就**整段丢弃**（不改写、不截断）——
 * 日志与异常清单是同一份白名单，宁可少一句证据，也不落一份患者明细。
 */
function safeEvidence(text: string | null | undefined): string {
  if (!text) return '';
  const hints = ['patient_ref', '姓名', '住院号', '身份证'];
  const lowered = text.toLowerCase();
  if (hints.some((hint) => lowered.includes(hint.toLowerCase()))) return '';
  return text;
}

/**
 * 推进守卫：**模型输出永远不是推进凭据**。
 *
 * 危急值报出前标本挂在「危急值待确认」上等人签字 ——
 * 模型归因说得再准，也只是一句「这台机器像是通信断了」，
 * 它不构成双人核对签字，也不构成任何业务结论。
 */
export function degradeAdvanceGuard(
  state: RunState | null,
  resolved: ResolvedAttribution,
): AdvanceGuard {
  const isManual = state !== null && MANUAL_CONFIRMATION_STATES.includes(state);
  return {
    allowed: false,
    error_code: MODEL_DEGRADE_ERROR_CODES.OUTPUT_NOT_A_SIGNOFF,
    message: isManual
      ? `「${state}」只能由双人核对签字回执推进，模型归因（${resolved.display}）不构成签字凭据`
      : `模型归因只是元信息，不推进任何业务状态（当前状态：${state ?? '未知'}）`,
  };
}

/**
 * 用状态机核对：降级路径给出的凭据推进不了需人工确认的状态。
 *
 * 这不是重复状态机，而是把「模型说了什么」与「双人签字」放在同一条迁移上对照：
 * 即便有人把归因结果塞进 `confirmed_by`，迁移表要求 `actor = human`，
 * 程序推进照样被拒（`ACTOR_NOT_ALLOWED`）；人工推进但没两个确认人也照样被拒
 * （`CONFIRMATION_MISSING`）。
 */
export function checkDegradeCannotAdvance(
  from: RunState,
  to: RunState,
  actor: StateActor = 'program',
): { ok: boolean; error_code: string | null; message: string } {
  const check = checkTransition(from, to, { actor });
  if (check.ok) {
    return {
      ok: false,
      error_code: MODEL_DEGRADE_ERROR_CODES.OUTPUT_NOT_A_SIGNOFF,
      message: `状态机允许 ${from} → ${to}（${actor}），但模型归因仍不构成推进凭据`,
    };
  }
  return { ok: false, error_code: check.error_code, message: check.message };
}

/**
 * 降级对回传重试判定的影响：恒为「不影响」。
 *
 * 归因这一腿挂在「回传失败之后」—— 先失败，才问模型为什么失败。
 * 模型挂了只影响清单上那一列文案，回传该不该再试仍由 `shouldRetryStep` 说了算：
 * 4xx 不重试，5xx 与网络错退避重试。
 */
export function writebackRetryDecision(
  failureKind: StepFailureKind,
  attempt: number,
  policy: RetryPolicy = DEFAULT_STEP_RETRY_POLICY,
): { retry: boolean; reason: string } {
  const retry = shouldRetryStep(failureKind, attempt, policy);
  return {
    retry,
    reason: retry
      ? '按步骤重试口径继续重试（模型降级不改变回传重试判定）'
      : '按步骤重试口径不再重试（模型降级不改变回传重试判定）',
  };
}

/** 处置动作：这次降级最后由谁兜的底 */
function resolveHandledBy(
  result: AttributionResult,
  resolved: ResolvedAttribution,
  policy: DegradePolicy | null,
): DegradationHandler {
  if (!result.degraded) return 'none';
  if (policy?.keywordFallback && resolved.keyword_hint?.matched) return 'keyword_fallback';
  return 'manual_review';
}

/** 降级结论的一行日志（级别由写入器决定，一律 warn） */
export function buildDegradeLogEntry(
  degradeClass: DegradeClass,
  resolved: ResolvedAttribution,
  context: DegradeOptions['context'] = {},
): DegradeLogEntry {
  const policy = DEGRADE_POLICIES[degradeClass];
  return {
    event: policy.logEvent,
    at: context?.at,
    run_id: context?.run_id,
    specimen_no: context?.specimen_no,
    step_name: context?.step_name,
    error_code: resolved.error_code ?? '',
    error_class: resolved.failure_category,
    evidence_span: safeEvidence(resolved.evidence_span),
    message: `模型归因降级（${policy.label}）：${resolved.display}；${policy.hint}`,
  };
}

/**
 * 降级路径的不变量自检。
 *
 * 三条：流水线不被阻塞、业务状态不被推进、归因不产出业务结论。
 * 正常运行时一次都不该触发；触发即说明有人把归因接到了推进上，当场拦下。
 */
export function assertDegradeInvariants(outcome: DegradationOutcome): void {
  if (outcome.pipeline_blocked !== false) {
    throw new Error(`降级路径阻塞了流水线：${MODEL_DEGRADE_ERROR_CODES.PIPELINE_BLOCKED}`);
  }
  if (outcome.state_advancement !== 'none') {
    throw new Error(`降级路径推进了业务状态：${MODEL_DEGRADE_ERROR_CODES.STATE_ADVANCED}`);
  }
  if (outcome.resolved.business_conclusion !== null) {
    throw new Error(`归因产出了业务结论：${MODEL_DEGRADE_ERROR_CODES.OUTPUT_NOT_A_SIGNOFF}`);
  }
}

/**
 * 归因一次失败，并把降级处置一并做完。
 *
 * 一次调用拿到的就是**完整的降级结论**：归因结论 + 降级类 + 处置动作 +
 * 重试核对 + 推进守卫 + 待落日志的一行 warn 记录。
 *
 * 调用方不需要自己判断「模型是不是挂了」——
 * `outcome.degrade_class` 说了算，`outcome.pipeline_blocked` 恒为 false。
 */
export async function attributeWithDegrade(
  gateway: ModelGateway,
  input: AttributionInput,
  options: DegradeOptions = {},
): Promise<DegradationOutcome> {
  const result = await gateway.attribute(input);
  const resolved = resolveAttribution(result, {
    alarm_text: input.alarm_text,
    ...(options.minConfidence !== undefined ? { minConfidence: options.minConfidence } : {}),
  });

  const degradeClass = classifyDegrade(result);
  const policy = degradeClass ? DEGRADE_POLICIES[degradeClass] : null;
  const budgetCheck = checkRetryBudget(result.attempts);
  const handledBy = resolveHandledBy(result, resolved, policy);
  const degradeReason = degradeClass ? resolved.display : null;

  const logEntry = degradeClass
    ? buildDegradeLogEntry(degradeClass, resolved, options.context)
    : null;
  if (logEntry && options.logger) {
    options.logger.warn(logEntry);
  }

  const outcome: DegradationOutcome = {
    resolved,
    degrade_class: degradeClass,
    handled_by: handledBy,
    retries: Math.max(0, result.attempts.length - 1),
    retry_budget: policy
      ? { transport: policy.transportRetries, parse: policy.parseRetries }
      : { transport: 0, parse: 0 },
    within_budget: budgetCheck.within_budget,
    pipeline_blocked: false,
    state_advancement: 'none',
    writeback_retry_unaffected: true,
    degrade_reason: degradeReason,
    advance_guard: degradeAdvanceGuard(options.context?.state ?? null, resolved),
    log_entry: logEntry,
    result,
  };

  assertDegradeInvariants(outcome);
  return outcome;
}
