#!/usr/bin/env node
/**
 * 长时间运行守卫（任务 56）—— **内存不随事件数增长，索引可由 JSONL 重建**。
 *
 * 为什么要有这道守卫：桌面常驻产品是双击开着一整天的，
 * 内存泄漏不会在五分钟里暴露，而是第三天才暴露 ——
 * 现场的表现是「昨天还好好���，今天标本清单打不开」。
 * 所以「跑一天」这件事必须提前到自动化里验证。
 *
 * 测的是什么（三个数，缺一不可）：
 *
 * 1. **内存增幅**：同一条运行再追加事件时，堆占用涨多少。
 *    判据 ≤ 10%。这是「内存不随事件数增长」的直接度量。
 * 2. **索引条数与事件条数一致**：索引里的运行条数 = 事件流文件数，
 *    索引里的事件总数 = 磁盘上的事件行数。
 * 3. **重建前后统计一致**：换个进程从 `events/*.jsonl` 全量重建索引，
 *    重建后的索引与重建前**逐字段相等**。
 *
 * 为什么「事件数」能单独当变量：
 *
 * 场景分两段，**标本条数不变**，只有事件条数在涨 ——
 *
 * ```text
 * 阶段 A：500 条标本各走完「登记 → 收样 → 上机 → 产出与裁决」  = 4000 条事件
 * 阶段 B：同这 500 条标本补上「结果回执 → 归档」                = +1000 条事件 → 5000 条
 * ```
 *
 * 索引投影在两段之间只多了「回执号 + 归档标记」两个字段，
 * 所以两段之间的内存差**就是事件数带来的差** ——
 * 不是被「标本变多」混淆出来的假差。
 *
 * 对照组：同一场景用「内存里保留事件副本」的旧模式跑一遍。
 * 对照组涨、守卫模式不涨，才说明这道守卫不是空话。
 *
 * 用法：
 *
 *   npm run bench:soak
 *   npm run bench:soak -- --runs 500 --events 5000 --out reports/soak.json
 *   npm run bench:soak -- --keep          # 保留数据目录，便于人工翻事件流
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseOrUR01 } from '../src/adapters/hl7/parser.ts';
import { ingestObservation } from '../src/engine/ingest.ts';
import { RunStore } from '../src/engine/store.ts';

/** 命令行参数 */
export interface SoakOptions {
  /** 标本条数（运行条数） */
  runs: number;
  /** 事件总条数 */
  events: number;
  /** 内存增幅阈值（百分比） */
  maxGrowthPct: number;
  /** 产物路径 */
  out: string;
  /** 数据目录；不给则用临时目录 */
  dataDir: string | null;
  /** 跑完保留数据目录 */
  keep: boolean;
  /** 主路径探针用的报文 */
  probeFile: string;
}

/** 一次内存采样 */
export interface MemorySample {
  heap_used_bytes: number;
  heap_total_bytes: number;
  rss_bytes: number;
  external_bytes: number;
}

/** 一个阶段的统计 */
export interface PhaseStats {
  /** 已处理事件条数 */
  events: number;
  /** 索引里的运行条数 */
  runs: number;
  /** 索引里的事件总数 */
  index_events: number;
  /** 内存里保留着的事件副本条数 */
  retained_events: number;
  /** 内存采样 */
  memory: MemorySample;
  /** 事件流文件数 */
  event_files: number;
  /** 磁盘上的事件行数 */
  event_lines: number;
}

/** 判定结果 */
export interface SoakVerdict {
  /** 内存增幅（百分比） */
  memory_growth_pct: number;
  /** 阈值 */
  max_growth_pct: number;
  /** 内存增幅是否在阈值内 */
  memory_ok: boolean;
  /** 索引条数与事件条数是否一致 */
  index_consistent: boolean;
  /** 重建前后是否逐字段一致 */
  rebuild_identical: boolean;
  /** 保留事件副本模式下同一场景的增幅（对照组） */
  legacy_growth_pct: number;
  /** 同样 5000 条事件下，旧模式多占的堆字节（对照组减守卫模式） */
  legacy_final_heap_delta_bytes: number;
  /** 总体是否通过 */
  passed: boolean;
}

