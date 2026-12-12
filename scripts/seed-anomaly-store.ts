#!/usr/bin/env node
/**
 * 播种一份**带失败条目**的真实事件流，并导出渲染进程用的快照。
 *
 * 用途：异常清单抽屉要展示的是「哪台机器、哪种错」——
 * 而现有快照（`src/cli/snapshot.ts`）播的是正常回传的标本，
 * 抽屉打开是空的。本脚本用**产品自己的落盘路径**（RunStore → append-only 事件流）
 * 播一批失败标本，让截图脚本能截到**真的**异常清单画面。
 *
 * 播的每一条都走真实事件类型（run.created / step.recorded / run.state_changed /
 * run.retried / outbound.failed / run.adjudicated），
 * 快照 = 事件流重放后的索引投影（`RunStore.list()`），与主进程给界面的那份同源。
 *
 * 用法：
 *   node scripts/seed-anomaly-store.ts --data-dir data/anomaly-store \
 *        --out data/anomaly-snapshot.json
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { RunStore } from '../src/engine/store.ts';

interface Options {
  dataDir: string;
  out: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { dataDir: 'data/anomaly-store', out: 'data/anomaly-snapshot.json' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      options.dataDir = argv[++i] ?? options.dataDir;
    } else if (arg === '--out') {
      options.out = argv[++i] ?? options.out;
    } else if (arg?.startsWith('--data-dir=')) {
      options.dataDir = arg.slice('--data-dir='.length);
    } else if (arg?.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
    }
  }
  return options;
}

/** 一条失败标本的播法 */
interface FailureSeed {
  runId: string;
  specimenNo: string;
  analyzerId: string;
  testName: string;
  /** 失败类别：模型给的受控类别 / 出站分色 / 拒判族 / 模型不可达 */
  kind: 'model' | 'unreachable' | 'bucket' | 'reject';
  /** 模型给的受控类别 */
  category?: 'comm_lost' | 'barcode_mismatch' | 'sample_coagulated' | 'reagent_exhausted';
  /** 出站分色 */
  bucket?: 'config' | 'service' | 'network';
  /** 拒判错误码 */
  rejectCode?: string;
  /** 证据句（原文摘录） */
  evidence: string;
  /** 失败步骤 */
  step: string;
  /** 排队时刻（相对当下的分钟数：多少分钟前开始排队） */
  queuedMinutesAgo: number;
  /** 结束时刻（相对当下的分钟数：多少分钟前结束） */
  endedMinutesAgo: number;
  /** 尝试次数 */
  attempts: number;
  /** 来源文件与行号 */
  sourceRef: string;
  sourceLine: number;
  /**
   * 失败归因结论（模型网关给出的那一份）。
   *
   * 快照把它一起带给渲染进程 —— 与主进程推过来的形状一致：
   * 受控类别 + 来源 + 置信度 + 证据句，四样，不多不少。
   */
  attribution?: {
    failure_category: 'comm_lost' | 'barcode_mismatch' | 'sample_coagulated' | 'unknown';
    source: 'model' | 'low_confidence' | 'unreachable';
    confidence: number;
    evidence_span: string;
  };
}

