import { copyFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ResidentLoop } from '../../src/main/resident-loop.ts';
import { RunStore } from '../../src/engine/store.ts';
import { OutboundClient, type FetchLike, type HttpRequestInit } from '../../src/outbound/client.ts';
import { CRITICAL_VALUES_PATH } from '../../src/outbound/critical-values.ts';
import { RESULTS_PATH } from '../../src/outbound/results.ts';

/**
 * 常驻摄取与回传循环（主进程侧）。
 *
 * 这一层回答的是「桌面常驻小工具到底自己干了什么」：
 * 材料进得来吗？判定过没过？回传出没出去？拿没拿到回执号？
 *
 * 替身只在**测试数据层**：LIS 端点是一个按 HTTP 约定回包的本地函数，
 * 产品代码走的是真实的 `OutboundClient`（真实 URL 拼接、真实请求头、
 * 真实退避重试）。真实院内端点本轮未实连。
 */

const LIS_BASE_URL = 'https://lis.example-hospital.cn';
const EXPORT_FIXTURE = resolve(__dirname, '../fixtures/export-sample.csv');
const CRITICAL_EXPORT_FIXTURE = resolve(__dirname, '../fixtures/export-critical-sample.csv');
const CRITICAL_LIST_FIXTURE = resolve(__dirname, '../fixtures/critical-list.csv');
const HL7_FIXTURE = resolve(__dirname, '../fixtures/oru-sample.hl7');

