import {
  MODEL_ERROR_CODES,
  MODEL_ERROR_CODE_META,
  type ModelErrorCode,
} from '../core/codes.ts';
import { assertNoPatientIdentifiers } from '../core/allowlist.ts';
import {
  ModelAuditLogger,
  buildAuditRecord,
  digestOf,
  parseUsageTokens,
  type ModelAuditMeta,
} from './audit.ts';
import {
  ATTRIBUTION_JSON_SCHEMA,
  ATTRIBUTION_SCHEMA_NAME,
  FAILURE_CATEGORIES,
  parseAttributionContent,
  type Attribution,
} from './schema.ts';

// 审计元数据与摘要哈希的定义在 `src/model/audit.ts`（审计是它的本职）；
// 这里转出去是为了让调用方「从网关这一个入口拿到全部类型」。
export { digestOf } from './audit.ts';
export type { ModelAuditMeta } from './audit.ts';

/**
 * 失败归因模型网关。
 *
 * 整个产品只有这一处跟模型说话。**业务层不 import 任何厂商 SDK**，
 * 只认 OpenAI-compatible 协议：院内自建网关、本地推理、云服务共用同一份配置面，
 * 换端点不用改代码。
 *
 * 五条纪律：
 *
 * 1. **凭据从环境变量来**：`MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_NAME` /
 *    `MODEL_TIMEOUT_MS`，不硬编码、不入库、不进日志、不进审计元数据；
 * 2. **结构化输出受约束**：请求体带 `response_format.json_schema`，
 *    回来的内容还要过本地 Schema 校验才入库 —— 服务端不听话也不放行；
 * 3. **解析失败重试一次，仍失败降级 `unknown`**：宁可给一个诚实的「未归因」，
 *    也不把一个编出来的类别塞进异常清单；
 * 4. **不发患者明细**：调用前先过一遍患者标识检查，混进了就拒发；
 * 5. **模型不推进业务状态**：本模块只产出归因**元信息**，
 *    「是否回传」「危急值是否确认」永远由规则与人工签字决定。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：源产品只判定 retryable /
 * non-retryable，**不给业务归因**，本模块为必须新建能力。
 */

/** 环境变量位（凭据只从这四个位置读） */
export const MODEL_ENV_KEYS = {
  baseUrl: 'MODEL_BASE_URL',
  apiKey: 'MODEL_API_KEY',
  model: 'MODEL_NAME',
  timeoutMs: 'MODEL_TIMEOUT_MS',
} as const;

/** 默认超时（毫秒） */
export const DEFAULT_MODEL_TIMEOUT_MS = 60_000;
/** 默认退避基数（毫秒）；第 n 次退避 = base × 2^(n-1) */
export const DEFAULT_MODEL_RETRY_BASE_MS = 500;
/** 默认最多重试次数：解析/结构校验失败重试 1 次；5xx 退避重试 2 次 */
export const DEFAULT_MODEL_PARSE_RETRIES = 1;
export const DEFAULT_MODEL_SERVER_RETRIES = 2;

/** 降级提示：模型端点不可达 */
export const DEGRADE_TEXT_UNREACHABLE = '未归因（模型不可达）';
/** 降级提示：模型回了但没通过结构校验 */
export const DEGRADE_TEXT_SCHEMA = '未归因（模型输出未通过结构校验）';
/** 降级提示：待归因材料里混进了患者标识 */
export const DEGRADE_TEXT_PRIVACY = '未归因（材料含患者标识，未发往模型端点）';
/** 降级提示：端点或模型名没配 */
export const DEGRADE_TEXT_CONFIG = '未归因（未配置模型端点）';

