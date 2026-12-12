#!/usr/bin/env node
/**
 * 播种一份**交接班**用的真实事件流，并导出渲染进程 / 导出模块用的快照。
 *
 * 用途：交接班摘要草稿要同时展示三段（待回传 / 卡住超阈 / 挂起待确认），
 * 而现有的失败快照（`data/anomaly-snapshot.json`）只有「卡住」那一段。
 * 本脚本按**产品自己的落盘路径**（RunStore → append-only 事件流）播三种条目，
 * 让 `npm run export -- --handover` 一条命令就能得到一份三段齐全的摘要。
 *
 * 播的每一条都走真实事件类型（run.created / step.recorded / run.state_changed /
 * run.adjudicated / run.paused / run.retried / outbound.failed），
 * 快照 = 事件流重放后的索引投影（`RunStore.list()`），与主进程给界面的那份同源。
 *
 * 用法：
 *   node scripts/seed-handover-store.ts --data-dir data/handover-store \
 *        --out data/handover-snapshot.json
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { RunStore } from '../src/engine/store.ts';

interface Options {
  dataDir: string;
  out: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { dataDir: 'data/handover-store', out: 'data/handover-snapshot.json' };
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

/** 三类条目 */
type SeedKind = 'pending' | 'stuck' | 'critical';

/** 一条待回传 / 卡住 / 挂起的标本 */
interface HandoverSeed {
  runId: string;
  specimenNo: string;
  orderNo: string;
  analyzerId: string;
  testCode: string;
  testName: string;
  resultValue: string;
  unit: string;
  refRange: string;
  abnormalFlag: string;
  kind: SeedKind;
  /** 卡住那一条失败在哪个步骤 */
  failedStep?: string;
  /** 失败证据句（原文摘录） */
  evidence?: string;
  /** 模型给的受控类别（'unreachable' = 模型不可达） */
  category?: 'comm_lost' | 'barcode_mismatch' | 'unreachable';
  /** 命中危急值的阈值与方向 */
  criticalThreshold?: number;
  criticalSide?: 'low' | 'high';
  /** 相对当下（分钟）：这一步开始排队距今多久 */
  queuedMinutesAgo: number;
  /** 相对当下（分钟）：这一步结束距今多久 */
  endedMinutesAgo: number;
  /** 来源形态与出处 */
  sourceKind: 'hl7' | 'filedrop' | 'his_http';
  sourceRef: string;
  sourceLine: number;
}

