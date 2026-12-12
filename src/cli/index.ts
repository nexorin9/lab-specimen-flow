#!/usr/bin/env node
/**
 * 运维通道（CLI）—— 四个子命令：**doctor / replay / export / bench**。
 *
 *   npm run cli -- doctor            配置与连通性自检（逐项通过 / 不通过 + 错误码）
 *   npm run cli -- doctor --json     同上，输出 JSON（信息科在 CI 里跑）
 *   npm run cli -- replay            列出待人工处理的条目（只读）
 *   npm run cli -- replay --key <幂等键>   重放这一条写回
 *   npm run cli -- export            导出《标本流转异常清单》与交接班摘要草稿
 *   npm run cli -- bench             跑一次基准：投递材料 → 判定 → 出清单的真实耗时
 *
 * **定位**：CLI 是运维与排障通道，**不是主入口**。
 * 现场岗位（技术组长、质控岗）不碰终端，他们用桌面应用；
 * 信息科在服务器上排障、跑无人值守跑批时才用这四条命令。
 *
 * 三条纪律：
 *
 * 1. **CLI 与界面共用同一批模块** —— 配置解析、自检、导出、判定、重放
 *    全部复用界面那一份，**不另写一套逻辑**。两处各写一份，
 *    「界面上看到的」与「命令行跑出来的」迟早对不上，而这张表是要贴进交班记录的；
 * 2. **所有子命令支持 `--json`** —— 信息科的巡检脚本要按错误码聚合，
 *    人读的表格机器读不了；
 * 3. **退出码语义统一** —— 0 = 通过 / 成功；1 = 有失败项 / 命令未成功。
 *    CI 里 `npm run cli -- doctor --json` 的退出码就是巡检结论。
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  runDoctor,
  type DoctorCheck,
} from '../config/doctor.ts';
import { nodeProbe } from '../config/doctor-node.ts';
import { resolveEnv } from '../config/env.ts';
import { toRuntimeConfig } from '../config/runtime.ts';
import { CLI_ERROR_CODES } from '../core/codes.ts';
import { RunStore } from '../engine/store.ts';
import { RunLogger } from '../engine/logger.ts';
import { OutboundClient, type FetchLike } from '../outbound/client.ts';
import { buildManualQueue, replayFailedWriteback } from '../outbound/replay.ts';

import {
  exportCommandHelp,
  parseExportArgs,
  printExportResult,
  runExportCommand,
} from './export-command.ts';
import {
  benchCommandHelp,
  parseBenchArgs,
  printBenchResult,
  runBenchCommand,
} from './bench-command.ts';
import {
  mergeDoctorReports,
  runNodeChecks,
  type NodeProbeSet,
} from './node-checks.ts';

/* ------------------------------------------------------------------ *
 * 依赖注入（测试用真实替身，产品代码不分支）
 * ------------------------------------------------------------------ */

/** CLI 依赖：环境变量、探测器、外发实现、输出 */
export interface CliDeps {
  /** 环境变量（默认 `process.env`） */
  env?: Record<string, string | undefined>;
  /** 连通性探测器（默认真连） */
  probes?: NodeProbeSet;
  /** 时钟（默认本机时钟） */
  now?: () => string;
  /** 出站 fetch 实现（测试替身只用在这一层） */
  fetchImpl?: FetchLike;
  /** 退避等待（测试里不真睡） */
  sleep?: (ms: number) => Promise<void>;
  /** 输出（默认写终端） */
  write?: (line: string) => void;
}

/** CLI 运行结果 */
export interface CliResult {
  /** 退出码：0 通过 / 成功；1 有失败项 */
  exit_code: number;
  /** 终端输出行 */
  output: string[];
  /** 结构化结果（`--json` 时也是它） */
  payload: unknown;
}