/** 归因输入：一条失败标本的现场材料 */
export interface AttributionInput {
  /** 标本号（唯一可识别业务对象的字段，其余不得含患者明细） */
  specimen_no: string;
  /**
   * 本机运行 ID（可选）。
   *
   * **只进审计记录，不进模型提示词** —— 审计要能按运行回放
   * 「这条标本问过模型几次」，但运行 ID 是本机内部标识，没有出网的道理。
   */
  run_id?: string;
  /** 仪器型号 */
  analyzer_model: string;
  /** 出错的步骤名 */
  step_name: string;
  /** 告警原文 */
  alarm_text: string;
  /** 厂商错误码 */
  vendor_error_code: string;
  /** 已重试次数 */
  retries: number;
  /** 该步骤已耗时（毫秒） */
  elapsed_ms: number;
  /** 规则提示（哪条规则把这张单子推进了失败分支） */
  rule_hint: string;
}

/** 最小 HTTP 响应结构（不绑 DOM 类型，便于测试替身） */
export interface ModelHttpResponse {
  status: number;
  text(): Promise<string>;
}

/** 最小 HTTP 请求结构 */
export interface ModelHttpRequestInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** 可注入的 fetch 实现 */
export type ModelFetch = (
  url: string,
  init: ModelHttpRequestInit,
) => Promise<ModelHttpResponse>;

/** 一次尝试的留痕 */
export interface ModelAttempt {
  /** 第几次尝试（1 基） */
  attempt: number;
  /** 这次尝试的时刻（ISO 8601） */
  at: string;
  /** HTTP 状态码；连接就失败为 null */
  http_status: number | null;
  /** 错误码；成功为 null */
  error_code: ModelErrorCode | null;
  /** 失败证据句（已脱敏），可直接贴给信息科 */
  evidence_span: string | null;
  /** 本次尝试耗时（毫秒） */
  elapsed_ms: number;
  /** 这次失败后到下一次尝试的退避时长（毫秒）；末次或未退避为 0 */
  backoff_ms: number;
}

/**
 * 可审计调用元数据的定义在 `src/model/audit.ts`（审计是它的本职）。
 *
 * **这里出现什么、什么不能出现，是硬约束**：只有模型名、端点主机名、序号、
 * 摘要哈希、耗时、tokens、状态码、解析结论、尝试次数 —— **没有 api_key**，
 * 也没有 base_url 的路径与查询串（路径里常带租户号 / 会话标识）。
 */

/** 一次归因调用的结果 */
export interface AttributionResult {
  /** 归因结论（降级时为 unknown） */
  attribution: Attribution;
  /** 模型输出是否通过结构校验（false = 走了降级） */
  validated: boolean;
  /** 是否走了降级路径 */
  degraded: boolean;
  /** 降级原因（中文，直接进异常清单）；未降级为 null */
  degrade_reason: string | null;
  /** 失败错误码；成功为 null */
  error_code: ModelErrorCode | null;
  /** 可审计调用元数据（不含凭据） */
  audit: ModelAuditMeta;
  /** 每次尝试的留痕 */
  attempts: ModelAttempt[];
}

/** 网关构造参数 */
export interface ModelGatewayOptions {
  /** 端点根地址，如 https://llm-gw.internal.example/v1 */
  baseUrl: string;
  /** 模型名 */
  model: string;
  /** 接口凭据；为空表示该端点不校验凭据 */
  apiKey?: string;
  /** 单次请求超时（毫秒），默认 60000 */
  timeoutMs?: number;
  /** 解析 / 结构校验失败后的重试次数（不含首次），默认 1 */
  maxParseRetries?: number;
  /** 5xx 退避重试次数（不含首次），默认 2 */
  maxServerRetries?: number;
  /** 退避基数（毫秒），默认 500 */
  retryBaseMs?: number;
  /** 可注入的 fetch 实现（测试替身只用在这一层） */
  fetchImpl?: ModelFetch;
  /** 可注入的等待实现（测试里不真睡） */
  sleep?: (ms: number) => Promise<void>;
  /** 可注入的时钟 */
  clock?: () => string;
  /** 可注入的请求序号来源 */
  nextRequestSeq?: () => number;
  /**
   * 模型调用审计写入器（可选）。
   *
   * 传了就落 `events/model-audit.jsonl`，不传就只把元数据放在返回值里 ——
   * 单测与「不落盘跑一次」的干跑场景因此不必准备数据根目录。
   */
  auditLogger?: ModelAuditLogger;
}

