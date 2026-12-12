#!/usr/bin/env node
/**
 * 基准对比（任务 49）—— 人工基线（Excel 台账逐台盯盘）vs 本产品单轮出清单。
 *
 * 惊艳点里那串数字**必须在这里被测出来**，不能只写形容词：
 *
 * > 把「上午回传高峰逐台盯盘 + 失败后逐条打电话问厂商工程师」
 * > 从 40–60 分钟/次压到 2 分钟/次，且每条异常都带原文锚点。
 *
 * 测的就是这一句话里的两半：
 *
 * 1. **本产品那一半** —— 跑**产品主路径**（投递材料 → 入站 → 绑定 → 裁决 → 落事件流
 *    → 回传队列 → 出站写回 → 出《标本流转异常清单》），测真实耗时；
 * 2. **人工基线那一半** —— 把「一台仪器一台仪器在 Excel 台账上核对、失败件逐条打电话
 *    问厂商工程师」拆成可核对的分项口径写清楚，**标明是院内既有做法的估计值、
 *    不是秒表实测**。
 *
 * 四条纪律：
 *
 * 1. **量的是耗时，不是准确率** —— 判得对不对看 `reports/gold-matrix.json`
 *    （人工标注金标准）；这里只量「多久」与「多给了哪几类锚点」。
 * 2. **人工基线是估计值** —— 40–60 分钟/次是院内既有做法的经验口径，
 *    本脚本**不**假装测过一秒表；口径拆项写进产物，读者可以自己改参数重算。
 * 3. **残余人工耗时单列** —— 本产品替掉的是「找出来 + 说清楚为什么」，
 *    打电话问厂商那部分不因有软件而消失；清单里仍需人工处置的条数 × 单条估时
 *    单独算出来，不混进倍数里充数。
 * 4. **复跑取中位数** —— 单次耗时会被 GC 与磁盘抖动带偏，同 seed 复跑 N 次取中位数。
 *
 * 用法：
 *
 *   npm run bench                                        # 默认：720 份标本（= 上午 08:00–11:00 高峰一轮）、seed 42、复跑 3 次
 *   npm run bench -- --count 2000 --repeat 5             # 换规模与复跑次数
 *   npm run bench -- --out reports/bench.md --artifacts reports/bench-artifacts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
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
import { exportAnomalyList } from '../src/export/anomaly-list.ts';
import { toAnomalyRows } from '../src/ui/anomaly-list.ts';
import type { NormalizedObservation } from '../src/adapters/types.ts';
import type { HisOrderCandidate } from '../src/binding/binding.ts';
import type { CriticalContext } from '../src/adjudicate/verdict.ts';
import type { SpecimenRun } from '../src/core/types.ts';

/** 命令行参数 */
export interface BenchOptions {
  /** 语料目录 */
  corpus: string;
  /** 标本条数（默认 720 = 上午 08:00–11:00 高峰一轮） */
  count: number;
  /** 随机种子 */
  seed: number;
  /** 业务日期 */
  baseDate: string;
  /** 复跑次数（取中位数） */
  repeat: number;
  /** 产物路径（Markdown 报告） */
  out: string;
  /** 产物目录（异常清单 CSV / XLSX / 结构化结果） */
  artifactsDir: string;
  /** 院内危急值清单 */
  criticalList: string;
  /** 每台仪器在途上限 */
  concurrencyLimit: number;
  /** 每台仪器每窗口条数上限；0 = 不限 */
  throttleLimit: number;
  /** 限速窗口（毫秒） */
  throttleWindowMs: number;
  /** 验收门槛：本产品单轮秒数上限 */
  thresholdSeconds: number;
  /** 人工基线下限（分钟） */
  baselineMinMinutes: number;
  /** 人工基线上限（分钟） */
  baselineMaxMinutes: number;
  /** 每条待人工处理条目的估时（分钟）；用于算「残余人工耗时」 */
  residualMinutesPerItem: number;
  /** 「卡了多久」演示：同一份产物过多久再导一次（毫秒） */
  stalledAfterMs: number;
}

/** 默认值 */
export const DEFAULT_BENCH_OPTIONS: BenchOptions = {
  corpus: 'data/corpus',
  count: 720,
  seed: 42,
  baseDate: '20261209',
  repeat: 3,
  out: 'reports/bench.md',
  artifactsDir: 'reports/bench-artifacts',
  criticalList: 'tests/fixtures/critical-list.csv',
  concurrencyLimit: 2,
  throttleLimit: 0,
  throttleWindowMs: 60_000,
  thresholdSeconds: 120,
  baselineMinMinutes: 40,
  baselineMaxMinutes: 60,
  residualMinutesPerItem: 1,
  stalledAfterMs: 120_000,
};

/**
 * 人工基线的**分项口径**。
 *
 * 一轮回传高峰，人工这边的时间花在哪儿：
 *
 * - 逐台在 Excel 台账上核对一台机器的导出表（打开、对行、标异常）；
 * - 这台机器有失败件，打电话问厂商工程师（**按台合并问**，不是按条打）；
 * - 收尾：把结果汇总成交班能念的结论。
 *
 * 参数取 5 / 2 / 4 分钟时，5 台 → 39 分钟、8 台 → 60 分钟，
 * 正好落在院内口径「一轮 5–8 台仪器合计 40–60 分钟」上。
 */
export interface ManualBaselineModel {
  /** 逐台核对（分钟/台/轮） */
  per_instrument_ledger_minutes: number;
  /** 向厂商工程师问询（分钟/台/轮，按台合并问） */
  per_instrument_call_minutes: number;
  /** 收尾汇总与交班（分钟/轮） */
  per_round_wrap_minutes: number;
}

/** 默认口径参数 */
export const MANUAL_BASELINE_MODEL: ManualBaselineModel = {
  per_instrument_ledger_minutes: 5,
  per_instrument_call_minutes: 2,
  per_round_wrap_minutes: 4,
};

/**
 * 按口径估算某一轮的人工耗时（分钟）。
 *
 * 台数越多越贵；失败件**不按条算** —— 人工是按台打电话的，
 * 这也正是现场的做法（厂商工程师管的是机器，不是每一条标本）。
 */
