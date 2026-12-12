/**
 * 配置层（其一）：环境变量 → 运行期实际参数。
 *
 * 现场要把凭据位与参数位按院内实际情况填一遍（不同 LIS、不同 HIS 协议、
 * 不同仪器、不同危急值清单）。这一层把「填没填、填得对不对、缺了会少哪条能力」
 * 收在一处：
 *
 * 1. **关键项缺失不静默**：缺了就报「哪条能力不可用」，不让程序跑到一半才炸；
 * 2. **非关键项缺失走默认值**：超时 60s、MLLP 绑 127.0.0.1 这类参数不配也能跑；
 * 3. **凭据只进内存**：解析结果对外一律脱敏成「已配置（末 4 位）」，
 *    日志与错误信息里不出现明文（连 `JSON.stringify` 都被挡住）；
 * 4. **一处读取**：别处不再单独读 `process.env` —— 界面「连接配置」页与
 *    CLI `doctor` 消费同一份解析结果。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：源产品的配置读取散在各模块
 * 入口，既没有缺项分级也没有统一脱敏口径 —— 本模块为必须新建能力。
 */

import {
  CONFIG_ERROR_CODES,
  type ConfigErrorCode,
} from '../core/codes.ts';

/* ------------------------------------------------------------------ *
 * 变量位登记
 * ------------------------------------------------------------------ */

/**
 * 配置能力块：每一块对应一条真实对接路径。
 *
 * 「缺了哪条能力」比「缺了哪个变量」更能让人立刻知道该找谁 ——
 * 出站写回不可用是信息科的事，危急值清单不可用是检验科的事。
 */
export type ConfigCapability =
  | 'outbound_lis'
  | 'inbound_his_http'
  | 'inbound_his_sql'
  | 'inbound_mllp'
  | 'inbound_filedrop'
  | 'critical_list'
  | 'model_attribution';

/** 能力块中文名 */
export const CAPABILITY_LABELS: Record<ConfigCapability, string> = {
  outbound_lis: '出站写回 LIS',
  inbound_his_http: 'HIS 只读 HTTP 查询',
  inbound_his_sql: 'HIS 只读数据库视图',
  inbound_mllp: 'MLLP 前置机投递',
  inbound_filedrop: '仪器导出文件投递',
  critical_list: '院内危急值清单',
  model_attribution: '失败归因模型网关',
};

/** 取值类型 */
export type EnvKind = 'string' | 'int' | 'json' | 'host';

/** 单个变量位的登记信息 */
export interface EnvSpec {
  /** 环境变量名 */
  key: string;
  /** 所属能力块 */
  capability: ConfigCapability;
  /** 中文名 */
  label: string;
  /** 用途一句话 */
  purpose: string;
  /** 关键项：缺了主路径（写回 LIS）不可用 */
  required: boolean;
  /** 该能力块必需：缺了这一块的能力不可用 */
  capabilityRequired: boolean;
  /** 凭据位：对外展示必须脱敏 */
  secret: boolean;
  /** 取值类型 */
  kind: EnvKind;
  /** 默认值（缺项兜底） */
  defaultValue?: string | number | Record<string, string>;
  /** 默认值口径说明 */
  defaultNote?: string;
}

/**
 * 全部变量位登记（spec §2.3 的凭据位 + 现场运行参数）。
 *
 * 登记表是「变量位的唯一真源」：解析、缺项分级、界面「连接配置」页、
 * `.env.example` 校验都从这里出，新增一个变量位只需在这里加一行。
 */
