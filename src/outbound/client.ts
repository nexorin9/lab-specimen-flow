import {
  OUTBOUND_ERROR_CODES,
  OUTBOUND_ERROR_CODE_META,
  type OutboundErrorClass,
  type OutboundErrorCode,
} from '../core/codes.ts';

/**
 * 统一出站客户端。
 *
 * 写回 LIS 是本产品**唯一**改变真实业务状态的路径 —— 标本结果不进 LIS，
 * 临床就看不到。所以这个客户端的四条纪律都是硬要求：
 *
 * 1. **凭据从环境变量来**：base URL 与 API Key 由调用方注入（`LAB_LIS_BASE_URL` /
 *    `LAB_LIS_API_KEY`），不硬编码、不入库、不进日志、不进证据句；
 * 2. **错误分级**：4xx 是**配置错**（改配置才能好，重试无意义）、5xx 与网络错是
 *    **服务问题**（退避重试）、响应不是 JSON 是**协议错**（要人看）；
 * 3. **每次尝试都留痕**：轮次 / 状态码 / 错误码 / 耗时 / 退避时长，
 *    异常清单按错误码聚合时直接用得上；
 * 4. **失败不静默**：原始响应体脱敏后保留，供人贴给厂商工程师。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：源产品的写出只有「函数被调完」，
 * 不含回执、不含错误分级，**没有直接溯源** —— 本模块为必须新建能力。
 */

/** 出站请求方法 */
export type OutboundMethod = 'GET' | 'POST';

/** 最小 HTTP 响应结构（不绑 DOM 类型，便于测试替身） */
export interface HttpResponseLike {
  status: number;
  text(): Promise<string>;
}

/** 最小 HTTP 请求结构 */
export interface HttpRequestInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** 可注入的 fetch 实现 */
export type FetchLike = (url: string, init: HttpRequestInit) => Promise<HttpResponseLike>;

/** 一次出站尝试的留痕 */
export interface OutboundAttempt {
  /** 第几次尝试（1 基） */
  attempt: number;
  /** 这次尝试的时刻（ISO 8601） */
  at: string;
  /** HTTP 状态码；连接就失败为 null */
  status: number | null;
  /** 错误码；成功为 null */
  error_code: OutboundErrorCode | null;
  /** 失败归类；成功为 null */
  error_class: OutboundErrorClass | null;
  /** 失败证据句：响应体摘要（已脱敏），可直接贴给厂商工程师 */
  evidence_span: string | null;
  /** 本次尝试耗时（毫秒） */
  waited_ms: number;
  /** 这次失败后到下一次尝试的退避时长（毫秒）；末次或未退避为 0 */
  backoff_ms: number;
}

/** 一次出站调用的结果 */
export interface OutboundResult {
  /** 是否拿到可用的成功响应 */
  ok: boolean;
  /** HTTP 状态码；连接就失败为 null */
  status: number | null;
  /** 解析后的 JSON 响应体；非 JSON 为 null */
  json: unknown | null;
  /** 原始响应体（已脱敏）；未拿到响应为 null */
  raw_body: string | null;
  /** 每次尝试的留痕 */
  attempts: OutboundAttempt[];
  /** 最终错误码；成功为 null */
  error_code: OutboundErrorCode | null;
  /** 最终失败归类；成功为 null */
  error_class: OutboundErrorClass | null;
  /** 最终失败证据句；成功为 null */
  evidence_span: string | null;
  /** 这个错误值不值得重试 */
  retryable: boolean;
}

/** 出站请求参数 */
export interface OutboundRequest {
  /** 端点路径，如 /api/v1/lab/results */
  path: string;
  method?: OutboundMethod;
  /** JSON 请求体 */
  body?: unknown;
  /** 幂等键；给定时作为 `Idempotency-Key` 头发出 */
  idempotencyKey?: string;
  /** 附加请求头 */
  headers?: Record<string, string>;
}