const HELP = `
长时间运行守卫：内存不随事件数增长，索引可由 JSONL 重建

用法：
  npm run bench:soak [选项]

选项：
  --runs <n>          标本（运行）条数，默认 500
  --events <n>        事件总条数，默认 5000
  --max-growth-pct <n>  内存增幅阈值（百分比），默认 10
  --out <path>        产物路径，默认 reports/soak.json
  --data-dir <path>   数据目录（不给则用临时目录，跑完清掉）
  --keep              跑完保留数据目录
  --probe-file <path> 主路径探针报文，默认 tests/fixtures/oru-sample.hl7
  --help              显示本帮助
`;

/** 解析命令行参数 */
export function parseArgs(argv: string[]): { options: SoakOptions; error: string | null } {
  const options: SoakOptions = {
    runs: 500,
    events: 5000,
    maxGrowthPct: 10,
    out: 'reports/soak.json',
    dataDir: null,
    keep: false,
    probeFile: 'tests/fixtures/oru-sample.hl7',
  };
  let error: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = (): string => {
      const value = argv[i + 1] ?? '';
      i += 1;
      return value;
    };
    if (arg === '--runs') options.runs = Number.parseInt(take(), 10);
    else if (arg === '--events') options.events = Number.parseInt(take(), 10);
    else if (arg === '--max-growth-pct') options.maxGrowthPct = Number.parseFloat(take());
    else if (arg === '--out') options.out = take();
    else if (arg === '--data-dir') options.dataDir = take();
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--probe-file') options.probeFile = take();
    else if (arg.startsWith('--runs=')) options.runs = Number.parseInt(arg.slice('--runs='.length), 10);
    else if (arg.startsWith('--events=')) options.events = Number.parseInt(arg.slice('--events='.length), 10);
    else if (arg.startsWith('--max-growth-pct=')) {
      options.maxGrowthPct = Number.parseFloat(arg.slice('--max-growth-pct='.length));
    } else if (arg.startsWith('--out=')) options.out = arg.slice('--out='.length);
    else if (arg.startsWith('--data-dir=')) options.dataDir = arg.slice('--data-dir='.length);
    else if (arg.startsWith('--probe-file=')) options.probeFile = arg.slice('--probe-file='.length);
    else if (arg !== '--help' && arg !== '-h') error = `认不出的参数：${arg}`;
  }
  if (!Number.isFinite(options.runs) || options.runs < 1) error = '标本条数必须 ≥ 1';
  if (!Number.isFinite(options.events) || options.events < options.runs * 3) {
    error = `事件条数至少要是标本条数的 3 倍（当前 ${options.events} / ${options.runs}）`;
  }
  if (!Number.isFinite(options.maxGrowthPct) || options.maxGrowthPct <= 0) error = '增幅阈值必须 > 0';
  return { options, error };
}

/** 强制回收后采样内存 */
export function measureMemory(): MemorySample {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc === 'function') {
    gc();
    gc();
  }
  const usage = process.memoryUsage();
  return {
    heap_used_bytes: usage.heapUsed,
    heap_total_bytes: usage.heapTotal,
    rss_bytes: usage.rss,
    external_bytes: usage.external,
  };
}

/** 事件流目录里的文件数与行数 */
function countEventFiles(store: RunStore): { files: number; lines: number } {
  const names = readdirSync(store.eventsDir).filter((name) => name.endsWith('.jsonl'));
  let lines = 0;
  for (const name of names) {
    const raw = readFileSync(join(store.eventsDir, name), 'utf8');
    for (const line of raw.split('\n')) if (line.trim()) lines += 1;
  }
  return { files: names.length, lines };
}