export const ENV_SPECS: readonly EnvSpec[] = [
  /* ---------- 出站写回 LIS ---------- */
  {
    key: 'LAB_LIS_BASE_URL',
    capability: 'outbound_lis',
    label: 'LIS 端点根地址',
    purpose: '写回结果与危急值通知的端点根地址（不含具体路径）',
    required: true,
    capabilityRequired: true,
    secret: false,
    kind: 'string',
  },
  {
    key: 'LAB_LIS_API_KEY',
    capability: 'outbound_lis',
    label: 'LIS 接口凭据',
    purpose: '出站请求的 Bearer 凭据；只在内存中出现，日志只留末 4 位',
    required: true,
    capabilityRequired: true,
    secret: true,
    kind: 'string',
  },

  /* ---------- 入站 HIS 只读 HTTP ---------- */
  {
    key: 'LAB_HIS_BASE_URL',
    capability: 'inbound_his_http',
    label: 'HIS 端点根地址',
    purpose: '按标本号查申请单（绑定三元组里的申请单号与患者标识来源）',
    required: false,
    capabilityRequired: true,
    secret: false,
    kind: 'string',
  },
  {
    key: 'LAB_HIS_API_KEY',
    capability: 'inbound_his_http',
    label: 'HIS 查询凭据',
    purpose: 'HIS 只读查询凭据；院内接口不校验时可不配',
    required: false,
    capabilityRequired: false,
    secret: true,
    kind: 'string',
  },

  /* ---------- 入站 HIS 只读数据库视图 ---------- */
  {
    key: 'LAB_SQL_CONNECT_STRING',
    capability: 'inbound_his_sql',
    label: '只读视图连接串',
    purpose: 'HIS/LIS 只读账号的连接串（host:port/service）',
    required: false,
    capabilityRequired: true,
    secret: false,
    kind: 'string',
  },
  {
    key: 'LAB_SQL_USER',
    capability: 'inbound_his_sql',
    label: '只读账号',
    purpose: '查询用的只读账号',
    required: false,
    capabilityRequired: true,
    secret: false,
    kind: 'string',
  },
  {
    key: 'LAB_SQL_PASSWORD',
    capability: 'inbound_his_sql',
    label: '只读账号口令',
    purpose: '只读账号口令；院内走外部认证时可不配',
    required: false,
    capabilityRequired: false,
    secret: true,
    kind: 'string',
  },
  {
    key: 'LAB_SQL_VIEW',
    capability: 'inbound_his_sql',
    label: '申请单视图名',
    purpose: '只读视图名；院内视图改名时改这里',
    required: false,
    capabilityRequired: false,
    secret: false,
    kind: 'string',
    defaultValue: 'V_LAB_ORDER',
    defaultNote: '默认 V_LAB_ORDER（院内视图改名时按实际填）',
  },
  {
    key: 'LAB_SQL_COLUMNS',
    capability: 'inbound_his_sql',
    label: '视图列名映射',
    purpose: '视图列名 → 内部标准列的 JSON 映射；缺列时按差集报错，不猜列',
    required: false,
    capabilityRequired: false,
    secret: false,
    kind: 'json',
  },

  /* ---------- MLLP 前置机投递 ---------- */
  {
    key: 'MLLP_BIND_HOST',
    capability: 'inbound_mllp',
    label: 'MLLP 监听地址',
    purpose: '前置机投递口；只允许本机地址，非本机一律拒绝绑定',
    required: false,
    capabilityRequired: false,
    secret: false,
    kind: 'host',
    defaultValue: '127.0.0.1',
    defaultNote: '默认 127.0.0.1（仅本机投递，不开放公网监听）',
  },
  {
    key: 'MLLP_BIND_PORT',
    capability: 'inbound_mllp',
    label: 'MLLP 监听端口',
    purpose: '前置机推送 HL7 ORU^R01 的端口',
    required: false,
    capabilityRequired: false,
    secret: false,
    kind: 'int',
    defaultValue: 5157,
    defaultNote: '默认 5157',
  },

  /* ---------- 仪器导出文件投递 ---------- */
  {
    key: 'LAB_DROP_DIR',
    capability: 'inbound_filedrop',
    label: '投递目录',
    purpose: '仪器/工作站导出表的共享目录；路径不存在时该能力不可用',
    required: false,
    capabilityRequired: true,
    secret: false,
    kind: 'string',
  },

  /* ---------- 院内危急值清单 ---------- */
  {
    key: 'LAB_CRITICAL_LIST',
    capability: 'critical_list',
    label: '危急值清单文件',
    purpose: '院内危急值清单文件路径；缺失时不出危急值判定，只标「阈值来源缺失」',
    required: false,
    capabilityRequired: true,
    secret: false,
    kind: 'string',
  },

  /* ---------- 失败归因模型网关 ---------- */
  {
    key: 'MODEL_BASE_URL',
    capability: 'model_attribution',
    label: '模型端点根地址',
    purpose: 'OpenAI-compatible 端点根地址；院内自建网关 / 本地推理同一配置面',
    required: false,
    capabilityRequired: true,
    secret: false,
    kind: 'string',
  },
  {
    key: 'MODEL_API_KEY',
    capability: 'model_attribution',
    label: '模型端点凭据',
    purpose: '模型端点凭据；本地推理不校验时可不配',
    required: false,
    capabilityRequired: false,
    secret: true,
    kind: 'string',
  },
  {
    key: 'MODEL_NAME',
    capability: 'model_attribution',
    label: '模型名',
    purpose: '调用的模型名；缺了说不出「哪次归因是哪个模型」',
    required: false,
    capabilityRequired: true,
    secret: false,
    kind: 'string',
  },
  {
    key: 'MODEL_TIMEOUT_MS',
    capability: 'model_attribution',
    label: '模型调用超时',
    purpose: '单次归因调用超时（毫秒）',
    required: false,
    capabilityRequired: false,
    secret: false,
    kind: 'int',
    defaultValue: 60_000,
    defaultNote: '默认 60000ms',
  },

  /* ---------- 运行期参数 ---------- */
  {
    key: 'LAB_OUTBOUND_TIMEOUT_MS',
    capability: 'outbound_lis',
    label: '出站超时',
    purpose: '单次出站请求超时（毫秒）',
    required: false,
    capabilityRequired: false,
    secret: false,
    kind: 'int',
    defaultValue: 60_000,
    defaultNote: '默认 60000ms',
  },
  {
    key: 'LAB_MAX_ATTEMPTS',
    capability: 'outbound_lis',
    label: '最大尝试次数',
    purpose: '单次出站最多尝试次数（含首次）；步骤级重试同此口径',
    required: false,
    capabilityRequired: false,
    secret: false,
    kind: 'int',
    defaultValue: 3,
    defaultNote: '默认 3 次',
  },
  {
    key: 'LAB_OUTBOUND_RETRY_BASE_MS',
    capability: 'outbound_lis',
    label: '退避基数',
    purpose: '出站退避基数（毫秒）；第 n 次退避 = base × 2^(n-1)',
    required: false,
    capabilityRequired: false,
    secret: false,
    kind: 'int',
    defaultValue: 500,
    defaultNote: '默认 500ms',
  },
  {
    key: 'LAB_CONCURRENCY_PER_ANALYZER',
    capability: 'outbound_lis',
    label: '单机在途上限',
    purpose: '每台仪器同时在途的回传条数上限',
    required: false,
    capabilityRequired: false,
    secret: false,
    kind: 'int',
    defaultValue: 2,
    defaultNote: '默认 2 条',
  },
];