const SEEDS: FailureSeed[] = [
  {
    runId: 'run-anom-01',
    specimenNo: 'LAB202612090301',
    analyzerId: 'AU6800-02',
    testName: '血钾',
    kind: 'model',
    category: 'comm_lost',
    evidence: 'E-104 COMM TIMEOUT after 3 retries',
    attribution: {
      failure_category: 'comm_lost',
      source: 'model',
      confidence: 0.92,
      evidence_span: 'E-104 COMM TIMEOUT after 3 retries',
    },
    step: '回传 LIS',
    queuedMinutesAgo: 60,
    endedMinutesAgo: 3,
    attempts: 3,
    sourceRef: 'au6800-02-export.csv',
    sourceLine: 12,
  },
  {
    runId: 'run-anom-02',
    specimenNo: 'LAB202612090318',
    analyzerId: 'AU6800-02',
    testName: '肌酐',
    kind: 'model',
    category: 'comm_lost',
    evidence: 'E-104 COMM TIMEOUT after 3 retries',
    attribution: {
      failure_category: 'comm_lost',
      source: 'model',
      confidence: 0.92,
      evidence_span: 'E-104 COMM TIMEOUT after 3 retries',
    },
    step: '回传 LIS',
    queuedMinutesAgo: 49,
    endedMinutesAgo: 2,
    attempts: 3,
    sourceRef: 'au6800-02-export.csv',
    sourceLine: 29,
  },
  {
    runId: 'run-anom-03',
    specimenNo: 'LAB202612090322',
    analyzerId: 'AU6800-02',
    testName: '葡萄糖',
    kind: 'model',
    category: 'comm_lost',
    evidence: 'E-104 COMM TIMEOUT after 3 retries',
    attribution: {
      failure_category: 'comm_lost',
      source: 'model',
      confidence: 0.92,
      evidence_span: 'E-104 COMM TIMEOUT after 3 retries',
    },
    step: '回传 LIS',
    queuedMinutesAgo: 39,
    endedMinutesAgo: 1,
    attempts: 2,
    sourceRef: 'au6800-02-export.csv',
    sourceLine: 33,
  },
  {
    runId: 'run-anom-04',
    specimenNo: 'LAB202612090340',
    analyzerId: 'AU6800-02',
    testName: '总胆红素',
    kind: 'model',
    category: 'barcode_mismatch',
    evidence: 'BARCODE MISMATCH: scan id != request id',
    attribution: {
      failure_category: 'barcode_mismatch',
      source: 'model',
      confidence: 0.88,
      evidence_span: 'BARCODE MISMATCH: scan id != request id',
    },
    step: '收样',
    queuedMinutesAgo: 29,
    endedMinutesAgo: 1,
    attempts: 1,
    sourceRef: 'au6800-02-export.csv',
    sourceLine: 51,
  },
  {
    runId: 'run-anom-05',
    specimenNo: 'LAB202612090355',
    analyzerId: 'AU6800-02',
    testName: '白蛋白',
    kind: 'model',
    category: 'barcode_mismatch',
    evidence: 'BARCODE MISMATCH: scan id != request id',
    attribution: {
      failure_category: 'barcode_mismatch',
      source: 'model',
      confidence: 0.88,
      evidence_span: 'BARCODE MISMATCH: scan id != request id',
    },
    step: '收样',
    queuedMinutesAgo: 21,
    endedMinutesAgo: 1,
    attempts: 1,
    sourceRef: 'au6800-02-export.csv',
    sourceLine: 66,
  },
  {
    runId: 'run-anom-06',
    specimenNo: 'LAB202612090361',
    analyzerId: 'AU6800-02',
    testName: '谷丙转氨酶',
    kind: 'unreachable',
    evidence: 'MODEL_NETWORK_ERROR: 模型端点连不上（ECONNREFUSED）',
    attribution: {
      failure_category: 'unknown',
      source: 'unreachable',
      confidence: 0,
      evidence_span: 'MODEL_NETWORK_ERROR: 模型端点连不上（ECONNREFUSED）',
    },
    step: '回传 LIS',
    queuedMinutesAgo: 15,
    endedMinutesAgo: 1,
    attempts: 3,
    sourceRef: 'au6800-02-export.csv',
    sourceLine: 72,
  },
  {
    runId: 'run-anom-07',
    specimenNo: 'LAB202612090402',
    analyzerId: 'BC-6800',
    testName: '血钠',
    kind: 'bucket',
    bucket: 'service',
    evidence: 'HTTP 503 upstream unavailable',
    step: '回传 LIS',
    queuedMinutesAgo: 43,
    endedMinutesAgo: 4,
    attempts: 3,
    sourceRef: 'bc-6800-export.csv',
    sourceLine: 18,
  },
  {
    runId: 'run-anom-08',
    specimenNo: 'LAB202612090415',
    analyzerId: 'BC-6800',
    testName: '血氯',
    kind: 'bucket',
    bucket: 'service',
    evidence: 'HTTP 503 upstream unavailable',
    step: '回传 LIS',
    queuedMinutesAgo: 33,
    endedMinutesAgo: 1,
    attempts: 3,
    sourceRef: 'bc-6800-export.csv',
    sourceLine: 31,
  },
  {
    runId: 'run-anom-09',
    specimenNo: 'LAB202612090421',
    analyzerId: 'BC-6800',
    testName: '凝血酶原时间',
    kind: 'bucket',
    bucket: 'config',
    evidence: 'HTTP 400 field specimen_no required',
    step: '回传 LIS',
    queuedMinutesAgo: 19,
    endedMinutesAgo: 1,
    attempts: 1,
    sourceRef: 'bc-6800-export.csv',
    sourceLine: 37,
  },
  {
    runId: 'run-anom-10',
    specimenNo: 'LAB202612090508',
    analyzerId: 'C800-01',
    testName: '肌酐',
    kind: 'model',
    category: 'sample_coagulated',
    evidence: 'E-221 SAMPLE COAGULATED: aspirate blocked',
    attribution: {
      failure_category: 'sample_coagulated',
      source: 'model',
      confidence: 0.81,
      evidence_span: 'E-221 SAMPLE COAGULATED: aspirate blocked',
    },
    step: '上机',
    queuedMinutesAgo: 27,
    endedMinutesAgo: 1,
    attempts: 1,
    sourceRef: 'c800-01-export.csv',
    sourceLine: 24,
  },
  {
    runId: 'run-anom-11',
    specimenNo: 'LAB202612090514',
    analyzerId: 'C800-01',
    testName: '尿素',
    kind: 'reject',
    rejectCode: 'RESULT_NOT_FINAL',
    evidence: 'OBX|1|NM|U^尿素||12.8|mmol/L|2.6-8.0|H|||P|||20261209094100',
    step: '产出与裁决',
    queuedMinutesAgo: 11,
    endedMinutesAgo: 1,
    attempts: 0,
    sourceRef: 'c800-01-export.csv',
    sourceLine: 30,
  },
  {
    runId: 'run-anom-12',
    specimenNo: 'LAB202612090527',
    analyzerId: 'C800-01',
    testName: '碳酸氢根',
    kind: 'bucket',
    bucket: 'network',
    evidence: 'ECONNRESET: connection reset by peer',
    step: '回传 LIS',
    queuedMinutesAgo: 7,
    endedMinutesAgo: 1,
    attempts: 2,
    sourceRef: 'c800-01-export.csv',
    sourceLine: 43,
  },
];

