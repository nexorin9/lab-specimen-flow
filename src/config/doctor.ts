/**
 * 自检核心（doctor）—— 界面「连接配置」页与 CLI `doctor` 走**同一套逻辑**。
 *
 * 为什么要有这一层：现场最怕的是「以为配好了，其实没生效」。
 * 技术组长在电脑上点开配置页，看到的应该是**现在真正生效的参数**；
 * 信息科在服务器上跑一条命令，看到的应该是**同一批检查项**。
 * 两处如果各写一份，迟早对不上 —— 所以检查项、判定口径、文案全在这里收口，
 * 两边只差「谁来探测文件系统」。
 *
 * 三条纪律：
 *
 * 1. **缺项必须点名影响哪条能力**：「LAB_LIS_BASE_URL 没配」不是结论，
 *    「结果与危急值写不出去」才是 —— 操作的人要知道该找谁；
 * 2. **探测不到就说探测不到**：渲染进程读不了文件系统，
 *    这时给「未核对」而不是「通过」或「不存在」；
 * 3. **凭据不进报告**：自检报告会被截图进工单，凭据位只报「已配置」。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：源产品的配置读取散在
 * 各模块入口，只回答「读到没有」，不回答「缺了会少哪条能力」——
 * 本模块为必须新建能力。
 */

import {
  CAPABILITY_LABELS,
  type ConfigCapability,
  type ResolvedEnv,
} from './env.ts';
import { CONFIG_ERROR_CODES } from '../core/codes.ts';
import type { RuntimeConfig } from './runtime.ts';

/* ------------------------------------------------------------------ *
 * 报告结构
 * ------------------------------------------------------------------ */

/** 检查项状态：通过 / 不通过 / 未能核对 */
export type DoctorStatus = 'pass' | 'fail' | 'warn';

/** 一条检查项 */
export interface DoctorCheck {
  /** 检查项 ID（稳定，供测试与 CLI 按项引用） */
  id: string;
  /** 中文检查项名 */
  label: string;
  /** 所属能力块（`runtime` 表示运行期参数，不属某条对接） */
  capability: ConfigCapability | 'runtime';
  /** 状态 */
  status: DoctorStatus;
  /** 中文说明：通过时写「已就绪」；不通过时写清影响哪条能力与怎么处理 */
  detail: string;
  /** 相关环境变量名 */
  keys: string[];
  /**
   * 失败原因的错误码（通过时为 `null`）。
   *
   * 为什么要在这一层就带码：自检报告会被贴进工单、被截图进交班记录。
   * 只有一句中文说明，下一位看到的人还得自己猜「这属于配置问题还是链路问题」。
   * 带码之后，`doctor --json` 的输出可以直接被信息科的巡检脚本按码聚合 ——
   * 同一台机器连续三次自检，哪一项在反复失败，一眼看得出来。
   */
  error_code: string | null;
}

/** 自检报告 */
export interface DoctorReport {
  /** 报告生成时刻（ISO 8601） */
  at: string;
  /** 检查项（按能力块顺序） */
  checks: DoctorCheck[];
  /** 通过项数 */
  passed: number;
  /** 不通过项数 */
  failed: number;
  /** 未能核对项数 */
  warned: number;
}

/* ------------------------------------------------------------------ *
 * 探测器
 * ------------------------------------------------------------------ */

/** 探测结果：已知答案，或「这个进程探测不到」 */
export type ProbeResult<T> =
  | { state: 'known'; value: T }
  | { state: 'unknown'; reason: string };

/**
 * 文件系统探测器。
 *
 * Node 侧（CLI、主进程）用真实的 `fs`；渲染进程给 `UNKNOWN_PROBE`，
 * 于是文件类检查项报「未核对」而不是假装通过。
 */
export interface DoctorProbe {
  /** 路径是否存在（文件或目录都算） */
  exists(path: string): ProbeResult<boolean>;
  /** 该路径是不是目录（投递目录要目录语义，文件名不算） */
  isDirectory(path: string): ProbeResult<boolean>;
  /** 读文本；读不到返回 `null`（文件不存在或读失败） */
  readText(path: string): ProbeResult<string | null>;
}

/** 探测不到任何东西的探测器（渲染进程用） */
export const UNKNOWN_PROBE: DoctorProbe = {
  exists: () => ({ state: 'unknown', reason: '当前进程不能探测文件系统' }),
  isDirectory: () => ({ state: 'unknown', reason: '当前进程不能探测文件系统' }),
  readText: () => ({ state: 'unknown', reason: '当前进程不能读取文件' }),
};

