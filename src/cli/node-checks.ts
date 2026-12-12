/**
 * 自检的**连通性**那一半（Node 侧）—— 只有命令行与主进程跑得起来。
 *
 * `src/config/doctor.ts` 收的是「配没配对」：变量位齐不齐、地址派不派生得出来、
 * 清单文件在不在。那一半渲染进程也能跑（探测不到文件就说「未核对」）。
 *
 * 这一份收的是「配对了能不能用」：
 *
 * - 采集口端口有没有人监听（前置机推不推得进来）；
 * - 投递目录能不能写（仪器导出的表落不落得下去）；
 * - LIS / HIS / 模型端点的 TCP 端口通不通；
 * - 视图协议那条路的驱动在不在（不在就明说「请改用 HTTP 协议」）。
 *
 * 为什么要拆成两层：界面那份**不能**假装探到了网络。
 * 渲染进程里发一个 TCP 连接再回一句「通过」，那是骗人 ——
 * 所以界面只跑配置那一半，连通性这一半只有主进程与 CLI 跑。
 *
 * 探测一律**无副作用**：只做 TCP 连接与文件权限查询，不发写请求。
 * 自检是在生产环境跑的，它不该为了「证明自己活着」而往 LIS 上打一条结果。
 */
import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';

import {
  type DoctorCheck,
  type DoctorStatus,
} from '../config/doctor.ts';
import { nodeProbe } from '../config/doctor-node.ts';
import {
  CLI_ERROR_CODES,
  HIS_SQL_ERROR_CODES,
} from '../core/codes.ts';
import {
  DRIVER_MISSING_HINT,
  loadOracleDriver,
} from '../adapters/his/sql-executor.ts';
import { probeMllpEndpoint, type MllpProbeResult } from '../adapters/hl7/mllp.ts';
import type { ResolvedEnv } from '../config/env.ts';
import type { RuntimeConfig } from '../config/runtime.ts';

/* ------------------------------------------------------------------ *
 * 探测结果
 * ------------------------------------------------------------------ */

/** TCP 端口探测结果 */
export interface TcpProbeResult {
  ok: boolean;
  host: string;
  port: number;
  /** 失败时的错误码 */
  error_code: string | null;
  /** 中文说明 */
  message: string;
}

/** 目录可写探测结果 */
export interface DirWritableResult {
  ok: boolean;
  /** 目录不存在 */
  exists: boolean;
  /** 是不是目录 */
  is_directory: boolean;
  /** 能不能写 */
  writable: boolean;
  error_code: string | null;
  message: string;
}

/** 驱动探测结果 */
export interface DriverProbeResult {
  ok: boolean;
  error_code: string | null;
  message: string;
}

/* ------------------------------------------------------------------ *
 * 默认探测器
 * ------------------------------------------------------------------ */

/**
 * TCP 端口探测。
 *
 * 只连一次、只做握手，**不发任何应用层数据** —— 对着 LIS 打一个
 * 「连接成功但没有请求」的连接，服务端日志里就是一条无意义的连接记录。
 */
export function probeTcpEndpoint(
  host: string,
  port: number,
  timeoutMs = 2_000,
): Promise<TcpProbeResult> {
  return new Promise<TcpProbeResult>((resolve) => {
    let settled = false;
    const socket = createConnection({ host, port });

    const finish = (result: TcpProbeResult): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs, () => {
      finish({
        ok: false,
        host,
        port,
        error_code: CLI_ERROR_CODES.ENDPOINT_TIMEOUT,
        message: `连接 ${host}:${port} 超时（${timeoutMs}ms）：链路不通或对方没起`,
      });
    });

    socket.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        host,
        port,
        error_code: CLI_ERROR_CODES.ENDPOINT_UNREACHABLE,
        message: `连不上 ${host}:${port}：${error.message}（端口没人监听，或被防火墙拦了）`,
      });
    });

    socket.on('connect', () => {
      finish({
        ok: true,
        host,
        port,
        error_code: null,
        message: `${host}:${port} 可达`,
      });
    });
  });
}

/** 从 URL 里取主机与端口；取不到返回 null */
export function endpointOf(url: string): { host: string; port: number } | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    if (!parsed.hostname || !Number.isInteger(port) || port <= 0) return null;
    return { host: parsed.hostname, port };
  } catch {
    return null;
  }
}

