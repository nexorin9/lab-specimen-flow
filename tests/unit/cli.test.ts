import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  cliHelp,
  parseDoctorArgs,
  parseReplayArgs,
  runCli,
  type CliDeps,
} from '../../src/cli/index.ts';
import {
  DEFAULT_NODE_PROBES,
  endpointOf,
  probeDropDir,
  probeSqlDriver,
  probeTcpEndpoint,
  type NodeProbeSet,
} from '../../src/cli/node-checks.ts';
import {
  defaultExportOptions,
  parseExportArgs,
  runExportCommand,
} from '../../src/cli/export-command.ts';
import {
  defaultBenchOptions,
  median,
  parseBenchArgs,
  runLocalBench,
} from '../../src/cli/bench-command.ts';
import { OutboundClient, type FetchLike, type HttpResponseLike } from '../../src/outbound/client.ts';
import { writebackResult } from '../../src/outbound/results.ts';
import { idempotencyKey } from '../../src/core/ids.ts';
import { RunStore } from '../../src/engine/store.ts';
import { CLI_ERROR_CODES, HIS_SQL_ERROR_CODES } from '../../src/core/codes.ts';
import type { SpecimenRun } from '../../src/core/types.ts';

/**
 * 运维通道（CLI）四个子命令。
 *
 * 替身只在两处：注入的连通性探测器（不真连网络）与注入的 `fetchImpl`
 * （不真发请求）。产品代码里没有任何针对替身的分支判断。
 *
 * 这一组断言守着三件事：
 *   1. **doctor 逐项给结论 + 错误码** —— 运维看一眼就知道该找谁；
 *   2. **replay 绝不产生第二次写回** —— 幂等台账兜底，这是底线；
 *   3. **四个子命令共用界面那批模块** —— 不另写一套逻辑。
 */

const PROJECT_ROOT = join(import.meta.dirname, '..', '..');

/**
 * 临时造一份带失败条目的异常清单快照。
 *
 * 走的是产品自己的播种脚本（`scripts/seed-anomaly-store.ts` → RunStore →
 * append-only 事件流 → 快照投影），但数据目录落在临时目录里：
 * 测试自备数据，不依赖仓库里的运行时目录（`data/` 不进仓库），
 * 干净克隆下来 `npm ci && npm test` 同样是绿的。
 */
function seedAnomalySnapshot(dir: string): string {
  const out = join(dir, 'anomaly-snapshot.json');
  execFileSync(
    'node',
    [
      join(PROJECT_ROOT, 'scripts', 'seed-anomaly-store.ts'),
      '--data-dir',
      join(dir, 'store'),
      '--out',
      out,
    ],
    { cwd: PROJECT_ROOT, encoding: 'utf8' },
  );
  return out;
}

/** 记下每次调用并按脚本回包的 fetch 替身 */
function stubFetch(responses: Array<{ status: number; body: string }>): {
  impl: FetchLike;
  calls: Array<{ url: string; init: { method?: string; headers?: Record<string, string>; body?: string } }>;
} {
  const calls: Array<{ url: string; init: { method?: string; headers?: Record<string, string>; body?: string } }> = [];
  let index = 0;
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const scripted = responses[Math.min(index, responses.length - 1)];
    index += 1;
    const response: HttpResponseLike = { status: scripted.status, text: async () => scripted.body };
    return response;
  };
  return { impl, calls };
}

/** 造一条处于「回传中」的运行记录 */
function makeRun(overrides: Partial<SpecimenRun> = {}): SpecimenRun {
  return {
    run_id: 'run-cli-0001',
    specimen_no: 'SP-20261209-0007',
    order_no: 'ORD-20261209-0031',
    patient_ref: 'PAT-REF-ONLY-IN-MEMORY',
    analyzer_id: 'AU6800-01',
    test_code: 'K',
    result_value: '5.4',
    unit: 'mmol/L',
    ref_range: '3.9-6.1',
    abnormal_flag: 'N',
    result_status: 'F',
    sampled_at: '2026-12-09 09:12:00',
    reported_at: '2026-12-09 09:41:00',
    result_version: 'a1b2c3d4e5f6',
    state: '回传中',
    attempts: 0,
    timestamps: { queued_at: null, started_at: null, ended_at: null },
    steps: [],
    source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
    ...overrides,
  };
}

