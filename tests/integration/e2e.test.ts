import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readFileDrop } from '../../src/adapters/filedrop/reader.ts';
import { parseOrUR01 } from '../../src/adapters/hl7/parser.ts';
import { loadCriticalValueList, thresholdSourceOf } from '../../src/critical/list.ts';
import { OUTBOUND_ERROR_CODES } from '../../src/core/codes.ts';
import { RunStore } from '../../src/engine/store.ts';
import { ingestObservation } from '../../src/engine/ingest.ts';
import { submitSignoff } from '../../src/engine/signoff.ts';
import { exportAnomalyList } from '../../src/export/anomaly-list.ts';
import { OutboundClient, type FetchLike, type HttpRequestInit } from '../../src/outbound/client.ts';
import { CRITICAL_VALUES_PATH } from '../../src/outbound/critical-values.ts';
import { RESULTS_PATH, RESULT_BODY_FIELDS } from '../../src/outbound/results.ts';
import { dispatchCriticalNotice, dispatchForWriteback } from '../../src/outbound/dispatch.ts';
import { toAnomalyRows } from '../../src/ui/anomaly-list.ts';

/**
 * 端到端集成回归（任务 50）。
 *
 * 前面五十个任务各自证明「这一块能跑」。这一份证明的是**合起来能跑**：
 * 一条标本从材料进来，到结果进 LIS、留下可核对产物，中间每一次状态推进、
 * 每一道闸门、每一个失败分支都对得上。
 *
 * 四条链路（每条都是现场真会遇到的走向）：
 *
 * | 链路 | 走向 | 该被证明的事 |
 * |---|---|---|
 * | 成功 | HL7 报文 / 导出表 → 绑定 → 判定 → 回传 | 终态是「已回传」，事件流里有回执号 |
 * | 危急值 | 命中院内清单 → 挂起等人签字 | 无签字时**一次都不发**；签字后才发并落回执 |
 * | 失败 | LIS 5xx | 重试次数对、超次转「待人工处理」、原始响应体留证、**本地不标成功** |
 * | 歧义 | 同一标本命中多条申请单 | 拒判、**零** `/results` 调用 |
 *
 * 替身只在**测试数据层**：LIS 端点是一个按 HTTP 约定回包的本地函数，
 * 产品代码里没有任何针对替身的分支判断。真实院内端点本轮未实连。
 */

/** 本轮固定的「现在」：所有时刻都取它，产物才可复现 */
const NOW = '2026-12-09T09:47:15.000Z';

const HL7_FIXTURE = resolve(__dirname, '../fixtures/oru-sample.hl7');
const EXPORT_FIXTURE = resolve(__dirname, '../fixtures/export-sample.csv');
const CRITICAL_EXPORT_FIXTURE = resolve(__dirname, '../fixtures/export-critical-sample.csv');
const CRITICAL_LIST_FIXTURE = resolve(__dirname, '../fixtures/critical-list.csv');

const LIS_BASE_URL = 'https://lis.example-hospital.cn';

/** 一次出站调用的留痕 */
interface LisCall {
  path: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/**
 * LIS 端点替身：按路径与次数回包，记录每次调用。
 *
 * 替身只在这一层 —— 产品代码走的是真实的 `OutboundClient`
 * （真实的 URL 拼接、真实的请求头、真实的退避重试）。
 */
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
      url,
      headers: init.headers,
      body: init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    });
    const scripted = respond(path, attempt);
    return { status: scripted.status, text: async () => scripted.body };
  };
  return { impl, calls };
}

/** 出站客户端：真客户端 + 替身 fetch；退避不真睡（退避时长照样留痕） */
function makeClient(impl: FetchLike): { client: OutboundClient; waits: number[] } {
  const waits: number[] = [];
  const client = new OutboundClient({
    baseUrl: LIS_BASE_URL,
    apiKey: 'test-key-placeholder-1234',
    maxAttempts: 3,
    retryBaseMs: 500,
    fetchImpl: impl,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
    clock: () => NOW,
  });
  return { client, waits };
}

/** 每个用例一份干净的数据根目录 */
let workDir = '';
let store: RunStore;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'lab-e2e-'));
  store = new RunStore({ rootDir: workDir, clock: () => NOW });
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** 读 HL7 报文并解析出观测（与产品 CLI 竖切走同一个解析器） */
function readHl7Observations(filePath: string): {
  raw: string;
  lines: string[];
  observations: ReturnType<typeof parseOrUR01>;
} {
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);
  const observations = parseOrUR01(raw, {
    source_kind: 'hl7',
    source_ref: basename(filePath),
    source_line_ref: 0,
  });
  return { raw, lines, observations };
}