/** 变量名 → 登记信息 */
export const ENV_SPEC_BY_KEY: ReadonlyMap<string, EnvSpec> = new Map(
  ENV_SPECS.map((spec) => [spec.key, spec]),
);

/** 全部凭据位（secret=true）的变量名 */
export const SECRET_ENV_KEYS: readonly string[] = ENV_SPECS.filter((s) => s.secret).map((s) => s.key);

/* ------------------------------------------------------------------ *
 * 缺项与非法取值
 * ------------------------------------------------------------------ */

/**
 * 缺项 / 非法取值的严重级。
 *
 * - `critical`：关键项缺失 —— 主路径（写回 LIS）不可用；
 * - `capability`：该能力块必需项缺失 —— 只少这一条能力，其余照常；
 * - `optional`：非必需项缺失 —— 走默认值即可；
 * - `invalid`：写了但写错了 —— 按默认值兜底，同时提示改配置。
 */
export type ConfigSeverity = 'critical' | 'capability' | 'optional' | 'invalid';

/** 一条缺项 / 非法取值提示 */
export interface ConfigIssue {
  /** 环境变量名 */
  key: string;
  /** 所属能力块 */
  capability: ConfigCapability;
  /** 中文名 */
  label: string;
  /** 严重级 */
  severity: ConfigSeverity;
  /** 错误码 */
  error_code: ConfigErrorCode;
  /** 中文提示 */
  message: string;
}

