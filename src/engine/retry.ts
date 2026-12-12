import { STEP_ERROR_CODES, type OutboundErrorClass } from '../core/codes.ts';
import type { OutboundResult } from '../outbound/client.ts';

/**
 * 步骤级重试判定。
 *
 * 这一层回答两个问题：**这一步失败了要不要再试**、**再试之前等多久**。
 *
 * 判定口径与出站客户端（`src/outbound/client.ts`）一致，但层次不同：
 * 出站客户端管的是「一次 HTTP 调用内部重试几次」，
 * 这一层管的是「一个具名步骤整体可以试几次」——
 * 步骤可能不是一次 HTTP（收样、上机是院内动作），也可能是多次调用的组合。
 *
 * 三条硬纪律：
 *
 * 1. **不该重试的一律不重试**：配置错、请求被拒（4xx）、协议错、业务不通过 ——
 *    这四类再试一百次结果也一样，浪费的是回传窗口，还把组长的时间耗在等上；
 * 2. **可重试的必须退避**：5xx、网络错、超时 —— 立刻重试多半还是被拒，
 *    退避序列第 n 次 = 基数 × 2^(n-1)；
 * 3. **重试超次不静默**：交回调用方转「待人工处理」，**绝不本地标成功**。
 *
 * 退避序列**可注入**：测试注入固定序列即可断言退避时长，不必真睡。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：
 * 源产品的执行器按步判定重试（`pkg/execution/executor/executor.go` 的
 * `ShouldRetry(err, attempt, step.RetryCount()+1)`），
 * 步骤类型用显式枚举（`pkg/enums/steptype_enumer.go` 的 `StepTypeRun`）。
 * 医院侧把这套「按步重试 + 步骤具名」的纪律搬过来，
 * 并补上源产品没有的**失败分类**（哪一类值得再试）与
 * **退避序列可注入**（让重试行为可被单测钉住）。
 */

/** 步骤失败归类 */
export type StepFailureKind =
  /** 配置错：端点 / 凭据 / 路径写错了，改配置才能好 */
  | 'config'
  /** 请求被拒（4xx）：请求本身不对，重试没有意义 */
  | 'client'
  /** 对端服务异常（5xx）：退避后重试 */
  | 'server'
  /** 连接失败 / 网络错：退避后重试 */
  | 'network'
  /** 请求超时：退避后重试 */
  | 'timeout'
  /** 协议错：对端回了但说的不是这个协议，要人看 */
  | 'protocol'
  /** 业务不通过：规则判定不通过（审核态、绑定、危急值），重试不会变 */
  | 'business'
  /** 归不了类：抛出的东西不认得，**不猜**、不重试 */
  | 'unknown';

/** 失败归类元信息：中文说法 + 值不值得重试 + 给人的处置提示 */
export const STEP_FAILURE_KIND_META: Record<
  StepFailureKind,
  { label: string; retryable: boolean; hint: string }
> = {
  config: { label: '配置错', retryable: false, hint: '改配置才能好，重试没有意义' },
  client: { label: '请求被拒', retryable: false, hint: '请求本身不对（4xx），重试没有意义' },
  server: { label: '服务异常', retryable: true, hint: '对端服务异常（5xx），退避后重试' },
  network: { label: '连接失败', retryable: true, hint: '网络侧问题，退避后重试' },
  timeout: { label: '请求超时', retryable: true, hint: '超时，退避后重试' },
  protocol: { label: '协议错', retryable: false, hint: '对端回了但说的不是这个协议，要人看' },
  business: { label: '业务不通过', retryable: false, hint: '规则判定不通过，重试不会变' },
  unknown: { label: '错误未归类', retryable: false, hint: '归不了类，不猜、不重试' },
};

/** 该失败归类值不值得重试 */
export function isRetryableKind(kind: StepFailureKind): boolean {
  return STEP_FAILURE_KIND_META[kind].retryable;
}

/**
 * 重试口径。
 *
 * 默认值与院内口径一致（`LAB_MAX_ATTEMPTS` 默认 3 次、`LAB_OUTBOUND_RETRY_BASE_MS`
 * 默认 500ms），配置层解析出来的运行期参数可直接覆盖。
 */
export interface RetryPolicy {
  /** 最多尝试次数（含首次）；默认 3 */
  maxAttempts: number;
  /** 退避基数（毫秒）；第 n 次退避 = base × 2^(n-1)；默认 500 */
  backoffBaseMs: number;
  /**
   * 可注入的退避序列（毫秒）。
   *
   * 给定时按序取：第 n 次失败后的退避取 `sequence[n-1]`；
   * 序列用尽则回落到指数计算。测试注入固定序列即可断言退避时长而不真睡。
   */
  backoffSequence?: readonly number[];
}