/** 客户端构造参数 */
export interface OutboundClientOptions {
  /** 端点根地址，如 https://lis.example-hospital.cn（不含尾斜杠亦可） */
  baseUrl: string;
  /** 接口凭据；为空表示该端点不校验凭据 */
  apiKey?: string;
  /** 单次请求超时（毫秒），默认 60000 */
  timeoutMs?: number;
  /** 最多尝试次数（含首次），默认 3 */
  maxAttempts?: number;
  /** 退避基数（毫秒），第 n 次退避 = base × 2^(n-1)，默认 500 */
  retryBaseMs?: number;
  /** 可注入的 fetch 实现（测试替身只用在这一层） */
  fetchImpl?: FetchLike;
  /** 可注入的等待实现（测试里不真睡） */
  sleep?: (ms: number) => Promise<void>;
  /** 可注入的时钟 */
  clock?: () => string;
}

/** 默认超时（毫秒） */
export const DEFAULT_OUTBOUND_TIMEOUT_MS = 60_000;
/** 默认最多尝试次数（含首次） */
export const DEFAULT_OUTBOUND_MAX_ATTEMPTS = 3;
/** 默认退避基数（毫秒） */
export const DEFAULT_OUTBOUND_RETRY_BASE_MS = 500;
/** 证据句最大长度（与 EvidenceSpan.segment 的截断口径一致） */
export const EVIDENCE_MAX_LEN = 200;