/** 能力块可用性 */
export interface CapabilityStatus {
  capability: ConfigCapability;
  /** 能力块中文名 */
  label: string;
  /** 是否可用 */
  available: boolean;
  /** 缺失的必需变量名 */
  missing: string[];
  /** 是否走了默认值兜底 */
  degraded: boolean;
}

/* ------------------------------------------------------------------ *
 * 解析结果
 * ------------------------------------------------------------------ */

/** 解析后的配置（凭据位只在内存里） */
export interface ResolvedEnv {
  /* 按环境变量名索引的解析结果（凭据位只在这里，也只在这里） */
  values: Record<string, string | number | Record<string, string> | undefined>;

  /**
   * 每个变量位「环境变量里到底有没有写」。
   *
   * 为什么要单独存一份：`values` 里放的是**解析后的值**，
   * 整数项在缺省时会先兜底成默认值再存进来 —— 只看 `values`
   * 分不清「配了 5157」与「没配、兜底成 5157」。
   * 界面「连接配置」页要如实告诉操作的人「这一项用的是默认值」，
   * 就得把「有没有配」这件事单独记下来。
   */
  present: Record<string, boolean>;

  /* 出站写回 LIS */
  lisBaseUrl: string;
  lisApiKey: string | undefined;
  /* HIS 只读 HTTP */
  hisBaseUrl: string;
  hisApiKey: string | undefined;
  /* HIS 只读数据库视图 */
  sqlConnectString: string;
  sqlUser: string;
  sqlPassword: string | undefined;
  sqlView: string;
  sqlColumns: Record<string, string>;
  /* MLLP */
  mllpBindHost: string;
  mllpBindPort: number;
  /* 文件投递 */
  dropDir: string;
  /* 危急值清单 */
  criticalList: string;
  /* 模型网关 */
  modelBaseUrl: string;
  modelApiKey: string | undefined;
  modelName: string;
  modelTimeoutMs: number;
  /* 运行期参数 */
  outboundTimeoutMs: number;
  maxAttempts: number;
  outboundRetryBaseMs: number;
  concurrencyPerAnalyzer: number;

  /** 缺项与非法取值提示 */
  issues: ConfigIssue[];
  /** 关键项缺失的变量名 */
  missingRequired: string[];
  /** 能力块可用性 */
  capabilities: Record<ConfigCapability, CapabilityStatus>;
}

/* ------------------------------------------------------------------ *
 * 脱敏
 * ------------------------------------------------------------------ */

/**
 * 凭据展示掩码：只给末 4 位，不给明文。
 *
 * 界面「连接配置」页与 CLI `doctor` 都用这一句 ——
 * 让操作的人确认「我配的是哪一把钥匙」，又不把钥匙抄进截图与工单。
 */
export function maskSecret(secret: string | undefined): string {
  if (!secret) return '未配置';
  if (secret.length <= 4) return '已配置（末 4 位：****）';
  return `已配置（末 4 位：${secret.slice(-4)}）`;
}

/** 把密钥从任意文本里抹掉（错误信息、厂商回显、响应体都过这一道） */
export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.split(secret).join('***');
}

/**
 * 把解析结果里所有已配置的凭据从文本里抹掉。
 *
 * 日志、异常清单、交接班摘要 —— 凡是要落盘的文本，先过这一道。
 */
