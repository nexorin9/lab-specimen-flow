import {
  HIS_HTTP_ERROR_CODES,
  HIS_HTTP_ERROR_CODE_META,
  type HisHttpErrorClass,
  type HisHttpErrorCode,
} from '../../core/codes.ts';
import {
  matchHisOrderRows,
  ROW_FIELD_ALIASES,
  type HisMismatchedRow,
  type HisOrderRow,
  type HisSkippedRow,
} from './orders-rows.ts';

/**
 * 行归一化（标本号 / 申请单号 / 患者标识 / 项目代码）与形态 C2（只读视图）**共用一份实现**，
 * 见 `orders-rows.ts`。此处转出，调用方不必改 import 路径。
 */
export { ROW_FIELD_ALIASES };
export type { HisMismatchedRow, HisOrderRow, HisSkippedRow };

/**
 * HIS 只读 HTTP 查询（取数适配层 · 形态 C）。
 *
 * 这条路查的是**三元绑定的另一半**：报告侧带来标本号，HIS 侧回申请单号与患者标识，
 * 两边对上了这条结果才能进回传队列。院内有 HTTP 接口时优先走它
 * （比数据库视图好接：不用申请只读账号、不用改视图）。
 *
 * 四条纪律（每一条都对应现场踩过的坑）：
 *
 * 1. **字符串域比对，绝不按数值比较** —— 标本号带前导零（`SP-0012`）被 HIS
 *    转成数字（`SP-12` / `12`）是最常见的坑。数值相等但字符串不同 ⇒ **不匹配**。
 *    匹配不上的行**不丢弃**，逐条记进 `mismatched_rows`，让人看见「HIS 把前导零吃了」。
 * 2. **失败可观测，不静默变成「绑定不上」** —— HIS 超时、5xx、协议错，
 *    都要落**自己的错误码 + 响应体摘要**，和「标本与申请单对不上」分得开。
 *    否则组长会去核标本，而真正的原因是取数路没走通。
 * 3. **歧义即拒判，绝不自动取第一条** —— 同一标本号命中多条申请单，
 *    候选数如实带出，交给人处理。
 * 4. **不清空已有数据** —— 一次查询失败只返回这一次的结果，
 *    不动调用方手上已有的候选行；失败也不抛异常打断批次。
 *
 * 凭据只从环境变量来（`LAB_HIS_BASE_URL` / `LAB_HIS_API_KEY`），
 * 不硬编码、不入库、不进日志（凭据明文在拼证据句前先抹掉）。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：源产品的取数只有自家事件载荷，
 * 没有「对外系统做只读查询 + 失败分类」这一层 —— **必须新建**。
 * 可借用的只是源侧「配置归一到运行期参数、URL 在一处派生」的纪律
 * （`pkg/conformance/runtime.go` → `RuntimeConfig`），本模块据此只从
 * `RuntimeHisHttp` 取地址与超时，不自己读环境变量。
 */

/** HIS 申请单查询端点路径（换协议时只改这一处，与配置层保持同一口径） */
export const HIS_ORDERS_PATH = '/api/v1/lab/orders';

/** 默认查询超时（毫秒） */
export const DEFAULT_HIS_TIMEOUT_MS = 60_000;
/** 默认最多尝试次数（含首次） */
export const DEFAULT_HIS_MAX_ATTEMPTS = 3;
/** 默认退避基数（毫秒），第 n 次退避 = base × 2^(n-1) */
export const DEFAULT_HIS_RETRY_BASE_MS = 500;
/** 证据句最大长度（与运行日志口径一致） */
export const EVIDENCE_MAX_LEN = 200;

/** 最小 HTTP 响应结构（不绑 DOM 类型，便于测试替身） */
export interface HisHttpResponse {
  status: number;
  text(): Promise<string>;
}

/** 最小 HTTP 请求结构 */
export interface HisHttpRequestInit {
  method: string;
  headers: Record<string, string>;
  signal?: AbortSignal;
}

/** 可注入的 fetch 实现 */
export type HisFetch = (url: string, init: HisHttpRequestInit) => Promise<HisHttpResponse>;

/** HIS 侧查回的一条申请单行（定义在 `orders-rows.ts`，与形态 C2 共用） */

/** 一次查询尝试的留痕 */
export interface HisHttpAttempt {
  /** 第几次尝试（1 基） */
  attempt: number;
  /** 这次尝试的时刻（ISO 8601） */
  at: string;
  /** HTTP 状态码；连接就失败为 null */
  status: number | null;
  /** 错误码；成功为 null */
  error_code: HisHttpErrorCode | null;
  /** 失败归类；成功为 null */
  error_class: HisHttpErrorClass | null;
  /** 失败证据句：响应体摘要（已脱敏），可直接贴给信息科 */
  evidence_span: string | null;
  /** 本次尝试耗时（毫秒） */
  waited_ms: number;
  /** 这次失败后到下一次尝试的退避时长（毫秒）；末次或未退避为 0 */
  backoff_ms: number;
}