/* ------------------------------------------------------------------ *
 * 能力块影响说明
 * ------------------------------------------------------------------ */

/**
 * 「缺了这条能力会少什么」—— 操作的人要知道该找谁。
 *
 * 措辞用科室与岗位听得懂的说法，不写内部模块名。
 */
export const CAPABILITY_IMPACT: Record<ConfigCapability, string> = {
  outbound_lis: '结果与危急值写不回 LIS，临床看不到这条标本',
  inbound_his_http: '查不到申请单，绑定三元组只能靠报文里的字段',
  inbound_his_sql: '查不到申请单，绑定三元组只能靠报文里的字段',
  inbound_mllp: '前置机推来的 HL7 报文进不来',
  inbound_filedrop: '仪器导出表进不来',
  critical_list: '不出危急值判定，标本按「阈值来源缺失」处理',
  model_attribution: '失败归因降级为「未归因（模型不可达）」',
};

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/** 本机地址白名单（与配置层一致） */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** 从地址里取主机名；取不到返回空串 */
export function hostOf(url: string): string {
  if (!url) return '';
  const match = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#:]+)/.exec(url);
  return match ? match[1] : '';
}

/** 危急值清单表头关键字（现场各家写法不同，但都要有「项目」与「危急值」字样） */
const CRITICAL_HEADER_HINTS = ['项目', '危急'];

/**
 * 判断清单文本能不能当危急值清单用。
 *
 * 只做**粗判**：有表头字样即认为可读 —— 完整解析由
 * `src/critical/list.ts` 负责（那一层要读文件、探测编码，
 * 只能在 Node 侧跑）。这一层只回答「这份文件像不像一份清单」。
 */
export function looksLikeCriticalList(text: string | null): boolean {
  if (!text) return false;
  const head = text.split(/\r\n|\r|\n/).slice(0, 5).join('\n');
  return CRITICAL_HEADER_HINTS.every((hint) => head.includes(hint));
}

/* ------------------------------------------------------------------ *
 * 检查项
 * ------------------------------------------------------------------ */

interface CheckInput {
  resolved: ResolvedEnv;
  runtime: RuntimeConfig;
  probe: DoctorProbe;
}

function makeCheck(
  id: string,
  label: string,
  capability: ConfigCapability | 'runtime',
  status: DoctorStatus,
  detail: string,
  keys: string[] = [],
  errorCode: string | null = null,
): DoctorCheck {
  return { id, label, capability, status, detail, keys, error_code: errorCode };
}

/** 1. 出站写回：端点与凭据 */
function checkOutboundConfig({ resolved }: CheckInput): DoctorCheck {
  const missing: string[] = [];
  if (!resolved.lisBaseUrl) missing.push('LAB_LIS_BASE_URL');
  if (!resolved.lisApiKey) missing.push('LAB_LIS_API_KEY');

  if (missing.length === 0) {
    return makeCheck(
      'outbound.config',
      '出站写回端点与凭据',
      'outbound_lis',
      'pass',
      '端点与凭据均已配置，结果与危急值可以写回',
      ['LAB_LIS_BASE_URL', 'LAB_LIS_API_KEY'],
    );
  }
  return makeCheck(
    'outbound.config',
    '出站写回端点与凭据',
    'outbound_lis',
    'fail',
    `缺少 ${missing.join('、')}：${CAPABILITY_IMPACT.outbound_lis}（需信息科补齐）`,
    missing,
    CONFIG_ERROR_CODES.REQUIRED_MISSING,
  );
}

/** 2. 出站写回：地址是否派生出来 */
function checkOutboundEndpoint({ runtime }: CheckInput): DoctorCheck {
  const url = runtime.outbound.resultsUrl;
  if (url) {
    return makeCheck(
      'outbound.endpoint',
      '结果写回地址',
      'outbound_lis',
      'pass',
      `已派生写回地址：${url}`,
      ['LAB_LIS_BASE_URL'],
    );
  }
  return makeCheck(
    'outbound.endpoint',
    '结果写回地址',
    'outbound_lis',
    'fail',
    '未派生写出站地址（端点未配置），写回请求发不出去',
    ['LAB_LIS_BASE_URL'],
    CONFIG_ERROR_CODES.REQUIRED_MISSING,
  );
}