/** 目录可写探测 */
export function probeDropDir(dir: string): DirWritableResult {
  if (!dir) {
    return {
      ok: false,
      exists: false,
      is_directory: false,
      writable: false,
      error_code: CLI_ERROR_CODES.DROP_DIR_MISSING,
      message: '未配置投递目录',
    };
  }
  if (!existsSync(dir)) {
    return {
      ok: false,
      exists: false,
      is_directory: false,
      writable: false,
      error_code: CLI_ERROR_CODES.DROP_DIR_MISSING,
      message: `投递目录不存在：${dir}`,
    };
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(dir).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    return {
      ok: false,
      exists: true,
      is_directory: false,
      writable: false,
      error_code: CLI_ERROR_CODES.DROP_DIR_NOT_WRITABLE,
      message: `投递路径不是目录：${dir}`,
    };
  }
  try {
    accessSync(dir, fsConstants.W_OK);
  } catch {
    return {
      ok: false,
      exists: true,
      is_directory: true,
      writable: false,
      error_code: CLI_ERROR_CODES.DROP_DIR_NOT_WRITABLE,
      message: `投递目录不可写：${dir}（仪器导出的表落不下去）`,
    };
  }
  return {
    ok: true,
    exists: true,
    is_directory: true,
    writable: true,
    error_code: null,
    message: `投递目录可写：${dir}`,
  };
}

/**
 * 数据库驱动探测。
 *
 * 驱动放在 `optionalDependencies` 里，装不上也不该让 `npm install` 失败 ——
 * 但**装不上必须说清楚**，否则现场只知道「查不到申请单」，不知道该改用 HTTP 协议。
 *
 * 这里复用 `loadOracleDriver`（取数适配层那份），不另写一套加载逻辑：
 * 视图查询与驱动探测必须对「驱动算不算装上了」有同一个答案。
 */
export async function probeSqlDriver(): Promise<DriverProbeResult> {
  try {
    await loadOracleDriver();
    return {
      ok: true,
      error_code: null,
      message: '视图协议驱动可用（oracledb thin 模式）',
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error_code: HIS_SQL_ERROR_CODES.DRIVER_MISSING,
      message: detail.includes(DRIVER_MISSING_HINT)
        ? detail
        : `数据库驱动没装：${DRIVER_MISSING_HINT}（${detail}）`,
    };
  }
}

/* ------------------------------------------------------------------ *
 * 检查项生成
 * ------------------------------------------------------------------ */

/** 探测器集合（可注入，便于测试不真连网络） */
export interface NodeProbeSet {
  tcp: (host: string, port: number, timeoutMs: number) => Promise<TcpProbeResult>;
  mllp: (host: string, port: number, timeoutMs: number) => Promise<MllpProbeResult>;
  dir: (dir: string) => DirWritableResult;
  driver: () => Promise<DriverProbeResult>;
}

/** 默认探测器（真连） */
export const DEFAULT_NODE_PROBES: NodeProbeSet = {
  tcp: probeTcpEndpoint,
  mllp: (host, port, timeoutMs) => probeMllpEndpoint(host, port, { timeoutMs }),
  dir: probeDropDir,
  driver: probeSqlDriver,
};

/** 连通性自检参数 */
export interface NodeCheckOptions {
  /** 探测超时（毫秒） */
  timeoutMs?: number;
  /** 探测器集合（测试可替换） */
  probes?: NodeProbeSet;
}

function makeCheck(
  id: string,
  label: string,
  capability: string,
  status: DoctorStatus,
  detail: string,
  keys: string[],
  errorCode: string | null,
): DoctorCheck {
  return {
    id,
    label,
    capability: capability as DoctorCheck['capability'],
    status,
    detail,
    keys,
    error_code: errorCode,
  };
}

/**
 * 跑一遍连通性自检。
 *
 * 返回的检查项**追加**在配置自检之后 —— 顺序按「先看配没配对，再看通不通」，
 * 与组长排查的顺序一致：先补变量，再找网络。
 *
 * 三条纪律：
 *
 * 1. **没配的就不报不通过** —— HIS 走 HTTP 协议时，视图协议那一条要写「当前用 HTTP 协议」，
 *    而不是判它失败；
 * 2. **区分「对方没起」与「链路不通」** —— 前者等对方，后者找信息科；
 * 3. **不发起任何写请求** —— 自检是只读的。
 */
