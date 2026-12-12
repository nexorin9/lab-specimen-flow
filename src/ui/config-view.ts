/**
 * 连接配置页 · 视图模型（纯函数，不依赖 React）。
 *
 * 这一层回答技术组长打开配置页时最关心的一件事：
 * **「现在真正生效的是什么」**。
 *
 * 三条取舍：
 *
 * 1. **展示的是生效值，不是登记表** —— 超时显示 60000ms（真的在跑的那个数），
 *    不是「超时 = 60000ms」这种字段说明；
 * 2. **缺项与默认值分开说** —— 「不可用（影响哪条能力）」和
 *    「使用默认值 5157」是两句不同的话，混在一起就看不出该找谁；
 * 3. **凭据只给末 4 位** —— 页面上没有明文回显的位置，
 *    截图进工单也不会漏。
 *
 * 数据来自任务 16 的配置层（`resolveEnv` / `toRuntimeConfig`），
 * 自检报告来自 `src/config/doctor.ts`（与 CLI `doctor` 同一套逻辑）。
 */
import {
  CAPABILITY_LABELS,
  publicConfig,
  type CapabilityStatus,
  type ConfigCapability,
  type ConfigSeverity,
  type ResolvedEnv,
} from '../config/env.ts';
import type { RuntimeConfig } from '../config/runtime.ts';
import { CAPABILITY_IMPACT, hostOf } from '../config/doctor.ts';

/** 能力块一行 */
export interface ConfigCapabilityRow {
  capability: ConfigCapability;
  /** 能力块中文名 */
  label: string;
  /** 是否可用 */
  available: boolean;
  /** 不可用时的影响说明（中文，人话） */
  impact: string;
  /** 缺失的必需变量名 */
  missing: string[];
  /** 是否走了默认值兜底 */
  degraded: boolean;
}

/** 连接地址一行 */
export interface ConfigEndpointRow {
  /** 名称 */
  name: string;
  /** 生效地址（模型端点只给主机名） */
  url: string;
  /** 是否可用 */
  available: boolean;
  /** 不可用时的说明 */
  note: string;
}

/** 现场参数一行 */
export interface ConfigParamRow {
  /** 环境变量名 */
  key: string;
  /** 中文名 */
  label: string;
  /** 所属能力块（分组用） */
  group: string;
  /** 生效值（凭据已脱敏） */
  value: string;
  /** 环境变量里有没有配 */
  present: boolean;
  /** 是否走了默认值兜底 */
  defaulted: boolean;
  /** 是否关键项 */
  required: boolean;
  /** 缺项 / 非法取值提示 */
  note: string | null;
}

/** 凭据位一行 */
export interface ConfigCredentialRow {
  key: string;
  label: string;
  /** 脱敏后的展示值（「已配置（末 4 位：xxxx）」） */
  display: string;
  present: boolean;
}

/** 缺项 / 非法取值一行 */
export interface ConfigIssueRow {
  key: string;
  label: string;
  severity: ConfigSeverity;
  /** 所属能力块中文名 */
  group: string;
  message: string;
}

/** 连接配置页的完整视图模型 */
export interface ConfigViewModel {
  capabilities: ConfigCapabilityRow[];
  endpoints: ConfigEndpointRow[];
  params: ConfigParamRow[];
  credentials: ConfigCredentialRow[];
  issues: ConfigIssueRow[];
  /** 关键项缺失（红字区） */
  criticalIssues: ConfigIssueRow[];
  /** 能力块缺项 */
  capabilityIssues: ConfigIssueRow[];
  /** 非关键缺项 */
  optionalIssues: ConfigIssueRow[];
  /** 写错了的取值 */
  invalidIssues: ConfigIssueRow[];
  missingRequired: string[];
}

/** 把能力块可用性转成一行 */
function capabilityRow(status: CapabilityStatus): ConfigCapabilityRow {
  return {
    capability: status.capability,
    label: status.label,
    available: status.available,
    impact: CAPABILITY_IMPACT[status.capability],
    missing: [...status.missing],
    degraded: status.degraded,
  };
}

/**
 * 生成连接配置页的视图模型。
 *
 * 凭据在这一层就已经脱敏（`publicConfig` 内部走 `maskSecret`），
 * 所以「渲染出来的页面」与「序列化出去的模型」都不会带明文。
 */
export function buildConfigView(resolved: ResolvedEnv, runtime: RuntimeConfig): ConfigViewModel {
  const view = publicConfig(resolved);

  const capabilities = Object.values(resolved.capabilities).map(capabilityRow);

  const endpoints: ConfigEndpointRow[] = [
    {
      name: 'LIS 结果写回',
      url: runtime.outbound.resultsUrl,
      available: runtime.outbound.available,
      note: runtime.outbound.available ? '' : '未配置端点或凭据，写回发不出去',
    },
    {
      name: 'LIS 危急值通知',
      url: runtime.outbound.criticalValuesUrl,
      available: runtime.outbound.available,
      note: runtime.outbound.available ? '' : '未配置端点或凭据，危急值通知发不出去',
    },
    {
      name: 'HIS 申请单查询',
      url: runtime.hisHttp.ordersUrl,
      available: runtime.hisHttp.available,
      note: runtime.hisHttp.available ? '' : '未配置 HIS 端点，申请单查不到',
    },
    {
      // 模型端点只给主机名：完整地址带路径没有信息量，主机名才够认人。
      name: '模型归因端点',
      url: hostOf(runtime.model.baseUrl),
      available: runtime.model.available,
      note: runtime.model.available
        ? `模型 ${runtime.model.model} · 超时 ${runtime.model.timeoutMs}ms`
        : '未配置端点或模型名，失败归因降级为「未归因（模型不可达）」',
    },
  ];

  const params: ConfigParamRow[] = view.items.map((item) => ({
    key: item.key,
    label: item.label,
    group: item.capability_label,
    value: item.display,
    present: item.present,
    defaulted: item.defaulted,
    required: item.required,
    // 没配又没提示的项（走了默认值兜底）补一句默认值口径，
    // 免得页面上只看到一个数字，不知道这个数是怎么来的。
    note: item.note ?? (item.defaulted ? item.default_note : null),
  }));

  const credentials: ConfigCredentialRow[] = view.items
    .filter((item) => item.secret)
    .map((item) => ({
      key: item.key,
      label: item.label,
      display: item.display,
      present: item.present,
    }));

  const issues: ConfigIssueRow[] = view.issues.map((issue) => {
    // 关键项与能力缺项：把「少了哪条能力」写在提示里 ——
    // 「LAB_LIS_BASE_URL 没配」不是结论，「结果写不回去」才是。
    const message =
      issue.severity === 'critical' || issue.severity === 'capability'
        ? `未配置 ${issue.key}（${issue.label}）：${CAPABILITY_IMPACT[issue.capability]}`
        : issue.message;
    return {
      key: issue.key,
      label: issue.label,
      severity: issue.severity,
      group: CAPABILITY_LABELS[issue.capability],
      message,
    };
  });

  return {
    capabilities,
    endpoints,
    params,
    credentials,
    issues,
    criticalIssues: issues.filter((issue) => issue.severity === 'critical'),
    capabilityIssues: issues.filter((issue) => issue.severity === 'capability'),
    optionalIssues: issues.filter((issue) => issue.severity === 'optional'),
    invalidIssues: issues.filter((issue) => issue.severity === 'invalid'),
    missingRequired: [...view.missingRequired],
  };
}

/** 能力块中文名（缺项提示里用） */