/** 把一条运行写进事件流索引 */
function seedRun(store: RunStore, run: SpecimenRun): void {
  store.append({
    run_id: run.run_id,
    type: 'run.created',
    payload: {
      specimen_no: run.specimen_no,
      order_no: run.order_no,
      analyzer_id: run.analyzer_id,
      test_code: run.test_code,
      test_name: '血钾',
      result_value: run.result_value,
      unit: run.unit,
      ref_range: run.ref_range,
      abnormal_flag: run.abnormal_flag,
      result_status: run.result_status,
      result_version: run.result_version,
      idempotency_key: idempotencyKey(run.specimen_no, run.result_version),
      state: run.state,
      source: {
        source_kind: run.source.source_kind,
        source_ref: run.source.source_ref,
        source_line_ref: run.source.source_line_ref,
      },
    },
  });
}

/** 临时数据目录 + 仓储 */
function makeStore(): { dir: string; store: RunStore; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'lab-cli-'));
  const store = new RunStore({ rootDir: dir, clock: () => '2026-12-09T09:41:03Z' });
  return { dir, store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 全部探测都通过的探测器 */
function passingProbes(): NodeProbeSet {
  return {
    tcp: async (host, port) => ({
      ok: true,
      host,
      port,
      error_code: null,
      message: `${host}:${port} 可达`,
    }),
    mllp: async (host, port) => ({
      ok: true,
      host,
      port,
      error_code: null,
      message: `前置机推来的报文进得来：${host}:${port}`,
      at: '2026-12-09T09:41:03Z',
    }),
    dir: (dir) => ({
      ok: true,
      exists: true,
      is_directory: true,
      writable: true,
      error_code: null,
      message: `投递目录可写：${dir}`,
    }),
    driver: async () => ({
      ok: true,
      error_code: null,
      message: '视图协议驱动可用（oracledb thin 模式）',
    }),
  };
}

/** 配齐的环境变量（不含任何真实密钥） */
const FULL_ENV: Record<string, string> = {
  LAB_LIS_BASE_URL: 'http://127.0.0.1:9911',
  LAB_LIS_API_KEY: 'test-key-placeholder-1234',
  LAB_HIS_BASE_URL: 'http://127.0.0.1:9912',
  LAB_HIS_API_KEY: 'test-his-secret-value-1234',
  LAB_SQL_CONNECT_STRING: '127.0.0.1:1521/ORCL',
  LAB_SQL_USER: 'lab_ro',
  LAB_SQL_PASSWORD: 'ro-secret-value',
  LAB_SQL_COLUMNS: '{"specimen_no":"SAMPLE_NO","order_no":"ORDER_NO"}',
  LAB_DROP_DIR: tmpdir(),
  LAB_CRITICAL_LIST: 'tests/fixtures/critical-list.csv',
  MODEL_BASE_URL: 'http://127.0.0.1:9913',
  MODEL_NAME: 'lab-llm-test',
  MODEL_API_KEY: 'test-model-secret-value',
  MLLP_BIND_HOST: '127.0.0.1',
  MLLP_BIND_PORT: '5157',
};

describe('CLI · 总入口', () => {
  it('帮助列出 doctor / replay / export / bench 四个子命令', async () => {
    const result = await runCli(['--help']);
    const text = result.output.join('\n');
    expect(text).toContain('doctor');
    expect(text).toContain('replay');
    expect(text).toContain('export');
    expect(text).toContain('bench');
    expect(result.exit_code).toBe(0);
    // 顶层帮助也是同一份文案
    expect(cliHelp()).toContain('检验标本流转与回传系统');
  });

  it('不认识的子命令报 CLI_UNKNOWN_COMMAND 并给退出码 1', async () => {
    const result = await runCli(['nope']);
    expect(result.exit_code).toBe(1);
    expect((result.payload as { error_code?: string }).error_code).toBe(
      CLI_ERROR_CODES.UNKNOWN_COMMAND,
    );
    expect(result.output.join('\n')).toContain('不认识的子命令');
  });

  it('不给子命令时打印帮助并以 1 退出（提示该怎么用）', async () => {
    const result = await runCli([]);
    expect(result.exit_code).toBe(1);
    expect(result.output.join('\n')).toContain('用法');
  });
});

describe('CLI · doctor（配置与连通性自检）', () => {
  it('覆盖六类必查项：环境变量 / MLLP 端口 / 投递目录 / LIS·HIS 端点 / 视图协议 / 模型端点', async () => {
    const result = await runCli(['doctor'], { env: {}, probes: passingProbes() });
    const checks = (result.payload as { checks: Array<{ id: string }> }).checks;
    const ids = checks.map((check) => check.id);
    expect(ids).toContain('outbound.config'); // 环境变量齐备性
    expect(ids).toContain('mllp.port'); // MLLP 端口可用性
    expect(ids).toContain('filedrop.writable'); // 投递目录存在与可写
    expect(ids).toContain('lis.endpoint'); // LIS 端点可达性
    expect(ids).toContain('his.endpoint'); // HIS 端点可达性
    expect(ids).toContain('his.sql.driver'); // 视图协议可用性
    expect(ids).toContain('model.endpoint'); // 模型端点可达性
  });

  it('缺配置时逐项不通过，并给出错误码（不留空）', async () => {
    const result = await runCli(['doctor'], { env: {}, probes: passingProbes() });
    expect(result.exit_code).toBe(1);
    const checks = (result.payload as {
      checks: Array<{ status: string; error_code: string | null; label: string }>;
      failed: number;
    }).checks;
    const failed = checks.filter((check) => check.status === 'fail');
    expect(failed.length).toBeGreaterThan(0);
    for (const check of failed) {
      expect(check.error_code).toBeTruthy();
    }
    expect(result.output.join('\n')).toContain('不通过');
  });

  it('配齐且都探通时退出码 0（通过 / 成功）', async () => {
    const result = await runCli(['doctor'], { env: FULL_ENV, probes: passingProbes() });
    expect(result.exit_code).toBe(0);
    const payload = result.payload as { failed: number; passed: number };
    expect(payload.failed).toBe(0);
    expect(payload.passed).toBeGreaterThan(0);
  });

  it('--json 输出可被 JSON.parse，且检查项与终端口径一致', async () => {
    const result = await runCli(['doctor', '--json'], { env: FULL_ENV, probes: passingProbes() });
    const parsed = JSON.parse(result.output.join('\n')) as {
      command: string;
      checks: Array<{ id: string; status: string; error_code: string | null }>;
    };
    expect(parsed.command).toBe('doctor');
    expect(parsed.checks.length).toBeGreaterThan(0);
    for (const check of parsed.checks) {
      expect(check.id).toBeTruthy();
      expect(['pass', 'fail', 'warn']).toContain(check.status);
    }
  });

  it('视图协议驱动缺失时明说「视图协议不可用，请改用 HTTP 协议」', async () => {
    const probes: NodeProbeSet = {
      ...passingProbes(),
      driver: async () => ({
        ok: false,
        error_code: HIS_SQL_ERROR_CODES.DRIVER_MISSING,
        message: '数据库驱动没装：视图协议不可用，请改用 HTTP 协议',
      }),
    };
    const result = await runCli(['doctor'], { env: FULL_ENV, probes });
    const checks = (result.payload as {
      checks: Array<{ id: string; status: string; detail: string; error_code: string | null }>;
    }).checks;
    const driver = checks.find((check) => check.id === 'his.sql.driver');
    expect(driver?.status).toBe('fail');
    expect(driver?.detail).toContain('视图协议不可用，请改用 HTTP 协议');
    expect(driver?.error_code).toBe(HIS_SQL_ERROR_CODES.DRIVER_MISSING);
    expect(result.exit_code).toBe(1);
  });

  it('HIS 走 HTTP 协议时，视图协议那条写「不适用」而不是判失败', async () => {
    const env = { ...FULL_ENV };
    delete env.LAB_SQL_CONNECT_STRING;
    delete env.LAB_SQL_USER;
    delete env.LAB_SQL_PASSWORD;
    delete env.LAB_SQL_COLUMNS;
    const result = await runCli(['doctor'], { env, probes: passingProbes() });
    const checks = (result.payload as { checks: Array<{ id: string; status: string; detail: string }> }).checks;
    const driver = checks.find((check) => check.id === 'his.sql.driver');
    expect(driver?.status).toBe('pass');
    expect(driver?.detail).toContain('不适用');
  });

  it('探测参数不合法时报错并以 1 退出', () => {
    const { options, error } = parseDoctorArgs(['--timeout-ms', 'abc']);
    expect(error).toBeTruthy();
    expect(options.timeoutMs).toBe(2_000);
  });
});

describe('CLI · 连通性探测器', () => {
  it('URL 派生出主机与端口；取不到返回 null', () => {
    expect(endpointOf('https://lis.internal.example/api/v1/lab/results')).toEqual({
      host: 'lis.internal.example',
      port: 443,
    });
    expect(endpointOf('http://127.0.0.1:9911/api')).toEqual({ host: '127.0.0.1', port: 9911 });
    expect(endpointOf('')).toBeNull();
    expect(endpointOf('不是地址')).toBeNull();
  });

  it('投递目录不存在 → CLI_DROP_DIR_MISSING；存在但不可写 → CLI_DROP_DIR_NOT_WRITABLE', () => {
    const missing = probeDropDir('/tmp/绝对不存在的目录-xyz');
    expect(missing.ok).toBe(false);
    expect(missing.error_code).toBe(CLI_ERROR_CODES.DROP_DIR_MISSING);

    const notDir = probeDropDir(__filename);
    expect(notDir.ok).toBe(false);
    expect(notDir.error_code).toBe(CLI_ERROR_CODES.DROP_DIR_NOT_WRITABLE);

    const ok = probeDropDir(tmpdir());
    expect(ok.ok).toBe(true);
    expect(ok.writable).toBe(true);
  });

  it('TCP 探测：连不上时给 CLI_ENDPOINT_UNREACHABLE', async () => {
    const result = await probeTcpEndpoint('127.0.0.1', 1, 500);
    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(CLI_ERROR_CODES.ENDPOINT_UNREACHABLE);
    expect(result.message).toContain('连不上');
  });

  it('驱动探测：装得上就报可用', async () => {
    const result = await probeSqlDriver();
    expect(typeof result.ok).toBe('boolean');
    if (!result.ok) {
      // 装不上时必须明说改用 HTTP 协议，不静默失败
      expect(result.message).toContain('视图协议不可用，请改用 HTTP 协议');
      expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.DRIVER_MISSING);
    } else {
      expect(result.error_code).toBeNull();
    }
  });

  it('默认探测器集合齐备（四个探测器都在）', () => {
    expect(typeof DEFAULT_NODE_PROBES.tcp).toBe('function');
    expect(typeof DEFAULT_NODE_PROBES.mllp).toBe('function');
    expect(typeof DEFAULT_NODE_PROBES.dir).toBe('function');
    expect(typeof DEFAULT_NODE_PROBES.driver).toBe('function');
  });
});

