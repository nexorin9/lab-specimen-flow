#!/usr/bin/env node
/**
 * 规模压测（任务 48）—— 数千条标本的内存占用与耗时度量。
 *
 * 跑的是**产品主路径**，不是另写一套测速逻辑：
 *
 * ```
 * 入站解析（HL7 报文 / 仪器导出表）
 *   → HIS 侧绑定取数（只读查询 → 行归一 → 候选归集）
 *   → 落运行 + 裁决 + 落 append-only 事件流
 *   → 回传队列（限并发 + 限速两道闸门）
 *   → 出站写回（真实出站客户端 → 本机协议替身）
 * ```
 *
 * 四条纪律：
 *
 * 1. **压测结果不是准确率** —— 这里量的是耗时、内存、体积、条数；
 *    判得对不对看 `reports/gold-matrix.json`（人工标注金标准）。
 * 2. **合成语料不参与通过判定** —— 输入来自任务 47 的语料生成器（同 seed 同产物），
 *    它只用来压测与观察鲁棒性，不用来声称准确率。
 * 3. **每轮用独立数据目录** —— 复用上一轮的目录会把「已经建好的索引」算进耗时里，
 *    量到的不再是真实开销。
 * 4. **出站走真实客户端** —— 请求体字段规范、幂等键头、回执语义走的都是产品代码；
 *    对端是**本机协议替身**（真实院内端点本轮不实连），替身边界写在产物里。
 *
 * 用法：
 *
 *   npm run bench:scale                                     # 默认 2000 条、seed 42
 *   npm run bench:scale -- --count 500 --seed 7             # 换规模与种子
 *   npm run bench:scale -- --corpus data/corpus --out reports/scale.json
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { runGenCorpus } from './gen-corpus.ts';
import { parseOrUR01 } from '../src/adapters/hl7/parser.ts';
import { readFileDrop } from '../src/adapters/filedrop/reader.ts';
import { matchHisOrderRows } from '../src/adapters/his/orders-rows.ts';
import { ingestObservation } from '../src/engine/ingest.ts';
import { RunStore } from '../src/engine/store.ts';
import { advanceState, stateChangePayload } from '../src/engine/state-machine.ts';
import { ConcurrencyLimiter } from '../src/queue/concurrency.ts';
import { CombinedFlowGate, Throttler } from '../src/queue/throttle.ts';
import { OutboundClient } from '../src/outbound/client.ts';
import { storeWritebackLedger, writebackResult } from '../src/outbound/results.ts';
import { loadCriticalValueList } from '../src/critical/list.ts';
import type { NormalizedObservation } from '../src/adapters/types.ts';
import type { HisOrderCandidate } from '../src/binding/binding.ts';
import type { CriticalContext } from '../src/adjudicate/verdict.ts';
import type { SpecimenRun } from '../src/core/types.ts';

/** 命令行参数 */
export interface ScaleOptions {
  /** 语料目录 */
  corpus: string;
  /** 标本条数 */
  count: number;
  /** 随机种子 */
  seed: number;
  /** 业务日期 */
  baseDate: string;
  /** 产物路径 */
  out: string;
  /** 复跑次数（取中位数） */
  repeat: number;
  /** 抽样查询次数 */
  querySamples: number;
  /** 每台仪器在途上限 */
  concurrencyLimit: number;
  /** 每台仪器每窗口条数上限；0 = 不限 */
  throttleLimit: number;
  /** 限速窗口（毫秒） */
  throttleWindowMs: number;
  /** 院内危急值清单路径 */
  criticalList: string;
  /** 同 seed 复跑耗时的允许偏差（百分比） */
  reproducibilityThresholdPct: number;
}

/** 默认值 */
export const DEFAULT_SCALE_OPTIONS: ScaleOptions = {
  corpus: 'data/corpus',
  count: 2000,
  seed: 42,
  baseDate: '20261209',
  out: 'reports/scale.json',
  repeat: 2,
  querySamples: 100,
  concurrencyLimit: 2,
  throttleLimit: 0,
  throttleWindowMs: 60_000,
  criticalList: 'tests/fixtures/critical-list.csv',
  reproducibilityThresholdPct: 40,
};

