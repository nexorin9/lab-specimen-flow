/**
 * 主进程 IPC 单测。
 *
 * 渲染进程与主进程之间只有这几条通道，通道名、载荷形状、错误语义
 * 一旦对不上，界面就会退到「读不到数据」的空态 —— 而且不报错，很难查。
 *
 * 这里用假登记口验：同步通道能立刻给一份快照、异步通道给的是同一份、
 * 签字载荷不完整时不碰状态、配置包脱敏后出参。
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildSnapshot, registerIpcHandlers } from '../../src/main/ipc.ts';
import { IPC } from '../../src/main/protocol.ts';
import type { IpcRegistrar } from '../../src/main/ipc.ts';
import { RunStore } from '../../src/engine/store.ts';
import { loadDotEnvFile } from '../../src/config/dotenv.ts';
import type { RunRecord } from '../../src/core/types.ts';

/** 假登记口：把 handler 收下来，测试里直接调 */
class FakeIpc implements IpcRegistrar {
  sync = new Map<string, (event: { returnValue?: unknown }) => void>();
  handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
  removed: string[] = [];

  on(channel: string, listener: (event: { returnValue?: unknown }) => void): void {
    this.sync.set(channel, listener);
  }

  handle(channel: string, listener: (event: unknown, payload: unknown) => unknown): void {
    this.handlers.set(channel, listener);
  }

  removeHandler(channel: string): void {
    this.removed.push(channel);
    this.handlers.delete(channel);
  }
}

/** 一条最小运行记录 */
function runRecord(runId: string, state: RunRecord['state']): RunRecord {
  const at = '2026-12-09T09:00:00.000Z';
  return {
    run_id: runId,
    specimen_no: 'LAB202612090301',
    order_no: 'ORD0301',
    analyzer_id: 'AU6800-02',
    test_code: 'K',
    test_name: '血钾',
    result_value: '6.8',
    unit: 'mmol/L',
    ref_range: '3.9-6.1',
    abnormal_flag: 'H',
    result_status: 'F',
    result_version: 'v1',
    state,
    attempts: 3,
    steps: [],
    receipt: null,
    pending_writeback: null,
    critical_notice: null,
    source: { source_kind: 'filedrop', source_ref: 'a.csv', source_line_ref: 3 },
    event_count: 3,
    first_event_at: at,
    last_event_at: at,
    archived: false,
    duration_ms: null,
    last_error: null,
    pause: null,
    completed_steps: [],
    idempotency_key: 'LAB202612090301:v1',
    duplicate_count: 0,
    duplicate_sources: [],
    adjudication: null,
  };
}

describe('.env 读入（src/config/dotenv.ts）', () => {
  it('文件不存在时不报错，只是说没有', () => {
    const env: Record<string, string | undefined> = {};
    const result = loadDotEnvFile('/nonexistent/lab/.env', env);
    expect(result.missing).toBe(true);
    expect(result.loaded).toEqual([]);
  });

  it('读进来的键进环境变量，值原样保留', () => {
    const env: Record<string, string | undefined> = {};
    const file = join(process.cwd(), 'data', 'test-dotenv', '.env');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '# 注释\nLAB_LIS_BASE_URL=https://lis.example/api\nLAB_MAX_ATTEMPTS=5\n', 'utf8');

    const result = loadDotEnvFile(file, env);
    expect(result.missing).toBe(false);
    expect(env.LAB_LIS_BASE_URL).toBe('https://lis.example/api');
    expect(env.LAB_MAX_ATTEMPTS).toBe('5');
    expect(result.loaded).toContain('LAB_LIS_BASE_URL');
  });

  it('真实环境变量优先，.env 只补缺的', () => {
    const env: Record<string, string | undefined> = { LAB_LIS_BASE_URL: 'https://from-env.example' };
    const file = join(process.cwd(), 'data', 'test-dotenv', '.env');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'LAB_LIS_BASE_URL=https://from-file.example\nLAB_MAX_ATTEMPTS=5\n', 'utf8');

    const result = loadDotEnvFile(file, env);
    expect(env.LAB_LIS_BASE_URL).toBe('https://from-env.example');
    expect(env.LAB_MAX_ATTEMPTS).toBe('5');
    expect(result.skipped).toContain('LAB_LIS_BASE_URL');
    expect(result.loaded).toContain('LAB_MAX_ATTEMPTS');
  });
});