/** 3. HIS 只读 HTTP 查询 */
function checkHisHttp({ resolved }: CheckInput): DoctorCheck {
  if (resolved.hisBaseUrl) {
    return makeCheck(
      'his.http',
      'HIS 只读 HTTP 查询',
      'inbound_his_http',
      'pass',
      '已配置 HIS 端点，可按标本号查申请单',
      ['LAB_HIS_BASE_URL'],
    );
  }
  return makeCheck(
    'his.http',
    'HIS 只读 HTTP 查询',
    'inbound_his_http',
    'fail',
    `未配置 LAB_HIS_BASE_URL：${CAPABILITY_IMPACT.inbound_his_http}`,
    ['LAB_HIS_BASE_URL'],
    CONFIG_ERROR_CODES.REQUIRED_MISSING,
  );
}

/** 4. HIS 只读数据库视图 */
function checkHisSql({ resolved }: CheckInput): DoctorCheck {
  const missing: string[] = [];
  if (!resolved.sqlConnectString) missing.push('LAB_SQL_CONNECT_STRING');
  if (!resolved.sqlUser) missing.push('LAB_SQL_USER');

  if (missing.length > 0) {
    return makeCheck(
      'his.sql',
      'HIS 只读数据库视图',
      'inbound_his_sql',
      'fail',
      `缺少 ${missing.join('、')}：${CAPABILITY_IMPACT.inbound_his_sql}`,
      missing,
      CONFIG_ERROR_CODES.REQUIRED_MISSING,
    );
  }

  if (Object.keys(resolved.sqlColumns).length === 0) {
    return makeCheck(
      'his.sql',
      'HIS 只读数据库视图',
      'inbound_his_sql',
      'warn',
      `已配置只读连接串与账号（视图 ${resolved.sqlView}），但未配置列名映射（LAB_SQL_COLUMNS）：查询时按差集报错，不猜列`,
      ['LAB_SQL_COLUMNS'],
      CONFIG_ERROR_CODES.CAPABILITY_UNAVAILABLE,
    );
  }

  return makeCheck(
    'his.sql',
    'HIS 只读数据库视图',
    'inbound_his_sql',
    'pass',
    `已配置只读连接串与账号（视图 ${resolved.sqlView}，列名映射 ${Object.keys(resolved.sqlColumns).length} 项）`,
    ['LAB_SQL_CONNECT_STRING', 'LAB_SQL_USER', 'LAB_SQL_VIEW'],
  );
}

/** 5. MLLP 本机监听 */
function checkMllp({ resolved }: CheckInput): DoctorCheck {
  const host = resolved.mllpBindHost;
  const port = resolved.mllpBindPort;

  if (!LOOPBACK_HOSTS.has(host)) {
    return makeCheck(
      'mllp.bind',
      'MLLP 本机监听',
      'inbound_mllp',
      'fail',
      `监听地址 ${host} 不是本机地址，已按 127.0.0.1 兜底（不开放院内网段监听）`,
      ['MLLP_BIND_HOST'],
      CONFIG_ERROR_CODES.VALUE_INVALID,
    );
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    return makeCheck(
      'mllp.bind',
      'MLLP 本机监听',
      'inbound_mllp',
      'fail',
      `监听端口 ${port} 非法，已按 5157 兜底`,
      ['MLLP_BIND_PORT'],
      CONFIG_ERROR_CODES.VALUE_INVALID,
    );
  }
  return makeCheck(
    'mllp.bind',
    'MLLP 本机监听',
    'inbound_mllp',
    'pass',
    `监听 ${host}:${port}（仅本机投递）`,
    ['MLLP_BIND_HOST', 'MLLP_BIND_PORT'],
  );
}