/** 解析参数 */
export function parseArgs(argv: readonly string[]): { options: ScaleOptions; error: string | null } {
  const options: ScaleOptions = { ...DEFAULT_SCALE_OPTIONS };
  let error: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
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
      case '--corpus':
        options.corpus = take();
        break;
      case '--count': {
        const raw = take();
        const value = Number(raw);
        if (!Number.isFinite(value) || value <= 0) {
          error = `--count 要一个正整数，收到「${raw}」`;
          break;
        }
        options.count = Math.floor(value);
        break;
      }
      case '--seed': {
        const raw = take();
        const value = Number(raw);
        if (!Number.isFinite(value)) {
          error = `--seed 要一个整数，收到「${raw}」`;
          break;
        }
        options.seed = Math.floor(value);
        break;
      }
      case '--base-date':
        options.baseDate = take();
        break;
      case '--out':
        options.out = take();
        break;
      case '--repeat': {
        const raw = take();
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 1) {
          error = `--repeat 要一个正整数，收到「${raw}」`;
          break;
        }
        options.repeat = Math.floor(value);
        break;
      }
      case '--query-samples': {
        const raw = take();
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 1) {
          error = `--query-samples 要一个正整数，收到「${raw}」`;
          break;
        }
        options.querySamples = Math.floor(value);
        break;
      }
      case '--concurrency-limit': {
        const raw = take();
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0) {
          error = `--concurrency-limit 要一个非负整数，收到「${raw}」`;
          break;
        }
        options.concurrencyLimit = Math.floor(value);
        break;
      }
      case '--throttle-limit': {
        const raw = take();
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0) {
          error = `--throttle-limit 要一个非负整数（0 = 不限），收到「${raw}」`;
          break;
        }
        options.throttleLimit = Math.floor(value);
        break;
      }
      case '--throttle-window-ms': {
        const raw = take();
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 1) {
          error = `--throttle-window-ms 要一个正整数，收到「${raw}」`;
          break;
        }
        options.throttleWindowMs = Math.floor(value);
        break;
      }
      case '--critical-list':
        options.criticalList = take();
        break;
      default:
        break;
    }
  }

  return { options, error };
}

/** 帮助 */
export function helpText(): string {
  return [
    '规模压测：数千条标本的内存占用与耗时度量',
    '',
    '用法：',
    '  npm run bench:scale -- [参数]',
    '',
    '参数：',
    '  --corpus <dir>            语料目录（默认 data/corpus；条数或种子对不上就现场生成到临时目录）',
    '  --count <n>               标本条数（默认 2000）',
    '  --seed <n>                随机种子（默认 42）',
    '  --base-date <d>           业务日期 YYYYMMDD（默认 20261209）',
    '  --out <file>              产物路径（默认 reports/scale.json）',
    '  --repeat <n>              复跑次数（默认 2，取中位数并比偏差）',
    '  --query-samples <n>       索引抽样查询次数（默认 100）',
    '  --concurrency-limit <n>   每台仪器在途上限（默认 2）',
    '  --throttle-limit <n>      每台仪器每窗口条数上限（默认 0 = 不限）',
    '  --throttle-window-ms <n>  限速窗口毫秒（默认 60000）',
    '  --critical-list <file>    院内危急值清单（默认 tests/fixtures/critical-list.csv）',
    '',
    '说明：这里量的是耗时、内存、体积与条数，**不是准确率**；',
    '      判得对不对看 npm run gold:eval 落的 reports/gold-matrix.json。',
  ].join('\n');
}

/** 一个阶段的耗时与占比 */
export interface ScaleStage {
  /** 阶段标识 */
  stage: string;
  /** 中文说明 */
  label: string;
  /** 耗时（毫秒） */
  ms: number;
  /** 占总耗时的百分比 */
  share_pct: number;
  /** 这一阶段发生了什么 */
  detail: string;
}