export function scrubSecrets(text: string, resolved: ResolvedEnv): string {
  let out = text;
  for (const key of SECRET_ENV_KEYS) {
    const value = resolved.values[key];
    if (typeof value === 'string' && value.length > 0) {
      out = redactSecret(out, value);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 解析
 * ------------------------------------------------------------------ */

/** 本机地址白名单：MLLP 只允许绑本机 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function readString(env: Record<string, string | undefined>, key: string): string {
  return (env[key] ?? '').trim();
}

/**
 * 监听地址：只允许本机。
 *
 * 前置机投递口开在非本机地址上，等于把院内网段的一段直接暴露给谁都能连的端口 ——
 * 配置层就要拦住，不留给监听器。
 */
function readHost(
  env: Record<string, string | undefined>,
  spec: EnvSpec,
  issues: ConfigIssue[],
): string {
  const raw = readString(env, spec.key);
  const fallback = spec.defaultValue as string;
  if (raw === '') return fallback;
  if (LOOPBACK_HOSTS.has(raw)) return raw;
  issues.push({
    key: spec.key,
    capability: spec.capability,
    label: spec.label,
    severity: 'invalid',
    error_code: CONFIG_ERROR_CODES.VALUE_INVALID,
    message: `${spec.key} 只允许本机地址（收到 ${raw}），按默认 ${fallback} 兜底`,
  });
  return fallback;
}

function readInt(
  env: Record<string, string | undefined>,
  spec: EnvSpec,
  issues: ConfigIssue[],
): number {
  const raw = readString(env, spec.key);
  if (raw === '') {
    return spec.defaultValue as number;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    issues.push({
      key: spec.key,
      capability: spec.capability,
      label: spec.label,
      severity: 'invalid',
      error_code: CONFIG_ERROR_CODES.VALUE_INVALID,
      message: `${spec.key} 取值非法（${raw}），按默认 ${spec.defaultValue} 兜底`,
    });
    return spec.defaultValue as number;
  }
  if (spec.key === 'MLLP_BIND_PORT' && parsed > 65_535) {
    issues.push({
      key: spec.key,
      capability: spec.capability,
      label: spec.label,
      severity: 'invalid',
      error_code: CONFIG_ERROR_CODES.VALUE_INVALID,
      message: `${spec.key} 端口越界（${parsed}），按默认 ${spec.defaultValue} 兜底`,
    });
    return spec.defaultValue as number;
  }
  return parsed;
}

function readJson(
  env: Record<string, string | undefined>,
  spec: EnvSpec,
  issues: ConfigIssue[],
): Record<string, string> {
  const raw = readString(env, spec.key);
  if (raw === '') return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    issues.push({
      key: spec.key,
      capability: spec.capability,
      label: spec.label,
      severity: 'invalid',
      error_code: CONFIG_ERROR_CODES.PARSE_FAILED,
      message: `${spec.key} 不是合法 JSON，按空映射处理（不猜列）`,
    });
    return {};
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    issues.push({
      key: spec.key,
      capability: spec.capability,
      label: spec.label,
      severity: 'invalid',
      error_code: CONFIG_ERROR_CODES.PARSE_FAILED,
      message: `${spec.key} 不是「列名 → 标准列」的对象，按空映射处理（不猜列）`,
    });
    return {};
  }

  const out: Record<string, string> = {};
  for (const [column, target] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof target !== 'string') {
      issues.push({
        key: spec.key,
        capability: spec.capability,
        label: spec.label,
        severity: 'invalid',
        error_code: CONFIG_ERROR_CODES.PARSE_FAILED,
        message: `${spec.key} 中「${column}」的目标列名不是字符串，已跳过（不猜列）`,
      });
      continue;
    }
    out[column] = target;
  }
  return out;
}

/**
 * 解析环境变量。
 *
 * 全部变量位从 `ENV_SPECS` 出，缺项分级与默认值兜底都在这里收口。
 * **凭据位只在返回值内存里**，对外一律走 `publicConfig`。
 */
export function resolveEnv(
  env: Record<string, string | undefined> = process.env,
): ResolvedEnv {
  const issues: ConfigIssue[] = [];
  const values: Record<string, string | number | Record<string, string> | undefined> = {};

  /* ---- 逐个变量位取值：int / json / host 各自有校验，其余按字符串 ---- */
  for (const spec of ENV_SPECS) {
    switch (spec.kind) {
      case 'int':
        values[spec.key] = readInt(env, spec, issues);
        break;
      case 'json':
        values[spec.key] = readJson(env, spec, issues);
        break;
      case 'host':
        values[spec.key] = readHost(env, spec, issues);
        break;
      default:
        values[spec.key] =
          readString(env, spec.key) ||
          (typeof spec.defaultValue === 'string' ? spec.defaultValue : undefined);
    }
  }

  const str = (key: string): string => {
    const value = values[key];
    return typeof value === 'string' ? value : '';
  };
  const num = (key: string): number => {
    const value = values[key];
    return typeof value === 'number' ? value : 0;
  };
  const obj = (key: string): Record<string, string> => {
    const value = values[key];
    return typeof value === 'object' && value !== null ? value : {};
  };

  const resolved: ResolvedEnv = {
    values,
    present: {},
    /* 出站写回 LIS */
    lisBaseUrl: str('LAB_LIS_BASE_URL'),
    lisApiKey: str('LAB_LIS_API_KEY') || undefined,
    /* HIS 只读 HTTP */
    hisBaseUrl: str('LAB_HIS_BASE_URL'),
    hisApiKey: str('LAB_HIS_API_KEY') || undefined,
    /* HIS 只读数据库视图 */
    sqlConnectString: str('LAB_SQL_CONNECT_STRING'),
    sqlUser: str('LAB_SQL_USER'),
    sqlPassword: str('LAB_SQL_PASSWORD') || undefined,
    sqlView: str('LAB_SQL_VIEW'),
    sqlColumns: obj('LAB_SQL_COLUMNS'),
    /* MLLP */
    mllpBindHost: str('MLLP_BIND_HOST'),
    mllpBindPort: num('MLLP_BIND_PORT'),
    /* 文件投递 */
    dropDir: str('LAB_DROP_DIR'),
    /* 危急值清单 */
    criticalList: str('LAB_CRITICAL_LIST'),
    /* 模型网关 */
    modelBaseUrl: str('MODEL_BASE_URL'),
    modelApiKey: str('MODEL_API_KEY') || undefined,
    modelName: str('MODEL_NAME'),
    modelTimeoutMs: num('MODEL_TIMEOUT_MS'),
    /* 运行期参数 */
    outboundTimeoutMs: num('LAB_OUTBOUND_TIMEOUT_MS'),
    maxAttempts: num('LAB_MAX_ATTEMPTS'),
    outboundRetryBaseMs: num('LAB_OUTBOUND_RETRY_BASE_MS'),
    concurrencyPerAnalyzer: num('LAB_CONCURRENCY_PER_ANALYZER'),
    issues,
    missingRequired: [],
    capabilities: {} as Record<ConfigCapability, CapabilityStatus>,
  };

  /* ---- 缺项分级 ---- */
  for (const spec of ENV_SPECS) {
    const raw = readString(env, spec.key);
    const present = raw !== '';

    /**
     * 「环境变量里有没有写」单独记一份：
     * 整数项缺省时会先兜底成默认值，只看 `values` 分不清
     * 「配了」与「兜底」—— 界面要如实标「使用默认值」就靠这一份。
     */
    resolved.present[spec.key] =
      present && spec.kind === 'json'
        ? Object.keys(obj(spec.key)).length > 0
        : present;

    if (present) continue;

    if (spec.required) {
      issues.push({
        key: spec.key,
        capability: spec.capability,
        label: spec.label,
        severity: 'critical',
        error_code: CONFIG_ERROR_CODES.REQUIRED_MISSING,
        message: `关键配置缺失：${spec.key}（${spec.label}）未配置，${CAPABILITY_LABELS[spec.capability]}不可用`,
      });
      resolved.missingRequired.push(spec.key);
    } else if (spec.capabilityRequired) {
      issues.push({
        key: spec.key,
        capability: spec.capability,
        label: spec.label,
        severity: 'capability',
        error_code: CONFIG_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        message: `${spec.key}（${spec.label}）未配置，${CAPABILITY_LABELS[spec.capability]}不可用`,
      });
    } else if (spec.defaultValue === undefined) {
      issues.push({
        key: spec.key,
        capability: spec.capability,
        label: spec.label,
        severity: 'optional',
        error_code: CONFIG_ERROR_CODES.VALUE_INVALID,
        message: `${spec.key}（${spec.label}）未配置，按缺省处理`,
      });
    }
  }

  /* ---- 能力块可用性 ---- */
  const capabilities = {} as Record<ConfigCapability, CapabilityStatus>;
  const capabilityIds = Object.keys(CAPABILITY_LABELS) as ConfigCapability[];
  for (const capability of capabilityIds) {
    const specs = ENV_SPECS.filter((spec) => spec.capability === capability);
    const missing = specs
      .filter((spec) => spec.capabilityRequired && readString(env, spec.key) === '')
      .map((spec) => spec.key);
    const degraded = specs.some(
      (spec) =>
        spec.defaultValue !== undefined &&
        readString(env, spec.key) === '' &&
        !spec.capabilityRequired,
    );
    capabilities[capability] = {
      capability,
      label: CAPABILITY_LABELS[capability],
      available: missing.length === 0,
      missing,
      degraded,
    };
  }
  resolved.capabilities = capabilities;

  return resolved;
}

/* ------------------------------------------------------------------ *
 * 对外视图（脱敏）
 * ------------------------------------------------------------------ */

/** 变量位对外展示项 */
export interface PublicConfigItem {
  key: string;
  label: string;
  purpose: string;
  capability: ConfigCapability;
  capability_label: string;
  /** 是否关键项 */
  required: boolean;
  /** 是否凭据位 */
  secret: boolean;
  /** 环境变量里有没有 */
  present: boolean;
  /** 展示值（凭据已脱敏） */
  display: string;
  /** 是否走了默认值兜底 */
  defaulted: boolean;
  /** 默认值的口径说明（走默认值时告诉操作的人这个数是怎么定的） */
  default_note: string | null;
  /** 缺项 / 非法取值提示 */
  note: string | null;
}

/** 对外配置视图（可 JSON 序列化，界面与 CLI 共用） */
export interface PublicConfig {
  items: PublicConfigItem[];
  capabilities: CapabilityStatus[];
  issues: ConfigIssue[];
  /** 关键项缺失 */
  missingRequired: string[];
}

/**
 * 判断某个变量位「配没配」。
 *
 * JSON 类取值（视图列名映射）按**映射是否为空**判，
 * 否则「配了一个空对象」会被当成「配好了」，现场看不出来。
 */
function isPresent(spec: EnvSpec, raw: unknown): boolean {
  if (spec.kind === 'json') {
    return typeof raw === 'object' && raw !== null && Object.keys(raw).length > 0;
  }
  if (typeof raw === 'string') return raw !== '';
  return raw !== undefined && raw !== null;
}

/**
 * 生成对外可见的配置视图。
 *
 * 界面「连接配置」页、CLI `doctor`、运行日志三处都消费它 ——
 * **凭据位在这层就已被抹掉**，所以任何一处调用都不会漏出明文。
 */
export function publicConfig(resolved: ResolvedEnv): PublicConfig {
  const items: PublicConfigItem[] = ENV_SPECS.map((spec) => {
    const raw = resolved.values[spec.key];
    const present = resolved.present[spec.key] ?? isPresent(spec, raw);
    const defaulted = !present && spec.defaultValue !== undefined;
    const display = spec.secret
      ? maskSecret(typeof raw === 'string' ? raw : undefined)
      : present
        ? spec.kind === 'json'
          ? JSON.stringify(raw)
          : String(raw)
        : defaulted
          ? `${String(spec.defaultValue)}（默认值）`
          : '未配置';

    const note = resolved.issues.find((issue) => issue.key === spec.key)?.message ?? null;

    return {
      key: spec.key,
      label: spec.label,
      purpose: spec.purpose,
      capability: spec.capability,
      capability_label: CAPABILITY_LABELS[spec.capability],
      required: spec.required,
      secret: spec.secret,
      present,
      display,
      defaulted,
      default_note: spec.defaultNote ?? null,
      note,
    };
  });

  return {
    items,
    capabilities: Object.values(resolved.capabilities),
    issues: resolved.issues,
    missingRequired: [...resolved.missingRequired],
  };
}

/**
 * `ResolvedEnv` 的 JSON 序列化兜底。
 *
 * 万一有人把解析结果直接塞进日志，`JSON.stringify` 拿到的也是**脱敏后的视图**，
 * 不会出现明文密钥。这是「凭据不进日志」的最后一道闸。
 */
export function toSafeJson(resolved: ResolvedEnv): string {
  return JSON.stringify(publicConfig(resolved));
}

/* ------------------------------------------------------------------ *
 * .env 文件
 * ------------------------------------------------------------------ */

/**
 * 解析 `.env` 文本（`KEY=VALUE` / `KEY=value` / `# 注释` / 空行）。
 *
 * 只做最朴素的解析：值里的引号剥掉，不做变量插值、不做转义 ——
 * 凭据位经常含 `#` 与 `=`，猜错格式比让人改一行更糟。
 */
export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key === '') continue;
    out[key] = value;
  }
  return out;
}