const SEEDS: HandoverSeed[] = [
  // —— 待回传：结果已产出，还没拿到 LIS 回执 ——
  {
    runId: 'run-hov-01',
    specimenNo: 'LAB202612090601',
    orderNo: 'ORD202612090601',
    analyzerId: 'AU6800-02',
    testCode: 'K',
    testName: '血钾',
    resultValue: '5.4',
    unit: 'mmol/L',
    refRange: '3.9-6.1',
    abnormalFlag: 'N',
    kind: 'pending',
    queuedMinutesAgo: 25,
    endedMinutesAgo: 4,
    sourceKind: 'hl7',
    sourceRef: 'oru-sample.hl7',
    sourceLine: 7,
  },
  {
    runId: 'run-hov-02',
    specimenNo: 'LAB202612090614',
    orderNo: 'ORD202612090614',
    analyzerId: 'BC-6800',
    testCode: 'CREA',
    testName: '肌酐',
    resultValue: '86',
    unit: 'umol/L',
    refRange: '44-133',
    abnormalFlag: 'N',
    kind: 'pending',
    queuedMinutesAgo: 12,
    endedMinutesAgo: 3,
    sourceKind: 'filedrop',
    sourceRef: 'bc-6800-export.csv',
    sourceLine: 18,
  },
  {
    runId: 'run-hov-03',
    specimenNo: 'LAB202612090622',
    orderNo: 'ORD202612090622',
    analyzerId: 'C800-01',
    testCode: 'NA',
    testName: '钠',
    resultValue: '139',
    unit: 'mmol/L',
    refRange: '137-147',
    abnormalFlag: 'N',
    kind: 'pending',
    queuedMinutesAgo: 6,
    endedMinutesAgo: 1,
    sourceKind: 'his_http',
    sourceRef: 'his-orders-query',
    sourceLine: 3,
  },

  // —— 卡住超阈：写回失败转「待人工处理」 ——
  {
    runId: 'run-hov-04',
    specimenNo: 'LAB202612090701',
    orderNo: 'ORD202612090701',
    analyzerId: 'AU6800-02',
    testCode: 'GLU',
    testName: '葡萄糖',
    resultValue: '11.2',
    unit: 'mmol/L',
    refRange: '3.9-6.1',
    abnormalFlag: 'H',
    kind: 'stuck',
    failedStep: '回传 LIS',
    evidence: 'E-104 COMM TIMEOUT after 3 retries',
    category: 'comm_lost',
    queuedMinutesAgo: 62,
    endedMinutesAgo: 41,
    sourceKind: 'filedrop',
    sourceRef: 'au6800-02-export.csv',
    sourceLine: 12,
  },
  {
    runId: 'run-hov-05',
    specimenNo: 'LAB202612090712',
    orderNo: 'ORD202612090712',
    analyzerId: 'BC-6800',
    testCode: 'TBIL',
    testName: '总胆红素',
    resultValue: '18.6',
    unit: 'umol/L',
    refRange: '3.4-20.5',
    abnormalFlag: 'N',
    kind: 'stuck',
    failedStep: '收样',
    evidence: 'BARCODE MISMATCH: scan id != request id',
    category: 'barcode_mismatch',
    queuedMinutesAgo: 50,
    endedMinutesAgo: 29,
    sourceKind: 'filedrop',
    sourceRef: 'bc-6800-export.csv',
    sourceLine: 29,
  },
  {
    runId: 'run-hov-06',
    specimenNo: 'LAB202612090725',
    orderNo: 'ORD202612090725',
    analyzerId: 'C800-01',
    testCode: 'UREA',
    testName: '尿素',
    resultValue: '12.8',
    unit: 'mmol/L',
    refRange: '2.6-8.0',
    abnormalFlag: 'H',
    kind: 'stuck',
    failedStep: '回传 LIS',
    evidence: 'MODEL_NETWORK_ERROR: 模型端点连不上（ECONNREFUSED）',
    category: 'unreachable',
    queuedMinutesAgo: 38,
    endedMinutesAgo: 17,
    sourceKind: 'filedrop',
    sourceRef: 'c800-01-export.csv',
    sourceLine: 43,
  },

  // —— 卡住但还没超阈：摘要要单列出来，不让它从交班里消失 ——
  {
    runId: 'run-hov-09',
    specimenNo: 'LAB202612090733',
    orderNo: 'ORD202612090733',
    analyzerId: 'AU6800-02',
    testCode: 'ALB',
    testName: '白蛋白',
    resultValue: '41',
    unit: 'g/L',
    refRange: '40-55',
    abnormalFlag: 'N',
    kind: 'stuck',
    failedStep: '回传 LIS',
    evidence: 'HTTP 503 upstream unavailable',
    category: 'comm_lost',
    queuedMinutesAgo: 16,
    endedMinutesAgo: 3,
    sourceKind: 'filedrop',
    sourceRef: 'au6800-02-export.csv',
    sourceLine: 66,
  },

  // —— 挂起待确认：危急值报出前挂着，等双人核对签字 ——
  {
    runId: 'run-hov-07',
    specimenNo: 'LAB202612090801',
    orderNo: 'ORD202612090801',
    analyzerId: 'AU6800-02',
    testCode: 'K',
    testName: '血钾',
    resultValue: '6.8',
    unit: 'mmol/L',
    refRange: '3.9-6.1',
    abnormalFlag: 'H',
    kind: 'critical',
    criticalThreshold: 6.2,
    criticalSide: 'high',
    queuedMinutesAgo: 22,
    endedMinutesAgo: 5,
    sourceKind: 'hl7',
    sourceRef: 'oru-critical-sample.hl7',
    sourceLine: 7,
  },
  {
    runId: 'run-hov-08',
    specimenNo: 'LAB202612090809',
    orderNo: 'ORD202612090809',
    analyzerId: 'BC-6800',
    testCode: 'K',
    testName: '血钾',
    resultValue: '6.5',
    unit: 'mmol/L',
    refRange: '3.9-6.1',
    abnormalFlag: 'H',
    kind: 'critical',
    criticalThreshold: 6.2,
    criticalSide: 'high',
    queuedMinutesAgo: 8,
    endedMinutesAgo: 1,
    sourceKind: 'filedrop',
    sourceRef: 'bc-6800-export.csv',
    sourceLine: 51,
  },
];