/** 一轮压测的结果 */
export interface ScaleRound {
  /** 本轮总耗时（毫秒） */
  total_ms: number;
  /** 各阶段耗时与占比 */
  stages: ScaleStage[];
  /** 内存峰值（RSS，字节） */
  peak_rss_bytes: number;
  /** 内存峰值折合 MB */
  peak_rss_mb: number;
  /** 采样了几次内存 */
  rss_samples: number;
  /** 事件流落盘体积（字节） */
  event_stream_bytes: number;
  /** 事件流文件数 */
  event_files: number;
  /** 事件总条数 */
  event_count: number;
  /** 索引里的运行条数 */
  index_runs: number;
  /** 入站观测条数 */
  observation_count: number;
  /** 标本份数 */
  specimen_count: number;
  /** 两条取数路的一致性 */
  conformance: {
    hl7_observations: number;
    filedrop_observations: number;
    specimen_set_equal: boolean;
    note: string;
  };
  /** HIS 侧取数结果 */
  his: {
    queried: number;
    matched: number;
    ambiguous: number;
    mismatched: number;
    not_found: number;
  };
  /** 裁决结论分布 */
  verdicts: { accept: number; reject: number; hold: number };
  /** 运行状态分布 */
  states: Record<string, number>;
  /** 回传队列 */
  queue: {
    queued: number;
    allowed: number;
    waiting: number;
    critical_held: number;
    concurrency_limit: number;
    throttle_limit: number;
    note: string;
  };
  /** 出站写回 */
  writeback: {
    attempted: number;
    succeeded: number;
    failed: number;
    receipts: number;
    replay_attempts: number;
    replay_skipped: number;
    replay_external_calls: number;
    endpoint: string;
  };
  /** 索引抽样查询 */
  index_query: {
    samples: number;
    avg_us: number;
    p95_us: number;
    max_us: number;
  };
  /** 这一轮量的是什么、不代表什么 */
  note: string;
}

/** 一轮压测的入参 */
export interface ScaleRoundOptions {
  corpusDir: string;
  dataDir: string;
  criticalListPath: string;
  concurrencyLimit: number;
  throttleLimit: number;
  throttleWindowMs: number;
  querySamples: number;
}

/** 语料内容 */
interface Corpus {
  /** HL7 报文原文 */
  messages: string[];
  /** 仪器导出表路径 */
  filedropPath: string;
  /** HIS 只读 HTTP 响应（按标本号索引） */
  hisResponses: Record<string, unknown[]>;
  /** 语料清单 */
  manifest: Record<string, unknown>;
}

/** 读语料 */
export function loadCorpus(corpusDir: string): Corpus {
  const manifestPath = join(corpusDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;

  const messages = readFileSync(join(corpusDir, 'hl7', 'oru-messages.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => (JSON.parse(line) as { message: string }).message);

  const his = JSON.parse(readFileSync(join(corpusDir, 'his', 'http-orders.json'), 'utf8')) as {
    responses: Record<string, unknown[]>;
  };

  return {
    messages,
    filedropPath: join(corpusDir, 'filedrop', 'export-main.csv'),
    hisResponses: his.responses ?? {},
    manifest,
  };
}

/** 语料准备结果 */
export interface PreparedCorpus {
  /** 实际使用的语料目录 */
  dir: string;
  /** 标本条数 */
  count: number;
  /** 随机种子 */
  seed: number;
  /** 是否是本次现场生成的 */
  generated: boolean;
  /** 临时目录清理（现场生成时才有） */
  cleanup: () => void;
}

/**
 * 备好语料。
 *
 * 目录里已有的语料**条数与种子都对得上**就复用；对不上就**另生成一份到临时目录**，
 * 不覆盖既有语料 —— 语料是别处（任务 47 的产物）也在用的东西，
 * 压测不该顺手把它改了。
 */
export async function prepareCorpus(options: ScaleOptions): Promise<PreparedCorpus> {
  const dir = resolve(options.corpus);
  const manifestPath = join(dir, 'manifest.json');

  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        count?: number;
        seed?: number;
      };
      if (manifest.count === options.count && manifest.seed === options.seed) {
        return {
          dir,
          count: manifest.count,
          seed: manifest.seed,
          generated: false,
          cleanup: () => {},
        };
      }
    } catch {
      // 清单读不了就当没有，走现场生成
    }
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'lab-scale-corpus-'));
  await runGenCorpus(
    [
      '--count',
      String(options.count),
      '--seed',
      String(options.seed),
      '--out',
      tmpDir,
      '--base-date',
      options.baseDate,
    ],
    () => {},
  );
  return {
    dir: tmpDir,
    count: options.count,
    seed: options.seed,
    generated: true,
    cleanup: () => rmSync(tmpDir, { recursive: true, force: true }),
  };
}

/** 本机 LIS 协议替身：只认结果写回端点，回一个回执号 */
function createLocalLisStub(): {
  fetchImpl: (url: string, init: { headers?: Record<string, string> }) => Promise<{
    status: number;
    text(): Promise<string>;
  }>;
  calls: () => number;
} {
  let calls = 0;
  let sequence = 0;
  return {
    fetchImpl: async (url, init) => {
      calls += 1;
      sequence += 1;
      const headers = init.headers ?? {};
      const idempotencyKey = headers['Idempotency-Key'] ?? '';
      if (!idempotencyKey) {
        return {
          status: 400,
          text: async () => '{"error":"missing idempotency key"}',
        };
      }
      const receiptNo = `LIS-R-${String(sequence).padStart(6, '0')}`;
      return {
        status: 200,
        text: async () => JSON.stringify({ receipt_no: receiptNo, accepted: true, endpoint: url }),
      };
    },
    calls: () => calls,
  };
}