/** 顶层帮助 */
export function cliHelp(): string {
  return [
    '检验标本流转与回传系统 · 运维通道（CLI）',
    '',
    '用法：',
    '  npm run cli -- <子命令> [参数]',
    '',
    '子命令：',
    '  doctor    配置与连通性自检：逐项列出通过 / 不通过与错误码',
    '  replay    按幂等键重放失败写回（幂等兜底，绝不产生第二次写回）',
    '  export    导出《标本流转异常清单》与交接班摘要草稿',
    '  bench     跑一次基准：投递材料 → 判定 → 出清单的真实耗时',
    '',
    '通用参数：',
    '  --json    输出 JSON（便于信息科在 CI 里跑）',
    '  --help    看这条命令的详细参数',
    '',
    '退出码：',
    '  0  通过 / 成功',
    '  1  有失败项 / 命令未执行成功',
    '',
    '说明：CLI 是运维与排障通道，现场岗位用桌面应用，不开终端。',
  ].join('\n');
}

/* ------------------------------------------------------------------ *
 * doctor
 * ------------------------------------------------------------------ */

/** doctor 子命令的参数 */
export interface DoctorCommandOptions {
  /** 探测超时（毫秒） */
  timeoutMs: number;
}

/** 解析 doctor 参数 */
export function parseDoctorArgs(argv: string[]): {
  options: DoctorCommandOptions;
  error: string | null;
} {
  const options: DoctorCommandOptions = { timeoutMs: 2_000 };
  let error: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const equals = arg.indexOf('=');
    const flag = equals > 0 ? arg.slice(0, equals) : arg;
    const inline = equals > 0 ? arg.slice(equals + 1) : null;

    if (flag !== '--timeout-ms') continue;

    const raw = inline ?? argv[index + 1] ?? '';
    if (inline === null) index += 1;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
      error = `--timeout-ms 要一个正数毫秒，收到「${raw}」`;
      break;
    }
    options.timeoutMs = value;
  }

  return { options, error };
}

/** doctor 子命令的输出（结构化） */
export interface DoctorCommandPayload {
  command: 'doctor';
  at: string;
  checks: DoctorCheck[];
  passed: number;
  failed: number;
  warned: number;
}

function printDoctor(checks: DoctorCheck[], write: (line: string) => void): void {
  const mark: Record<string, string> = { pass: '通过', fail: '不通过', warn: '未核对' };
  write('标本流转 · 配置与连通性自检');
  for (const check of checks) {
    const code = check.error_code ? ` [${check.error_code}]` : '';
    write(`  ${mark[check.status]}  ${check.label}${code}`);
    write(`        ${check.detail}`);
  }
  const failed = checks.filter((check) => check.status === 'fail').length;
  const warned = checks.filter((check) => check.status === 'warn').length;
  const passed = checks.filter((check) => check.status === 'pass').length;
  write(`  合计  ${passed} 项通过 · ${failed} 项不通过 · ${warned} 项未核对`);
  if (failed > 0) {
    write('  提示  不通过项按「该找谁」分组：配置类找信息科，连通性类先看对方起没起。');
  }
}

/** doctor 自检（可注入探测器，测试不真连网络） */
export async function runDoctorCommand(
  deps: CliDeps,
  timeoutMs: number,
): Promise<{ payload: DoctorCommandPayload; exit_code: number }> {
  const now = deps.now?.() ?? new Date().toISOString();
  const resolved = resolveEnv(deps.env ?? process.env);
  const runtime = toRuntimeConfig(resolved);

  const base = runDoctor(resolved, runtime, nodeProbe(), now);
  const extra = await runNodeChecks(resolved, runtime, {
    timeoutMs,
    ...(deps.probes ? { probes: deps.probes } : {}),
  });
  const report = mergeDoctorReports(base, extra);

  return {
    payload: {
      command: 'doctor',
      at: report.at,
      checks: report.checks,
      passed: report.passed,
      failed: report.failed,
      warned: report.warned,
    },
    exit_code: report.failed > 0 ? 1 : 0,
  };
}

/* ------------------------------------------------------------------ *
 * replay
 * ------------------------------------------------------------------ */