/** 从环境变量解析出的模型配置 */
export interface ResolvedModelConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs: number;
  /** 缺失的关键配置项（错误码 CONFIG_MISSING 的依据） */
  missing: string[];
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultFetch(url: string, init: ModelHttpRequestInit): Promise<ModelHttpResponse> {
  return globalThis.fetch(url, init as RequestInit) as unknown as Promise<ModelHttpResponse>;
}

/**
 * 从环境变量解析模型配置。
 *
 * 四个变量位全部在这里读，别处不再单独读环境变量 —— 配置面收在一处，
 * 界面「连接配置」页与 CLI doctor 都消费同一份解析结果。
 */
export function resolveModelConfig(
  env: Record<string, string | undefined> = process.env,
): ResolvedModelConfig {
  const baseUrl = (env[MODEL_ENV_KEYS.baseUrl] ?? '').trim();
  const apiKey = (env[MODEL_ENV_KEYS.apiKey] ?? '').trim();
  const model = (env[MODEL_ENV_KEYS.model] ?? '').trim();
  const rawTimeout = (env[MODEL_ENV_KEYS.timeoutMs] ?? '').trim();

  const missing: string[] = [];
  if (!baseUrl) missing.push(MODEL_ENV_KEYS.baseUrl);
  if (!model) missing.push(MODEL_ENV_KEYS.model);

  let timeoutMs = DEFAULT_MODEL_TIMEOUT_MS;
  if (rawTimeout) {
    const parsed = Number.parseInt(rawTimeout, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      timeoutMs = parsed;
    } else {
      missing.push(`${MODEL_ENV_KEYS.timeoutMs}（取值非法，按默认 ${DEFAULT_MODEL_TIMEOUT_MS}ms 兜底）`);
    }
  }

  return {
    baseUrl,
    apiKey: apiKey || undefined,
    model,
    timeoutMs,
    missing,
  };
}