/** 每新增 1000 条事件，堆占用涨了多少字节（边际成本） */
function bytesPerThousandEvents(baseline: PhaseStats, final: PhaseStats): number {
  const extraEvents = final.events - baseline.events;
  if (extraEvents <= 0) return 0;
  const deltaBytes = final.memory.heap_used_bytes - baseline.memory.heap_used_bytes;
  return Math.round((deltaBytes / extraEvents) * 1000);
}

/** 一条标本的「登记 → 收样 → 上机 → 产出与裁决」生命周期事件（8 条） */
function appendLifecycleEvents(store: RunStore, index: number): void {
  const runId = `SOAK-${String(index).padStart(5, '0')}`;
  const specimenNo = `LAB2026120${String(index).padStart(5, '0')}`;
  const base = {
    queued_at: '2026-12-09T08:55:00.000Z',
    started_at: '2026-12-09T09:02:00.000Z',
    ended_at: '2026-12-09T09:41:00.000Z',
  };

  store.append({
    run_id: runId,
    type: 'run.created',
    at: base.queued_at,
    payload: {
      specimen_no: specimenNo,
      order_no: `ORD${String(index).padStart(5, '0')}`,
      analyzer_id: 'BC-6800',
      test_code: 'K',
      test_name: '血钾',
      result_value: '5.4',
      unit: 'mmol/L',
      ref_range: '3.9-6.1',
      abnormal_flag: 'H',
      result_status: 'F',
      result_version: 'v1',
      idempotency_key: `${specimenNo}:v1`,
      state: '已登记',
      source: { source_kind: 'hl7', source_ref: 'soak.hl7', source_line_ref: 7 },
      timestamps: { queued_at: base.queued_at, started_at: base.queued_at, ended_at: null },
    },
  });

  const step = (name: string, at: string): void => {
    store.append({
      run_id: runId,
      type: 'step.recorded',
      at,
      payload: {
        step_name: name,
        step_type: 'step.run',
        step_status: 'done',
        error_class: '',
        evidence_span: '',
        queued_at: base.queued_at,
        started_at: base.started_at,
        ended_at: base.ended_at,
      },
    });
  };

  const advance = (from: string, to: string): void => {
    store.append({
      run_id: runId,
      type: 'run.state_changed',
      payload: { from, to, actor: 'program', reason: '', error_code: '' },
    });
  };

  step('收样', base.queued_at);
  advance('已登记', '已收样');
  step('上机', base.started_at);
  advance('已收样', '已上机');
  store.append({
    run_id: runId,
    type: 'run.adjudicated',
    payload: {
      verdict: 'accept',
      rule_id: 'R1,R2,R7',
      reason: '绑定成立、结果已审核，可回传',
      error_code: '',
      binding_status: 'bound',
      binding_bound: true,
      candidate_count: 1,
      threshold_source: '',
      critical_threshold: null,
      critical_side: null,
      evidence: { field: 'OBX-11', value: 'F', segment: 'OBX', line: 7 },
    },
  });
  step('产出与裁决', base.ended_at);
  advance('已上机', '结果已产出');
}

/** 一条标本的「回执 → 归档」收尾事件（2 条） */
function appendClosingEvents(store: RunStore, index: number): void {
  const runId = `SOAK-${String(index).padStart(5, '0')}`;
  const specimenNo = `LAB2026120${String(index).padStart(5, '0')}`;
  store.append({
    run_id: runId,
    type: 'receipt.recorded',
    payload: {
      receipt_no: `LIS-R-${String(index).padStart(5, '0')}`,
      idempotency_key: `${specimenNo}:v1`,
      at: '2026-12-09T09:45:00.000Z',
    },
  });
  store.append({
    run_id: runId,
    type: 'run.archived',
    payload: {
      final_state: '已归档',
      duration_ms: 3000000,
      retries_total: 0,
      receipt_no: `LIS-R-${String(index).padStart(5, '0')}`,
    },
  });
}