describe('端到端集成回归 · 标本进 LIS 的完整闭环', () => {
  it('成功链路：HL7 报文与导出表各走一遍绑定 → 判定 → 回传，终态是「已回传」且事件流里有回执号', async () => {
    const lis = makeLisStub((path) => {
      if (path === RESULTS_PATH) {
        return { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-20261209-0001' }) };
      }
      return { status: 404, body: JSON.stringify({ message: '未知端点' }) };
    });
    const { client } = makeClient(lis.impl);

    // ---- A 路：HL7 报文 --------------------------------------------------
    const { lines, observations } = readHl7Observations(HL7_FIXTURE);
    expect(observations).toHaveLength(1);

    const hl7Run = ingestObservation(store, observations[0], lines, null);
    expect(hl7Run.state).toBe('结果已产出');
    expect(store.get(hl7Run.run_id)?.adjudication?.verdict).toBe('accept');

    const hl7Outcome = await dispatchForWriteback(hl7Run, { client, store });
    expect(hl7Outcome.success).toBe(true);
    expect(hl7Outcome.dispatched).toBe(true);
    expect(hl7Outcome.receipt_no).toBe('LIS-R-20261209-0001');
    expect(hl7Outcome.error_code).toBeNull();

    // 终态与回执：索引投影与事件流都对得上
    const hl7Record = store.get(hl7Run.run_id);
    expect(hl7Record?.state).toBe('已回传');
    expect(hl7Record?.receipt?.receipt_no).toBe('LIS-R-20261209-0001');

    const hl7Events = store.eventsOf(hl7Run.run_id);
    const receiptEvent = hl7Events.find((event) => event.type === 'receipt.recorded');
    expect(receiptEvent?.payload.receipt_no).toBe('LIS-R-20261209-0001');
    // 状态序列一路推到底，中间没有跳步
    const statePath = hl7Events
      .filter((event) => event.type === 'run.state_changed')
      .map((event) => event.payload.to);
    expect(statePath).toEqual(['已收样', '已上机', '结果已产出', '回传中', '已回传']);

    // 请求头带幂等键；请求体逐字段是那 12 个字段，且不含患者标识
    const resultCalls = lis.calls.filter((call) => call.path === RESULTS_PATH);
    expect(resultCalls).toHaveLength(1);
    expect(resultCalls[0].headers['Idempotency-Key']).toBe(
      `${hl7Run.specimen_no}:${hl7Run.result_version}`,
    );
    expect(Object.keys(resultCalls[0].body).sort()).toEqual([...RESULT_BODY_FIELDS].sort());
    expect(JSON.stringify(resultCalls[0].body)).not.toContain('TESTP0001');

    // ---- B 路：仪器导出表 ------------------------------------------------
    const drop = readFileDrop(EXPORT_FIXTURE);
    expect(drop.observations.length).toBeGreaterThan(0);

    const dropRun = ingestObservation(store, drop.observations[0], [], null);
    expect(dropRun.state).toBe('结果已产出');

    const dropOutcome = await dispatchForWriteback(dropRun, { client, store });
    expect(dropOutcome.success).toBe(true);
    expect(store.get(dropRun.run_id)?.state).toBe('已回传');
    expect(lis.calls.filter((call) => call.path === RESULTS_PATH)).toHaveLength(2);

    // 导出表的这份标本也能点回原始行
    expect(dropRun.source.source_kind).toBe('filedrop');
    expect(dropRun.source.source_line_ref).toBeGreaterThan(0);
  });

  it('危急值链路：命中院内清单 → 停在「危急值待确认」且一次都没通知 → 双人签字后才发并落回执', async () => {
    const lis = makeLisStub((path) => {
      if (path === CRITICAL_VALUES_PATH) {
        return { status: 200, body: JSON.stringify({ receipt_no: 'LIS-C-20261209-0001' }) };
      }
      if (path === RESULTS_PATH) {
        return { status: 200, body: JSON.stringify({ receipt_no: 'LIS-R-20261209-0002' }) };
      }
      return { status: 404, body: JSON.stringify({ message: '未知端点' }) };
    });
    const { client } = makeClient(lis.impl);

    // 院内危急值清单（阈值只认本院清单）
    const listResult = loadCriticalValueList({ path: CRITICAL_LIST_FIXTURE, now: NOW });
    expect(listResult.ok).toBe(true);
    expect(listResult.list?.version).toContain('危急值清单');
    const thresholdSource = thresholdSourceOf(listResult.list);
    expect(thresholdSource).not.toBe('');

    // 命中清单的标本（血钾 6.8 mmol/L，清单上限 6.2）
    const drop = readFileDrop(CRITICAL_EXPORT_FIXTURE);
    const run = ingestObservation(store, drop.observations[0], [], {
      list: listResult.list,
      list_error: null,
    });

    // 停在「危急值待确认」等人签字
    expect(run.state).toBe('结果已产出');
    const paused = store.get(run.run_id);
    expect(paused?.state).toBe('危急值待确认');
    expect(paused?.pause?.status).toBe('waiting');
    expect(paused?.adjudication?.verdict).toBe('hold');

    // 前置闸门：无双人签字时 **一次都不发**（不是「发了被拒」）
    const blockedNotice = await dispatchCriticalNotice(run.run_id, { client, store });
    expect(blockedNotice.sent).toBe(false);
    expect(blockedNotice.gate_passed).toBe(false);
    expect(blockedNotice.gate_error_code).toBe('SIGNATURE_PENDING');
    expect(blockedNotice.receipt_no).toBeNull();
    expect(lis.calls.filter((call) => call.path === CRITICAL_VALUES_PATH)).toHaveLength(0);

    // 双人核对签字
    const record = store.get(run.run_id);
    const signoff = submitSignoff(store, run.run_id, {
      wait_key: record?.pause?.wait_key ?? '',
      confirmed_by: ['检验员甲', '检验员乙'],
      signed_at: '2026-12-09T09:52:00.000Z',
      threshold_source: thresholdSource,
      conclusion: '一致',
    });
    expect(signoff.ok).toBe(true);
    expect(signoff.state).toBe('危急值已通知');
    expect(store.get(run.run_id)?.pause?.confirmed_by).toEqual(['检验员甲', '检验员乙']);

    // 签字之后才真的发
    const notice = await dispatchCriticalNotice(run.run_id, { client, store });
    expect(notice.sent).toBe(true);
    expect(notice.success).toBe(true);
    expect(notice.receipt_no).toBe('LIS-C-20261209-0001');

    const noticeCalls = lis.calls.filter((call) => call.path === CRITICAL_VALUES_PATH);
    expect(noticeCalls).toHaveLength(1);
    expect(noticeCalls[0].headers['Idempotency-Key']).toBe(`${run.specimen_no}:1`);
    expect(noticeCalls[0].body.confirmed_by).toEqual(['检验员甲', '检验员乙']);
    expect(noticeCalls[0].body.threshold_source).toBe(thresholdSource);
    // 通知体不带患者标识
    expect(JSON.stringify(noticeCalls[0].body)).not.toContain('TESTP0021');

    // 通知回执落事件流（与结果回执分开存，两件事不混）
    const noticeEvent = store
      .eventsOf(run.run_id)
      .find((event) => event.type === 'critical.notice' && event.payload.result === 'sent');
    expect(noticeEvent?.payload.receipt_no).toBe('LIS-C-20261209-0001');
    expect(store.get(run.run_id)?.critical_notice?.receipt_no).toBe('LIS-C-20261209-0001');

    // 通知完才进回传队列并写回结果
    const writeback = await dispatchForWriteback(run, { client, store });
    expect(writeback.success).toBe(true);
    expect(writeback.receipt_no).toBe('LIS-R-20261209-0002');
    expect(store.get(run.run_id)?.state).toBe('已回传');

    // 全链状态序列：产出 → 待确认 → 已通知 → 回传中 → 已回传
    const statePath = store
      .eventsOf(run.run_id)
      .filter((event) => event.type === 'run.state_changed')
      .map((event) => event.payload.to);
    expect(statePath).toEqual([
      '已收样',
      '已上机',
      '结果已产出',
      '危急值待确认',
      '危急值已通知',
      '回传中',
      '已回传',
    ]);
  });

  it('失败链路：LIS 5xx → 重试计数对得上 → 超次转「待人工处理」→ 原始响应体留证 → 本地绝不标成功', async () => {
    const lis = makeLisStub(() => ({
      status: 503,
      body: JSON.stringify({ message: 'LIS 正在维护，请稍后重试' }),
    }));
    const { client, waits } = makeClient(lis.impl);

    const { lines, observations } = readHl7Observations(HL7_FIXTURE);
    const run = ingestObservation(store, observations[0], lines, null);

    const outcome = await dispatchForWriteback(run, { client, store });

    // 失败
    expect(outcome.success).toBe(false);
    expect(outcome.receipt_no).toBeNull();
    expect(outcome.error_code).toBe(OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED);
    expect(outcome.error_class).toBe('server');

    // 重试计数：3 次尝试，退避 500 / 1000ms
    expect(outcome.attempts).toHaveLength(3);
    expect(outcome.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2, 3]);
    expect(outcome.attempts[0].backoff_ms).toBe(500);
    expect(outcome.attempts[1].backoff_ms).toBe(1000);
    expect(outcome.attempts[2].backoff_ms).toBe(0);
    expect(waits).toEqual([500, 1000]);
    expect(lis.calls.filter((call) => call.path === RESULTS_PATH)).toHaveLength(3);

    // 超次转「待人工处理」，本地绝不标「已回传」
    expect(outcome.state).toBe('待人工处理');
    expect(store.get(run.run_id)?.state).toBe('待人工处理');
    expect(store.get(run.run_id)?.state).not.toBe('已回传');
    expect(store.get(run.run_id)?.receipt).toBeNull();

    // 原始响应体落事件流（厂商工程师要的就是这份）
    const failedEvent = store.eventsOf(run.run_id).find((event) => event.type === 'outbound.failed');
    expect(failedEvent?.payload.raw_body).toContain('LIS 正在维护');
    expect(failedEvent?.payload.error_code).toBe(OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED);
    expect(failedEvent?.payload.attempts).toBe(3);
    // 留证里带着当初发出的那份请求体，供原样重放
    expect((failedEvent?.payload.request_body as Record<string, unknown>).specimen_no).toBe(
      run.specimen_no,
    );

    // 每次重试都留痕
    const retryEvents = store.eventsOf(run.run_id).filter((event) => event.type === 'run.retried');
    expect(retryEvents).toHaveLength(3);
    expect(retryEvents.map((event) => event.payload.attempt)).toEqual([1, 2, 3]);

    // 落到《标本流转异常清单》：这条在清单里，失败类别与证据句都在
    const rows = toAnomalyRows(store.list(), NOW);
    const row = rows.find((item) => item.run_id === run.run_id);
    expect(row).toBeDefined();
    expect(row?.specimen_no).toBe(run.specimen_no);
    expect(row?.state).toBe('待人工处理');
    expect(row?.category_label).not.toBe('');
    expect(row?.evidence_span ?? '').toContain('LIS 正在维护');

    const exported = exportAnomalyList({ rows, generated_at: NOW });
    expect(exported.rows).toHaveLength(1);
    expect(exported.csv).toContain(run.specimen_no);
    // 清单不带患者可识别明细
    expect(exported.csv).not.toContain('TESTP0001');
  });

  it('歧义链路：同一标本命中多条申请单 → 拒判、不进回传队列、零 /results 调用', async () => {
    const lis = makeLisStub(() => ({
      status: 200,
      body: JSON.stringify({ receipt_no: 'LIS-R-20261209-9999' }),
    }));
    const { client } = makeClient(lis.impl);

    const { lines, observations } = readHl7Observations(HL7_FIXTURE);
    const run = ingestObservation(store, observations[0], lines, null, {
      his_queried: true,
      his_candidates: [
        { specimen_no: 'LAB202612091234', order_no: 'ORD20261209001', patient_ref: 'TESTP0001' },
        { specimen_no: 'LAB202612091234', order_no: 'ORD20261209099', patient_ref: 'TESTP0001' },
      ],
    });

    // 拒判并转待人工处理
    expect(run.state).toBe('待人工处理');
    const record = store.get(run.run_id);
    expect(record?.adjudication?.verdict).toBe('reject');
    expect(record?.adjudication?.error_code).toBe('BIND_ORDER_AMBIGUOUS');
    expect(record?.adjudication?.candidate_count).toBe(2);

    // 派发也发不出去：状态不在可调度集合内
    const outcome = await dispatchForWriteback(run, { client, store });
    expect(outcome.dispatched).toBe(false);
    expect(outcome.success).toBe(false);
    expect(outcome.blocked_error_code).toBe('FLOW_STATE_NOT_DISPATCHABLE');

    // 一次 /results 都没发生
    expect(lis.calls.filter((call) => call.path === RESULTS_PATH)).toHaveLength(0);
    expect(store.get(run.run_id)?.receipt).toBeNull();
  });
});