/** 拼接 base URL 与 OpenAI-compatible 端点路径 */
export function joinModelUrl(baseUrl: string, path = '/chat/completions'): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${base}${suffix}`;
}

/** 只取主机名（不带端口以外的信息；解析失败时返回空串，不把整条地址落盘） */
export function endpointHostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
}

/** 凭据脱敏：把密钥从任意文本里抹掉 */
export function redactModelSecret(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.split(secret).join('***');
}

/** 证据句截断（与出站客户端同一口径） */
function truncateEvidence(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** 系统提示：讲清受控类别与纪律，不让它自由发挥 */
export function buildSystemPrompt(): string {
  const categories = FAILURE_CATEGORIES.map(
    (category) => `- ${category}：见受控类别说明`,
  ).join('\n');
  return [
    '你是医院检验科的失败归因助手。读一条仪器或通信失败的告警，判断最可能的失败类别。',
    '',
    '受控失败类别（**只能从中选一个**，不得自造词）：',
    categories,
    '',
    '要求：',
    '1. `evidence_span` 必须是告警原文里的一段，逐字摘录，不得改写、不得翻译；',
    '2. `confidence` 取 0 到 1 之间的小数，证据不足时给低分；',
    '3. `human_hint` 给检验科同事一句可执行的处理提示；',
    '4. 只描述设备与通信故障，不要输出任何诊断结论、治疗建议或患者身份信息；',
    '5. 证据不足时选 `unknown`，不要猜。',
  ].join('\n');
}

/** 用户消息内容：把输入材料按 JSON 交给模型 */
export function buildUserContent(input: AttributionInput): string {
  return JSON.stringify(
    {
      specimen_no: input.specimen_no,
      analyzer_model: input.analyzer_model,
      step_name: input.step_name,
      alarm_text: input.alarm_text,
      vendor_error_code: input.vendor_error_code,
      retries: input.retries,
      elapsed_ms: input.elapsed_ms,
      rule_hint: input.rule_hint,
    },
    null,
    2,
  );
}

/** 构造 OpenAI-compatible 请求体 */
export function buildChatRequestBody(model: string, system: string, user: string): unknown {
  return {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: ATTRIBUTION_SCHEMA_NAME,
        strict: true,
        schema: ATTRIBUTION_JSON_SCHEMA,
      },
    },
    temperature: 0,
    max_tokens: 300,
  };
}

/**
 * 从 OpenAI-compatible 响应信封里取出 content 文本。
 *
 * 服务端可能给字符串，也可能给 `[{type:'text',text:'…'}]` 的分段数组，
 * 两种都收；都取不到就是协议错。
 */
export function extractContentText(envelope: unknown): { ok: true; text: string } | { ok: false; reason: string } {
  if (typeof envelope !== 'object' || envelope === null) {
    return { ok: false, reason: '响应不是 JSON 对象' };
  }
  const choices = (envelope as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return { ok: false, reason: '响应缺 choices 数组' };
  }
  const first = choices[0] as { message?: { content?: unknown }; finish_reason?: unknown };
  const finishReason = first?.finish_reason;
  if (typeof finishReason === 'string' && finishReason === 'length') {
    return { ok: false, reason: '响应被截断（finish_reason=length）' };
  }
  const content = first?.message?.content;
  if (typeof content === 'string') {
    return { ok: true, text: content };
  }
  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
    if (text) return { ok: true, text };
  }
  return { ok: false, reason: '响应缺 message.content 文本' };
}

/**
 * 失败归因模型网关。
 *
 * 一次调用 = 一条失败标本 → 一个受控失败类别 + 证据句 + 置信度 + 处理提示。
 */
export class ModelGateway {
  readonly baseUrl: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly maxParseRetries: number;
  readonly maxServerRetries: number;
  readonly retryBaseMs: number;

  private readonly apiKey: string | undefined;
  private readonly fetchImpl: ModelFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly clock: () => string;
  private readonly nextRequestSeq: () => number;
  private readonly auditLogger: ModelAuditLogger | undefined;
  private seq = 0;

  constructor(options: ModelGatewayOptions) {
    this.baseUrl = options.baseUrl;
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
    this.maxParseRetries = Math.max(0, options.maxParseRetries ?? DEFAULT_MODEL_PARSE_RETRIES);
    this.maxServerRetries = Math.max(0, options.maxServerRetries ?? DEFAULT_MODEL_SERVER_RETRIES);
    this.retryBaseMs = Math.max(0, options.retryBaseMs ?? DEFAULT_MODEL_RETRY_BASE_MS);
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.nextRequestSeq = options.nextRequestSeq ?? (() => (this.seq += 1));
    this.auditLogger = options.auditLogger;
  }

  /** 从环境变量构造（凭据位见 `MODEL_ENV_KEYS`） */
  static fromEnv(
    env: Record<string, string | undefined> = process.env,
    overrides: Partial<ModelGatewayOptions> = {},
  ): ModelGateway {
    const resolved = resolveModelConfig(env);
    return new ModelGateway({
      baseUrl: resolved.baseUrl,
      model: resolved.model,
      apiKey: resolved.apiKey,
      timeoutMs: resolved.timeoutMs,
      ...overrides,
    });
  }

  /** 第 n 次失败后的退避时长（n 从 1 起）：base × 2^(n-1) */
  backoffFor(attempt: number): number {
    return this.retryBaseMs * 2 ** Math.max(0, attempt - 1);
  }

  /** 请求头：凭据只在头里出现一次，且不会进证据句与审计元数据 */
  buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json',
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return headers;
  }

  /**
   * 归因一次失败。
   *
   * 无论成功、降级、不可达，**永远返回一个结构完整的结果**：
   * 调用方不需要判空，也不会因为模型这一腿出问题而拿不到结论 ——
   * 拿不到就诚实地说「未归因」。
   */
  async attribute(input: AttributionInput): Promise<AttributionResult> {
    const requestSeq = this.nextRequestSeq();
    const startedAt = Date.now();
    const attempts: ModelAttempt[] = [];
    const system = buildSystemPrompt();
    const user = buildUserContent(input);
    const body = buildChatRequestBody(this.model, system, user);
    const serialized = JSON.stringify(body);

    const audit: ModelAuditMeta = {
      model: this.model,
      endpoint_host: endpointHostOf(this.baseUrl),
      request_seq: requestSeq,
      input_digest: digestOf(user),
      elapsed_ms: 0,
      http_status: null,
      parsed: false,
      attempts: 0,
      prompt_tokens: null,
      completion_tokens: null,
      total_tokens: null,
    };

    const finish = (
      attribution: Attribution,
      validated: boolean,
      degraded: boolean,
      degradeReason: string | null,
      errorCode: ModelErrorCode | null,
    ): AttributionResult => {
      audit.elapsed_ms = Date.now() - startedAt;
      audit.attempts = attempts.length;
      // 审计落盘：**每条路径都落**（成功、降级、不可达一视同仁）——
      // 「模型为什么没给出结论」本身就是最该被审计的那一类。
      this.writeAudit(audit, input, attribution, errorCode, degradeReason);
      return {
        attribution,
        validated,
        degraded,
        degrade_reason: degradeReason,
        error_code: errorCode,
        audit,
        attempts,
      };
    };

    // 前置闸门 1：端点或模型名没配 —— 不发请求，直接诚实降级
    if (!this.baseUrl || !this.model) {
      const errorCode = MODEL_ERROR_CODES.CONFIG_MISSING;
      attempts.push({
        attempt: 1,
        at: this.clock(),
        http_status: null,
        error_code: errorCode,
        evidence_span: `未配置 ${MODEL_ENV_KEYS.baseUrl} 或 ${MODEL_ENV_KEYS.model}`,
        elapsed_ms: 0,
        backoff_ms: 0,
      });
      return finish(
        unknownAttribution(input, DEGRADE_TEXT_CONFIG),
        false,
        true,
        DEGRADE_TEXT_CONFIG,
        errorCode,
      );
    }

    // 前置闸门 2：待归因材料里混进了患者标识 —— 拒发，不外传
    try {
      assertNoPatientIdentifiers(input as unknown as Record<string, unknown>);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const errorCode = MODEL_ERROR_CODES.PRIVACY_VIOLATION;
      attempts.push({
        attempt: 1,
        at: this.clock(),
        http_status: null,
        error_code: errorCode,
        evidence_span: truncateEvidence(message),
        elapsed_ms: 0,
        backoff_ms: 0,
      });
      return finish(
        unknownAttribution(input, DEGRADE_TEXT_PRIVACY),
        false,
        true,
        DEGRADE_TEXT_PRIVACY,
        errorCode,
      );
    }

    let parseRetriesUsed = 0;
    let serverRetriesUsed = 0;
    let attemptNo = 0;

    for (;;) {
      attemptNo += 1;
      const outcome = await this.callOnce(body, serialized);
      audit.http_status = outcome.httpStatus;

      if (!outcome.ok) {
        const meta = MODEL_ERROR_CODE_META[outcome.errorCode];
        const canRetry = meta.retryable && serverRetriesUsed < this.maxServerRetries;
        const backoffMs = canRetry ? this.backoffFor(attemptNo) : 0;
        attempts.push({
          attempt: attemptNo,
          at: this.clock(),
          http_status: outcome.httpStatus,
          error_code: outcome.errorCode,
          evidence_span: outcome.evidenceSpan,
          elapsed_ms: outcome.elapsedMs,
          backoff_ms: backoffMs,
        });
        if (canRetry) {
          serverRetriesUsed += 1;
          if (backoffMs > 0) await this.sleep(backoffMs);
          continue;
        }
        return finish(
          unknownAttribution(input, DEGRADE_TEXT_UNREACHABLE),
          false,
          true,
          DEGRADE_TEXT_UNREACHABLE,
          outcome.errorCode,
        );
      }

      // 2xx：解析信封 → 取 content → 过 Schema
      const envelope = tryParseJson(outcome.body);
      if (!envelope.ok) {
        const errorCode = MODEL_ERROR_CODES.RESPONSE_INVALID;
        const backoffMs = parseRetriesUsed < this.maxParseRetries ? this.backoffFor(attemptNo) : 0;
        attempts.push({
          attempt: attemptNo,
          at: this.clock(),
          http_status: outcome.httpStatus,
          error_code: errorCode,
          evidence_span: truncateEvidence(envelope.reason),
          elapsed_ms: outcome.elapsedMs,
          backoff_ms: backoffMs,
        });
        if (parseRetriesUsed < this.maxParseRetries) {
          parseRetriesUsed += 1;
          if (backoffMs > 0) await this.sleep(backoffMs);
          continue;
        }
        return finish(
          unknownAttribution(input, DEGRADE_TEXT_SCHEMA),
          false,
          true,
          DEGRADE_TEXT_SCHEMA,
          errorCode,
        );
      }

      // token 用量：信封拿到了就记（哪怕内容没通过结构校验）——
      // 花了 token 却没拿到可用结论，这本身就是周质控会上要问的那句话。
      // 服务端没报就保持 null，「没报」与「真的是 0」分得开。
      const usage = parseUsageTokens(envelope.value);
      audit.prompt_tokens = usage.prompt_tokens;
      audit.completion_tokens = usage.completion_tokens;
      audit.total_tokens = usage.total_tokens;

      const content = extractContentText(envelope.value);
      if (!content.ok) {
        const errorCode = MODEL_ERROR_CODES.RESPONSE_INVALID;
        const backoffMs = parseRetriesUsed < this.maxParseRetries ? this.backoffFor(attemptNo) : 0;
        attempts.push({
          attempt: attemptNo,
          at: this.clock(),
          http_status: outcome.httpStatus,
          error_code: errorCode,
          evidence_span: truncateEvidence(content.reason),
          elapsed_ms: outcome.elapsedMs,
          backoff_ms: backoffMs,
        });
        if (parseRetriesUsed < this.maxParseRetries) {
          parseRetriesUsed += 1;
          if (backoffMs > 0) await this.sleep(backoffMs);
          continue;
        }
        return finish(
          unknownAttribution(input, DEGRADE_TEXT_SCHEMA),
          false,
          true,
          DEGRADE_TEXT_SCHEMA,
          errorCode,
        );
      }

      const parsed = parseAttributionContent(content.text);
      if (!parsed.ok) {
        const errorCode =
          parsed.kind === 'not_json'
            ? MODEL_ERROR_CODES.RESPONSE_INVALID
            : MODEL_ERROR_CODES.SCHEMA_INVALID;
        const backoffMs = parseRetriesUsed < this.maxParseRetries ? this.backoffFor(attemptNo) : 0;
        attempts.push({
          attempt: attemptNo,
          at: this.clock(),
          http_status: outcome.httpStatus,
          error_code: errorCode,
          evidence_span: truncateEvidence(parsed.reason),
          elapsed_ms: outcome.elapsedMs,
          backoff_ms: backoffMs,
        });
        if (parseRetriesUsed < this.maxParseRetries) {
          parseRetriesUsed += 1;
          if (backoffMs > 0) await this.sleep(backoffMs);
          continue;
        }
        return finish(
          unknownAttribution(input, DEGRADE_TEXT_SCHEMA),
          false,
          true,
          DEGRADE_TEXT_SCHEMA,
          errorCode,
        );
      }

      attempts.push({
        attempt: attemptNo,
        at: this.clock(),
        http_status: outcome.httpStatus,
        error_code: null,
        evidence_span: null,
        elapsed_ms: outcome.elapsedMs,
        backoff_ms: 0,
      });
      audit.parsed = true;
      return finish(parsed.value, true, false, null, null);
    }
  }

  /**
   * 落一条模型调用审计。
   *
   * 三条纪律：
   *
   * 1. **不落凭据**：审计记录只写端点主机名；`api_key` 额外作为「已知密钥」
   *    交给写入器兜底抹除 —— 万一将来有人改了白名单，凭据也漏不出去。
   * 2. **不静默丢审计**：写审计失败（字段不齐 / 混进患者标识）**抛错**，
   *    一次归因写不出审计就不能当作「没发生过」——宁可让这次归因失败。
   * 3. **不推进业务状态**：审计记录里没有任何业务状态字段，
   *    它只是「模型这一腿发生过什么」的旁证。
   */
  private writeAudit(
    meta: ModelAuditMeta,
    input: AttributionInput,
    attribution: Attribution,
    errorCode: ModelErrorCode | null,
    degradeReason: string | null,
  ): void {
    if (!this.auditLogger) return;
    const record = buildAuditRecord({
      at: this.clock(),
      meta,
      specimen_no: input.specimen_no,
      run_id: input.run_id ?? '',
      failure_category: attribution.failure_category,
      error_code: errorCode,
      degrade_reason: degradeReason,
    });
    this.auditLogger.write(record, { secrets: this.apiKey ? [this.apiKey] : [] });
  }

  /** 单次 HTTP 调用：成功拿响应体，或给出错误分类 */
  private async callOnce(
    body: unknown,
    serialized: string,
  ): Promise<
    | { ok: true; httpStatus: number; body: string; elapsedMs: number }
    | {
        ok: false;
        httpStatus: number | null;
        errorCode: ModelErrorCode;
        evidenceSpan: string;
        elapsedMs: number;
      }
  > {
    const url = joinModelUrl(this.baseUrl);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    const startedAt = Date.now();
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: serialized,
        signal: controller.signal,
      });
      const rawBody = await response.text();
      const safeBody = redactModelSecret(rawBody, this.apiKey);
      const elapsedMs = Date.now() - startedAt;

      if (response.status >= 500) {
        return {
          ok: false,
          httpStatus: response.status,
          errorCode: MODEL_ERROR_CODES.SERVER_ERROR,
          evidenceSpan: truncateEvidence(`HTTP ${response.status} ${safeBody}`),
          elapsedMs,
        };
      }
      if (response.status >= 400) {
        return {
          ok: false,
          httpStatus: response.status,
          errorCode: MODEL_ERROR_CODES.CLIENT_ERROR,
          evidenceSpan: truncateEvidence(`HTTP ${response.status} ${safeBody}`),
          elapsedMs,
        };
      }
      if (response.status < 200 || response.status >= 300) {
        return {
          ok: false,
          httpStatus: response.status,
          errorCode: MODEL_ERROR_CODES.RESPONSE_INVALID,
          evidenceSpan: truncateEvidence(`HTTP ${response.status} 非 2xx 响应`),
          elapsedMs,
        };
      }
      return { ok: true, httpStatus: response.status, body: safeBody, elapsedMs };
    } catch (error) {
      const elapsedMs = Date.now() - startedAt;
      const message = error instanceof Error ? error.message : String(error);
      const safe = redactModelSecret(message, this.apiKey);
      if (timedOut) {
        return {
          ok: false,
          httpStatus: null,
          errorCode: MODEL_ERROR_CODES.TIMEOUT,
          evidenceSpan: truncateEvidence(`请求超时（${this.timeoutMs}ms）：${safe}`),
          elapsedMs,
        };
      }
      return {
        ok: false,
        httpStatus: null,
        errorCode: MODEL_ERROR_CODES.NETWORK_ERROR,
        evidenceSpan: truncateEvidence(`连接失败：${safe}`),
        elapsedMs,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 降级结论：诚实的「未归因」，而不是编一个类别 */
export function unknownAttribution(input: AttributionInput, reason: string): Attribution {
  return {
    failure_category: 'unknown',
    confidence: 0,
    evidence_span: truncateEvidence(input.alarm_text || '（无告警原文）'),
    human_hint: reason,
  };
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `响应不是 JSON：${message}` };
  }
}