/** 6. 仪器导出文件投递目录 */
function checkFileDrop({ resolved, probe }: CheckInput): DoctorCheck {
  const dir = resolved.dropDir;
  if (!dir) {
    return makeCheck(
      'filedrop.dir',
      '仪器导出文件投递目录',
      'inbound_filedrop',
      'fail',
      `未配置 LAB_DROP_DIR：${CAPABILITY_IMPACT.inbound_filedrop}`,
      ['LAB_DROP_DIR'],
      CONFIG_ERROR_CODES.REQUIRED_MISSING,
    );
  }

  const exists = probe.exists(dir);
  if (exists.state === 'unknown') {
    return makeCheck(
      'filedrop.dir',
      '仪器导出文件投递目录',
      'inbound_filedrop',
      'warn',
      `投递目录 ${dir} 未能核对（${exists.reason}），请在主进程或命令行用同一套自检复核`,
      ['LAB_DROP_DIR'],
    );
  }
  if (!exists.value) {
    return makeCheck(
      'filedrop.dir',
      '仪器导出文件投递目录',
      'inbound_filedrop',
      'fail',
      `投递目录不存在：${dir} —— ${CAPABILITY_IMPACT.inbound_filedrop}`,
      ['LAB_DROP_DIR'],
      CONFIG_ERROR_CODES.REQUIRED_MISSING,
    );
  }

  const isDir = probe.isDirectory(dir);
  if (isDir.state === 'known' && !isDir.value) {
    return makeCheck(
      'filedrop.dir',
      '仪器导出文件投递目录',
      'inbound_filedrop',
      'fail',
      `投递路径不是目录：${dir} —— ${CAPABILITY_IMPACT.inbound_filedrop}`,
      ['LAB_DROP_DIR'],
      CONFIG_ERROR_CODES.VALUE_INVALID,
    );
  }

  return makeCheck(
    'filedrop.dir',
    '仪器导出文件投递目录',
    'inbound_filedrop',
    'pass',
    `投递目录可用：${dir}`,
    ['LAB_DROP_DIR'],
  );
}

/** 7. 院内危急值清单 */
function checkCriticalList({ resolved, probe }: CheckInput): DoctorCheck {
  const path = resolved.criticalList;
  if (!path) {
    return makeCheck(
      'critical.list',
      '院内危急值清单',
      'critical_list',
      'fail',
      `未配置 LAB_CRITICAL_LIST：${CAPABILITY_IMPACT.critical_list}`,
      ['LAB_CRITICAL_LIST'],
      CONFIG_ERROR_CODES.REQUIRED_MISSING,
    );
  }

  const exists = probe.exists(path);
  if (exists.state === 'unknown') {
    return makeCheck(
      'critical.list',
      '院内危急值清单',
      'critical_list',
      'warn',
      `清单 ${path} 未能核对（${exists.reason}），请在主进程或命令行用同一套自检复核`,
      ['LAB_CRITICAL_LIST'],
    );
  }
  if (!exists.value) {
    return makeCheck(
      'critical.list',
      '院内危急值清单',
      'critical_list',
      'fail',
      `清单文件不存在：${path} —— ${CAPABILITY_IMPACT.critical_list}`,
      ['LAB_CRITICAL_LIST'],
      CONFIG_ERROR_CODES.REQUIRED_MISSING,
    );
  }

  const content = probe.readText(path);
  if (content.state === 'unknown') {
    return makeCheck(
      'critical.list',
      '院内危急值清单',
      'critical_list',
      'warn',
      `清单 ${path} 存在，但内容未能核对（${content.reason}）`,
      ['LAB_CRITICAL_LIST'],
    );
  }
  if (content.value === null) {
    return makeCheck(
      'critical.list',
      '院内危急值清单',
      'critical_list',
      'fail',
      `清单文件读不出来：${path} —— ${CAPABILITY_IMPACT.critical_list}`,
      ['LAB_CRITICAL_LIST'],
      CONFIG_ERROR_CODES.VALUE_INVALID,
    );
  }
  if (!looksLikeCriticalList(content.value)) {
    return makeCheck(
      'critical.list',
      '院内危急值清单',
      'critical_list',
      'fail',
      `清单读得出来但看不出表头（缺「项目」或「危急值」列）：${path} —— ${CAPABILITY_IMPACT.critical_list}`,
      ['LAB_CRITICAL_LIST'],
      CONFIG_ERROR_CODES.VALUE_INVALID,
    );
  }
  const lines = content.value.split(/\r\n|\r|\n/).filter((line) => line.trim() !== '').length;
  return makeCheck(
    'critical.list',
    '院内危急值清单',
    'critical_list',
    'pass',
    `清单可读：${path}（${lines} 行）`,
    ['LAB_CRITICAL_LIST'],
  );
}