/** 默认重试口径：最多 3 次，退避基数 500ms */
export const DEFAULT_STEP_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  backoffBaseMs: 500,
};

/**
 * 第 n 次失败之后要等多久（毫秒）。
 *
 * `attempt` 是**刚失败的那一次**（1 基）：第 1 次失败后等 `base`，
 * 第 2 次失败后等 `base × 2`，第 3 次失败后等 `base × 4`。
 */
export function backoffMs(attempt: number, policy: RetryPolicy = DEFAULT_STEP_RETRY_POLICY): number {
  const index = Math.max(0, attempt - 1);
  const sequence = policy.backoffSequence;
  if (sequence && index < sequence.length) return sequence[index];
  const base = Math.max(0, policy.backoffBaseMs);
  return base * 2 ** index;
}

/**
 * 这一步该不该再试。
 *
 * `attempt` 是刚失败的那一次（1 基）。两个条件都满足才重试：
 * 失败归类值得重试 **且** 还有次数（`attempt < maxAttempts`）。
 */
export function shouldRetryStep(
  kind: StepFailureKind,
  attempt: number,
  policy: RetryPolicy = DEFAULT_STEP_RETRY_POLICY,
): boolean {
  if (!isRetryableKind(kind)) return false;
  return attempt < Math.max(1, policy.maxAttempts);
}

/**
 * 步骤失败。
 *
 * 失败必须带三样东西：**归类**（值不值得再试）、**错误码**（清单按码聚合）、
 * **证据句**（原文摘录，直接粘给厂商工程师）。
 * 缺证据句的失败在转「待人工处理」时会被拦下 —— 没有归因的人工单没人接。
 */
export class StepFailure extends Error {
  readonly kind: StepFailureKind;
  readonly error_code: string;
  readonly evidence_span: string | null;
  /** 原始响应体（脱敏后）；超次时留存供人核对 */
  readonly raw_body: string | null;

  constructor(params: {
    kind: StepFailureKind;
    error_code: string;
    message?: string;
    evidence_span?: string | null;
    raw_body?: string | null;
  }) {
    super(params.message ?? `${STEP_FAILURE_KIND_META[params.kind].label}：${params.error_code}`);
    this.name = 'StepFailure';
    this.kind = params.kind;
    this.error_code = params.error_code;
    this.evidence_span = params.evidence_span ?? null;
    this.raw_body = params.raw_body ?? null;
  }
}

/** 出站失败归类 → 步骤失败归类 */
const OUTBOUND_CLASS_TO_KIND: Record<OutboundErrorClass, StepFailureKind> = {
  config: 'config',
  client: 'client',
  server: 'server',
  network: 'network',
  timeout: 'timeout',
  protocol: 'protocol',
  /** 缺回执号：LIS 回了但没给回执号，要人去核对 LIS 侧，不重试 */
  receipt: 'protocol',
};

/**
 * 把出站调用结果折成步骤失败。
 *
 * 出站客户端已经做过错误分级（`OutboundResult.error_class`），
 * 这一层只做映射，**不重新判定** —— 两处各判一次必然出现口径不一致。
 */
export function failureFromOutbound(result: OutboundResult): StepFailure {
  const errorClass = result.error_class ?? 'server';
  const kind = OUTBOUND_CLASS_TO_KIND[errorClass] ?? 'server';
  return new StepFailure({
    kind,
    error_code: result.error_code ?? 'OUTBOUND_RETRY_EXHAUSTED',
    message: result.evidence_span ?? undefined,
    evidence_span: result.evidence_span,
    raw_body: result.raw_body,
  });
}

/**
 * 把任意抛出的东西归成步骤失败。
 *
 * 已经是 `StepFailure` 的原样返回；不是的按**未归类**处理：
 * 错误码 `STEP_UNCLASSIFIED`，**不重试** —— 归不了类的错误重试，
 * 只会把同一个错重播一遍。
 */
export function classifyStepFailure(error: unknown): StepFailure {
  if (error instanceof StepFailure) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new StepFailure({
    kind: 'unknown',
    error_code: STEP_ERROR_CODES.UNCLASSIFIED,
    message,
    evidence_span: message ? message.slice(0, 200) : null,
  });
}