describe('CLI · replay（按幂等键重放失败写回）', () => {
  it('不带 --key 是只读列表：一条外发都不发起', async () => {
    const { store, cleanup } = makeStore();
    try {
      const failing = stubFetch([{ status: 503, body: '{"message":"维护"}' }]);
      const client = new OutboundClient({
        baseUrl: 'http://127.0.0.1:9911',
        fetchImpl: failing.impl,
        sleep: async () => {},
      });
      const run = makeRun();
      seedRun(store, run);
      await writebackResult({ client, run, store });
      expect(failing.calls.length).toBeGreaterThan(0);
      const before = failing.calls.length;

      const result = await runCli(
        ['replay', '--data-dir', store.rootDir],
        { env: FULL_ENV, fetchImpl: failing.impl, sleep: async () => {} },
      );

      expect(result.exit_code).toBe(0);
      expect(failing.calls.length).toBe(before); // 一条都没多
      const payload = result.payload as { queue: unknown[]; outcome: unknown };
      expect(payload.queue.length).toBe(1);
      expect(payload.outcome).toBeNull();
      expect(result.output.join('\n')).toContain('只读列表');
    } finally {
      cleanup();
    }
  });

  it('重放同批不重复写回：第二次重放被幂等拦下，外发次数不变', async () => {
    const { store, cleanup } = makeStore();
    try {
      const healthy = stubFetch([
        { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-9002' }) },
      ]);
      const client = new OutboundClient({
        baseUrl: 'http://127.0.0.1:9911',
        fetchImpl: healthy.impl,
        sleep: async () => {},
      });
      const run = makeRun();
      seedRun(store, run);
      await writebackResult({ client, run, store });
      expect(healthy.calls.length).toBe(1);

      const key = idempotencyKey(run.specimen_no, run.result_version);
      const deps: CliDeps = {
        env: FULL_ENV,
        fetchImpl: healthy.impl,
        sleep: async () => {},
      };

      // 第一次重放：这条已经写回过 → 幂等拦下，不发起第二次外发
      const first = await runCli(['replay', '--data-dir', store.rootDir, '--key', key], deps);
      expect(first.exit_code).toBe(0);
      const firstPayload = first.payload as { outcome: { skipped: boolean; replayed: boolean } };
      expect(firstPayload.outcome.skipped).toBe(true);
      expect(firstPayload.outcome.replayed).toBe(false);
      expect(healthy.calls.length).toBe(1); // 关键：调用计数不变

      // 再重放一次：依然不发起外发
      const second = await runCli(['replay', '--data-dir', store.rootDir, '--key', key], deps);
      expect(second.exit_code).toBe(0);
      expect(healthy.calls.length).toBe(1);
      expect(result_output(second)).toContain('幂等拦下');
    } finally {
      cleanup();
    }
  });

  it('写回失败的那条重放成功：拿回执号，本地才标「已回传」', async () => {
    const { store, cleanup } = makeStore();
    try {
      const failing = stubFetch([{ status: 503, body: '{"message":"维护"}' }]);
      const failingClient = new OutboundClient({
        baseUrl: 'http://127.0.0.1:9911',
        fetchImpl: failing.impl,
        sleep: async () => {},
      });
      const run = makeRun();
      seedRun(store, run);
      await writebackResult({ client: failingClient, run, store });

      const healthy = stubFetch([
        { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-9001' }) },
      ]);
      const key = idempotencyKey(run.specimen_no, run.result_version);
      const result = await runCli(
        ['replay', '--data-dir', store.rootDir, '--key', key, '--replayed-by', 'TECH-017'],
        { env: FULL_ENV, fetchImpl: healthy.impl, sleep: async () => {} },
      );

      expect(result.exit_code).toBe(0);
      const payload = result.payload as {
        outcome: { replayed: boolean; success: boolean; receipt_no: string | null; state: string };
      };
      expect(payload.outcome.replayed).toBe(true);
      expect(payload.outcome.success).toBe(true);
      expect(payload.outcome.receipt_no).toBe('LIS-R-9001');
      expect(payload.outcome.state).toBe('已回传');
      expect(healthy.calls.length).toBe(1);
      // 重放留痕进事件流（CLI 用的是自己的仓储实例，这里从磁盘重建后读）
      const after = new RunStore({ rootDir: store.rootDir });
      after.restore();
      const replayed = after
        .eventsOf(run.run_id)
        .find((event) => event.type === 'outbound.replayed');
      expect(replayed?.payload.replayed_by).toBe('TECH-017');
      expect(replayed?.payload.result).toBe('sent');
      expect(replayed?.payload.receipt_no).toBe('LIS-R-9001');
    } finally {
      cleanup();
    }
  });

  it('未配置出站端点时不发起外发，明说缺哪一项', async () => {
    const { store, cleanup } = makeStore();
    try {
      const stub = stubFetch([{ status: 200, body: '{}' }]);
      const result = await runCli(
        ['replay', '--data-dir', store.rootDir, '--key', 'SP-1:v1'],
        { env: {}, fetchImpl: stub.impl, sleep: async () => {} },
      );
      expect(result.exit_code).toBe(1);
      expect(stub.calls.length).toBe(0);
      const payload = result.payload as { outcome: { error_code: string | null; blocked_reason: string | null } };
      expect(payload.outcome.error_code).toBe(CLI_ERROR_CODES.CONFIG_INCOMPLETE);
      expect(payload.outcome.blocked_reason).toContain('LAB_LIS_BASE_URL');
    } finally {
      cleanup();
    }
  });

  it('replay 参数解析：认 --key=value 与 --key value 两种写法', () => {
    expect(parseReplayArgs(['--key', 'SP-1:v1']).options.key).toBe('SP-1:v1');
    expect(parseReplayArgs(['--key=SP-2:v2']).options.key).toBe('SP-2:v2');
    expect(parseReplayArgs(['--analyzer', 'AU6800-01']).options.analyzer).toBe('AU6800-01');
  });
});

describe('CLI · export（异常清单与交接班摘要）', () => {
  it('导出产物落盘，且与界面同款口径（复用同一批模块）', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'lab-cli-export-'));
    const seedDir = mkdtempSync(join(tmpdir(), 'lab-cli-export-seed-'));
    try {
      const options = {
        ...defaultExportOptions(),
        format: 'csv' as const,
        outDir,
        name: 'anomaly-list',
        snapshot: seedAnomalySnapshot(seedDir),
      };
      const result = runExportCommand(options);
      expect(result.kind).toBe('anomaly');
      expect(result.run_count).toBeGreaterThan(0);
      expect(result.total).toBeGreaterThan(0);
      expect(existsSync(join(outDir, 'anomaly-list.csv'))).toBe(true);
      // 产物不含患者标识
      const csv = readFileSync(join(outDir, 'anomaly-list.csv'), 'utf8');
      expect(csv).not.toContain('住院号');
      expect(csv).not.toContain('身份证');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(seedDir, { recursive: true, force: true });
    }
  });

  it('CLI export 子命令能跑通并给出产物路径', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'lab-cli-export2-'));
    const seedDir = mkdtempSync(join(tmpdir(), 'lab-cli-export2-seed-'));
    try {
      const result = await runCli([
        'export',
        '--format',
        'csv',
        '--out-dir',
        outDir,
        '--snapshot',
        seedAnomalySnapshot(seedDir),
      ]);
      expect(result.exit_code).toBe(0);
      expect(result.output.join('\n')).toContain('产物');
      expect(existsSync(join(outDir, 'anomaly-list.csv'))).toBe(true);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      rmSync(seedDir, { recursive: true, force: true });
    }
  });

  it('参数不合法时报错并以 1 退出（不静默套默认值）', async () => {
    expect(parseExportArgs(['--format', 'pdf']).error).toBeTruthy();
    expect(parseExportArgs(['--stuck-threshold-min', '-5']).error).toBeTruthy();
    const result = await runCli(['export', '--format', 'pdf']);
    expect(result.exit_code).toBe(1);
  });
});