/** 一次 HIS 查询的结果 */
export interface HisOrdersResult {
  /** 是否拿到可用响应（200 且结构认得） */
  ok: boolean;
  /** 本次查询用的标本号（字符串域原样） */
  queried_specimen_no: string;
  /** 实际请求地址（不含凭据） */
  url: string;
  /** HTTP 状态码；连接就失败为 null */
  status: number | null;
  /** 字符串域匹配上的行（已去重） */
  rows: HisOrderRow[];
  /** 候选行数 */
  candidate_count: number;
  /** 是否歧义（命中多条不同申请单） */
  ambiguous: boolean;
  /** 字符串域不匹配的行 */
  mismatched_rows: HisMismatchedRow[];
  /** 跳过的行 */
  skipped_rows: HisSkippedRow[];
  /** 按幂等键合并掉的完全重复行数 */
  merged_duplicates: number;
  /** 最终错误码；成功为 null */
  error_code: HisHttpErrorCode | null;
  /** 最终失败归类；成功为 null */
  error_class: HisHttpErrorClass | null;
  /** 中文理由，直接进《标本流转异常清单》 */
  reason: string;
  /** 失败证据句（响应体摘要，已脱敏）；成功为 null */
  evidence_span: string | null;
  /** 每次尝试的留痕 */
  attempts: HisHttpAttempt[];
  /** 告警（不构成失败，例如近匹配行、缺患者标识） */
  warnings: string[];
}

/** 失败留痕条目（结构与运行日志字段对齐，可直接喂给 `RunLogger.error`） */
export interface HisFailureLogEntry {
  level: 'warn' | 'error';
  event: string;
  at: string;
  specimen_no: string;
  error_code: string;
  error_class: string;
  evidence_span: string;
  message: string;
}

/** 客户端构造参数 */
export interface HisOrdersClientOptions {
  /** HIS 端点根地址（缺配置时该能力不可用） */
  baseUrl: string;
  /** 接口凭据；为空表示该端点不校验凭据 */
  apiKey?: string;
  /** 端点路径；缺省 `/api/v1/lab/orders` */
  ordersPath?: string;
  /** 单次查询超时（毫秒），连接与读各算各的 */
  timeoutMs?: number;
  /** 最多尝试次数（含首次） */
  maxAttempts?: number;
  /** 退避基数（毫秒） */
  retryBaseMs?: number;
  /** 可注入的 fetch 实现（测试替身只用在这一层） */
  fetchImpl?: HisFetch;
  /** 可注入的等待实现（测试里不真睡） */
  sleep?: (ms: number) => Promise<void>;
  /** 可注入时钟 */
  clock?: () => string;
  /** 失败留痕回调（接到运行日志上；每次失败都调一次） */
  onFailure?: (entry: HisFailureLogEntry) => void;
}

/** 响应体里数组可能挂在哪个键下（院内接口返回结构各不相同） */
export const ROW_CONTAINER_KEYS = ['data', 'rows', 'items', 'orders', 'list', 'result'] as const;

/** 可能带患者标识的键（做证据句时一律丢掉） */
const PATIENT_KEY_PATTERN = /patient|name|姓名|住院号|身份证|id_?card|mobile|phone|电话/i;

/** 长数字串（疑似住院号 / 证件号 / 手机号）在非 JSON 文本里一并抹掉 */
const LONG_DIGIT_PATTERN = /\d{6,}/g;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultFetch(url: string, init: HisHttpRequestInit): Promise<HisHttpResponse> {
  return globalThis.fetch(url, init as RequestInit) as unknown as Promise<HisHttpResponse>;
}

