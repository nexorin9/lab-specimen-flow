/**
 * 配置层（其二）：解析结果 → 运行期实际参数。
 *
 * `env.ts` 回答「填没填、填得对不对」，这一层回答「跑起来到底用什么」：
 * 连接地址、字段规范、超时、路径、并发与重试参数，**一次性派生好**，
 * 让引擎、适配层、出站客户端、模型网关与界面消费同一份，不再各自读环境变量。
 *
 * 派生规则里有两条是硬的：
 *
 * 1. **端点路径写死在这里**：LIS 的 `/api/v1/lab/results` 与
 *    `/api/v1/lab/critical-values`、HIS 的 `/api/v1/lab/orders` 集中一处，
 *    换协议时只改这一处；
 * 2. **能力不可用时地址留空**：不留「半截地址」，
 *    避免程序拿着空 base URL 去拼出一个 `undefined/api/v1/...` 的请求。
 */

import {
  maskSecret,
  publicConfig,
  scrubSecrets,
  type CapabilityStatus,
  type PublicConfig,
  type ResolvedEnv,
} from './env.ts';

/** 出站写回 LIS 的运行期参数 */
export interface RuntimeOutbound {
  /** 端点根地址（缺配置时为空串） */
  baseUrl: string;
  /** 接口凭据（只在内存） */
  apiKey: string | undefined;
  /** 单次请求超时（毫秒） */
  timeoutMs: number;
  /** 最多尝试次数（含首次） */
  maxAttempts: number;
  /** 退避基数（毫秒） */
  retryBaseMs: number;
  /** 结果写回端点路径 */
  resultsPath: string;
  /** 危急值通知端点路径 */
  criticalValuesPath: string;
  /** 结果写回完整地址 */
  resultsUrl: string;
  /** 危急值通知完整地址 */
  criticalValuesUrl: string;
  /** 该能力是否可用 */
  available: boolean;
}

/** HIS 只读 HTTP 查询的运行期参数 */
export interface RuntimeHisHttp {
  baseUrl: string;
  apiKey: string | undefined;
  /** 申请单查询端点路径 */
  ordersPath: string;
  /** 申请单查询完整地址（不含查询串） */
  ordersUrl: string;
  /** 单次查询超时（毫秒），复用出站超时口径 */
  timeoutMs: number;
  /** 最多尝试次数（含首次） */
  maxAttempts: number;
  /** 退避基数（毫秒） */
  retryBaseMs: number;
  available: boolean;
}

/** HIS 只读数据库视图的运行期参数 */
export interface RuntimeHisSql {
  connectString: string;
  user: string;
  password: string | undefined;
  /** 视图名 */
  view: string;
  /** 视图列名 → 内部标准列 */
  columns: Record<string, string>;
  available: boolean;
}

/** MLLP 监听的运行期参数 */
export interface RuntimeMllp {
  host: string;
  port: number;
  available: boolean;
}

/** 文件投递的运行期参数 */
export interface RuntimeFileDrop {
  /** 投递目录 */
  dir: string;
  available: boolean;
}

/** 危急值清单的运行期参数 */
export interface RuntimeCritical {
  /** 清单文件路径 */
  listPath: string;
  available: boolean;
}

/** 模型网关的运行期参数 */
export interface RuntimeModel {
  baseUrl: string;
  apiKey: string | undefined;
  model: string;
  timeoutMs: number;
  /** chat completions 端点路径 */
  chatPath: string;
  /** chat completions 完整地址 */
  chatUrl: string;
  available: boolean;
}

/** 运行期参数总表 */
export interface RuntimeConfig {
  outbound: RuntimeOutbound;
  hisHttp: RuntimeHisHttp;
  hisSql: RuntimeHisSql;
  mllp: RuntimeMllp;
  filedrop: RuntimeFileDrop;
  critical: RuntimeCritical;
  model: RuntimeModel;
  /** 运行期参数（重试与并发口径） */
  runtime: {
    maxAttempts: number;
    concurrencyPerAnalyzer: number;
  };
}

/** LIS 端点路径（换协议时只改这里） */
export const LIS_RESULTS_PATH = '/api/v1/lab/results';
/** LIS 危急值通知端点路径 */
export const LIS_CRITICAL_VALUES_PATH = '/api/v1/lab/critical-values';
/** HIS 申请单查询端点路径 */
export const HIS_ORDERS_PATH = '/api/v1/lab/orders';
/** OpenAI-compatible 端点路径 */
export const MODEL_CHAT_PATH = '/chat/completions';

/**
 * 拼接 base URL 与端点路径（避免双斜杠或丢路径）。
 */