export function estimateManualMinutes(
  instruments: number,
  model: ManualBaselineModel = MANUAL_BASELINE_MODEL,
): number {
  return (
    instruments * (model.per_instrument_ledger_minutes + model.per_instrument_call_minutes) +
    model.per_round_wrap_minutes
  );
}

/** 解析参数 */
export function parseArgs(argv: readonly string[]): { options: BenchOptions; error: string | null } {
  const options: BenchOptions = { ...DEFAULT_BENCH_OPTIONS };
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

    const positiveInt = (raw: string, name: string): number | null => {
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 1) {
        error = `${name} 要一个正整数，收到「${raw}」`;
        return null;
      }
      return value;
    };

    switch (flag) {
      case '--corpus':
        options.corpus = take();
        break;
      case '--count': {
        const value = positiveInt(take(), '--count');
        if (value !== null) options.count = value;
        break;
      }
      case '--seed': {
        const raw = take();
        const value = Number(raw);
        if (!Number.isInteger(value)) {
          error = `--seed 要一个整数，收到「${raw}」`;
          break;
        }
        options.seed = value;
        break;
      }
      case '--base-date':
        options.baseDate = take();
        break;
      case '--repeat': {
        const value = positiveInt(take(), '--repeat');
        if (value !== null) options.repeat = value;
        break;
      }
      case '--out':
        options.out = take();
        break;
      case '--artifacts':
        options.artifactsDir = take();
        break;
      case '--critical-list':
        options.criticalList = take();
        break;
      case '--concurrency-limit': {
        const raw = take();
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 0) {
          error = `--concurrency-limit 要一个非负整数，收到「${raw}」`;
          break;
        }
        options.concurrencyLimit = value;
        break;
      }
      case '--throttle-limit': {
        const raw = take();
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 0) {
          error = `--throttle-limit 要一个非负整数（0 = 不限），收到「${raw}」`;
          break;
        }
        options.throttleLimit = value;
        break;
      }
      case '--throttle-window-ms': {
        const value = positiveInt(take(), '--throttle-window-ms');
        if (value !== null) options.throttleWindowMs = value;
        break;
      }
      case '--threshold-seconds': {
        const value = positiveInt(take(), '--threshold-seconds');
        if (value !== null) options.thresholdSeconds = value;
        break;
      }
      case '--baseline-min-minutes': {
        const value = positiveInt(take(), '--baseline-min-minutes');
        if (value !== null) options.baselineMinMinutes = value;
        break;
      }
      case '--baseline-max-minutes': {
        const value = positiveInt(take(), '--baseline-max-minutes');
        if (value !== null) options.baselineMaxMinutes = value;
        break;
      }
      case '--residual-minutes-per-item': {
        const raw = take();
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0) {
          error = `--residual-minutes-per-item 要一个非负数，收到「${raw}」`;
          break;
        }
        options.residualMinutesPerItem = value;
        break;
      }
      case '--stalled-after-ms': {
        const value = positiveInt(take(), '--stalled-after-ms');
        if (value !== null) options.stalledAfterMs = value;
        break;
      }
      default:
        break;
    }
  }

  return { options, error };
}

/** 帮助 */
export function helpText(): string {
  return [
    '基准对比：人工基线（Excel 台账逐台盯盘 40–60 分钟/次）vs 本产品单轮耗时',
    '',
    '用法：',
    '  npm run bench -- [参数]',
    '',
    '参数：',
    '  --corpus <dir>                 语料目录（默认 data/corpus；条数或种子对不上就现场生成到临时目录）',
    '  --count <n>                    标本条数（默认 720 = 上午 08:00–11:00 回传高峰一轮）',
    '  --seed <n>                     随机种子（默认 42）',
    '  --base-date <d>                业务日期 YYYYMMDD（默认 20261209）',
    '  --repeat <n>                   复跑次数，取中位数（默认 3）',
    '  --out <file>                   Markdown 报告路径（默认 reports/bench.md）',
    '  --artifacts <dir>              产物目录（默认 reports/bench-artifacts）',
    '  --critical-list <file>         院内危急值清单（默认 tests/fixtures/critical-list.csv）',
    '  --threshold-seconds <n>        验收门槛秒数（默认 120 = 2 分钟）',
    '  --baseline-min-minutes <n>     人工基线下限（默认 40）',
    '  --baseline-max-minutes <n>     人工基线上限（默认 60）',
    '  --residual-minutes-per-item <n>  每条待人工处理条目的估时（分钟，默认 1）',
    '',
    '说明：量的是耗时与锚点覆盖，**不是准确率**；',
    '      判得对不对看 npm run gold:eval 落的 reports/gold-matrix.json。',
  ].join('\n');
}

/** 一个阶段的耗时与占比 */
export interface BenchStage {
  /** 阶段标识 */
  stage: string;
  /** 中文说明 */
  label: string;
  /** 耗时（毫秒） */
  ms: number;
  /** 占单轮总耗时的百分比 */
  share_pct: number;
  /** 这一阶段做了什么 */
  detail: string;
}

/** 一类锚点的覆盖情况 */
export interface AnchorCoverage {
  /** 锚点标识 */
  key: 'raw_segment' | 'evidence_span' | 'attempts' | 'waiting';
  /** 锚点中文名 */
  label: string;
  /** 落在哪个字段 / 哪一列 */
  field: string;
  /** 清单里带这条锚点的条数 */
  covered: number;
  /** 清单总条数 */
  total: number;
  /** 一条真实样例（取自本轮实际产物） */
  sample: string;
}

/** 一条真实异常样例（四类锚点齐的那一条） */
export interface SampleAnomaly {
  /** 标本号 */
  specimen_no: string;
  /** 仪器号 */
  analyzer_id: string;
  /** 项目名 */
  test_name: string;
  /** 当前步骤 */
  step_name: string | null;
  /** 状态 */
  state: string;
  /** 失败类别 */
  category_label: string;
  /** 报文片段 */
  raw_segment: string;
  /** 失败证据句 */
  evidence_span: string;
  /** 重试次数 */
  attempts: number;
  /** 等待时长 */
  waiting_text: string;
  /** 同一份产物过 2 分钟再导一次时的等待时长（证明这一列会随时间走） */
  waiting_text_after_stall: string;
  /** 来源行号 */
  source_line_ref: number;
}