/** 相对当下（毫秒）算出一个时刻 */
function minutesAgo(baseMs: number, minutes: number): string {
  return new Date(baseMs - minutes * 60_000).toISOString();
}

/** 播一条运行 */
function seed(store: RunStore, seedData: HandoverSeed, baseMs: number): void {
  const queuedAt = minutesAgo(baseMs, seedData.queuedMinutesAgo);
  const endedAt = minutesAgo(baseMs, seedData.endedMinutesAgo);
  const startedAt = minutesAgo(baseMs, Math.max(seedData.queuedMinutesAgo - 2, 1));

  store.append({
    run_id: seedData.runId,
    type: 'run.created',
    at: queuedAt,
    payload: {
      specimen_no: seedData.specimenNo,
      order_no: seedData.orderNo,
      analyzer_id: seedData.analyzerId,
      test_code: seedData.testCode,
      test_name: seedData.testName,
      result_value: seedData.resultValue,
      unit: seedData.unit,
      ref_range: seedData.refRange,
      abnormal_flag: seedData.abnormalFlag,
      result_status: 'F',
      result_version: 'v1',
      state: '已登记',
      source: {
        source_kind: seedData.sourceKind,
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

  // 收样 → 上机 → 产出与裁决：三步走完
  const steps: Array<{ name: string; from: string; to: string }> = [
    { name: '收样', from: '已登记', to: '已收样' },
    { name: '上机', from: '已收样', to: '已上机' },
    { name: '产出与裁决', from: '已上机', to: '结果已产出' },
  ];
  for (const step of steps) {
    store.append({
      run_id: seedData.runId,
      type: 'step.recorded',
      at: startedAt,
      payload: {
        step_name: step.name,
        step_type: 'step.run',
        step_status: 'done',
        queued_at: startedAt,
        started_at: startedAt,
        ended_at: startedAt,
      },
    });
    store.append({
      run_id: seedData.runId,
      type: 'run.state_changed',
      at: startedAt,
      payload: {
        from: step.from,
        to: step.to,
        actor: 'program',
        reason: '',
      },
    });
  }

  // 裁决摘要：绑定成立、放行
  store.append({
    run_id: seedData.runId,
    type: 'run.adjudicated',
    at: startedAt,
    payload: {
      verdict: seedData.kind === 'critical' ? 'hold' : 'accept',
      rule_id: seedData.kind === 'critical' ? 'R3' : 'R1,R2,R7',
      reason:
        seedData.kind === 'critical'
          ? '命中院内危急值清单，报出前须双人核对签字'
          : '绑定成立、结果已审核，可回传',
      error_code: '',
      binding_status: 'bound',
      binding_bound: true,
      candidate_count: 1,
      threshold_source: seedData.kind === 'critical' ? '危急值清单 v2026-03（检验科）' : '',
      critical_threshold: seedData.criticalThreshold ?? 0,
      critical_side: seedData.criticalSide ?? '',
      evidence: {
        field: 'OBX-11',
        value: 'F',
        segment: 'OBX|1|NM|K^血钾||5.4|mmol/L|3.9-6.1|H|||F|||20261209094100',
        line: seedData.sourceLine,
      },
    },
  });

  if (seedData.kind === 'pending') {
    // 回传这一步刚排队，还没开始 —— 当前步骤就是它
    store.append({
      run_id: seedData.runId,
      type: 'step.recorded',
      at: queuedAt,
      payload: {
        step_name: '回传 LIS',
        step_type: 'step.run',
        step_status: 'pending',
        queued_at: queuedAt,
        started_at: '',
        ended_at: '',
      },
    });
    return;
  }

  if (seedData.kind === 'critical') {
    // 危急值报出前挂起，等双人核对签字回执。
    // 「危急值通知」这一步是条件步骤：排在队列里等签字，不自动发。
    store.append({
      run_id: seedData.runId,
      type: 'step.recorded',
      at: endedAt,
      payload: {
        step_name: '危急值通知',
        step_type: 'step.waitForEvent',
        step_status: 'pending',
        queued_at: endedAt,
        started_at: '',
        ended_at: '',
      },
    });
    store.append({
      run_id: seedData.runId,
      type: 'run.state_changed',
      at: endedAt,
      payload: {
        from: '结果已产出',
        to: '危急值待确认',
        actor: 'program',
        reason: '命中院内危急值清单，报出前须双人核对签字',
      },
    });
    store.append({
      run_id: seedData.runId,
      type: 'run.paused',
      at: endedAt,
      payload: {
        wait_key: `${seedData.specimenNo}:v1:critical`,
        kind: 'critical-signoff',
        paused_at: endedAt,
        deadline_at: minutesAgo(baseMs, -120),
        threshold_source: '危急值清单 v2026-03（检验科）',
      },
    });
    return;
  }

  // 卡住：回传失败转「待人工处理」
  const failedStep = seedData.failedStep ?? '回传 LIS';
  store.append({
    run_id: seedData.runId,
    type: 'step.recorded',
    at: queuedAt,
    payload: {
      step_name: failedStep,
      step_type: 'step.run',
      step_status: 'failed',
      queued_at: queuedAt,
      started_at: queuedAt,
      ended_at: endedAt,
      error_class: seedData.category === 'unreachable' ? 'unknown' : (seedData.category ?? ''),
      evidence_span: seedData.evidence ?? '',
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
      reason: '写回失败，待人工处理',
      error_code:
        seedData.category === 'unreachable'
          ? 'MODEL_NETWORK_ERROR'
          : seedData.category === 'barcode_mismatch'
            ? 'BARCODE_MISMATCH'
            : 'OUTBOUND_RETRY_EXHAUSTED',
    },
  });
  store.append({
    run_id: seedData.runId,
    type: 'run.retried',
    at: endedAt,
    payload: {
      step_name: failedStep,
      attempt: 3,
      error_code:
        seedData.category === 'unreachable'
          ? 'MODEL_NETWORK_ERROR'
          : seedData.category === 'barcode_mismatch'
            ? 'BARCODE_MISMATCH'
            : 'OUTBOUND_RETRY_EXHAUSTED',
      error_class: seedData.category === 'unreachable' ? 'unknown' : (seedData.category ?? ''),
      evidence_span: seedData.evidence ?? '',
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
        seedData.category === 'unreachable'
          ? 'MODEL_NETWORK_ERROR'
          : seedData.category === 'barcode_mismatch'
            ? 'BARCODE_MISMATCH'
            : 'OUTBOUND_RETRY_EXHAUSTED',
      error_class: seedData.category === 'unreachable' ? 'unknown' : (seedData.category ?? ''),
      error_bucket: 'service',
      evidence_span: seedData.evidence ?? '',
      idempotency_key: `${seedData.specimenNo}:v1`,
      attempts: 3,
      failed_at: endedAt,
    },
  });
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const dataDir = resolve(options.dataDir);
  const outPath = resolve(options.out);

  // 重播前先清掉旧事件流：事件是 append-only 的，
  // 不清就会把上一轮的事件叠在后面 —— 演示脚本要能反复跑出同一份画面。
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  const store = new RunStore({ rootDir: dataDir });

  const baseMs = Date.now();
  for (const seedData of SEEDS) {
    seed(store, seedData, baseMs);
  }

  const runs = store.list();

  // 归因表：模型网关给出的那些结论，按运行 ID 索引。
  // 其中一条是「模型不可达」—— 交接班摘要必须如实写「未归因（模型不可达）」。
  const attributions: Record<string, unknown> = {};
  for (const seedData of SEEDS) {
    if (!seedData.category) continue;
    if (seedData.category === 'unreachable') {
      attributions[seedData.runId] = {
        failure_category: 'unknown',
        source: 'unreachable',
        confidence: 0,
        evidence_span: seedData.evidence ?? '',
      };
      continue;
    }
    attributions[seedData.runId] = {
      failure_category: seedData.category,
      source: 'model',
      confidence: 0.9,
      evidence_span: seedData.evidence ?? '',
    };
  }

  const snapshot = { at: new Date().toISOString(), runs, attributions };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');

  const pending = runs.filter((run) => run.state === '结果已产出' || run.state === '回传中').length;
  const stuck = runs.filter((run) => run.state === '待人工处理').length;
  const confirm = runs.filter((run) => run.state === '危急值待确认').length;

  console.log('交接班快照（三段条目）');
  console.log(`  数据目录  ${dataDir}`);
  console.log(`  运行条数  ${runs.length}`);
  console.log(`  三段分布  待回传 ${pending} · 卡住 ${stuck} · 挂起待确认 ${confirm}`);
  console.log(`  产物      ${outPath}`);
}

main();