/** 中位数 */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/** 百分位 */
function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index];
}

/** 事件流目录体积 */
function measureEventStream(dataDir: string): { bytes: number; files: number } {
  const eventsDir = join(dataDir, 'events');
  if (!existsSync(eventsDir)) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  for (const name of readdirSync(eventsDir)) {
    const full = join(eventsDir, name);
    if (!statSync(full).isFile()) continue;
    files += 1;
    bytes += statSync(full).size;
  }
  return { bytes, files };
}

/**
 * 跑一轮完整流水线并度量。
 *
 * 每轮用**独立的数据目录** —— 复用上一轮会把「已经建好的索引」算进耗时，
 * 量到的就不是真实开销了。
 */
export async function runScaleRound(options: ScaleRoundOptions): Promise<ScaleRound> {
  const corpus = loadCorpus(options.corpusDir);
  const rssPeak = { bytes: 0, samples: 0 };
  const sampleRss = (): void => {
    const rss = process.memoryUsage.rss();
    rssPeak.samples += 1;
    if (rss > rssPeak.bytes) rssPeak.bytes = rss;
  };

  const totalStart = performance.now();

  // ---- 阶段 1：入站解析（HL7 报文 + 仪器导出表）--------------------------
  const inboundStart = performance.now();

  const hl7Start = performance.now();
  const observations: NormalizedObservation[] = [];
  const linesBySpecimen = new Map<string, string[]>();
  for (const message of corpus.messages) {
    const lines = message.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);
    const parsed = parseOrUR01(message, {
      source_kind: 'hl7',
      source_ref: 'corpus/oru-messages.jsonl',
      source_line_ref: 0,
    });
    for (const observation of parsed) {
      observations.push(observation);
      if (!linesBySpecimen.has(observation.specimen_no)) {
        linesBySpecimen.set(observation.specimen_no, lines);
      }
    }
    sampleRss();
  }
  const hl7Ms = performance.now() - hl7Start;

  const filedropStart = performance.now();
  const filedrop = readFileDrop(corpus.filedropPath);
  const filedropMs = performance.now() - filedropStart;
  sampleRss();

  const hl7Specimens = new Set(observations.map((observation) => observation.specimen_no));
  const filedropSpecimens = new Set(filedrop.observations.map((observation) => observation.specimen_no));
  const specimenSetEqual =
    hl7Specimens.size === filedropSpecimens.size &&
    [...hl7Specimens].every((specimenNo) => filedropSpecimens.has(specimenNo));

  const inboundMs = performance.now() - inboundStart;

  // ---- 阶段 2：HIS 侧绑定取数 -------------------------------------------
  const bindingStart = performance.now();
  const candidatesBySpecimen = new Map<string, HisOrderCandidate[]>();
  const hisStats = { queried: 0, matched: 0, ambiguous: 0, mismatched: 0, not_found: 0 };
  for (const specimenNo of hl7Specimens) {
    const rows = corpus.hisResponses[specimenNo] ?? [];
    const match = matchHisOrderRows(specimenNo, rows);
    hisStats.queried += 1;
    if (match.ambiguous) hisStats.ambiguous += 1;
    if (match.mismatched_rows.length > 0) hisStats.mismatched += 1;
    if (match.rows.length === 0) hisStats.not_found += 1;
    else hisStats.matched += 1;
    candidatesBySpecimen.set(
      specimenNo,
      match.rows.map((row) => ({
        specimen_no: row.specimen_no,
        order_no: row.order_no,
        patient_ref: row.patient_ref,
        test_codes: row.test_codes,
      })),
    );
  }
  const bindingMs = performance.now() - bindingStart;
  sampleRss();

  // ---- 阶段 3：落运行 + 裁决 + 落事件流 -----------------------------------
  const store = new RunStore({ rootDir: options.dataDir });
  store.restore();

  const criticalLoad = loadCriticalValueList({ path: options.criticalListPath });
  const criticalContext: CriticalContext = criticalLoad.ok
    ? { list: criticalLoad.list }
    : {
        list: null,
        list_error: {
          error_code: criticalLoad.error_code ?? 'CRITICAL_LIST_MISSING',
          reason: criticalLoad.reason,
        },
      };

  const engineStart = performance.now();
  const runs: SpecimenRun[] = [];
  for (const observation of observations) {
    runs.push(
      ingestObservation(
        store,
        observation,
        linesBySpecimen.get(observation.specimen_no) ?? [],
        criticalContext,
        {
          his_candidates: candidatesBySpecimen.get(observation.specimen_no) ?? [],
          his_queried: true,
        },
      ),
    );
    if (runs.length % 200 === 0) sampleRss();
  }
  const engineMs = performance.now() - engineStart;
  sampleRss();

  // ---- 阶段 4：回传队列（筛选可回传条目 + 按仪器归队）--------------------
  const queueStart = performance.now();
  const queueable: SpecimenRun[] = [];
  let criticalHeld = 0;
  for (const run of runs) {
    const state = store.get(run.run_id)?.state;
    if (state === '结果已产出') queueable.push(run);
    else if (state === '危急值待确认') criticalHeld += 1;
  }
  const queueMs = performance.now() - queueStart;
  sampleRss();

  // ---- 阶段 5：过闸门 + 出站写回（真实客户端 → 本机协议替身）--------------
  const writebackStart = performance.now();
  const concurrency = new ConcurrencyLimiter({ defaultLimit: options.concurrencyLimit });
  const throttler = new Throttler({
    defaultLimit: options.throttleLimit,
    windowMs: options.throttleWindowMs,
  });
  const gate = new CombinedFlowGate({ concurrency, throttler });

  const stub = createLocalLisStub();
  const client = new OutboundClient({
    baseUrl: 'http://127.0.0.1:0/lis',
    apiKey: 'bench-local-substitute',
    fetchImpl: stub.fetchImpl as never,
    sleep: async () => {},
  });
  const ledger = storeWritebackLedger(store);

  let allowed = 0;
  let waiting = 0;
  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  let receipts = 0;
  for (const run of queueable) {
    const decision = gate.tryAcquire(run.analyzer_id, run.run_id, { specimen_no: run.specimen_no });
    if (!decision.allowed) {
      waiting += 1;
      continue;
    }
    allowed += 1;
    attempted += 1;
    try {
      advanceState(run, '回传中', {
        actor: 'program',
        result_status: run.result_status,
        binding: 'confirmed',
      });
      store.append({
        run_id: run.run_id,
        type: 'run.state_changed',
        payload: stateChangePayload('结果已产出', '回传中', {
          actor: 'program',
          reason: '进入回传队列',
        }),
      });
    } catch {
      failed += 1;
      concurrency.release(run.analyzer_id, run.run_id, 'manual');
      continue;
    }
    const outcome = await writebackResult({ client, run, ledger, store });
    if (outcome.success) {
      succeeded += 1;
      if (outcome.receipt_no) receipts += 1;
    } else {
      failed += 1;
    }
    concurrency.release(run.analyzer_id, run.run_id, outcome.success ? 'success' : 'manual');
  }
  const writebackMs = performance.now() - writebackStart;
  sampleRss();

  // ---- 阶段 6：重放自检（幂等台账必须拦住第二次外发）--------------------
  const replayStart = performance.now();
  const callsBeforeReplay = stub.calls();
  let replayAttempts = 0;
  let replaySkipped = 0;
  for (const run of queueable) {
    if (store.get(run.run_id)?.state !== '已回传') continue;
    replayAttempts += 1;
    const outcome = await writebackResult({ client, run, ledger, store });
    if (outcome.skipped) replaySkipped += 1;
  }
  const replayExternalCalls = stub.calls() - callsBeforeReplay;
  const replayMs = performance.now() - replayStart;

  // ---- 索引抽样查询 -----------------------------------------------------
  const records = store.list();
  const queryTimesUs: number[] = [];
  for (let i = 0; i < options.querySamples; i += 1) {
    const record = records[(i * 37) % records.length];
    if (!record) continue;
    const queryStart = performance.now();
    store.get(record.run_id);
    queryTimesUs.push((performance.now() - queryStart) * 1000);
  }

  const eventStream = measureEventStream(options.dataDir);
  const totalMs = performance.now() - totalStart;

  const verdicts = { accept: 0, reject: 0, hold: 0 };
  const states: Record<string, number> = {};
  for (const record of store.list()) {
    states[record.state] = (states[record.state] ?? 0) + 1;
    const verdict = record.adjudication?.verdict;
    if (verdict === 'accept') verdicts.accept += 1;
    else if (verdict === 'hold') verdicts.hold += 1;
    else verdicts.reject += 1;
  }

  const stages: ScaleStage[] = [
    {
      stage: 'inbound',
      label: '入站解析',
      ms: Math.round(inboundMs),
      share_pct: 0,
      detail: `HL7 ${corpus.messages.length} 份报文 → ${observations.length} 条观测（${Math.round(hl7Ms)}ms）；仪器导出表 → ${filedrop.observations.length} 条观测（${Math.round(filedropMs)}ms）`,
    },
    {
      stage: 'binding',
      label: 'HIS 侧绑定取数',
      ms: Math.round(bindingMs),
      share_pct: 0,
      detail: `查 ${hisStats.queried} 个标本号；命中 ${hisStats.matched}、歧义 ${hisStats.ambiguous}、号段不符 ${hisStats.mismatched}、查无此单 ${hisStats.not_found}`,
    },
    {
      stage: 'engine',
      label: '落运行 + 裁决 + 落事件流',
      ms: Math.round(engineMs),
      share_pct: 0,
      detail: `${runs.length} 条运行落 append-only 事件流；放行 ${verdicts.accept} / 挂起 ${verdicts.hold} / 拒判 ${verdicts.reject}`,
    },
    {
      stage: 'queue',
      label: '回传队列（筛选 + 归队）',
      ms: Math.round(queueMs),
      share_pct: 0,
      detail: `可回传 ${queueable.length} 条入队；危急值挂起等人签字 ${criticalHeld} 条（不进回传队列）`,
    },
    {
      stage: 'writeback',
      label: '过闸门 + 出站写回',
      ms: Math.round(writebackMs),
      share_pct: 0,
      detail: `放行 ${allowed} 条、等待 ${waiting} 条；写回尝试 ${attempted} 条、成功 ${succeeded} 条（回执 ${receipts} 个）、失败 ${failed} 条`,
    },
    {
      stage: 'replay',
      label: '重放自检',
      ms: Math.round(replayMs),
      share_pct: 0,
      detail: `重放 ${replayAttempts} 条，幂等台账拦下 ${replaySkipped} 条；外发次数增量 ${replayExternalCalls}（须为 0）`,
    },
  ];
  for (const stage of stages) {
    stage.share_pct = totalMs > 0 ? Math.round((stage.ms / totalMs) * 1000) / 10 : 0;
  }

  return {
    total_ms: Math.round(totalMs),
    stages,
    peak_rss_bytes: rssPeak.bytes,
    peak_rss_mb: Math.round((rssPeak.bytes / 1024 / 1024) * 10) / 10,
    rss_samples: rssPeak.samples,
    event_stream_bytes: eventStream.bytes,
    event_files: eventStream.files,
    event_count: store.totalEvents(),
    index_runs: store.size(),
    observation_count: observations.length,
    specimen_count: hl7Specimens.size,
    conformance: {
      hl7_observations: observations.length,
      filedrop_observations: filedrop.observations.length,
      specimen_set_equal: specimenSetEqual,
      note: '两条取数路（HL7 报文 / 仪器导出表）在同一份语料上读出的标本集合应当一致；差异只允许出现在来源标记字段。',
    },
    his: hisStats,
    verdicts,
    states,
    queue: {
      queued: queueable.length,
      allowed,
      waiting,
      critical_held: criticalHeld,
      concurrency_limit: options.concurrencyLimit,
      throttle_limit: options.throttleLimit,
      note:
        `限并发 ${options.concurrencyLimit} 条/台、限速 ${
          options.throttleLimit === 0 ? '不限' : `${options.throttleLimit} 条/台/窗口`
        }；危急值标本挂在「危急值待确认」等人签字，不进回传队列，所以队列里没有插队对象。`,
    },
    writeback: {
      attempted,
      succeeded,
      failed,
      receipts,
      replay_attempts: replayAttempts,
      replay_skipped: replaySkipped,
      replay_external_calls: replayExternalCalls,
      endpoint:
        '本机协议替身（127.0.0.1；出站客户端、请求体字段规范、幂等键头与回执语义为真实实现，真实院内 LIS 端点本轮不实连）',
    },
    index_query: {
      samples: queryTimesUs.length,
      avg_us: Math.round((queryTimesUs.reduce((sum, value) => sum + value, 0) / Math.max(1, queryTimesUs.length)) * 10) / 10,
      p95_us: Math.round(percentile(queryTimesUs, 0.95) * 10) / 10,
      max_us: Math.round(Math.max(0, ...queryTimesUs) * 10) / 10,
    },
    note:
      '本轮量的是耗时、内存、体积与条数，**不是准确率**；判得对不对看 reports/gold-matrix.json（人工标注金标准）。' +
      '输入为任务 47 的合成语料，**不参与通过判定**。',
  };
}