export function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${base}${suffix}`;
}

/**
 * 把解析结果转成运行期参数。
 *
 * 地址一律在这里派生：模块拿到的是**完整地址**，不是「base + path 自己拼」，
 * 拼错的可能就从这里杜绝。
 */
export function toRuntimeConfig(resolved: ResolvedEnv): RuntimeConfig {
  const outboundAvailable = resolved.capabilities.outbound_lis.available;
  const hisHttpAvailable = resolved.capabilities.inbound_his_http.available;
  const sqlAvailable = resolved.capabilities.inbound_his_sql.available;
  const modelAvailable = resolved.capabilities.model_attribution.available;

  return {
    outbound: {
      baseUrl: resolved.lisBaseUrl,
      apiKey: resolved.lisApiKey,
      timeoutMs: resolved.outboundTimeoutMs,
      maxAttempts: resolved.maxAttempts,
      retryBaseMs: resolved.outboundRetryBaseMs,
      resultsPath: LIS_RESULTS_PATH,
      criticalValuesPath: LIS_CRITICAL_VALUES_PATH,
      resultsUrl: outboundAvailable ? joinUrl(resolved.lisBaseUrl, LIS_RESULTS_PATH) : '',
      criticalValuesUrl: outboundAvailable
        ? joinUrl(resolved.lisBaseUrl, LIS_CRITICAL_VALUES_PATH)
        : '',
      available: outboundAvailable,
    },
    hisHttp: {
      baseUrl: resolved.hisBaseUrl,
      apiKey: resolved.hisApiKey,
      ordersPath: HIS_ORDERS_PATH,
      ordersUrl: hisHttpAvailable ? joinUrl(resolved.hisBaseUrl, HIS_ORDERS_PATH) : '',
      timeoutMs: resolved.outboundTimeoutMs,
      maxAttempts: resolved.maxAttempts,
      retryBaseMs: resolved.outboundRetryBaseMs,
      available: hisHttpAvailable,
    },
    hisSql: {
      connectString: resolved.sqlConnectString,
      user: resolved.sqlUser,
      password: resolved.sqlPassword,
      view: resolved.sqlView,
      columns: resolved.sqlColumns,
      available: sqlAvailable,
    },
    mllp: {
      host: resolved.mllpBindHost,
      port: resolved.mllpBindPort,
      available: resolved.capabilities.inbound_mllp.available,
    },
    filedrop: {
      dir: resolved.dropDir,
      available: resolved.capabilities.inbound_filedrop.available,
    },
    critical: {
      listPath: resolved.criticalList,
      available: resolved.capabilities.critical_list.available,
    },
    model: {
      baseUrl: resolved.modelBaseUrl,
      apiKey: resolved.modelApiKey,
      model: resolved.modelName,
      timeoutMs: resolved.modelTimeoutMs,
      chatPath: MODEL_CHAT_PATH,
      chatUrl: modelAvailable ? joinUrl(resolved.modelBaseUrl, MODEL_CHAT_PATH) : '',
      available: modelAvailable,
    },
    runtime: {
      maxAttempts: resolved.maxAttempts,
      concurrencyPerAnalyzer: resolved.concurrencyPerAnalyzer,
    },
  };
}

/**
 * 按标本号拼出 HIS 申请单查询地址。
 *
 * 查询串走 `encodeURIComponent` —— 标本号里出现 `&` / `?` 时不能把查询串拆坏。
 */
export function hisOrdersUrlFor(runtime: RuntimeConfig, specimenNo: string): string {
  if (!runtime.hisHttp.ordersUrl) return '';
  return `${runtime.hisHttp.ordersUrl}?specimen_no=${encodeURIComponent(specimenNo)}`;
}

/** 运行期参数对外展示项（凭据已脱敏） */
export interface RuntimeSummary {
  /** 能力块可用性 */
  capabilities: CapabilityStatus[];
  /** 连接地址（不含凭据） */
  endpoints: { name: string; url: string; available: boolean }[];
  /** 凭据位展示值 */
  credentials: { key: string; display: string }[];
  /** 关键项缺失 */
  missingRequired: string[];
}

/**
 * 生成运行期参数摘要（CLI `doctor` 与界面「连接配置」页共用）。
 *
 * 凭据位只给「已配置（末 4 位）」；地址里不带凭据位。
 */
export function runtimeSummary(runtime: RuntimeConfig, resolved: ResolvedEnv): RuntimeSummary {
  const publicView: PublicConfig = publicConfig(resolved);
  return {
    capabilities: Object.values(resolved.capabilities),
    endpoints: [
      { name: 'LIS 结果写回', url: runtime.outbound.resultsUrl, available: runtime.outbound.available },
      {
        name: 'LIS 危急值通知',
        url: runtime.outbound.criticalValuesUrl,
        available: runtime.outbound.available,
      },
      { name: 'HIS 申请单查询', url: runtime.hisHttp.ordersUrl, available: runtime.hisHttp.available },
      { name: '模型归因端点', url: runtime.model.chatUrl, available: runtime.model.available },
    ],
    credentials: publicView.items
      .filter((item) => item.secret)
      .map((item) => ({ key: item.key, display: item.display })),
    missingRequired: [...resolved.missingRequired],
  };
}

/**
 * 运行期参数的日志安全视图：凭据已脱敏。
 *
 * 与 `scrubSecrets` 配合使用：先脱敏凭据位，再拼运行日志。
 */
export function safeRuntimeLog(runtime: RuntimeConfig, resolved: ResolvedEnv, message: string): string {
  return scrubSecrets(message, resolved);
}

/** 凭据展示掩码（转出给界面时用同一句，避免两处口径不一致） */
export { maskSecret };