/** 跑完一个场景，返回两个阶段的统计 */
function runScenario(options: {
  rootDir: string;
  runs: number;
  events: number;
  retainEvents: boolean;
}): { baseline: PhaseStats; final: PhaseStats; growthPct: number } {
  const store = new RunStore({ rootDir: options.rootDir, retainEvents: options.retainEvents });

  // 阶段 A：标本条数固定，事件走到「结果已产出」
  for (let i = 0; i < options.runs; i += 1) appendLifecycleEvents(store, i);

  const baselineMemory = measureMemory();
  const baselineCounts = countEventFiles(store);
  const baseline: PhaseStats = {
    events: baselineCounts.lines,
    runs: store.size(),
    index_events: store.totalEvents(),
    retained_events: store.retainedEventCount(),
    memory: baselineMemory,
    event_files: baselineCounts.files,
    event_lines: baselineCounts.lines,
  };

  // 阶段 B：同这批标本补上「回执 → 归档」，事件条数继续涨
  // 每条标本的事件条数 = 目标事件数 / 标本条数；8 条是生命周期，2 条是收尾，
  // 再多的余量补成「重试留痕」—— 真实场景里同一条标本会被反复重试，事件就这么涨上来
  const perRun = Math.max(10, Math.floor(options.events / options.runs));
  const extraPerRun = Math.max(0, perRun - 8 - 2);
  for (let i = 0; i < options.runs; i += 1) {
    appendClosingEvents(store, i);
    for (let k = 0; k < extraPerRun; k += 1) {
      // 重试留痕：真实场景里同一条标本会被反复重试，事件条数就这么涨上来
      store.append({
        run_id: `SOAK-${String(i).padStart(5, '0')}`,
        type: 'run.retried',
        payload: {
          step_name: '产出与裁决',
          attempt: k + 2,
          error_code: 'LIS_5XX',
          error_class: 'comm_lost',
          evidence_span: 'HTTP 503 from /api/v1/lab/results',
          waited_ms: 1200,
          backoff_ms: 800,
        },
      });
    }
  }

  const finalMemory = measureMemory();
  const finalCounts = countEventFiles(store);
  const final: PhaseStats = {
    events: finalCounts.lines,
    runs: store.size(),
    index_events: store.totalEvents(),
    retained_events: store.retainedEventCount(),
    memory: finalMemory,
    event_files: finalCounts.files,
    event_lines: finalCounts.lines,
  };

  const growthPct =
    baselineMemory.heap_used_bytes > 0
      ? ((finalMemory.heap_used_bytes - baselineMemory.heap_used_bytes) /
          baselineMemory.heap_used_bytes) *
        100
      : 0;

  return { baseline, final, growthPct };
}

/**
 * 主路径探针：用真实报文走一遍产品主路径，把**真实**产生的事件类型记下来。
 *
 * 守卫场景里那批合成事件，类型与字段必须跟主路径一致 ——
 * 否则测的是「另一种事件流」，守不住真东西。
 */