/** 压测报告（落盘形态） */
export interface ScaleReport {
  /** 报告生成时刻 */
  generated_at: string;
  /** 压测配置 */
  config: {
    corpus: string;
    corpus_generated: boolean;
    count: number;
    seed: number;
    repeat: number;
    query_samples: number;
    concurrency_limit: number;
    throttle_limit: number;
    throttle_window_ms: number;
    critical_list: string;
  };
  /** 各轮结果 */
  rounds: ScaleRound[];
  /** 中位数汇总 */
  median: {
    total_ms: number;
    peak_rss_mb: number;
    event_stream_bytes: number;
    index_runs: number;
    observation_count: number;
    index_query_avg_us: number;
  };
  /** 同 seed 复跑的可复现性 */
  reproducibility: {
    threshold_pct: number;
    total_ms: number[];
    spread_ms: number;
    spread_pct: number;
    within_threshold: boolean;
    note: string;
  };
  /** 小规模基线（索引查询是否随规模退化） */
  index_scaling: {
    baseline_specimens: number;
    baseline_index_runs: number;
    baseline_index_query_avg_us: number;
    scale_specimens: number;
    scale_index_runs: number;
    scale_index_query_avg_us: number;
    degraded: boolean;
    note: string;
  };
  /** 这一轮量的是什么、不代表什么 */
  disclaimer: string;
}