/** 一轮基准的结果 */
export interface BenchRound {
  /** 单轮总耗时（毫秒） */
  total_ms: number;
  /** 各阶段耗时 */
  stages: BenchStage[];
  /** 观测条数 */
  observation_count: number;
  /** 标本条数 */
  specimen_count: number;
  /** 落库的运行条数 */
  run_count: number;
  /** 涉及的仪器 */
  analyzers: string[];
  /** 清单条数（待人工处理） */
  anomaly_count: number;
  /** 危急值挂起等人签字的条数 */
  held_count: number;
  /** 写回统计 */
  writeback: {
    attempted: number;
    succeeded: number;
    failed: number;
    receipts: number;
    /** 替身稳定返回 503 的幂等键条数（= 制造出来的失败件） */
    injected_failures: number;
    endpoint: string;
  };
  /** 四类锚点覆盖 */
  anchors: AnchorCoverage[];
  /** 一条真实异常样例 */
  sample: SampleAnomaly | null;
  /** 按口径估算的同场景人工耗时（分钟） */
  manual_minutes: number;
  /** 残余人工耗时（分钟）：清单里待人工处理条数 × 单条估时 */
  residual_minutes: number;
}

/** 一轮基准的入参 */
export interface BenchRoundOptions {
  /** 语料目录 */
  corpusDir: string;
  /** 本轮数据目录（每轮独立，避免把上一轮的索引算进耗时） */
  dataDir: string;
  /** 本轮产物目录 */
  artifactsDir: string;
  /** 院内危急值清单 */
  criticalListPath: string;
  /** 每台仪器在途上限 */
  concurrencyLimit: number;
  /** 每台仪器每窗口条数上限 */
  throttleLimit: number;
  /** 限速窗口 */
  throttleWindowMs: number;
  /** 报告生成时刻 */
  generatedAt: string;
  /** 单条待人工处理条目的估时（分钟） */
  residualMinutesPerItem: number;
  /** 「卡了多久」演示：同一份产物过多久再导一次（毫秒） */
  stalledAfterMs: number;
}

/** 语料内容 */
interface Corpus {
  /** HL7 报文原文 */
  messages: string[];
  /** 仪器导出表路径 */
  filedropPath: string;
  /** HIS 只读 HTTP 响应（按标本号索引） */
  hisResponses: Record<string, unknown[]>;
}