/** replay 子命令的参数 */
export interface ReplayCommandOptions {
  /** 事件流目录 */
  dataDir: string;
  /** 幂等键 */
  key: string | null;
  /** 重放发起人 */
  replayedBy: string;
  /** 按仪器筛（列表模式） */
  analyzer: string | null;
}

/** replay 子命令的输出（结构化） */
export interface ReplayCommandPayload {
  command: 'replay';
  /** 待人工处理的条目 */
  queue: Array<{
    run_id: string;
    specimen_no: string;
    analyzer_id: string;
    idempotency_key: string;
    error_code: string;
    error_bucket_label: string;
    attempts: number;
    failed_at: string;
    replayable: boolean;
    hint: string;
  }>;
  /** 单条重放的结果 */
  outcome: {
    replayed: boolean;
    skipped: boolean;
    success: boolean;
    receipt_no: string | null;
    error_code: string | null;
    state: string;
    blocked_reason: string | null;
    blocked_error_code: string | null;
  } | null;
}

/** 解析 replay 参数 */
export function parseReplayArgs(argv: string[]): {
  options: ReplayCommandOptions;
  error: string | null;
} {
  const options: ReplayCommandOptions = {
    dataDir: 'data/store',
    key: null,
    replayedBy: '',
    analyzer: null,
  };
  let error: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const equals = arg.indexOf('=');
    const flag = equals > 0 ? arg.slice(0, equals) : arg;
    const inline = equals > 0 ? arg.slice(equals + 1) : null;

    const take = (): string => {
      if (inline !== null) return inline;
      const value = argv[index + 1] ?? '';
      index += 1;
      return value;
    };

    switch (flag) {
      case '--data-dir':
        options.dataDir = take();
        break;
      case '--key':
      case '-k':
        options.key = take();
        break;
      case '--replayed-by':
        options.replayedBy = take();
        break;
      case '--analyzer':
        options.analyzer = take();
        break;
      default:
        break;
    }
  }

  return { options, error };
}

/** replay 帮助 */
export function replayCommandHelp(): string {
  return [
    '按幂等键重放失败写回',
    '',
    '  --key <幂等键>      要重放的那一条（幂等键 = 标本号:结果版本）',
    '  --data-dir <dir>    事件流目录（默认 data/store）',
    '  --replayed-by <工号> 重放发起人，进事件流留痕',
    '  --analyzer <id>     按仪器筛待人工处理队列（列表模式）',
    '',
    '不给 --key 时是**只读列表**：列出待人工处理的条目与幂等键，不发任何请求。',
    '重放按当初失败的那份请求原样重发，且**绝不产生第二次写回**（幂等台账兜底）。',
  ].join('\n');
}