describe('主进程 IPC（src/main/ipc.ts）', () => {
  it('同步通道立刻给一份快照', () => {
    const ipc = new FakeIpc();
    const store = new RunStore({ rootDir: 'data/test-ipc' });
    registerIpcHandlers(ipc, {
      store,
      configBundle: () => ({ model: {}, doctor: {}, origin: 'local' }) as never,
      now: () => '2026-12-09T09:00:00.000Z',
    });

    const listener = ipc.sync.get(IPC.SNAPSHOT_SYNC);
    expect(listener).toBeDefined();
    const event: { returnValue?: unknown } = {};
    listener?.(event);
    expect(event.returnValue).toBeDefined();
    expect((event.returnValue as { at: string }).at).toBe('2026-12-09T09:00:00.000Z');
  });

  it('异步快照通道与同步通道给的是同一份结构', async () => {
    const ipc = new FakeIpc();
    const store = new RunStore({ rootDir: 'data/test-ipc' });
    registerIpcHandlers(ipc, {
      store,
      configBundle: () => ({ model: {}, doctor: {}, origin: 'local' }) as never,
      now: () => '2026-12-09T09:00:00.000Z',
    });

    const handler = ipc.handlers.get(IPC.SNAPSHOT);
    const payload = await handler?.(null, null);
    expect(payload).toMatchObject({ at: '2026-12-09T09:00:00.000Z', runs: [], attributions: {} });
  });

  it('快照里带的是运行索引，不含患者标识', () => {
    const snapshot = buildSnapshot([runRecord('run-1', '待人工处理')], '2026-12-09T09:00:00.000Z');
    const text = JSON.stringify(snapshot);
    expect(text).not.toContain('patient_ref');
    expect(text).not.toContain('姓名');
    expect(text).toContain('LAB202612090301');
  });

  it('配置通道给的是脱敏后的配置包', async () => {
    const ipc = new FakeIpc();
    const store = new RunStore({ rootDir: 'data/test-ipc' });
    const bundle = { model: { credential: '已配置（末 4 位：9876）' }, doctor: {}, origin: 'local' };
    registerIpcHandlers(ipc, {
      store,
      configBundle: () => bundle as never,
    });

    const handler = ipc.handlers.get(IPC.CONFIG);
    const payload = await handler?.(null, null);
    expect(payload).toBe(bundle);
    expect(JSON.stringify(payload)).not.toContain('api_key');
  });

  it('签字载荷不完整时如实报错，不碰状态', async () => {
    const ipc = new FakeIpc();
    const store = new RunStore({ rootDir: 'data/test-ipc' });
    registerIpcHandlers(ipc, {
      store,
      configBundle: () => ({ model: {}, doctor: {}, origin: 'local' }) as never,
    });

    const handler = ipc.handlers.get(IPC.SIGN_OFF);
    const outcome = (await handler?.(null, { run_id: 'run-x' })) as {
      ok: boolean;
      error_code: string | null;
    };
    expect(outcome.ok).toBe(false);
    expect(outcome.error_code).toBe('SIGNOFF_PAYLOAD_INVALID');
  });

  it('注销时把异步通道摘掉', () => {
    const ipc = new FakeIpc();
    const store = new RunStore({ rootDir: 'data/test-ipc' });
    const dispose = registerIpcHandlers(ipc, {
      store,
      configBundle: () => ({ model: {}, doctor: {}, origin: 'local' }) as never,
    });

    dispose();
    expect(ipc.removed).toContain(IPC.SNAPSHOT);
    expect(ipc.removed).toContain(IPC.SIGN_OFF);
    expect(ipc.handlers.size).toBe(0);
  });
});