/**
 * 跑整套压测并落盘。
 *
 * 落三样东西：
 * 1. **规模轮**（默认 2000 条）—— 总耗时、各阶段占比、内存峰值、事件流体积、索引条数；
 * 2. **可复现性** —— 同 seed 复跑若干次，耗时的允许偏差写明；
 * 3. **索引是否退化** —— 小规模基线与规模轮的索引抽样查询耗时对比。
 */
export async function runScaleBench(
  options: ScaleOptions,
  write: (line: string) => void = (line) => console.log(line),
): Promise<{ report: ScaleReport; exit_code: number }> {
  const prepared = await prepareCorpus(options);
  const corpusDir = prepared.dir;

  const workRoot = mkdtempSync(join(tmpdir(), 'lab-scale-'));
  const rounds: ScaleRound[] = [];
  let baseline: ScaleRound;
  try {
    for (let i = 0; i < options.repeat; i += 1) {
      const round = await runScaleRound({
        corpusDir,
        dataDir: join(workRoot, `round-${i}`),
        criticalListPath: resolve(options.criticalList),
        concurrencyLimit: options.concurrencyLimit,
        throttleLimit: options.throttleLimit,
        throttleWindowMs: options.throttleWindowMs,
        querySamples: options.querySamples,
      });
      rounds.push(round);
      write(
        `  第 ${i + 1} 轮  总耗时 ${round.total_ms}ms · 峰值内存 ${round.peak_rss_mb}MB · 事件流 ${(
          round.event_stream_bytes / 1024
        ).toFixed(0)}KB · 索引 ${round.index_runs} 条`,
      );
    }

    // ---- 小规模基线：索引查询耗时是否随规模退化 --------------------------
    const baselineCorpusDir = join(workRoot, 'baseline-corpus');
    await runGenCorpus(
      [
        '--count',
        '200',
        '--seed',
        String(options.seed),
        '--out',
        baselineCorpusDir,
        '--base-date',
        options.baseDate,
      ],
      () => {},
    );
    baseline = await runScaleRound({
      corpusDir: baselineCorpusDir,
      dataDir: join(workRoot, 'baseline-run'),
      criticalListPath: resolve(options.criticalList),
      concurrencyLimit: options.concurrencyLimit,
      throttleLimit: options.throttleLimit,
      throttleWindowMs: options.throttleWindowMs,
      querySamples: options.querySamples,
    });
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
    prepared.cleanup();
  }

  const scaleRound = rounds[0];
  const totals = rounds.map((round) => round.total_ms);
  const medianTotal = median(totals);
  const spreadMs = Math.max(...totals) - Math.min(...totals);
  const spreadPct = medianTotal > 0 ? Math.round((spreadMs / medianTotal) * 1000) / 10 : 0;

  const report: ScaleReport = {
    generated_at: new Date().toISOString(),
    config: {
      corpus: corpusDir,
      corpus_generated: prepared.generated,
      count: prepared.count,
      seed: prepared.seed,
      repeat: options.repeat,
      query_samples: options.querySamples,
      concurrency_limit: options.concurrencyLimit,
      throttle_limit: options.throttleLimit,
      throttle_window_ms: options.throttleWindowMs,
      critical_list: options.criticalList,
    },
    rounds,
    median: {
      total_ms: medianTotal,
      peak_rss_mb: scaleRound.peak_rss_mb,
      event_stream_bytes: scaleRound.event_stream_bytes,
      index_runs: scaleRound.index_runs,
      observation_count: scaleRound.observation_count,
      index_query_avg_us: scaleRound.index_query.avg_us,
    },
    reproducibility: {
      threshold_pct: options.reproducibilityThresholdPct,
      total_ms: totals,
      spread_ms: spreadMs,
      spread_pct: spreadPct,
      within_threshold: spreadPct <= options.reproducibilityThresholdPct,
      note:
        `同一份语料（同 seed ${prepared.seed}）复跑 ${options.repeat} 次，单轮总耗时的最大偏差 ` +
        `${spreadPct}%，允许上限 ${options.reproducibilityThresholdPct}%。` +
        '超过上限说明机器负载或实现有波动，先查环境再谈结论。',
    },
    index_scaling: {
      baseline_specimens: baseline.specimen_count,
      baseline_index_runs: baseline.index_runs,
      baseline_index_query_avg_us: baseline.index_query.avg_us,
      scale_specimens: scaleRound.specimen_count,
      scale_index_runs: scaleRound.index_runs,
      scale_index_query_avg_us: scaleRound.index_query.avg_us,
      degraded:
        baseline.index_query.avg_us > 0 &&
        scaleRound.index_query.avg_us > baseline.index_query.avg_us * 2,
      note:
        'append-only JSONL + 内存索引：索引查询按 run_id 命中内存表，规模变大只增加表长，不增加查询步数。' +
        '判据：规模轮的抽样查询平均耗时不超过小规模基线的 2 倍（基线为 0 时按未退化计 —— ' +
        '内存命中是亚微秒级，比值本身对噪声敏感，真正的结论是查询步数不随表长增长）。',
    },
    disclaimer:
      '本报告量的是耗时、内存、体积与条数，**不是准确率**；' +
      '判得对不对看 reports/gold-matrix.json（人工标注金标准）。' +
      '输入为任务 47 的合成语料，**不参与通过判定**。',
  };

  const outPath = resolve(options.out);
  mkdirSync(resolve(outPath, '..'), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  write('规模压测完成');
  write(
    `  语料      ${corpusDir}（${report.config.count} 条标本 · seed ${report.config.seed}${
      report.config.corpus_generated ? ' · 本次现场生成' : ' · 复用既有语料'
    }）`,
  );
  write(`  总耗时    ${report.median.total_ms} ms（中位数，${options.repeat} 轮）`);
  write(`  内存峰值  ${report.median.peak_rss_mb} MB`);
  write(
    `  事件流    ${(report.median.event_stream_bytes / 1024).toFixed(0)} KB · 索引 ${report.median.index_runs} 条`,
  );
  write(`  索引查询  平均 ${report.median.index_query_avg_us} μs（抽样 ${options.querySamples} 次）`);
  write(
    `  可复现性  复跑偏差 ${report.reproducibility.spread_pct}%（上限 ${options.reproducibilityThresholdPct}%）· ${
      report.reproducibility.within_threshold ? '通过' : '超出阈值'
    }`,
  );
  write(`  索引退化  ${report.index_scaling.degraded ? '已退化' : '未退化'}`);
  write(`  产物      ${options.out}`);
  write('  说明      本轮量的是耗时与条数，不是准确率（准确率看 reports/gold-matrix.json）。');

  return { report, exit_code: report.reproducibility.within_threshold ? 0 : 1 };
}

/** 入口 */
async function main(): Promise<void> {
  const { options, error } = parseArgs(process.argv.slice(2));
  if (error) {
    console.log(error);
    console.log(helpText());
    process.exitCode = 1;
    return;
  }
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(helpText());
    return;
  }
  const { exit_code } = await runScaleBench(options);
  process.exitCode = exit_code;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  void main();
}