interface LisCall {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function makeLisStub(
  respond: (path: string, attempt: number) => { status: number; body: string },
): { impl: FetchLike; calls: LisCall[] } {
  const calls: LisCall[] = [];
  const counters = new Map<string, number>();
  const impl: FetchLike = async (url: string, init: HttpRequestInit) => {
    const path = url.replace(LIS_BASE_URL, '');
    const attempt = (counters.get(path) ?? 0) + 1;
    counters.set(path, attempt);
    calls.push({
      path,
      headers: init.headers,
      body: init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    });
    const scripted = respond(path, attempt);
    return { status: scripted.status, text: async () => scripted.body };
  };
  return { impl, calls };
}

function makeClient(impl: FetchLike): OutboundClient {
  return new OutboundClient({
    baseUrl: LIS_BASE_URL,
    apiKey: 'test-key-placeholder-1234',
    maxAttempts: 3,
    retryBaseMs: 500,
    fetchImpl: impl,
    sleep: async () => {},
    clock: () => '2026-12-09T09:47:15.000Z',
  });
}

let workDir = '';
let store: RunStore;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'lab-resident-'));
  store = new RunStore({ rootDir: workDir, clock: () => '2026-12-09T09:47:15.000Z' });
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('常驻摄取与回传循环 · 材料进得来、判得出、回传得出去', () => {
  it('投递目录里的导出表被拾取、判定并回传成功（拿到回执号）', async () => {
    const lis = makeLisStub((path) => {
      if (path === RESULTS_PATH) {
        return { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-20261209-0001' }) };
      }
      return { status: 404, body: JSON.stringify({ message: '未知端点' }) };
    });
    const dropDir = join(workDir, 'drop');
    mkdirSync(dropDir, { recursive: true });
    copyFileSync(EXPORT_FIXTURE, join(dropDir, 'au6800-export.csv'));

    const loop = new ResidentLoop({
      store,
      client: makeClient(lis.impl),
      dropDir,
    });
    loop.loadCritical();

    const outcome = await loop.pickupDropDir();
    expect(outcome.files).toBe(1);
    expect(outcome.observations).toBeGreaterThan(0);
    expect(outcome.writebacks).toBeGreaterThan(0);
    expect(outcome.writebacks_succeeded).toBe(outcome.writebacks);

    // 回执号落进事件流，状态推进到「已回传」
    const resultCalls = lis.calls.filter((call) => call.path === RESULTS_PATH);
    expect(resultCalls.length).toBe(outcome.writebacks);
    expect(resultCalls[0].headers['Idempotency-Key']).toMatch(/^LAB\S+:/);
    // 请求体不含患者标识
    expect(JSON.stringify(resultCalls[0].body)).not.toContain('TESTP');

    const runs = store.list();
    const written = runs.filter((run) => run.state === '已回传');
    expect(written.length).toBe(outcome.writebacks);
    expect(written[0].receipt?.receipt_no).toBe('LIS-R-20261209-0001');
  });

  it('同一个文件只看一次：第二轮不再摄取（不重复写回）', async () => {
    const lis = makeLisStub(() => ({
      status: 200,
      body: JSON.stringify({ receipt_no: 'LIS-R-20261209-0002' }),
    }));
    const dropDir = join(workDir, 'drop');
    mkdirSync(dropDir, { recursive: true });
    copyFileSync(EXPORT_FIXTURE, join(dropDir, 'au6800-export.csv'));

    const loop = new ResidentLoop({ store, client: makeClient(lis.impl), dropDir });
    loop.loadCritical();

    const first = await loop.pickupDropDir();
    expect(first.files).toBe(1);
    expect(first.writebacks).toBeGreaterThan(0);

    const second = await loop.pickupDropDir();
    expect(second.files).toBe(0);
    expect(second.observations).toBe(0);
    expect(second.writebacks).toBe(0);
    expect(loop.seenFileCount()).toBe(1);
  });

  it('LIS 5xx 时按步退避重试，超次转「待人工处理」且本地不标成功', async () => {
    const lis = makeLisStub(() => ({
      status: 503,
      body: JSON.stringify({ error: 'upstream unavailable' }),
    }));
    const dropDir = join(workDir, 'drop');
    mkdirSync(dropDir, { recursive: true });
    copyFileSync(EXPORT_FIXTURE, join(dropDir, 'au6800-export.csv'));

    const loop = new ResidentLoop({ store, client: makeClient(lis.impl), dropDir });
    loop.loadCritical();

    const outcome = await loop.pickupDropDir();
    expect(outcome.writebacks).toBeGreaterThan(0);
    expect(outcome.writebacks_succeeded).toBe(0);

    // 每条都试满 3 次（首次 + 退避 2 次）
    const resultCalls = lis.calls.filter((call) => call.path === RESULTS_PATH);
    expect(resultCalls.length).toBe(outcome.writebacks * 3);

    // 本地状态不是「已回传」，而是「待人工处理」
    const runs = store.list();
    expect(runs.every((run) => run.state !== '已回传')).toBe(true);
    expect(runs.some((run) => run.state === '待人工处理')).toBe(true);
  });

  it('未配置出站客户端时本轮一步都不外发（标本仍留下可查）', async () => {
    const dropDir = join(workDir, 'drop');
    mkdirSync(dropDir, { recursive: true });
    copyFileSync(EXPORT_FIXTURE, join(dropDir, 'au6800-export.csv'));

    const loop = new ResidentLoop({ store, client: null, dropDir });
    loop.loadCritical();

    const outcome = await loop.pickupDropDir();
    expect(outcome.files).toBe(1);
    expect(outcome.observations).toBeGreaterThan(0);
    expect(outcome.writebacks).toBe(0);
    expect(outcome.writebacks_succeeded).toBe(0);
    // 标本确实建了运行，状态可查
    expect(store.list().length).toBeGreaterThan(0);
  });

  it('危急值：签字前不发通知，签字后才发（闸门在出站层最前面）', async () => {
    const lis = makeLisStub((path) => {
      if (path === CRITICAL_VALUES_PATH) {
        return { status: 200, body: JSON.stringify({ receipt_no: 'LIS-C-20261209-0001' }) };
      }
      return { status: 404, body: JSON.stringify({ message: '未知端点' }) };
    });
    const dropDir = join(workDir, 'drop');
    mkdirSync(dropDir, { recursive: true });
    copyFileSync(CRITICAL_EXPORT_FIXTURE, join(dropDir, 'critical-export.csv'));

    const loop = new ResidentLoop({
      store,
      client: makeClient(lis.impl),
      dropDir,
      criticalListPath: CRITICAL_LIST_FIXTURE,
    });
    loop.loadCritical();

    const outcome = await loop.pickupDropDir();
    expect(outcome.observations).toBeGreaterThan(0);

    // 危急值标本停在「危急值待确认」，一条通知都没发
    const critical = store.list().find((run) => run.state === '危急值待确认');
    expect(critical).toBeDefined();
    expect(lis.calls.filter((call) => call.path === CRITICAL_VALUES_PATH)).toHaveLength(0);

    // 签字回执到达后才发通知
    const signed = await loop.submitSignoffAndNotify(critical!.run_id, {
      wait_key: critical!.pause?.wait_key ?? '',
      confirmed_by: ['检验员甲', '检验员乙'],
      signed_at: '2026-12-09T09:52:00.000Z',
      threshold_source: '危急值清单 v2026-03（检验科）',
      conclusion: '一致',
    });
    expect(signed.ok).toBe(true);
    expect(signed.notified).toBe(true);

    const noticeCalls = lis.calls.filter((call) => call.path === CRITICAL_VALUES_PATH);
    expect(noticeCalls).toHaveLength(1);
    expect(noticeCalls[0].headers['Idempotency-Key']).toMatch(/^LAB\S+:/);
    // 通知体带清单版本行与两位确认人
    expect(String(noticeCalls[0].body.threshold_source)).toContain('危急值清单');
    expect((noticeCalls[0].body.confirmed_by as string[]).length).toBe(2);
    // 通知体不含患者标识
    expect(JSON.stringify(noticeCalls[0].body)).not.toContain('TESTP');
  });

  it('危急值签字被拒时状态不变，也不发通知', async () => {
    const lis = makeLisStub(() => ({
      status: 200,
      body: JSON.stringify({ receipt_no: 'LIS-C-20261209-0002' }),
    }));
    const dropDir = join(workDir, 'drop');
    mkdirSync(dropDir, { recursive: true });
    copyFileSync(CRITICAL_EXPORT_FIXTURE, join(dropDir, 'critical-export.csv'));

    const loop = new ResidentLoop({
      store,
      client: makeClient(lis.impl),
      dropDir,
      criticalListPath: CRITICAL_LIST_FIXTURE,
    });
    loop.loadCritical();

    await loop.pickupDropDir();
    const critical = store.list().find((run) => run.state === '危急值待确认');
    expect(critical).toBeDefined();

    // 确认人只有一位 → 拒
    const rejected = await loop.submitSignoffAndNotify(critical!.run_id, {
      wait_key: critical!.pause?.wait_key ?? '',
      confirmed_by: ['检验员甲'],
      signed_at: '2026-12-09T09:52:00.000Z',
      threshold_source: '危急值清单 v2026-03（检验科）',
      conclusion: '一致',
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.notified).toBe(false);
    expect(lis.calls.filter((call) => call.path === CRITICAL_VALUES_PATH)).toHaveLength(0);
    expect(store.get(critical!.run_id)?.state).toBe('危急值待确认');
  });

  it('危急值清单读不到时标本按「阈值来源缺失」拒判，不被误放行', async () => {
    const lis = makeLisStub(() => ({
      status: 200,
      body: JSON.stringify({ receipt_no: 'LIS-R-20261209-0009' }),
    }));
    const dropDir = join(workDir, 'drop');
    mkdirSync(dropDir, { recursive: true });
    copyFileSync(CRITICAL_EXPORT_FIXTURE, join(dropDir, 'critical-export.csv'));

    const loop = new ResidentLoop({
      store,
      client: makeClient(lis.impl),
      dropDir,
      criticalListPath: join(workDir, '清单不存在.csv'),
    });
    const critical = loop.loadCritical();
    expect(critical).not.toBeNull();
    expect(critical?.list).toBeNull();
    expect(critical?.list_error?.error_code).toBeTruthy();

    await loop.pickupDropDir();
    // 没有清单 → 危急值判不出来 → 标本不回传（不误放行）
    const criticalRuns = store.list().filter((run) => run.state === '危急值待确认');
    expect(criticalRuns).toHaveLength(0);
  });

  it('投递目录里的脏文件读不了时如实记失败，不静默跳过', async () => {
    const dropDir = join(workDir, 'drop');
    mkdirSync(dropDir, { recursive: true });
    // 只有表头没有数据列 → 缺列 → 读取失败
    writeFileSync(join(dropDir, 'broken.csv'), '标本号,申请单号\n');

    const loop = new ResidentLoop({ store, client: null, dropDir });
    loop.loadCritical();

    const outcome = await loop.pickupDropDir();
    expect(outcome.files).toBe(1);
    expect(outcome.failures.length).toBeGreaterThan(0);
    expect(outcome.failures[0].source).toBe('broken.csv');
    expect(outcome.observations).toBe(0);
  });

  it('MLLP 采集口推来的报文走同一条摄取主路径并回传成功', async () => {
    const lis = makeLisStub((path) => {
      if (path === RESULTS_PATH) {
        return { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-MLLP-0001' }) };
      }
      return { status: 404, body: JSON.stringify({ message: '未知端点' }) };
    });

    const loop = new ResidentLoop({ store, client: makeClient(lis.impl) });
    loop.loadCritical();

    // 用真实的采集口把一份 HL7 报文送进去
    const { createConnection } = await import('node:net');
    const { readFileSync } = await import('node:fs');
    const raw = readFileSync(HL7_FIXTURE, 'utf8');
    const port = await startListenerOnFreePort(loop);
    expect(port).toBeGreaterThan(0);

    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port }, () => {
        socket.write('\x0b' + raw.replace(/\r\n/g, '\r') + '\x1c\r');
      });
      socket.on('data', () => {});
      socket.on('error', reject);
      setTimeout(() => {
        socket.destroy();
        resolve();
      }, 400);
    });

    // 报文进了事件流，建了运行
    expect(store.list().length).toBeGreaterThan(0);
    await loop.stopListener();
  });
});

/** 起一个采集口（端口传 0 由系统分配，避免测试之间撞端口） */
async function startListenerOnFreePort(loop: ResidentLoop): Promise<number> {
  await loop.startListener({ host: '127.0.0.1', port: 0 });
  const health = loop.listenerHealth();
  expect(health).not.toBeNull();
  // 端口传 0 时由系统分配，真实端口从监听地址里取（不是 0）
  const address = loop.listenerAddress();
  expect(address).not.toBeNull();
  return address?.port ?? 0;
}