/** 跑 replay 子命令 */
export async function runReplayCommand(
  deps: CliDeps,
  options: ReplayCommandOptions,
): Promise<{ payload: ReplayCommandPayload; exit_code: number }> {
  const dataDir = resolve(options.dataDir);
  const store = new RunStore({ rootDir: dataDir });
  store.restore();

  const filter = options.analyzer ? { analyzer_id: options.analyzer } : {};
  const queue = buildManualQueue(store, filter);

  const payload: ReplayCommandPayload = {
    command: 'replay',
    queue: queue.map((item) => ({
      run_id: item.run_id,
      specimen_no: item.specimen_no,
      analyzer_id: item.analyzer_id,
      idempotency_key: item.idempotency_key,
      error_code: item.error_code,
      error_bucket_label: item.error_bucket_label,
      attempts: item.attempts,
      failed_at: item.failed_at,
      replayable: item.replayable,
      hint: item.hint,
    })),
    outcome: null,
  };

  // 只读列表模式：不带 --key 就不发任何请求
  if (!options.key) {
    return { payload, exit_code: 0 };
  }

  const resolved = resolveEnv(deps.env ?? process.env);
  const runtime = toRuntimeConfig(resolved);
  if (!runtime.outbound.baseUrl) {
    payload.outcome = {
      replayed: false,
      skipped: false,
      success: false,
      receipt_no: null,
      error_code: CLI_ERROR_CODES.CONFIG_INCOMPLETE,
      state: '待人工处理',
      blocked_reason: '未配置 LAB_LIS_BASE_URL，写回请求发不出去（需信息科补齐）',
      blocked_error_code: CLI_ERROR_CODES.CONFIG_INCOMPLETE,
    };
    return { payload, exit_code: 1 };
  }

  const client = new OutboundClient({
    baseUrl: runtime.outbound.baseUrl,
    ...(runtime.outbound.apiKey ? { apiKey: runtime.outbound.apiKey } : {}),
    timeoutMs: runtime.outbound.timeoutMs,
    maxAttempts: runtime.outbound.maxAttempts,
    retryBaseMs: runtime.outbound.retryBaseMs,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
  });
  const logger = new RunLogger({ rootDir: dataDir });

  const outcome = await replayFailedWriteback(
    {
      client,
      store,
      logger,
      ...(options.replayedBy ? { replayed_by: options.replayedBy } : {}),
    },
    options.key,
  );

  payload.outcome = {
    replayed: outcome.replayed,
    skipped: outcome.skipped,
    success: outcome.success,
    receipt_no: outcome.receipt_no,
    error_code: outcome.error_code,
    state: outcome.state,
    blocked_reason: outcome.blocked_reason,
    blocked_error_code: outcome.blocked_error_code,
  };

  // 被幂等拦下（已经写回过）不算失败 —— 那正是「不重复写回」要的结果
  const exitCode = outcome.success || outcome.skipped ? 0 : 1;
  return { payload, exit_code: exitCode };
}

/** 打印 replay 结果 */
export function printReplay(payload: ReplayCommandPayload, write: (line: string) => void): void {
  write('标本流转 · 失败写回重放');
  write(`  待人工处理  ${payload.queue.length} 条`);
  for (const item of payload.queue.slice(0, 10)) {
    write(
      `    · ${item.specimen_no} · ${item.analyzer_id} · ${item.error_bucket_label} · 重试 ${item.attempts} 次 · ${item.error_code}`,
    );
    write(`      幂等键 ${item.idempotency_key}${item.replayable ? '' : '（不可重放：没留存的请求体）'}`);
  }
  if (payload.queue.length > 10) {
    write(`    …… 其余 ${payload.queue.length - 10} 条见 --json 输出`);
  }

  if (!payload.outcome) {
    write('  说明  只读列表，未发任何请求。要重放某一条请加 --key <幂等键>。');
    return;
  }

  const outcome = payload.outcome;
  if (outcome.skipped) {
    write(`  结果  已写回过，幂等拦下（回执 ${outcome.receipt_no ?? '无'}），未发起第二次外发`);
    return;
  }
  if (outcome.blocked_reason) {
    write(`  结果  未重放：${outcome.blocked_reason}${outcome.blocked_error_code ? ` [${outcome.blocked_error_code}]` : ''}`);
    return;
  }
  write(
    `  结果  ${outcome.success ? '写回成功' : '写回失败'} · 状态 ${outcome.state} · 回执 ${outcome.receipt_no ?? '无'}${outcome.error_code ? ` · ${outcome.error_code}` : ''}`,
  );
}

/* ------------------------------------------------------------------ *
 * 总入口
 * ------------------------------------------------------------------ */

/**
 * 跑 CLI。
 *
 * 返回退出码与输出，**不直接写终端也不直接改 `process.exitCode`** ——
 * 那一层留给 `main()`，测试就能直接调这一个函数断言行为。
 */