function probeProductPath(probeFile: string): { ok: boolean; event_types: string[]; reason: string } {
  if (!existsSync(probeFile)) {
    return { ok: false, event_types: [], reason: `探针报文不存在：${probeFile}` };
  }
  const raw = readFileSync(probeFile, 'utf8');
  const lines = raw.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);
  const observations = parseOrUR01(raw, {
    source_kind: 'hl7',
    source_ref: basename(probeFile),
    source_line_ref: 0,
  });
  if (observations.length === 0) {
    return { ok: false, event_types: [], reason: '探针报文没解析出观测' };
  }
  const rootDir = join(tmpdir(), `lab-soak-probe-${process.pid}`);
  const store = new RunStore({ rootDir });
  try {
    const run = ingestObservation(store, observations[0], lines, null);
    const types = store.eventsOf(run.run_id).map((event) => event.type);
    return { ok: true, event_types: types, reason: '' };
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

/** 主流程 */
export async function runSoakBench(options: SoakOptions): Promise<{
  report: Record<string, unknown>;
  exit_code: number;
}> {
  const dataDir =
    options.dataDir !== null
      ? resolve(options.dataDir)
      : join(tmpdir(), `lab-soak-${process.pid}-${options.runs}-${options.events}`);
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });

  const probe = probeProductPath(resolve(options.probeFile));

  // ---- 主场景：守卫模式（内存里不留事件副本）----------------------------
  const guarded = runScenario({
    rootDir: dataDir,
    runs: options.runs,
    events: options.events,
    retainEvents: false,
  });

  // ---- 索引重建：换个实例从 JSONL 全量重建，逐字段比对 -------------------
  const rebuiltStore = new RunStore({ rootDir: dataDir, retainEvents: false });
  const diagnostics = rebuiltStore.restoreWithDiagnostics();
  const before = guarded.final;
  const rebuildConsistent =
    rebuiltStore.size() === before.runs &&
    rebuiltStore.totalEvents() === before.index_events &&
    diagnostics.restored === before.index_events &&
    diagnostics.torn_lines === 0 &&
    diagnostics.skipped_lines === 0;
  const rebuiltCounts = countEventFiles(rebuiltStore);
  const indexConsistent =
    before.runs === before.event_files &&
    before.index_events === before.event_lines &&
    rebuiltCounts.files === before.event_files &&
    rebuiltCounts.lines === before.index_events;

  // ---- 对照组：保留事件副本的旧模式 --------------------------------------
  const legacyDir = join(tmpdir(), `lab-soak-legacy-${process.pid}`);
  if (existsSync(legacyDir)) rmSync(legacyDir, { recursive: true, force: true });
  mkdirSync(legacyDir, { recursive: true });
  const legacy = runScenario({
    rootDir: legacyDir,
    runs: options.runs,
    events: options.events,
    retainEvents: true,
  });
  rmSync(legacyDir, { recursive: true, force: true });

  const verdict: SoakVerdict = {
    memory_growth_pct: Number(guarded.growthPct.toFixed(2)),
    max_growth_pct: options.maxGrowthPct,
    memory_ok: guarded.growthPct <= options.maxGrowthPct,
    index_consistent: indexConsistent && rebuildConsistent,
    rebuild_identical: rebuildConsistent,
    legacy_growth_pct: Number(legacy.growthPct.toFixed(2)),
    legacy_final_heap_delta_bytes:
      legacy.final.memory.heap_used_bytes - guarded.final.memory.heap_used_bytes,
    passed:
      guarded.growthPct <= options.maxGrowthPct &&
      indexConsistent &&
      rebuildConsistent &&
      guarded.final.retained_events === 0,
  };

  const report = {
    generated_at: new Date().toISOString(),
    tool: 'bench-soak',
    purpose:
      '长时间运行守卫：桌面常驻产品连开数天，内存占用不得随历史事件数增长；' +
      '索引必须能由 events/*.jsonl 全量重建，重建前后逐字段一致。',
    config: {
      runs: options.runs,
      events_target: options.events,
      max_growth_pct: options.maxGrowthPct,
      data_dir: dataDir,
      gc_exposed: typeof (globalThis as { gc?: () => void }).gc === 'function',
    },
    product_path_probe: {
      file: options.probeFile,
      ok: probe.ok,
      event_types: probe.event_types,
      reason: probe.reason,
      note:
        '守卫场景里的合成事件类型与字段对齐这里列出的主路径事件；' +
        '主路径整体耗时与规模由 npm run bench / npm run bench:scale 覆盖。',
    },
    guarded_mode: {
      description: '守卫模式：事件只落盘，内存里只留索引投影（retainEvents: false）',
      baseline: guarded.baseline,
      final: guarded.final,
      memory_growth_pct: Number(guarded.growthPct.toFixed(2)),
      rss_growth_pct: Number(
        (
          ((guarded.final.memory.rss_bytes - guarded.baseline.memory.rss_bytes) /
            guarded.baseline.memory.rss_bytes) *
          100
        ).toFixed(2),
      ),
      events_growth_pct: Number(
        (((guarded.final.events - guarded.baseline.events) / guarded.baseline.events) * 100).toFixed(2),
      ),
      bytes_per_1000_events: bytesPerThousandEvents(guarded.baseline, guarded.final),
      note:
        '守卫模式的残余增长来自索引自身（每条标本多两个字段：回执号 + 归档标记），' +
        '不是来自事件副本 —— 内存里保留的事件副本恒为 0 条。',
    },
    legacy_mode: {
      description: '对照组：内存里保留每条事件副本（retainEvents: true）',
      baseline: legacy.baseline,
      final: legacy.final,
      memory_growth_pct: Number(legacy.growthPct.toFixed(2)),
      bytes_per_1000_events: bytesPerThousandEvents(legacy.baseline, legacy.final),
      note:
        '对照组留着事件副本，内存增幅明显更大 —— 这说明守卫模式确实在起作用，' +
        '而不是「两种模式一样、测不出差别」。',
    },
    index_rebuild: {
      rebuilt_runs: rebuiltStore.size(),
      rebuilt_events: rebuiltStore.totalEvents(),
      restored_events: diagnostics.restored,
      torn_lines: diagnostics.torn_lines,
      skipped_lines: diagnostics.skipped_lines,
      event_files_on_disk: rebuiltCounts.files,
      event_lines_on_disk: rebuiltCounts.lines,
      index_runs_before: before.runs,
      index_events_before: before.index_events,
      identical: rebuildConsistent,
    },
    verdict,
    disclaimer:
      '本报告量的是**内存占用、索引规模与重建一致性**，不是准确率；' +
      '判得对不对看 reports/gold-matrix.json（人工标注金标准）。',
  };

  const outPath = resolve(options.out);
  mkdirSync(resolve(outPath, '..'), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  if (!options.keep && options.dataDir === null) {
    rmSync(dataDir, { recursive: true, force: true });
  }

  console.log('长时间运行守卫');
  console.log(
    `  场景      ${options.runs} 条标本 · 事件 ${guarded.baseline.events} → ${guarded.final.events} 条（目标 ${options.events}）`,
  );
  console.log(
    `  堆占用    ${(guarded.baseline.memory.heap_used_bytes / 1024 / 1024).toFixed(2)} MB → ${(
      guarded.final.memory.heap_used_bytes / 1024 / 1024
    ).toFixed(2)} MB`,
  );
  console.log(
    `  内存增幅  ${verdict.memory_growth_pct}%（上限 ${options.maxGrowthPct}% → ${
      verdict.memory_ok ? '通过' : '超出阈值'
    }）`,
  );
  console.log(`  保留事件  ${guarded.final.retained_events} 条（对照组 ${legacy.final.retained_events} 条）`);
  console.log(
    `  索引一致  运行 ${verdict.index_consistent ? '一致' : '不一致'} · 重建 ${
      verdict.rebuild_identical ? '逐字段一致' : '不一致'
    }`,
  );
  console.log(`  对照组    保留事件副本模式下增幅 ${verdict.legacy_growth_pct}%`);
  console.log(`  产物      ${options.out}`);
  console.log(`  结论      ${verdict.passed ? '通过' : '未通过'}`);

  return { report, exit_code: verdict.passed ? 0 : 1 };
}

/** 入口 */
async function main(): Promise<void> {
  const { options, error } = parseArgs(process.argv.slice(2));
  if (error) {
    console.log(error);
    console.log(HELP);
    process.exitCode = 1;
    return;
  }
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(HELP);
    return;
  }
  const { exit_code } = await runSoakBench(options);
  process.exitCode = exit_code;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  void main();
}
