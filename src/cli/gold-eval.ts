#!/usr/bin/env node
/**
 * 金标准对拍（任务 30 建、任务 53 加版本对照）。
 *
 *   npm run gold:eval            # v2 口径（当前）：写 gold-matrix-v2.json / .md（同时写通用名 gold-matrix.json / .md）
 *   npm run gold:eval:v1         # v1 口径复现（历史基线）：写 gold-matrix-v1.json / .md
 *   npm run gold:eval -- --json  # 顺带把完整 JSON 打到 stdout
 *
 * v2 口径跑完会与 v1 基线（`reports/gold-matrix-v1.json`）**逐指标对照**：
 * **三个数都不得低于 v1**（任务 53 的验收口径，写死在
 * `src/adjudicate/evaluate.ts` 的 `compareWithBaseline()` 里）。
 *
 * 三个数（precision / recall / 拒判率）与门槛核对口径见
 * `src/adjudicate/evaluate.ts` 顶部的说明 —— 那里是唯一裁决口径，
 * 本文件只负责跑、比对与落盘。
 *
 * 退出码：0 = 门槛全过且（v2）三个数都不低于 v1；1 = 有门槛未达或指标低于基线。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  EVAL_THRESHOLDS,
  EVAL_VERSION_LABELS,
  compareWithBaseline,
  evaluateGoldSet,
  formatEvaluationMarkdown,
  loadGoldCases,
  type BaselineComparison,
  type EvalVersion,
} from '../adjudicate/evaluate.ts';

interface Options {
  gold: string;
  outDir: string;
  json: boolean;
  version: EvalVersion;
  baseline: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    gold: 'tests/gold/cases.jsonl',
    outDir: 'reports',
    json: false,
    version: 'v2',
    baseline: 'reports/gold-matrix-v1.json',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--gold' || arg === '-g') {
      options.gold = argv[i + 1] ?? options.gold;
      i += 1;
    } else if (arg.startsWith('--gold=')) {
      options.gold = arg.slice('--gold='.length);
    } else if (arg === '--out-dir' || arg === '-o') {
      options.outDir = argv[i + 1] ?? options.outDir;
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      options.outDir = arg.slice('--out-dir='.length);
    } else if (arg === '--version') {
      options.version = (argv[i + 1] ?? options.version) as EvalVersion;
      i += 1;
    } else if (arg.startsWith('--version=')) {
      options.version = arg.slice('--version='.length) as EvalVersion;
    } else if (arg === '--baseline') {
      options.baseline = argv[i + 1] ?? options.baseline;
      i += 1;
    } else if (arg.startsWith('--baseline=')) {
      options.baseline = arg.slice('--baseline='.length);
    } else if (arg === '--json') {
      options.json = true;
    }
  }
  return options;
}

/** 读基线报告（v1）；读不到就返回 null */
function loadBaseline(path: string): { metrics: BaselineComparison['baseline']; version: string } | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      metrics?: BaselineComparison['baseline'];
      version?: string;
    };
    if (!parsed.metrics || typeof parsed.metrics.precision !== 'number') return null;
    return { metrics: parsed.metrics, version: parsed.version ?? 'v1' };
  } catch {
    return null;
  }
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const goldPath = resolve(options.gold);
  const cases = loadGoldCases(goldPath);
  const evaluation = evaluateGoldSet(cases, {
    generated_at: new Date().toISOString(),
    gold_file: options.gold,
    version: options.version,
  });

  mkdirSync(resolve(options.outDir), { recursive: true });

  // v2 口径：与 v1 基线逐指标对照（基线读不到就如实说明，不当成「已对比」）
  let baseline: BaselineComparison | null = null;
  if (options.version === 'v2') {
    const loaded = loadBaseline(resolve(options.baseline));
    if (loaded) {
      baseline = compareWithBaseline(evaluation.metrics, loaded.metrics, options.baseline);
    }
  }

  const json = { ...evaluation, baseline };
  const markdown = formatEvaluationMarkdown(evaluation, baseline ? { baseline } : {});

  const written: string[] = [];
  const write = (name: string, content: string): void => {
    const path = resolve(options.outDir, name);
    writeFileSync(path, content, 'utf8');
    written.push(path);
  };

  if (options.version === 'v1') {
    write('gold-matrix-v1.json', `${JSON.stringify(json, null, 2)}\n`);
    write('gold-matrix-v1.md', markdown);
  } else {
    write('gold-matrix-v2.json', `${JSON.stringify(json, null, 2)}\n`);
    write('gold-matrix-v2.md', markdown);
    // 通用名同步一份：仓库里 docs / scripts / README 引的都是 reports/gold-matrix.json
    write('gold-matrix.json', `${JSON.stringify(json, null, 2)}\n`);
    write('gold-matrix.md', markdown);
  }

  if (options.json) {
    console.log(JSON.stringify(json, null, 2));
  } else {
    const m = evaluation.metrics;
    console.log(`金标准对拍（${EVAL_VERSION_LABELS[evaluation.version]}）`);
    console.log(
      `  样本        ${evaluation.total_cases} 例（放行子集 ${evaluation.cohorts.release} + 归因子集 ${evaluation.cohorts.attribution}）`,
    );
    console.log(
      `  precision   ${m.precision.toFixed(4)}（门槛 ≥ ${EVAL_THRESHOLDS.precision}）${
        evaluation.thresholds.precision.pass ? '达标' : '未达标'
      }`,
    );
    console.log(
      `  recall      ${m.recall.toFixed(4)}（门槛 ≥ ${EVAL_THRESHOLDS.recall}）${
        evaluation.thresholds.recall.pass ? '达标' : '未达标'
      }`,
    );
    console.log(
      `  拒判率      ${m.reject_rate.toFixed(4)}（门槛 ${EVAL_THRESHOLDS.reject_rate_min}–${EVAL_THRESHOLDS.reject_rate_max}）${
        evaluation.thresholds.reject_rate.pass ? '达标' : '未达标'
      }`,
    );
    console.log(`  错判        ${evaluation.errors.length} 例`);
    if (evaluation.attribution_pending.length > 0) {
      console.log(`  归因子集    ${evaluation.attribution_pending.length} 例待归因（闸门未接入的旧口径）`);
    }
    if (evaluation.attribution_landed.length > 0) {
      console.log(`  归因子集    ${evaluation.attribution_landed.length} 例已并入主口径并逐条判对`);
    }
    if (baseline) {
      const b = baseline.per_metric;
      console.log(
        `  vs v1 基线  precision ${b.precision.current.toFixed(4)}（基线 ${b.precision.baseline.toFixed(4)}，${
          b.precision.not_lower ? '不低于' : '**低于**'
        }）· recall ${b.recall.current.toFixed(4)}（基线 ${b.recall.baseline.toFixed(4)}，${
          b.recall.not_lower ? '不低于' : '**低于**'
        }）· 拒判率 ${b.reject_rate.current.toFixed(4)}（基线 ${b.reject_rate.baseline.toFixed(4)}，${
          b.reject_rate.not_lower ? '不低于' : '**低于**'
        }）`,
      );
      console.log(`  基线对照    ${baseline.not_lower ? '三个数都不低于 v1' : '**有指标低于 v1**'}`);
    } else if (options.version === 'v2') {
      console.log(`  基线对照    未找到基线文件 ${options.baseline} —— 未能完成「不低于 v1」的对照`);
    }
    if (evaluation.worst_rule) {
      console.log(
        `  拖累最多    ${evaluation.worst_rule.rule_id}（${evaluation.worst_rule.basis_label}）· 错判 ${evaluation.worst_rule.errors} 例`,
      );
    }
    for (const path of written) console.log(`  产物        ${path}`);
  }

  const baselineOk = options.version === 'v1' || (baseline !== null && baseline.not_lower);
  process.exitCode = evaluation.pass && baselineOk ? 0 : 1;
}

main();