describe('CLI · bench（跑基准）', () => {
  it('复跑取中位数，产物落 reports/cli-bench.json', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'lab-cli-bench-'));
    try {
      const result = runLocalBench({
        ...defaultBenchOptions(),
        input: 'tests/fixtures',
        iterations: 3,
        outDir,
        name: 'cli-bench',
      });
      expect(result.iterations).toBe(3);
      expect(result.file_count).toBeGreaterThan(0);
      expect(result.observation_count).toBeGreaterThan(0);
      expect(result.stages.length).toBe(3);
      expect(result.total_ms).toBeGreaterThanOrEqual(0);
      expect(existsSync(join(outDir, 'cli-bench.json'))).toBe(true);
      // 说明里必须写清「量的是耗时不是准确率」
      expect(result.note).toContain('不是准确率');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('中位数取法：奇数取正中、偶数取中间两个的平均', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(3);
    expect(median([])).toBe(0);
  });

  it('输入不存在时报错（不静默产出空报告）', () => {
    expect(() =>
      runLocalBench({ ...defaultBenchOptions(), input: 'tests/绝对不存在' }),
    ).toThrow();
  });

  it('参数解析：认 --iterations=value，非法值报错', () => {
    expect(parseBenchArgs(['--iterations=5']).options.iterations).toBe(5);
    expect(parseBenchArgs(['--iterations', '0']).error).toBeTruthy();
  });

  it('CLI bench 子命令能跑通', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'lab-cli-bench2-'));
    try {
      const result = await runCli([
        'bench',
        '--input',
        'tests/fixtures',
        '--iterations',
        '1',
        '--out-dir',
        outDir,
      ]);
      expect(result.exit_code).toBe(0);
      expect(result.output.join('\n')).toContain('本机基准');
      expect(existsSync(join(outDir, 'cli-bench.json'))).toBe(true);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

/** 取 CLI 终端输出 */
function result_output(result: { output: string[] }): string {
  return result.output.join('\n');
}