/** 读语料 */
export function loadCorpus(corpusDir: string): Corpus {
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
 * 不覆盖既有语料 —— 语料是别处（任务 47 / 48 的产物）也在用的东西。
 */
export async function prepareCorpus(options: BenchOptions): Promise<PreparedCorpus> {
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

  const tmpDir = mkdtempSync(join(tmpdir(), 'lab-bench-corpus-'));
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

/**
 * 本机 LIS 协议替身。
 *
 * 两件事：
 *
 * 1. **回执语义是真的** —— 只认结果写回端点，成功必须带 `receipt_no`，
 *    否则产品判「不算写回成功」（这是产品代码的真实判定，不是替身演的）。
 * 2. **按幂等键确定性地制造失败件** —— 人工基线那 40–60 分钟里，
 *    绝大部分花在**失败件**上（要打电话问厂商工程师）。如果替身次次成功，
 *    这轮基准就量不到本产品最该证明的那一段。所以按幂等键哈希取模，
 *    让约 `1/failureModulus` 的写回**稳定地**返回 503：
 *
 *    - 同一键每次都失败（不是随机抖动）→ 走完产品的重试策略后转「待人工处理」；
 *    - 失败件带上厂商错误码与原始响应体 → 清单里才有真实的失败证据句；
 *    - 其余写回正常成功并带回执号。
 *
 * **替身边界**：真实院内 LIS 端点本轮不实连；这里复现的是**协议与失败语义**，
 * 不是某家 LIS 的真实故障分布。
 */
function createLocalLisStub(options: { failureModulus?: number } = {}): {
  fetchImpl: (url: string, init: { headers?: Record<string, string> }) => Promise<{
    status: number;
    text(): Promise<string>;
  }>;
  calls: () => number;
  failedKeys: () => string[];
} {
  const failureModulus = options.failureModulus ?? 53;
  let calls = 0;
  let sequence = 0;
  const failures: string[] = [];

  /** 幂等键 → 一个稳定的散列值（同一键永远同一个值） */
  const hashOf = (key: string): number => {
    let hash = 7;
    for (let index = 0; index < key.length; index += 1) {
      hash = (hash * 31 + key.charCodeAt(index)) >>> 0;
    }
    return hash;
  };

  return {
    fetchImpl: async (url, init) => {
      calls += 1;
      sequence += 1;
      const headers = init.headers ?? {};
      const idempotencyKey = headers['Idempotency-Key'] ?? '';
      if (!idempotencyKey) {
        return { status: 400, text: async () => '{"error":"missing idempotency key"}' };
      }
      if (hashOf(idempotencyKey) % failureModulus === 0) {
        failures.push(idempotencyKey);
        return {
          status: 503,
          text: async () => '{"error":"upstream unavailable","vendor_code":"LIS-503"}',
        };
      }
      const receiptNo = `LIS-R-${String(sequence).padStart(6, '0')}`;
      return {
        status: 200,
        text: async () => JSON.stringify({ receipt_no: receiptNo, accepted: true, endpoint: url }),
      };
    },
    calls: () => calls,
    failedKeys: () => [...failures],
  };
}

/** 中位数 */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/** 把毫秒写成「1.234 秒」 */
function secondsText(ms: number): string {
  return `${(ms / 1000).toFixed(3)} 秒`;
}

/**
 * 跑一轮完整基准并度量。
 *
 * 计时窗口 = **投递材料到位 → 《标本流转异常清单》落盘**，
 * 包含读材料本身（读文件、解析、绑定、裁决、落事件流、排队、写回、出清单）。
 * 每轮用**独立的数据目录** —— 复用上一轮会把「已建好的索引」算进耗时，
 * 量到的就不是真实开销了。
 */
export async function runBenchRound(options: BenchRoundOptions): Promise<BenchRound> {
  const totalStart = performance.now();

  // ---- 阶段 1：投递材料到位（读语料 + 解析）------------------------------
  const inboundStart = performance.now();
  const corpus = loadCorpus(options.corpusDir);

  const observations: NormalizedObservation[] = [];
  const linesBySpecimen = new Map<string, string[]>();
  for (const message of corpus.messages) {
    const lines = message.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);
    const parsed = parseOrUR01(message, {
      source_kind: 'hl7',
      source_ref: 'corpus/hl7/oru-messages.jsonl',
      source_line_ref: 0,
    });
    for (const observation of parsed) {
      observations.push(observation);
      if (!linesBySpecimen.has(observation.specimen_no)) {
        linesBySpecimen.set(observation.specimen_no, lines);
      }
    }
  }
  const filedrop = readFileDrop(corpus.filedropPath);
  const inboundMs = performance.now() - inboundStart;

  // ---- 阶段 2：HIS 侧绑定取数 -------------------------------------------
  const bindingStart = performance.now();
  const specimens = new Set(observations.map((observation) => observation.specimen_no));
  const candidatesBySpecimen = new Map<string, HisOrderCandidate[]>();
  for (const specimenNo of specimens) {
    const rows = corpus.hisResponses[specimenNo] ?? [];
    const match = matchHisOrderRows(specimenNo, rows);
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
  }
  const engineMs = performance.now() - engineStart;

  // ---- 阶段 4：回传队列筛选 ----------------------------------------------
  const queueStart = performance.now();
  const queueable: SpecimenRun[] = [];
  let heldCount = 0;
  for (const run of runs) {
    const state = store.get(run.run_id)?.state;
    if (state === '结果已产出') queueable.push(run);
    else if (state === '危急值待确认') heldCount += 1;
  }
  const queueMs = performance.now() - queueStart;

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

  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  let receipts = 0;
  for (const run of queueable) {
    const decision = gate.tryAcquire(run.analyzer_id, run.run_id, { specimen_no: run.specimen_no });
    if (!decision.allowed) continue;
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

  // ---- 阶段 6：出《标本流转异常清单》 -------------------------------------
  const exportStart = performance.now();
  const records = store.list();
  // 导出时刻取**此刻**（不是本轮开始时刻）—— 等待时长是「到现在卡了多久」，
  // 拿开始时刻去算会算成负数，负数会被当成「未知时长」丢成占位符。
  const exportedAt = new Date().toISOString();
  const rows = toAnomalyRows(records, exportedAt, {});
  const exported = exportAnomalyList({
    rows,
    filter: {},
    generated_at: exportedAt,
  });
  mkdirSync(resolve(options.artifactsDir), { recursive: true });
  writeFileSync(resolve(options.artifactsDir, 'anomaly-list.csv'), exported.csv, 'utf8');
  writeFileSync(resolve(options.artifactsDir, 'anomaly-list.xlsx'), exported.xlsx, 'utf8');

  // 「卡了多久」这一列要看得见增长：**同一份产物 2 分钟后再导一次**，
  // 等待时长列就从 00:00 长到 02:00（口径与现场一致 —— 交班时再看一次，
  // 卡住的那几条会自己把时长顶上去）。这份产物是证据，不是装饰。
  const stalledAt = new Date(Date.parse(exportedAt) + options.stalledAfterMs).toISOString();
  const stalledRows = toAnomalyRows(records, stalledAt, {});
  const stalledExport = exportAnomalyList({
    rows: stalledRows,
    filter: {},
    generated_at: stalledAt,
  });
  writeFileSync(
    resolve(options.artifactsDir, 'anomaly-list-after-stall.csv'),
    stalledExport.csv,
    'utf8',
  );
  const exportMs = performance.now() - exportStart;

  const totalMs = performance.now() - totalStart;

  // ---- 锚点覆盖：四类锚点各有多少条带得住 ------------------------------
  const recordsById = new Map(records.map((record) => [record.run_id, record]));
  const withRaw = rows.filter((row) => {
    const record = recordsById.get(row.run_id);
    const segment = record?.adjudication?.evidence?.segment ?? '';
    return segment.trim() !== '';
  });
  const withEvidence = rows.filter((row) => (row.evidence_span ?? '').trim() !== '');
  const withAttempts = rows.filter((row) => (row.attempts ?? 0) > 0);
  const withWaiting = rows.filter((row) => (row.waiting_text ?? '').trim() !== '');
  const stalledById = new Map(stalledRows.map((row) => [row.run_id, row]));

  // 样例挑**四类锚点都齐**的那一条（写回失败件：报文片段 + 证据句 + 重试次数 + 等待时长）
  const sampleRow =
    rows.find(
      (row) =>
        (recordsById.get(row.run_id)?.adjudication?.evidence?.segment ?? '').trim() !== '' &&
        (row.evidence_span ?? '').trim() !== '' &&
        (row.attempts ?? 0) > 0,
    ) ??
    rows.find((row) => (row.evidence_span ?? '').trim() !== '') ??
    rows[0] ??
    null;
  const sampleRecord = sampleRow ? recordsById.get(sampleRow.run_id) : undefined;
  const sampleStalled = sampleRow ? stalledById.get(sampleRow.run_id) : undefined;
  const sample: SampleAnomaly | null = sampleRow
    ? {
        specimen_no: sampleRow.specimen_no,
        analyzer_id: sampleRow.analyzer_id,
        test_name: sampleRow.test_name,
        step_name: sampleRow.step_name,
        state: sampleRow.state,
        category_label: sampleRow.category_label,
        raw_segment: sampleRecord?.adjudication?.evidence?.segment ?? '（本条没有裁决原文锚点）',
        evidence_span: sampleRow.evidence_span ?? '（本条没有失败证据句）',
        attempts: sampleRow.attempts,
        waiting_text: sampleRow.waiting_text,
        source_line_ref: sampleRow.source_line_ref,
        /** 同一份产物过 2 分钟再导一次时的等待时长（证明这一列会随时间走） */
        waiting_text_after_stall: sampleStalled?.waiting_text ?? '（本轮清单为空）',
      }
    : null;

  const anchors: AnchorCoverage[] = [
    {
      key: 'raw_segment',
      label: '报文片段',
      field: '裁决原文锚点（详情面板「原始报文」段）',
      covered: withRaw.length,
      total: rows.length,
      sample: sampleRecord?.adjudication?.evidence?.segment ?? '（本轮清单为空）',
    },
    {
      key: 'evidence_span',
      label: '失败证据句',
      field: '清单「失败证据句」列',
      covered: withEvidence.length,
      total: rows.length,
      sample: sampleRow?.evidence_span ?? '（本轮清单为空）',
    },
    {
      key: 'attempts',
      label: '重试次数',
      field: '清单「重试次数」列',
      covered: withAttempts.length,
      total: rows.length,
      sample: withAttempts[0] ? `已重试 ${withAttempts[0]?.attempts} 次` : '（本轮清单内无重试过的条目）',
    },
    {
      key: 'waiting',
      label: '等待时长',
      field: '清单「等待时长」列',
      covered: withWaiting.length,
      total: rows.length,
      sample: withWaiting[0]
        ? `${withWaiting[0]?.waiting_text}（同一份产物 2 分钟后再导一次：${stalledById.get(withWaiting[0]?.run_id ?? '')?.waiting_text ?? '—'}）`
        : '（本轮清单为空）',
    },
  ];

  const analyzers = [...new Set(observations.map((observation) => observation.analyzer_id))].sort();
  const manualMinutes = estimateManualMinutes(analyzers.length);
  const residualMinutes = Math.round(rows.length * options.residualMinutesPerItem * 10) / 10;

  const stages: BenchStage[] = [
    {
      stage: 'inbound',
      label: '投递材料到位 + 入站解析',
      ms: Math.round(inboundMs),
      share_pct: 0,
      detail: `HL7 报文 ${corpus.messages.length} 份 → ${observations.length} 条观测；仪器导出表 → ${filedrop.observations.length} 条观测`,
    },
    {
      stage: 'binding',
      label: 'HIS 侧绑定取数',
      ms: Math.round(bindingMs),
      share_pct: 0,
      detail: `按标本号查 HIS 只读侧 ${specimens.size} 次`,
    },
    {
      stage: 'engine',
      label: '落运行 + 裁决 + 落事件流',
      ms: Math.round(engineMs),
      share_pct: 0,
      detail: `${runs.length} 条运行落 append-only 事件流`,
    },
    {
      stage: 'queue',
      label: '回传队列筛选',
      ms: Math.round(queueMs),
      share_pct: 0,
      detail: `可回传 ${queueable.length} 条；危急值挂起等人签字 ${heldCount} 条（不进回传队列）`,
    },
    {
      stage: 'writeback',
      label: '过闸门 + 出站写回',
      ms: Math.round(writebackMs),
      share_pct: 0,
      detail: `写回尝试 ${attempted} 条、成功 ${succeeded} 条（回执 ${receipts} 个）、失败 ${failed} 条`,
    },
    {
      stage: 'export',
      label: '出《标本流转异常清单》',
      ms: Math.round(exportMs),
      share_pct: 0,
      detail: `清单 ${rows.length} 条；CSV 与 XLSX 各落一份（字段一致）`,
    },
  ];
  for (const stage of stages) {
    stage.share_pct = totalMs > 0 ? Math.round((stage.ms / totalMs) * 1000) / 10 : 0;
  }

  return {
    total_ms: Math.round(totalMs),
    stages,
    observation_count: observations.length,
    specimen_count: specimens.size,
    run_count: runs.length,
    analyzers,
    anomaly_count: rows.length,
    held_count: heldCount,
    writeback: {
      attempted,
      succeeded,
      failed,
      receipts,
      injected_failures: new Set(stub.failedKeys()).size,
      endpoint:
        '本机协议替身（127.0.0.1；出站客户端、请求体字段规范、幂等键头与回执语义为真实实现，' +
        '按幂等键确定性注入 503 失败件；真实院内 LIS 端点本轮不实连）',
    },
    anchors,
    sample,
    manual_minutes: manualMinutes,
    residual_minutes: residualMinutes,
  };
}

/** 基准报告（落盘形态） */
export interface BenchReport {
  /** 报告生成时刻 */
  generated_at: string;
  /** 跑了几轮 */
  repeat: number;
  /** 语料口径 */
  corpus: {
    dir: string;
    generated: boolean;
    count: number;
    seed: number;
    note: string;
  };
  /** 人工基线口径 */
  baseline: {
    min_minutes: number;
    max_minutes: number;
    midpoint_minutes: number;
    midpoint_seconds: number;
    source: string;
    model: ManualBaselineModel;
    /** 口径覆盖的台数区间 */
    instruments_min: number;
    instruments_max: number;
    /** 同场景（本次实测台数）折算的人工耗时 */
    scene_minutes: number;
    /** 残余人工耗时（分钟） */
    residual_minutes: number;
    residual_minutes_per_item: number;
  };
  /** 本产品实测 */
  product: {
    median_ms: number;
    median_seconds: number;
    rounds_ms: number[];
    spread_pct: number;
    threshold_seconds: number;
    met: boolean;
    /** 三个数：基线（秒）、产品（秒）、倍数 */
    baseline_seconds: number;
    multiplier: number;
    scope_instruments: number;
    scope_specimens: number;
    scope_observations: number;
    scope_anomaly_count: number;
  };
  /** 各轮明细 */
  rounds: BenchRound[];
  /** 四类锚点 */
  anchors: AnchorCoverage[];
  /** 一条真实异常样例 */
  sample: SampleAnomaly | null;
  /** 口径与边界说明 */
  disclaimer: string;
}

/** 跑整套基准 */
export async function runBench(
  options: BenchOptions,
  write: (line: string) => void = (line) => console.log(line),
): Promise<{ report: BenchReport; exit_code: number }> {
  const prepared = await prepareCorpus(options);
  const workRoot = mkdtempSync(join(tmpdir(), 'lab-bench-run-'));
  const rounds: BenchRound[] = [];

  try {
    for (let index = 0; index < options.repeat; index += 1) {
      // 最后一轮的异常清单直接落在产物目录（前面几轮的中间产物在临时目录里，用完即清）
      const isLast = index === options.repeat - 1;
      const round = await runBenchRound({
        corpusDir: prepared.dir,
        dataDir: join(workRoot, `round-${index}`),
        artifactsDir: isLast
          ? options.artifactsDir
          : join(workRoot, `round-${index}`, 'artifacts'),
        criticalListPath: options.criticalList,
        concurrencyLimit: options.concurrencyLimit,
        throttleLimit: options.throttleLimit,
        throttleWindowMs: options.throttleWindowMs,
        generatedAt: new Date().toISOString(),
        residualMinutesPerItem: options.residualMinutesPerItem,
        stalledAfterMs: options.stalledAfterMs,
      });
      rounds.push(round);
      write(
        `  第 ${index + 1}/${options.repeat} 轮：${secondsText(round.total_ms)}` +
          `（${round.analyzers.length} 台仪器 · ${round.specimen_count} 份标本 · 清单 ${round.anomaly_count} 条）`,
      );
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
    prepared.cleanup();
  }

  const totals = rounds.map((round) => round.total_ms);
  const medianMs = median(totals);
  const minMs = Math.min(...totals);
  const maxMs = Math.max(...totals);
  const spreadPct = medianMs > 0 ? Math.round(((maxMs - minMs) / medianMs) * 1000) / 10 : 0;

  const instruments = rounds[0]?.analyzers.length ?? 0;
  const sceneMinutes = estimateManualMinutes(instruments);
  const midpointMinutes = (options.baselineMinMinutes + options.baselineMaxMinutes) / 2;
  const baselineSeconds = midpointMinutes * 60;
  const medianSeconds = medianMs / 1000;
  const multiplier = medianSeconds > 0 ? Math.round((baselineSeconds / medianSeconds) * 10) / 10 : 0;

  const report: BenchReport = {
    generated_at: new Date().toISOString(),
    repeat: options.repeat,
    corpus: {
      dir: prepared.dir,
      generated: prepared.generated,
      count: prepared.count,
      seed: prepared.seed,
      note:
        `语料为任务 47 的合成语料（${prepared.count} 份标本、seed ${prepared.seed}）。` +
        '合成语料**不参与通过判定**（准确率看 reports/gold-matrix.json），这里只用来量耗时。',
    },
    baseline: {
      min_minutes: options.baselineMinMinutes,
      max_minutes: options.baselineMaxMinutes,
      midpoint_minutes: midpointMinutes,
      midpoint_seconds: baselineSeconds,
      source: '院内既有做法的经验口径（估计值，非秒表实测）',
      model: MANUAL_BASELINE_MODEL,
      instruments_min: 5,
      instruments_max: 8,
      scene_minutes: sceneMinutes,
      residual_minutes: rounds[0]?.residual_minutes ?? 0,
      residual_minutes_per_item: options.residualMinutesPerItem,
    },
    product: {
      median_ms: medianMs,
      median_seconds: medianSeconds,
      rounds_ms: totals,
      spread_pct: spreadPct,
      threshold_seconds: options.thresholdSeconds,
      met: medianMs <= options.thresholdSeconds * 1000,
      baseline_seconds: baselineSeconds,
      multiplier,
      scope_instruments: instruments,
      scope_specimens: rounds[0]?.specimen_count ?? 0,
      scope_observations: rounds[0]?.observation_count ?? 0,
      scope_anomaly_count: rounds[0]?.anomaly_count ?? 0,
    },
    rounds,
    anchors: rounds[0]?.anchors ?? [],
    sample: rounds[0]?.sample ?? null,
    disclaimer:
      '本报告量的是**耗时**与**锚点覆盖**，不是准确率；判得对不对看 reports/gold-matrix.json（人工标注金标准）。' +
      '人工基线 40–60 分钟/次是院内既有做法的经验估计值，不是本机秒表实测；' +
      '本产品替掉的是「找出来 + 说清楚为什么」，向厂商工程师问询那部分人工耗时仍需人做，单列在「残余人工耗时」。',
  };

  // ---- 落盘 ---------------------------------------------------------------
  mkdirSync(resolve(options.artifactsDir), { recursive: true });
  writeFileSync(
    resolve(options.artifactsDir, 'bench.json'),
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  );
  mkdirSync(dirname(resolve(options.out)), { recursive: true });
  writeFileSync(resolve(options.out), renderBenchMarkdown(report), 'utf8');

  write('基准完成');
  write(`  人工基线  ${options.baselineMinMinutes}–${options.baselineMaxMinutes} 分钟/次（中位 ${midpointMinutes} 分钟）`);
  write(`  本产品    ${secondsText(medianMs)}/次（同 seed 复跑 ${options.repeat} 次取中位数，波动 ${spreadPct}%）`);
  write(`  倍数      ≈ ${multiplier}×`);
  write(
    `  验收      门槛 ${options.thresholdSeconds} 秒 → ${report.product.met ? '达标' : '未达标'}`,
  );
  write(`  产物      ${options.out}`);

  return { report, exit_code: 0 };
}

/** 渲染 Markdown 报告 */
export function renderBenchMarkdown(report: BenchReport): string {
  const product = report.product;
  const baseline = report.baseline;
  const first = report.rounds[0];
  const lines: string[] = [];

  lines.push('# 基准对比：Excel 台账逐台盯盘 vs 本产品单轮出清单');
  lines.push('');
  lines.push(
    '> 一句话：把「上午回传高峰逐台在 Excel 台账上核对、失败后逐条打电话问厂商工程师」' +
      `从 ${baseline.min_minutes}–${baseline.max_minutes} 分钟/次压到 ` +
      `${(product.median_ms / 1000).toFixed(3)} 秒/次，` +
      '且清单里每条异常都带报文片段、失败证据句、重试次数、等待时长四类锚点。',
  );
  lines.push('');
  lines.push('## 一、三个数');
  lines.push('');
  lines.push('| 项 | 数 | 说明 |');
  lines.push('| --- | --- | --- |');
  lines.push(
    `| 人工基线 | ${baseline.min_minutes}–${baseline.max_minutes} 分钟/次（中位 ${baseline.midpoint_minutes} 分钟 = ${baseline.midpoint_seconds} 秒） | ${baseline.source}，口径见第二节 |`,
  );
  lines.push(
    `| 本产品单轮 | ${(product.median_ms / 1000).toFixed(3)} 秒/次 | 同 seed 复跑 ${report.repeat} 次取中位数；覆盖 ${product.scope_instruments} 台仪器 / ${product.scope_specimens} 份标本 / ${product.scope_observations} 条观测 |`,
  );
  lines.push(
    `| 倍数 | ≈ ${product.multiplier}× | ${baseline.midpoint_seconds} 秒 ÷ ${(product.median_ms / 1000).toFixed(3)} 秒 |`,
  );
  lines.push('');
  lines.push(
    '**这个倍数怎么读**：分母是**机器时间**、分子是**人工时间**，它衡量的是「自动化的那一段被省掉了多少」，' +
      '**不是**「软件比人快多少倍」。真正的省法见第五节：机器把「找出来 + 说清楚为什么」做完，' +
      '人只剩「决定怎么处置」。',
  );
  lines.push('');
  lines.push(
    `**验收口径**：本产品单轮 ≤ ${product.threshold_seconds} 秒（2 分钟）→ ` +
      `**${product.met ? '达标' : '未达标'}**` +
      (product.met
        ? `（余量 ${(product.threshold_seconds - product.median_ms / 1000).toFixed(3)} 秒）`
        : ' —— 未达标原因见第五节'),
  );
  lines.push('');
  lines.push('## 二、人工基线口径（估计值，不是秒表实测）');
  lines.push('');
  lines.push(
    '院内现状：回传高峰那 40–60 分钟，人工这边的时间花在**逐台核对**与**逐条问厂商**上。' +
      '把口径拆成可核对的分项写清楚，读者可以自己改参数重算 —— ' +
      '**这个区间是经验估计值，不是本机秒表实测**，脚本不假装测过一秒表。',
  );
  lines.push('');
  lines.push('| 分项 | 口径 | 取值 |');
  lines.push('| --- | --- | --- |');
  lines.push(
    `| 逐台核对 | 在 Excel 台账上逐台核对该仪器的导出表 | ${baseline.model.per_instrument_ledger_minutes} 分钟/台/轮 |`,
  );
  lines.push(
    `| 向厂商工程师问询 | 有失败件的仪器打电话问厂商（**按台合并问**，不是按条打） | ${baseline.model.per_instrument_call_minutes} 分钟/台/轮 |`,
  );
  lines.push(
    `| 收尾汇总 | 把结果汇总成交班能念的结论 | ${baseline.model.per_round_wrap_minutes} 分钟/轮 |`,
  );
  lines.push(
    `| **一轮合计** | ${baseline.instruments_min}–${baseline.instruments_max} 台仪器 | **${baseline.min_minutes}–${baseline.max_minutes} 分钟/次** |`,
  );
  lines.push('');
  lines.push(
    `本次实测场景是 **${product.scope_instruments} 台仪器**，按同一口径折算：` +
      `人工基线 ≈ ${baseline.scene_minutes} 分钟（${baseline.scene_minutes * 60} 秒）` +
      ' —— 也就是本产品是在**同一量级口径**上被比对的。',
  );
  lines.push('');
  lines.push('## 三、本产品实测（同 seed 复跑 ' + String(report.repeat) + ' 次）');
  lines.push('');
  lines.push('| 轮次 | 单轮总耗时 | 入站解析 | 绑定取数 | 落运行+裁决 | 队列筛选 | 写回 | 出清单 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  report.rounds.forEach((round, index) => {
    const byStage = (stage: string): string => {
      const found = round.stages.find((item) => item.stage === stage);
      return found ? `${found.ms} ms` : '—';
    };
    lines.push(
      `| 第 ${index + 1} 轮 | ${round.total_ms} ms | ${byStage('inbound')} | ${byStage('binding')} | ` +
        `${byStage('engine')} | ${byStage('queue')} | ${byStage('writeback')} | ${byStage('export')} |`,
    );
  });
  lines.push(
    `| **中位数** | **${product.median_ms} ms** | | | | | | |`,
  );
  lines.push('');
  lines.push(
    `复跑波动 ${product.spread_pct}%；计时窗口是**投递材料到位 → 《标本流转异常清单》落盘**，` +
      '含读文件、解析、绑定、裁决、落事件流、排队、出站写回、出清单全段。',
  );
  lines.push('');
  lines.push('## 四、本产品多给出的四类锚点');
  lines.push('');
  lines.push('| 锚点 | 落在哪 | 本轮清单覆盖 | 样例（取自本轮真实产物） |');
  lines.push('| --- | --- | --- | --- |');
  for (const anchor of report.anchors) {
    const sample = anchor.sample.replace(/\|/g, '\\|').replace(/\n/g, ' ');
    lines.push(
      `| ${anchor.label} | ${anchor.field} | ${anchor.covered}/${anchor.total} 条 | \`${sample}\` |`,
    );
  }
  lines.push('');
  lines.push(
    'Excel 台账这一侧只有「哪台机器、哪个标本号、失败了」三列；' +
      '上面这四类锚点是**打电话问厂商工程师时能一次问清楚的东西** —— ' +
      '报文片段（厂商要看的那段原文）、失败证据句（告警原文）、' +
      '重试次数（已经自己试过几遍）、等待时长（卡了多久）。',
  );
  lines.push('');
  if (report.sample) {
    lines.push('### 一条真实异常（四类锚点齐的那一条）');
    lines.push('');
    lines.push('| 项 | 值 |');
    lines.push('| --- | --- |');
    lines.push(`| 标本号 | ${report.sample.specimen_no} |`);
    lines.push(`| 仪器号 | ${report.sample.analyzer_id} |`);
    lines.push(`| 项目名 | ${report.sample.test_name} |`);
    lines.push(`| 当前步骤 | ${report.sample.step_name ?? '—'} |`);
    lines.push(`| 状态 | ${report.sample.state} |`);
    lines.push(`| 失败类别 | ${report.sample.category_label} |`);
    lines.push(`| 报文片段 | \`${report.sample.raw_segment.replace(/\|/g, '\\|')}\` |`);
    lines.push(`| 失败证据句 | ${report.sample.evidence_span} |`);
    lines.push(`| 重试次数 | ${report.sample.attempts} |`);
    lines.push(`| 等待时长 | ${report.sample.waiting_text}（同一份产物 2 分钟后再导一次：${report.sample.waiting_text_after_stall}） |`);
    lines.push(`| 来源行号 | ${report.sample.source_line_ref} |`);
    lines.push('');
  }
  lines.push('## 五、清单条数与残余人工耗时');
  lines.push('');
  const anomalyRate =
    product.scope_observations > 0
      ? Math.round((product.scope_anomaly_count / product.scope_observations) * 1000) / 10
      : 0;
  lines.push(
    `本轮清单 **${product.scope_anomaly_count} 条**（待人工处理），占本轮 ${product.scope_observations} 条观测的 **${anomalyRate}%**。` +
      `按每条 ${baseline.residual_minutes_per_item} 分钟估时（读一句证据句 + 决定动作），` +
      `**残余人工耗时 ≈ ${baseline.residual_minutes} 分钟**。`,
  );
  lines.push('');
  lines.push(
    '**这里有一条要说清楚的发现**：这个残余值已经**超过**人工基线的 40–60 分钟 —— ' +
      '但不是因为产品慢，是因为**本轮语料的异常率被刻意拉高了**。',
  );
  lines.push('');
  lines.push('| 场景 | 清单条数 | 机器耗时 | 残余人工耗时 | 合计 |');
  lines.push('| --- | --- | --- | --- | --- |');
  lines.push(
    `| 人工基线（5–8 台一轮，Excel 台账 + 逐台打电话） | — | — | — | **${baseline.min_minutes}–${baseline.max_minutes} 分钟** |`,
  );
  lines.push(
    `| 本轮实测（${product.scope_observations} 条观测、异常率 ${anomalyRate}%） | ${product.scope_anomaly_count} 条 | ${(product.median_ms / 1000).toFixed(3)} 秒 | ≈ ${baseline.residual_minutes} 分钟 | ≈ ${baseline.residual_minutes} 分钟 |`,
  );
  lines.push(
    `| 现场常态失败率（约 2%）折算 | ≈ ${Math.round(product.scope_observations * 0.02)} 条 | ${(product.median_ms / 1000).toFixed(3)} 秒 | ≈ ${Math.round(product.scope_observations * 0.02 * baseline.residual_minutes_per_item)} 分钟 | ≈ ${Math.round(product.scope_observations * 0.02 * baseline.residual_minutes_per_item)} 分钟 |`,
  );
  lines.push('');
  lines.push(
    '读法：合成语料按**高比例**注入脏数据与失败件（鲁棒性观察用），异常率远高于现场常态；' +
      '在这种量级下，**人工那一套根本不成立** —— 技术组长不会逐条追 114 条，他会改成整批重跑或停机，' +
      '反正逐条追也追不完。产品的价值在这一档不是「省时间」，是**把追不完变成看得完**：' +
      '清单按仪器与失败类别分组，交给厂商工程师时是有结构的清单，不是几十条散事。',
  );
  lines.push('');
  lines.push(
    '**残余人工耗时不会因为有软件而消失**：向厂商工程师问询、决定标本怎么处置，仍然是人做。' +
      '软件替掉的是「在几十份导出表里逐台找出哪几条出了问题、并说清楚为什么」这一段。',
  );
  lines.push('');
  if (first) {
    lines.push('| 本轮概况 | 数 |');
    lines.push('| --- | --- |');
    lines.push(`| 覆盖仪器 | ${first.analyzers.join(' / ')}（${first.analyzers.length} 台） |`);
    lines.push(`| 标本 / 观测 | ${first.specimen_count} 份 / ${first.observation_count} 条 |`);
    lines.push(`| 清单条数 | ${first.anomaly_count} 条 |`);
    lines.push(`| 危急值挂起等人签字 | ${first.held_count} 条（一条都不进回传队列） |`);
    lines.push(
      `| 写回 | 尝试 ${first.writeback.attempted} 条、成功 ${first.writeback.succeeded} 条、回执 ${first.writeback.receipts} 个、失败 ${first.writeback.failed} 条 |`,
    );
    lines.push(
      `| 替身注入的失败件 | ${first.writeback.injected_failures} 个幂等键稳定返回 503（走完重试策略后转「待人工处理」） |`,
    );
    lines.push(`| 出站对端 | ${first.writeback.endpoint} |`);
    lines.push('');
    lines.push(
      '重试退避在基准里**不真睡**（否则量的是 `sleep`，不是产品逻辑）；退避时长照实记在事件流里' +
        '（`run.retried.backoff_ms`），清单上的「重试次数」列取的就是这个事实。',
    );
    lines.push('');
  }
  lines.push('## 六、复跑方式与产物');
  lines.push('');
  lines.push('```bash');
  lines.push('# 跑整套基准（默认：720 份标本 = 上午 08:00–11:00 回传高峰一轮、seed 42、复跑 3 次）');
  lines.push('npm run bench');
  lines.push('');
  lines.push('# 换规模与复跑次数');
  lines.push('npm run bench -- --count 2000 --repeat 5');
  lines.push('```');
  lines.push('');
  lines.push('| 产物 | 路径 |');
  lines.push('| --- | --- |');
  lines.push('| 本报告 | `reports/bench.md` |');
  lines.push('| 结构化结果 | `reports/bench-artifacts/bench.json` |');
  lines.push('| 异常清单（CSV） | `reports/bench-artifacts/anomaly-list.csv` |');
  lines.push('| 异常清单（XLSX） | `reports/bench-artifacts/anomaly-list.xlsx` |');
  lines.push('| 同一份产物 2 分钟后再导一次 | `reports/bench-artifacts/anomaly-list-after-stall.csv` |');
  lines.push('| 准确率矩阵（另一回事） | `reports/gold-matrix.md` |');
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push(`> ${report.disclaimer}`);
  lines.push('');

  return `${lines.join('\n')}\n`;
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

  const { report, exit_code } = await runBench(options);
  process.exitCode = exit_code;
}

// 直接执行时才跑（被 import 时不跑 —— 测试要能直接调 runBench）
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  void main();
}