/** 拼接 base URL 与端点路径（避免双斜杠或丢路径） */
export function joinHisUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${base}${suffix}`;
}

/** 证据句截断 */
export function truncateHisEvidence(text: string, max = EVIDENCE_MAX_LEN): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** 凭据脱敏：把密钥从任意文本里抹掉 */
export function redactHisSecret(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.split(secret).join('***');
}

/**
 * 响应体摘要：**先脱敏再截断**。
 *
 * 顺序不能反 —— 先截断再脱敏，会把密钥切成两半留在摘要里。
 * 两条脱敏：
 * 1. 凭据明文（API Key 可能被网关回显在错误页里）；
 * 2. 患者标识 —— 响应体里就有 `patient_ref`，摘要是要进异常清单落盘的，
 *    落盘的证据句里不能有患者明细。
 */
export function summarizeHisBody(raw: string, secret: string | undefined): string {
  const redacted = redactHisSecret(raw, secret);
  let safe: string;
  try {
    const parsed = JSON.parse(redacted) as unknown;
    safe = JSON.stringify(stripPatientFields(parsed));
  } catch {
    safe = redacted.replace(LONG_DIGIT_PATTERN, '******');
  }
  return truncateHisEvidence(safe);
}

/** 递归丢掉可能带患者标识的键（证据句专用） */
function stripPatientFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripPatientFields);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (PATIENT_KEY_PATTERN.test(key)) continue;
      out[key] = stripPatientFields(item);
    }
    return out;
  }
  return value;
}

/** 从响应 JSON 里找出行数组（认不出来就报协议错，不瞎猜） */
function extractRows(json: unknown): { rows: unknown[] } | { error: string } {
  if (Array.isArray(json)) return { rows: json };
  if (json && typeof json === 'object') {
    const record = json as Record<string, unknown>;
    for (const key of ROW_CONTAINER_KEYS) {
      const value = record[key];
      if (Array.isArray(value)) return { rows: value };
      if (value && typeof value === 'object') {
        const nested = extractRows(value);
        if ('rows' in nested) return nested;
      }
    }
    const keys = Object.keys(record).slice(0, 8).join('、');
    return { error: `响应结构不认识（顶层键：${keys || '无'}）` };
  }
  return { error: `响应不是对象也不是数组（类型：${typeof json}）` };
}

/** 一次尝试的内部结果 */
type AttemptOutcome =
  | { ok: true; status: number; rows: unknown[] }
  | {
      ok: false;
      status: number | null;
      errorCode: HisHttpErrorCode;
      evidenceSpan: string;
      /** 响应体原文（已脱敏）；未拿到响应为 null */
      rawBody: string | null;
    };

/**
 * HIS 只读查询客户端。
 *
 * 一次调用 = 查一张标本的申请单。退避、错误分级、脱敏都在这里收口，
 * 业务层只拿 `HisOrdersResult`。
 */
export class HisOrdersClient {
  readonly baseUrl: string;
  readonly ordersPath: string;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly retryBaseMs: number;

  private readonly apiKey: string | undefined;
  private readonly fetchImpl: HisFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly clock: () => string;
  private readonly onFailure: ((entry: HisFailureLogEntry) => void) | undefined;

  constructor(options: HisOrdersClientOptions) {
    this.baseUrl = options.baseUrl;
    this.apiKey = options.apiKey;
    this.ordersPath = options.ordersPath ?? HIS_ORDERS_PATH;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HIS_TIMEOUT_MS;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_HIS_MAX_ATTEMPTS);
    this.retryBaseMs = Math.max(0, options.retryBaseMs ?? DEFAULT_HIS_RETRY_BASE_MS);
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.onFailure = options.onFailure;
  }

  /** 请求头（凭据只在头里出现一次，且不会进证据句） */
  buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return headers;
  }

  /** 查询地址：标本号走 `encodeURIComponent`（号里有 `&` / 空格也不能把查询串拆坏） */
  urlFor(specimenNo: string): string {
    const base = joinHisUrl(this.baseUrl, this.ordersPath);
    return `${base}?specimen_no=${encodeURIComponent(specimenNo)}`;
  }

  /** 第 n 次失败后的退避时长（n 从 1 起）：base × 2^(n-1) */
  backoffFor(attempt: number): number {
    return this.retryBaseMs * 2 ** Math.max(0, attempt - 1);
  }

  /**
   * 查一张标本的申请单。
   *
   * **不抛异常**：取数失败也是一条要人看的结果，抛出去会把整批标本打断。
   */
  async fetchOrders(specimenNo: string): Promise<HisOrdersResult> {
    const queried = (specimenNo ?? '').trim();
    const url = this.urlFor(queried);
    const attempts: HisHttpAttempt[] = [];

    const base = {
      queried_specimen_no: queried,
      url,
      rows: [] as HisOrderRow[],
      candidate_count: 0,
      ambiguous: false,
      mismatched_rows: [] as HisMismatchedRow[],
      skipped_rows: [] as HisSkippedRow[],
      merged_duplicates: 0,
      attempts,
      warnings: [] as string[],
    };

    if (queried === '') {
      return this.failure(base, {
        status: null,
        errorCode: HIS_HTTP_ERROR_CODES.CLIENT_ERROR,
        evidenceSpan: '标本号为空，无法查询 HIS 申请单',
        rawBody: null,
        reason: '标本号为空，无法查询 HIS 申请单（查询条件不合法）',
      });
    }

    if (!this.baseUrl || this.baseUrl.trim() === '') {
      return this.failure(base, {
        status: null,
        errorCode: HIS_HTTP_ERROR_CODES.CONFIG_MISSING,
        evidenceSpan: '未配置 LAB_HIS_BASE_URL，HIS 查询能力不可用',
        rawBody: null,
        reason: '未配置 HIS 端点地址（LAB_HIS_BASE_URL），查询能力不可用；这条标本的绑定未走通 HIS 侧核对',
      });
    }

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const startedAt = Date.now();
      const outcome = await this.attemptOnce(url);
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
        return this.success(base, outcome.status, outcome.rows);
      }

      const meta = HIS_HTTP_ERROR_CODE_META[outcome.errorCode];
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

      // 每次失败都留痕（不是只在最终失败时留一次）：退避过程本身要能被复盘
      this.reportFailure({
        level: 'error',
        event: 'his.orders.failed',
        at,
        specimen_no: queried,
        error_code: outcome.errorCode,
        error_class: meta.error_class,
        evidence_span: outcome.evidenceSpan,
        message: `HIS 申请单查询第 ${attempt} 次尝试失败：${outcome.evidenceSpan}`,
      });

      if (!canRetry) {
        return this.failure(base, {
          status: outcome.status,
          errorCode: outcome.errorCode,
          evidenceSpan: outcome.evidenceSpan,
          rawBody: outcome.rawBody,
          reason: this.reasonFor(outcome.errorCode, outcome.status, outcome.evidenceSpan),
        });
      }

      if (backoffMs > 0) await this.sleep(backoffMs);
    }

    const last = attempts[attempts.length - 1];
    return this.failure(base, {
      status: last?.status ?? null,
      errorCode: HIS_HTTP_ERROR_CODES.SERVER_ERROR,
      evidenceSpan: last?.evidence_span ?? 'HIS 查询重试超次',
      rawBody: null,
      reason: `HIS 申请单查询重试超次（共 ${attempts.length} 次尝试）`,
    });
  }

  /** 单次尝试：返回成功结果或失败分类 */
  private async attemptOnce(url: string): Promise<AttemptOutcome> {
    const controller = new AbortController();
    let phase: 'connect' | 'read' = 'connect';
    let timedOut = false;

    const arm = (): ReturnType<typeof setTimeout> =>
      setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);

    let timer = arm();

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: this.buildHeaders(),
        signal: controller.signal,
      });

      // 进入读阶段：**重新计时**，连接超时与读超时各算各的
      clearTimeout(timer);
      phase = 'read';
      timer = arm();

      const raw = await response.text();
      const safeBody = redactHisSecret(raw, this.apiKey);

      if (response.status === 404) {
        return {
          ok: false,
          status: response.status,
          errorCode: HIS_HTTP_ERROR_CODES.NOT_FOUND,
          evidenceSpan: truncateHisEvidence(`HTTP 404 HIS 明确回「没有这张标本 / 申请单」：${summarizeHisBody(raw, this.apiKey)}`),
          rawBody: safeBody,
        };
      }
      if (response.status >= 500) {
        return {
          ok: false,
          status: response.status,
          errorCode: HIS_HTTP_ERROR_CODES.SERVER_ERROR,
          evidenceSpan: truncateHisEvidence(`HTTP ${response.status} HIS 服务异常：${summarizeHisBody(raw, this.apiKey)}`),
          rawBody: safeBody,
        };
      }
      if (response.status >= 400) {
        return {
          ok: false,
          status: response.status,
          errorCode: HIS_HTTP_ERROR_CODES.CLIENT_ERROR,
          evidenceSpan: truncateHisEvidence(`HTTP ${response.status} HIS 拒绝了这次查询：${summarizeHisBody(raw, this.apiKey)}`),
          rawBody: safeBody,
        };
      }
      if (response.status < 200 || response.status >= 300) {
        return {
          ok: false,
          status: response.status,
          errorCode: HIS_HTTP_ERROR_CODES.RESPONSE_INVALID,
          evidenceSpan: truncateHisEvidence(`HTTP ${response.status} 非 2xx 响应：${summarizeHisBody(raw, this.apiKey)}`),
          rawBody: safeBody,
        };
      }

      let json: unknown;
      try {
        json = JSON.parse(safeBody) as unknown;
      } catch {
        return {
          ok: false,
          status: response.status,
          errorCode: HIS_HTTP_ERROR_CODES.RESPONSE_INVALID,
          evidenceSpan: truncateHisEvidence(`响应不是 JSON：${summarizeHisBody(raw, this.apiKey)}`),
          rawBody: safeBody,
        };
      }

      const extracted = extractRows(json);
      if ('error' in extracted) {
        return {
          ok: false,
          status: response.status,
          errorCode: HIS_HTTP_ERROR_CODES.RESPONSE_INVALID,
          evidenceSpan: truncateHisEvidence(`${extracted.error}：${summarizeHisBody(raw, this.apiKey)}`),
          rawBody: safeBody,
        };
      }

      return { ok: true, status: response.status, rows: extracted.rows };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const safe = redactHisSecret(message, this.apiKey);
      const aborted = timedOut || isAbortError(error);
      if (aborted) {
        const kind = phase === 'connect' ? '连接超时' : '读超时';
        return {
          ok: false,
          status: null,
          errorCode: HIS_HTTP_ERROR_CODES.TIMEOUT,
          evidenceSpan: truncateHisEvidence(`${kind}（${this.timeoutMs}ms）：${safe}`),
          rawBody: null,
        };
      }
      return {
        ok: false,
        status: null,
        errorCode: HIS_HTTP_ERROR_CODES.NETWORK_ERROR,
        evidenceSpan: truncateHisEvidence(`连接失败：${safe}`),
        rawBody: null,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 成功结果：按字符串域匹配行、去重、标歧义 */
  private success(
    base: Omit<HisOrdersResult, 'ok' | 'status' | 'error_code' | 'error_class' | 'reason' | 'evidence_span'>,
    status: number,
    rawRows: unknown[],
  ): HisOrdersResult {
    // 行归一化与形态 C2（只读视图）共用一份实现，避免两条协议各写各的
    const match = matchHisOrderRows(base.queried_specimen_no, rawRows);

    base.mismatched_rows.push(...match.mismatched_rows);
    base.skipped_rows.push(...match.skipped_rows);
    base.warnings.push(...match.warnings);

    return {
      ...base,
      ok: true,
      status,
      rows: match.rows,
      candidate_count: match.rows.length,
      ambiguous: match.ambiguous,
      merged_duplicates: match.merged_duplicates,
      error_code: null,
      error_class: null,
      reason:
        match.rows.length === 0
          ? `HIS 按标本号 ${base.queried_specimen_no} 查无申请单`
          : `HIS 按标本号 ${base.queried_specimen_no} 查回 ${match.rows.length} 行申请单${
              match.ambiguous ? '（命中多条不同申请单，判歧义）' : ''
            }`,
      evidence_span: null,
    };
  }

  /** 失败结果：带错误码、归类、证据句与中文理由 */
  private failure(
    base: Omit<HisOrdersResult, 'ok' | 'status' | 'error_code' | 'error_class' | 'reason' | 'evidence_span'>,
    detail: {
      status: number | null;
      errorCode: HisHttpErrorCode;
      evidenceSpan: string;
      rawBody: string | null;
      reason: string;
    },
  ): HisOrdersResult {
    const meta = HIS_HTTP_ERROR_CODE_META[detail.errorCode];
    return {
      ...base,
      ok: false,
      status: detail.status,
      error_code: detail.errorCode,
      error_class: meta.error_class,
      reason: detail.reason,
      evidence_span: detail.evidenceSpan,
    };
  }

  /** 失败原因的中文说法（按码归类，各码处置口径不同） */
  private reasonFor(code: HisHttpErrorCode, status: number | null, evidence: string): string {
    switch (code) {
      case HIS_HTTP_ERROR_CODES.TIMEOUT:
        return `HIS 申请单查询超时（${this.timeoutMs}ms），这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单`;
      case HIS_HTTP_ERROR_CODES.NETWORK_ERROR:
        return '连不上 HIS，申请单没查成，这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单';
      case HIS_HTTP_ERROR_CODES.SERVER_ERROR:
        return `HIS 侧服务异常（${status ?? '无状态码'}），申请单没查成，这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单`;
      case HIS_HTTP_ERROR_CODES.NOT_FOUND:
        return 'HIS 明确回「没有这张标本 / 申请单」，须人工核对是撤单还是标本号错';
      default:
        return `HIS 申请单查询失败（${code}${status ? ` / HTTP ${status}` : ''}）：${evidence}`;
    }
  }

  /** 失败留痕回调 */
  private reportFailure(entry: HisFailureLogEntry): void {
    this.onFailure?.(entry);
  }
}

/** 判定是否为中止错误（真实 fetch 在 signal.abort() 时抛的就是这个） */
export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}