export async function runCli(argv: string[], deps: CliDeps = {}): Promise<CliResult> {
  const output: string[] = [];
  const write = deps.write ?? ((line: string) => output.push(line));

  const args = argv.filter((arg) => arg !== '--json');
  const json = argv.includes('--json');

  // ---- 无子命令 / 帮助 ----
  const first = args[0];
  if (!first || first === '--help' || first === '-h' || first === 'help') {
    write(cliHelp());
    return { exit_code: first ? 0 : 1, output, payload: { command: 'help', help: cliHelp() } };
  }

  const rest = args.slice(1);
  const wantsHelp = rest.includes('--help') || rest.includes('-h');

  switch (first) {
    case 'doctor': {
      if (wantsHelp) {
        write(cliHelp());
        return { exit_code: 0, output, payload: { command: 'help', help: cliHelp() } };
      }
      const { options, error } = parseDoctorArgs(rest);
      if (error) {
        write(error);
        return { exit_code: 1, output, payload: { command: 'doctor', error } };
      }
      const result = await runDoctorCommand(deps, options.timeoutMs);
      if (json) {
        write(JSON.stringify(result.payload, null, 2));
      } else {
        printDoctor(result.payload.checks, write);
      }
      return { exit_code: result.exit_code, output, payload: result.payload };
    }

    case 'replay': {
      if (wantsHelp) {
        write(replayCommandHelp());
        return { exit_code: 0, output, payload: { command: 'help', help: replayCommandHelp() } };
      }
      const { options, error } = parseReplayArgs(rest);
      if (error) {
        write(error);
        return { exit_code: 1, output, payload: { command: 'replay', error } };
      }
      const result = await runReplayCommand(deps, options);
      if (json) {
        write(JSON.stringify(result.payload, null, 2));
      } else {
        printReplay(result.payload, write);
      }
      return { exit_code: result.exit_code, output, payload: result.payload };
    }

    case 'export': {
      if (wantsHelp) {
        write(exportCommandHelp());
        return { exit_code: 0, output, payload: { command: 'help', help: exportCommandHelp() } };
      }
      const { options, error } = parseExportArgs(rest);
      if (error) {
        write(error);
        return { exit_code: 1, output, payload: { command: 'export', error } };
      }
      try {
        const result = runExportCommand(options);
        if (json) {
          write(JSON.stringify(result, null, 2));
        } else {
          printExportResult(result, write);
        }
        return { exit_code: 0, output, payload: result };
      } catch (error) {
        const message = `导出失败：${(error as Error).message}`;
        write(message);
        return { exit_code: 1, output, payload: { command: 'export', error: message } };
      }
    }

    case 'bench': {
      if (wantsHelp) {
        write(benchCommandHelp());
        return { exit_code: 0, output, payload: { command: 'help', help: benchCommandHelp() } };
      }
      const { options, error } = parseBenchArgs(rest);
      if (error) {
        write(error);
        return { exit_code: 1, output, payload: { command: 'bench', error } };
      }
      try {
        const outcome = runBenchCommand(options);
        if (json) {
          write(JSON.stringify(outcome.result ?? { command: 'bench', delegated: true }, null, 2));
        } else if (outcome.result) {
          printBenchResult(outcome.result, outcome.message, write);
        } else {
          write(outcome.message);
        }
        return { exit_code: outcome.exit_code, output, payload: outcome.result };
      } catch (error) {
        const message = `基准跑不起来：${(error as Error).message}`;
        write(message);
        return { exit_code: 1, output, payload: { command: 'bench', error: message } };
      }
    }

    default: {
      const message = `不认识的子命令：${first}（可用：doctor / replay / export / bench）`;
      write(message);
      write(cliHelp());
      return {
        exit_code: 1,
        output,
        payload: { command: 'unknown', error: message, error_code: CLI_ERROR_CODES.UNKNOWN_COMMAND },
      };
    }
  }
}

/** 入口 */
async function main(): Promise<void> {
  const result = await runCli(process.argv.slice(2));
  for (const line of result.output) console.log(line);
  process.exitCode = result.exit_code;
}

// 直接执行时才跑（被 import 时不跑）
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  void main();
}