export async function runNodeChecks(
  resolved: ResolvedEnv,
  runtime: RuntimeConfig,
  options: NodeCheckOptions = {},
): Promise<DoctorCheck[]> {
  const timeoutMs = options.timeoutMs ?? 2_000;
  const probes = options.probes ?? DEFAULT_NODE_PROBES;
  const checks: DoctorCheck[] = [];

  /* ---- 1. 采集口端口 ---- */
  const mllp = await probes.mllp(runtime.mllp.host, runtime.mllp.port, timeoutMs);
  checks.push(
    makeCheck(
      'mllp.port',
      '采集口端口可达性',
      'inbound_mllp',
      mllp.ok ? 'pass' : 'fail',
      mllp.ok
        ? `前置机推来的报文进得来：${runtime.mllp.host}:${runtime.mllp.port}`
        : mllp.message,
      ['MLLP_BIND_HOST', 'MLLP_BIND_PORT'],
      mllp.ok ? null : (mllp.error_code ?? CLI_ERROR_CODES.MLLP_UNAVAILABLE),
    ),
  );

  /* ---- 2. 投递目录可写 ---- */
  const dir = probes.dir(resolved.dropDir);
  checks.push(
    makeCheck(
      'filedrop.writable',
      '投递目录可写性',
      'inbound_filedrop',
      dir.ok ? 'pass' : 'fail',
      dir.message,
      ['LAB_DROP_DIR'],
      dir.error_code,
    ),
  );

  /* ---- 3. LIS 端点 ---- */
  const lis = endpointOf(runtime.outbound.resultsUrl);
  if (!runtime.outbound.baseUrl) {
    checks.push(
      makeCheck(
        'lis.endpoint',
        'LIS 写回端点可达性',
        'outbound_lis',
        'fail',
        '未配置 LAB_LIS_BASE_URL，写回地址派生不出来',
        ['LAB_LIS_BASE_URL'],
        CLI_ERROR_CODES.CONFIG_INCOMPLETE,
      ),
    );
  } else if (!lis) {
    checks.push(
      makeCheck(
        'lis.endpoint',
        'LIS 写回端点可达性',
        'outbound_lis',
        'fail',
        `地址解析不出来：${runtime.outbound.resultsUrl}`,
        ['LAB_LIS_BASE_URL'],
        CLI_ERROR_CODES.INVALID_OPTION,
      ),
    );
  } else {
    const probe = await probes.tcp(lis.host, lis.port, timeoutMs);
    checks.push(
      makeCheck(
        'lis.endpoint',
        'LIS 写回端点可达性',
        'outbound_lis',
        probe.ok ? 'pass' : 'fail',
        probe.ok ? `LIS 端点可达：${lis.host}:${lis.port}` : probe.message,
        ['LAB_LIS_BASE_URL'],
        probe.error_code,
      ),
    );
  }

  /* ---- 4. HIS 端点 + 当前可用协议 ---- */
  const hisEndpoint = endpointOf(runtime.hisHttp.ordersUrl);
  if (!runtime.hisHttp.baseUrl && !runtime.hisSql.connectString) {
    checks.push(
      makeCheck(
        'his.endpoint',
        'HIS 申请单查询端点可达性',
        'inbound_his_http',
        'fail',
        'HTTP 与视图两种协议都没配：查不到申请单，绑定三元组只能靠报文里的字段',
        ['LAB_HIS_BASE_URL', 'LAB_SQL_CONNECT_STRING'],
        CLI_ERROR_CODES.CONFIG_INCOMPLETE,
      ),
    );
  } else if (runtime.hisHttp.baseUrl) {
    if (!hisEndpoint) {
      checks.push(
        makeCheck(
          'his.endpoint',
          'HIS 申请单查询端点可达性',
          'inbound_his_http',
          'fail',
          `地址解析不出来：${runtime.hisHttp.ordersUrl}`,
          ['LAB_HIS_BASE_URL'],
          CLI_ERROR_CODES.INVALID_OPTION,
        ),
      );
    } else {
      const probe = await probes.tcp(hisEndpoint.host, hisEndpoint.port, timeoutMs);
      checks.push(
        makeCheck(
          'his.endpoint',
          'HIS 申请单查询端点可达性',
          'inbound_his_http',
          probe.ok ? 'pass' : 'fail',
          probe.ok
            ? `HIS 端点可达：${hisEndpoint.host}:${hisEndpoint.port}（当前用 HTTP 协议查申请单）`
            : probe.message,
          ['LAB_HIS_BASE_URL'],
          probe.error_code,
        ),
      );
    }
  } else {
    // 只配了视图协议：HTTP 那条不适用，如实说明，不判失败
    checks.push(
      makeCheck(
        'his.endpoint',
        'HIS 申请单查询端点可达性',
        'inbound_his_http',
        'pass',
        '当前用只读数据库视图查申请单（HTTP 协议未配置，不适用）',
        ['LAB_HIS_BASE_URL'],
        null,
      ),
    );
  }

  /* ---- 5. 视图协议驱动 ---- */
  if (!runtime.hisSql.connectString) {
    checks.push(
      makeCheck(
        'his.sql.driver',
        '视图协议可用性',
        'inbound_his_sql',
        'pass',
        '未配置只读视图（当前走 HTTP 协议查申请单），视图协议不适用',
        ['LAB_SQL_CONNECT_STRING'],
        null,
      ),
    );
  } else {
    const driver = await probes.driver();
    checks.push(
      makeCheck(
        'his.sql.driver',
        '视图协议可用性',
        'inbound_his_sql',
        driver.ok ? 'pass' : 'fail',
        driver.ok
          ? `视图协议可用：${driver.message}（视图 ${runtime.hisSql.view}）`
          : `${driver.message} —— 已配只读视图却查不了申请单`,
        ['LAB_SQL_CONNECT_STRING', 'LAB_SQL_USER'],
        driver.error_code,
      ),
    );
  }

  /* ---- 6. 模型端点 ---- */
  const modelEndpoint = endpointOf(runtime.model.baseUrl);
  if (!runtime.model.baseUrl) {
    checks.push(
      makeCheck(
        'model.endpoint',
        '失败归因模型端点可达性',
        'model_attribution',
        'fail',
        '未配置 MODEL_BASE_URL：失败归因降级为「未归因（模型不可达）」',
        ['MODEL_BASE_URL'],
        CLI_ERROR_CODES.CONFIG_INCOMPLETE,
      ),
    );
  } else if (!modelEndpoint) {
    checks.push(
      makeCheck(
        'model.endpoint',
        '失败归因模型端点可达性',
        'model_attribution',
        'fail',
        `地址解析不出来：${runtime.model.baseUrl}`,
        ['MODEL_BASE_URL'],
        CLI_ERROR_CODES.INVALID_OPTION,
      ),
    );
  } else {
    const probe = await probes.tcp(modelEndpoint.host, modelEndpoint.port, timeoutMs);
    checks.push(
      makeCheck(
        'model.endpoint',
        '失败归因模型端点可达性',
        'model_attribution',
        probe.ok ? 'pass' : 'fail',
        probe.ok
          ? `模型端点可达：${modelEndpoint.host}:${modelEndpoint.port}`
          : `${probe.message} —— 失败归因会降级为「未归因（模型不可达）」`,
        ['MODEL_BASE_URL'],
        probe.error_code,
      ),
    );
  }

  return checks;
}

/** 把配置自检与连通性自检合成一份报告 */
export function mergeDoctorReports(
  base: { at: string; checks: DoctorCheck[]; passed: number; failed: number; warned: number },
  extra: DoctorCheck[],
): { at: string; checks: DoctorCheck[]; passed: number; failed: number; warned: number } {
  const checks = [...base.checks, ...extra];
  return {
    at: base.at,
    checks,
    passed: checks.filter((check) => check.status === 'pass').length,
    failed: checks.filter((check) => check.status === 'fail').length,
    warned: checks.filter((check) => check.status === 'warn').length,
  };
}

/** Node 侧文件系统探测（供上层组装用） */
export { nodeProbe };