/** 拼接 base URL 与端点路径（避免出现双斜杠或丢路径） */
export function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${base}${suffix}`;
}

/** 证据句截断 */
export function truncateEvidence(text: string, max = EVIDENCE_MAX_LEN): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * 凭据脱敏：把密钥从任意文本里抹掉。
 *
 * 响应体可能回显请求头（有的网关会把 `Authorization` 原样写进错误页），
 * 所以**任何**要落盘的文本都要先过这一道。
 */
export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.split(secret).join('***');
}

/** 凭据展示用掩码：只给末 4 位，不给明文 */
export function maskSecret(secret: string | undefined): string {
  if (!secret) return '未配置';
  if (secret.length <= 4) return '已配置（末 4 位：****）';
  return `已配置（末 4 位：${secret.slice(-4)}）`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultFetch(url: string, init: HttpRequestInit): Promise<HttpResponseLike> {
  return globalThis.fetch(url, init as RequestInit) as unknown as Promise<HttpResponseLike>;
}

/**
 * 出站客户端。
 *
 * 一次调用 = 一个端点 + 一次业务动作（如「写回一条结果」）。
 * 重试、退避、错误分级都在这里收口，业务层只拿 `OutboundResult`。
 */
export class OutboundClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly retryBaseMs: number;

  private readonly apiKey: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly clock: () => string;

  constructor(options: OutboundClientOptions) {
    this.baseUrl = options.baseUrl;
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_OUTBOUND_MAX_ATTEMPTS);
    this.retryBaseMs = Math.max(0, options.retryBaseMs ?? DEFAULT_OUTBOUND_RETRY_BASE_MS);
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.clock = options.clock ?? (() => new Date().toISOString());
  }

  /** 幂等键头名 */
  static readonly IDEMPOTENCY_HEADER = 'Idempotency-Key';

  /** 请求头（凭据只在头里出现一次，且不会进证据句） */
  buildHeaders(request: OutboundRequest): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json',
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (request.idempotencyKey) headers[OutboundClient.IDEMPOTENCY_HEADER] = request.idempotencyKey;
    for (const [key, value] of Object.entries(request.headers ?? {})) {
      headers[key] = value;
    }
    return headers;
  }

  /** 第 n 次失败后的退避时长（n 从 1 起）：base × 2^(n-1) */
  backoffFor(attempt: number): number {
    return this.retryBaseMs * 2 ** Math.max(0, attempt - 1);
  }

  /**
   * 发一次出站调用（含退避重试）。
   *
   * 退避序列由 `sleep` 承担；测试注入空实现即可断言退避时长而不真等。
   */
  async send(request: OutboundRequest): Promise<OutboundResult> {
    const url = joinUrl(this.baseUrl, request.path);
    const attempts: OutboundAttempt[] = [];

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const startedAt = Date.now();
      const outcome = await this.attemptOnce(url, request);
      const waitedMs = Date.now() - startedAt;
      const at = this.clock();

      if (outcome.ok) {
        attempts.push({
          attempt,
          at,
          status: outcome.status,
          error_code: null,
          error_class: null,
          evidence_span: null,
          waited_ms: waitedMs,
          backoff_ms: 0,
        });
        return {
          ok: true,
          status: outcome.status,
          json: outcome.json,
          raw_body: outcome.rawBody,
          attempts,
          error_code: null,
          error_class: null,
          evidence_span: null,
          retryable: false,
        };
      }

      const meta = OUTBOUND_ERROR_CODE_META[outcome.errorCode];
      const canRetry = meta.retryable && attempt < this.maxAttempts;
      const backoffMs = canRetry ? this.backoffFor(attempt) : 0;

      attempts.push({
        attempt,
        at,
        status: outcome.status,
        error_code: outcome.errorCode,
        error_class: meta.error_class,
        evidence_span: outcome.evidenceSpan,
        waited_ms: waitedMs,
        backoff_ms: backoffMs,
      });

      if (!canRetry) {
        return {
          ok: false,
          status: outcome.status,
          json: null,
          raw_body: outcome.rawBody,
          attempts,
          error_code: outcome.errorCode,
          error_class: meta.error_class,
          evidence_span: outcome.evidenceSpan,
          retryable: meta.retryable,
        };
      }

      if (backoffMs > 0) await this.sleep(backoffMs);
    }

    // 理论上不可达：循环要么成功返回、要么在最后一次尝试时返回失败。
    const last = attempts[attempts.length - 1];
    return {
      ok: false,
      status: last?.status ?? null,
      json: null,
      raw_body: null,
      attempts,
      error_code: OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED,
      error_class: 'server',
      evidence_span: last?.evidence_span ?? null,
      retryable: false,
    };
  }

  /** 便捷方法：POST JSON */
  async postJson(path: string, body: unknown, idempotencyKey?: string): Promise<OutboundResult> {
    return this.send({ path, method: 'POST', body, idempotencyKey });
  }

  /** 单次尝试：返回成功结果或失败分类 */
  private async attemptOnce(
    url: string,
    request: OutboundRequest,
  ): Promise<
    | { ok: true; status: number; json: unknown; rawBody: string }
    | {
        ok: false;
        status: number | null;
        errorCode: OutboundErrorCode;
        evidenceSpan: string;
        rawBody: string | null;
      }
  > {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const init: HttpRequestInit = {
        method: request.method ?? 'POST',
        headers: this.buildHeaders(request),
        signal: controller.signal,
      };
      if (request.body !== undefined) init.body = JSON.stringify(request.body);

      const response = await this.fetchImpl(url, init);
      const rawBody = await response.text();
      const safeBody = redactSecret(rawBody, this.apiKey);

      if (response.status >= 500) {
        return {
          ok: false,
          status: response.status,
          errorCode: OUTBOUND_ERROR_CODES.SERVER_ERROR,
          evidenceSpan: truncateEvidence(`HTTP ${response.status} ${safeBody}`),
          rawBody: safeBody,
        };
      }
      if (response.status >= 400) {
        return {
          ok: false,
          status: response.status,
          errorCode: OUTBOUND_ERROR_CODES.CLIENT_ERROR,
          evidenceSpan: truncateEvidence(`HTTP ${response.status} ${safeBody}`),
          rawBody: safeBody,
        };
      }
      if (response.status < 200 || response.status >= 300) {
        return {
          ok: false,
          status: response.status,
          errorCode: OUTBOUND_ERROR_CODES.RESPONSE_INVALID,
          evidenceSpan: truncateEvidence(`HTTP ${response.status} 非 2xx 响应`),
          rawBody: safeBody,
        };
      }

      try {
        const json = JSON.parse(safeBody) as unknown;
        return { ok: true, status: response.status, json, rawBody: safeBody };
      } catch {
        return {
          ok: false,
          status: response.status,
          errorCode: OUTBOUND_ERROR_CODES.RESPONSE_INVALID,
          evidenceSpan: truncateEvidence(`响应不是 JSON：${safeBody}`),
          rawBody: safeBody,
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const safe = redactSecret(message, this.apiKey);
      if (timedOut) {
        return {
          ok: false,
          status: null,
          errorCode: OUTBOUND_ERROR_CODES.TIMEOUT,
          evidenceSpan: truncateEvidence(`请求超时（${this.timeoutMs}ms）：${safe}`),
          rawBody: null,
        };
      }
      return {
        ok: false,
        status: null,
        errorCode: OUTBOUND_ERROR_CODES.NETWORK_ERROR,
        evidenceSpan: truncateEvidence(`连接失败：${safe}`),
        rawBody: null,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