/** 相对当下（毫秒）算出一个时刻 */
function minutesAgo(baseMs: number, minutes: number): string {
  return new Date(baseMs - minutes * 60_000).toISOString();
}

function seed(store: RunStore, seedData: FailureSeed, baseMs: number): void {
  const queuedAt = minutesAgo(baseMs, seedData.queuedMinutesAgo);
  const endedAt = minutesAgo(baseMs, seedData.endedMinutesAgo);
  store.append({
    run_id: seedData.runId,
    type: 'run.created',
    at: queuedAt,
    payload: {
      specimen_no: seedData.specimenNo,
      order_no: `ORD${seedData.specimenNo.slice(-4)}`,
      analyzer_id: seedData.analyzerId,
      test_code: seedData.testName.slice(0, 1),
      test_name: seedData.testName,
      result_value: '5.4',
      unit: 'mmol/L',
      ref_range: '3.9-6.1',
      abnormal_flag: 'H',
      result_status: seedData.kind === 'reject' ? 'P' : 'F',
      result_version: 'v1',
      state: '已登记',
      source: {
        source_kind: 'filedrop',
        source_ref: seedData.sourceRef,
        source_line_ref: seedData.sourceLine,
      },
      timestamps: {
        queued_at: queuedAt,
        started_at: queuedAt,
        ended_at: null,
      },
    },
  });

  store.append({
    run_id: seedData.runId,
    type: 'step.recorded',
    at: queuedAt,
    payload: {
      step_name: seedData.step,
      step_type: 'step.run',
      step_status: 'failed',
      queued_at: queuedAt,
      started_at: queuedAt,
      ended_at: endedAt,
      error_class: seedData.kind === 'model' ? (seedData.category ?? '') : '',
      evidence_span: seedData.kind === 'model' ? seedData.evidence : '',
    },
  });

  store.append({
    run_id: seedData.runId,
    type: 'run.state_changed',
    at: endedAt,
    payload: {
      from: '结果已产出',
      to: '待人工处理',
      actor: 'program',
      reason: '',
      error_code: '',
    },
  });

  if (seedData.kind === 'model') {
    store.append({
      run_id: seedData.runId,
      type: 'run.retried',
      at: endedAt,
      payload: {
        step_name: seedData.step,
        attempt: seedData.attempts,
        error_code: 'ATTRIBUTION_FAILED',
        error_class: seedData.category ?? '',
        evidence_span: seedData.evidence,
        waited_ms: 1000,
        backoff_ms: 500,
      },
    });
  }

  if (seedData.kind === 'unreachable') {
    store.append({
      run_id: seedData.runId,
      type: 'run.retried',
      at: endedAt,
      payload: {
        step_name: seedData.step,
        attempt: seedData.attempts,
        error_code: 'MODEL_NETWORK_ERROR',
        error_class: 'unknown',
        evidence_span: seedData.evidence,
        waited_ms: 1000,
        backoff_ms: 500,
      },
    });
  }

  if (seedData.kind === 'bucket') {
    store.append({
      run_id: seedData.runId,
      type: 'run.retried',
      at: endedAt,
      payload: {
        step_name: seedData.step,
        attempt: seedData.attempts,
        error_code:
          seedData.bucket === 'config'
            ? 'OUTBOUND_CLIENT_REJECTED'
            : seedData.bucket === 'network'
              ? 'OUTBOUND_NETWORK_ERROR'
              : 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: seedData.bucket ?? 'service',
        evidence_span: seedData.evidence,
        waited_ms: 1000,
        backoff_ms: 500,
      },
    });

    store.append({
      run_id: seedData.runId,
      type: 'outbound.failed',
      at: endedAt,
      payload: {
        error_code:
          seedData.bucket === 'config'
            ? 'OUTBOUND_CLIENT_REJECTED'
            : seedData.bucket === 'network'
              ? 'OUTBOUND_NETWORK_ERROR'
              : 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: seedData.bucket ?? 'service',
        error_bucket: seedData.bucket ?? 'service',
        evidence_span: seedData.evidence,
        idempotency_key: `${seedData.specimenNo}:v1`,
        attempts: seedData.attempts,
        failed_at: endedAt,
      },
    });
  }

  if (seedData.kind === 'reject') {
    store.append({
      run_id: seedData.runId,
      type: 'run.adjudicated',
      at: endedAt,
      payload: {
        verdict: 'reject',
        rule_id: 'R7',
        reason: '结果处于待审核态，不进回传队列',
        error_code: seedData.rejectCode ?? 'RESULT_NOT_FINAL',
        binding_status: 'bound',
        binding_bound: true,
        candidate_count: 1,
        threshold_source: '',
        critical_threshold: '',
        critical_side: '',
        evidence: {
          field: 'OBX-11',
          value: 'P',
          segment: seedData.evidence,
          line: seedData.sourceLine,
        },
      },
    });
  }
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const dataDir = resolve(options.dataDir);
  const outPath = resolve(options.out);

  // 重播前先清掉旧事件流：事件是 append-only 的，
  // 不清就会把上一轮的事件叠在后面 —— 截图脚本要能反复跑出同一份画面。
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  const store = new RunStore({ rootDir: dataDir });

  const baseMs = Date.now();
  for (const seedData of SEEDS) {
    seed(store, seedData, baseMs);
  }

  const runs = store.list();

  // 归因表：模型网关给出的那些结论，按运行 ID 索引
  const attributions: Record<string, unknown> = {};
  for (const seedData of SEEDS) {
    if (!seedData.attribution) continue;
    attributions[seedData.runId] = seedData.attribution;
  }

  const snapshot = { at: new Date().toISOString(), runs, attributions };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');

  console.log('异常清单快照（失败条目）');
  console.log(`  数据目录  ${dataDir}`);
  console.log(`  运行条数  ${runs.length}`);
  console.log(`  产物      ${outPath}`);
}

main();