/** 8. 失败归因模型网关 */
function checkModel({ resolved }: CheckInput): DoctorCheck {
  const missing: string[] = [];
  if (!resolved.modelBaseUrl) missing.push('MODEL_BASE_URL');
  if (!resolved.modelName) missing.push('MODEL_NAME');

  if (missing.length > 0) {
    return makeCheck(
      'model.gateway',
      '失败归因模型网关',
      'model_attribution',
      'fail',
      `缺少 ${missing.join('、')}：${CAPABILITY_IMPACT.model_attribution}`,
      missing,
      CONFIG_ERROR_CODES.REQUIRED_MISSING,
    );
  }
  const host = hostOf(resolved.modelBaseUrl);
  return makeCheck(
    'model.gateway',
    '失败归因模型网关',
    'model_attribution',
    'pass',
    `归因走 ${host || resolved.modelBaseUrl} 的 ${resolved.modelName}`,
    ['MODEL_BASE_URL', 'MODEL_NAME'],
  );
}

/** 9. 回传与流控参数 */
function checkRuntimeParams({ resolved }: CheckInput): DoctorCheck {
  const problems: string[] = [];
  if (!(resolved.outboundTimeoutMs > 0)) problems.push('出站超时');
  if (!(resolved.maxAttempts >= 1)) problems.push('最大尝试次数');
  if (resolved.outboundRetryBaseMs < 0) problems.push('退避基数');
  if (resolved.concurrencyPerAnalyzer < 0) problems.push('单机在途上限');

  if (problems.length > 0) {
    return makeCheck(
      'runtime.params',
      '回传与流控参数',
      'runtime',
      'fail',
      `${problems.join('、')} 取值非法，已按默认值兜底`,
      [
        'LAB_OUTBOUND_TIMEOUT_MS',
        'LAB_MAX_ATTEMPTS',
        'LAB_OUTBOUND_RETRY_BASE_MS',
        'LAB_CONCURRENCY_PER_ANALYZER',
      ],
      CONFIG_ERROR_CODES.VALUE_INVALID,
    );
  }
  return makeCheck(
    'runtime.params',
    '回传与流控参数',
    'runtime',
    'pass',
    `出站超时 ${resolved.outboundTimeoutMs}ms · 最多尝试 ${resolved.maxAttempts} 次 · 单机在途 ${resolved.concurrencyPerAnalyzer} 条`,
    [
      'LAB_OUTBOUND_TIMEOUT_MS',
      'LAB_MAX_ATTEMPTS',
      'LAB_OUTBOUND_RETRY_BASE_MS',
      'LAB_CONCURRENCY_PER_ANALYZER',
    ],
  );
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

/**
 * 跑一遍自检。
 *
 * 检查项与判定口径都在本文件里 —— 界面「连接配置」页的「自检」按钮
 * 与 CLI `doctor` 调的是**同一个函数**，只是传入的探测器不同
 * （渲染进程探测不到文件，Node 侧探得到）。
 *
 * @param resolved 配置解析结果（任务 16 的 `resolveEnv`）
 * @param runtime 运行期实际参数（任务 16 的 `toRuntimeConfig`）
 * @param probe 文件系统探测器
 * @param now 报告生成时刻（ISO 8601，便于复现）
 */
export function runDoctor(
  resolved: ResolvedEnv,
  runtime: RuntimeConfig,
  probe: DoctorProbe,
  now: string,
): DoctorReport {
  const input: CheckInput = { resolved, runtime, probe };

  const checks: DoctorCheck[] = [
    checkOutboundConfig(input),
    checkOutboundEndpoint(input),
    checkHisHttp(input),
    checkHisSql(input),
    checkMllp(input),
    checkFileDrop(input),
    checkCriticalList(input),
    checkModel(input),
    checkRuntimeParams(input),
  ];

  return {
    at: now,
    checks,
    passed: checks.filter((check) => check.status === 'pass').length,
    failed: checks.filter((check) => check.status === 'fail').length,
    warned: checks.filter((check) => check.status === 'warn').length,
  };
}

/** 检查项的中文状态名 */
export const DOCTOR_STATUS_LABELS: Record<DoctorStatus, string> = {
  pass: '通过',
  fail: '不通过',
  warn: '未核对',
};

/** 能力块中文名（含 `runtime` 这一非对接类） */
export function doctorCapabilityLabel(capability: ConfigCapability | 'runtime'): string {
  if (capability === 'runtime') return '运行期参数';
  return CAPABILITY_LABELS[capability];
}
