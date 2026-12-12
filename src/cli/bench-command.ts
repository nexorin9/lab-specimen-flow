/**
 * 基准命令（bench）—— 运维通道里的「跑一次基准」。
 *
 * 这一条回答的是技术组长最常问的那句话：**「现在这一轮到底要多久？」**
 * 人工基线是「一台仪器一台仪器在 Excel 台账上核对、逐条打电话问厂商工程师」，
 * 那是 40–60 分钟/次；本产品要把这一轮压到 2 分钟以内。
 * 那个对比数字由任务 49 的 `scripts/bench.ts` 落进 `reports/bench.md`。
 *
 * **两条路，各管各的**：
 *
 * - **默认跑本机基准** —— 快（秒级）、产物落在 `--out-dir` 指定的目录，
 *   不碰仓库里的正式报告；运维排障随时敲一条；
 * - **`--full` 交给完整基准脚本** —— 跑 `scripts/bench.ts`，落
 *   `reports/bench.md`（含人工基线对比与四类锚点）。这条要跑一整轮语料，
 *   慢，但它是**对外能引用的那一份**。
 *
 * 两条纪律：
 *
 * 1. **只测本机这一段，不许把压测结果说成准确率** —— 这里量的是耗时与条数，
 *    不是判得对不对；判得对不对看 `reports/gold-matrix.json`；
 * 2. **复跑取中位数** —— 单次耗时会被 GC 与磁盘抖动带偏，
 *    一次快不代表能用。
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { exportAnomalyList } from '../export/anomaly-list.ts';
import { seedFromHl7 } from '../engine/ingest.ts';
import { RunStore } from '../engine/store.ts';
import { toAnomalyRows } from '../ui/anomaly-list.ts';

/** 基准命令参数 */
export interface BenchCommandOptions {
  /** 输入路径（文件或目录）；目录则取其下的 .hl7 文件 */
  input: string;
  /** 复跑次数（取中位数） */
  iterations: number;
  /** 产物目录 */
  outDir: string;
  /** 产物文件名（不含扩展名） */
  name: string;
  /** 交给完整基准脚本（任务 49 的 scripts/bench.ts） */
  full: boolean;
}

/** 单阶段耗时 */
export interface BenchStage {
  /** 阶段名 */
  stage: string;
  /** 该阶段耗时（毫秒） */
  ms: number;
}

/** 基准结果 */
export interface BenchResult {
  /** 跑了哪一段 */
  kind: 'local' | 'delegated';
  /** 输入路径 */
  input: string;
  /** 参与测量的文件数 */
  file_count: number;
  /** 参与测量的标本条数 */
  observation_count: number;
  /** 复跑次数 */
  iterations: number;
  /** 每轮各阶段耗时（中位数，毫秒） */
  stages: BenchStage[];
  /** 单轮总耗时（中位数，毫秒） */
  total_ms: number;
  /** 单轮总耗时（秒，保留 3 位） */
  total_seconds: number;
  /** 复跑之间的波动（最大 − 最小，毫秒） */
  spread_ms: number;
  /** 产物相对路径 */
  artifact: string;
  /** 说明（为什么是这个数、这个数能证明什么） */
  note: string;
}

/** 默认参数 */
export function defaultBenchOptions(): BenchCommandOptions {
  return {
    input: 'tests/fixtures',
    iterations: 3,
    outDir: 'reports',
    name: 'cli-bench',
    full: false,
  };
}

/** 解析基准参数 */
export function parseBenchArgs(argv: string[]): {
  options: BenchCommandOptions;
  error: string | null;
} {
  const options = defaultBenchOptions();
  let error: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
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
      case '--input':
      case '-i':
        options.input = take();
        break;
      case '--iterations':
      case '-n': {
        const value = Number(take());
        if (!Number.isInteger(value) || value < 1) {
          error = `--iterations 要一个正整数，收到「${value}」`;
          break;
        }
        options.iterations = value;
        break;
      }
      case '--out-dir':
      case '-o':
        options.outDir = take();
        break;
      case '--name':
        options.name = take();
        break;
      case '--full':
        options.full = true;
        break;
      default:
        break;
    }
  }

  return { options, error };
}

/** 基准命令帮助 */
export function benchCommandHelp(): string {
  return [
    '跑一次本机基准：投递材料 → 判定 → 出《标本流转异常清单》的真实耗时',
    '',
    '  --input <path>        输入文件或目录（目录取其下 .hl7），默认 tests/fixtures',
    '  --iterations <n>      复跑次数，取中位数（默认 3）',
    '  --out-dir <dir>       产物目录（默认 reports）',
    '  --name <basename>     产物文件名（默认 cli-bench）',
    '  --full                交给完整基准脚本（scripts/bench.ts，含人工基线对比）',
    '',
    '说明：本命令量的是耗时与条数，**不是准确率**；',
    '      判得对不对看 npm run gold:eval 落的 reports/gold-matrix.json。',
  ].join('\n');
}

/** 收集输入文件（目录则取其下的 .hl7） */
export function collectInputFiles(input: string): string[] {
  const path = resolve(input);
  if (!existsSync(path)) return [];
  if (statSync(path).isFile()) return [path];
  return readdirSync(path)
    .filter((name) => name.toLowerCase().endsWith('.hl7'))
    .sort()
    .map((name) => resolve(path, name));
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

/** 一轮流水线的分段耗时 */
export interface RoundTiming {
  parse_ms: number;
  adjudicate_ms: number;
  export_ms: number;
  total_ms: number;
  observation_count: number;
  run_count: number;
}

/**
 * 跑一轮流水线并分段计时。
 *
 * 走的是**产品主路径**（解析 → 落事件流 + 裁决 → 出清单），
 * 不是另写一套测速逻辑 —— 测出来的数必须是用户真正会等的那段。
 *
 * 每轮用**独立的事件流目录**：复用上一轮的目录会把「已建好的索引」
 * 算进耗时里，量到的不再是真实开销。
 */
export function runPipelineRound(files: string[], dataDir: string): RoundTiming {
  const parseStart = performance.now();
  const raws = files.map((file) => ({ file, raw: readFileSync(file, 'utf8') }));
  const parseEnd = performance.now();

  const store = new RunStore({ rootDir: dataDir });
  store.restore();

  const adjudicateStart = performance.now();
  let observations = 0;
  for (const { file, raw } of raws) {
    observations += seedFromHl7(store, file, raw, null);
  }
  const adjudicateEnd = performance.now();

  const exportStart = performance.now();
  const runs = store.list();
  const rows = toAnomalyRows(runs, new Date().toISOString(), {});
  exportAnomalyList({ rows, filter: {}, generated_at: new Date().toISOString() });
  const exportEnd = performance.now();

  return {
    parse_ms: Math.round(parseEnd - parseStart),
    adjudicate_ms: Math.round(adjudicateEnd - adjudicateStart),
    export_ms: Math.round(exportEnd - exportStart),
    total_ms: Math.round(exportEnd - parseStart),
    observation_count: observations,
    run_count: runs.length,
  };
}

/**
 * 本机基准：复跑 N 次取中位数。
 *
 * 每次复跑都重新读文件、重新解析、重新裁决、重新导出 ——
 * 不复用上一轮的结果，否则量到的是「内存里已经有的东西」，不是真实耗时。
 */
export function runLocalBench(options: BenchCommandOptions): BenchResult {
  const files = collectInputFiles(options.input);
  if (files.length === 0) {
    throw new Error(`输入不存在或没有 .hl7 文件：${options.input}`);
  }

  const workRoot = mkdtempSync(join(tmpdir(), 'lab-bench-'));
  const rounds: RoundTiming[] = [];
  try {
    for (let i = 0; i < options.iterations; i += 1) {
      rounds.push(runPipelineRound(files, join(workRoot, `round-${i}`)));
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }

  const parseMedian = median(rounds.map((round) => round.parse_ms));
  const adjudicateMedian = median(rounds.map((round) => round.adjudicate_ms));
  const exportMedian = median(rounds.map((round) => round.export_ms));
  const totals = rounds.map((round) => round.total_ms);
  const totalMedian = median(totals);

  const result: BenchResult = {
    kind: 'local',
    input: options.input,
    file_count: files.length,
    observation_count: rounds[0]?.observation_count ?? 0,
    iterations: options.iterations,
    stages: [
      { stage: '解析', ms: parseMedian },
      { stage: '裁决', ms: adjudicateMedian },
      { stage: '导出', ms: exportMedian },
    ],
    total_ms: totalMedian,
    total_seconds: Math.round((totalMedian / 1000) * 1000) / 1000,
    spread_ms: Math.max(...totals) - Math.min(...totals),
    artifact: `${options.outDir}/${options.name}.json`,
    note:
      `复跑 ${options.iterations} 次取中位数；量的是本机这一段的耗时与条数，` +
      '不是准确率（准确率看 reports/gold-matrix.json）',
  };

  mkdirSync(resolve(options.outDir), { recursive: true });
  writeFileSync(
    resolve(options.outDir, `${options.name}.json`),
    `${JSON.stringify({ ...result, rounds }, null, 2)}\n`,
    'utf8',
  );

  return result;
}

/**
 * 跑基准。
 *
 * **默认跑本机基准**（快、产物落在 `--out-dir`、不碰仓库里的正式报告）；
 * **`--full` 才交给完整基准脚本** —— 那个脚本带**人工基线对比**
 * （Excel 台账逐台盯盘 40–60 分钟/次 vs 本产品）与四类锚点，落 `reports/bench.md`。
 * 转交用 `spawnSync` 起子进程，stdio 直通：脚本自己打印什么，运维在终端上就看到什么。
 *
 * `--full` 而脚本不在时**明确报错退出**，不拿本机基准冒充完整基准 ——
 * 拿一份没有基线对比的本机耗时当完整基准交出去，等于骗人。
 */
export function runBenchCommand(options: BenchCommandOptions): {
  result: BenchResult | null;
  exit_code: number;
  delegated: boolean;
  message: string;
} {
  const scriptPath = resolve('scripts/bench.ts');
  const scriptExists = existsSync(scriptPath);

  if (options.full) {
    if (!scriptExists) {
      return {
        result: null,
        exit_code: 1,
        delegated: false,
        message: '完整基准脚本 scripts/bench.ts 尚未就位，无法跑人工基线对比',
      };
    }
    const child = spawnSync(process.execPath, [scriptPath], { stdio: 'inherit' });
    return {
      result: null,
      exit_code: child.status ?? 1,
      delegated: true,
      message: '已交给完整基准脚本 scripts/bench.ts（含人工基线对比）',
    };
  }

  const result = runLocalBench(options);
  return {
    result,
    exit_code: 0,
    delegated: false,
    message: '本机基准已落盘；要看人工基线对比加 --full',
  };
}

/** 把基准结果打印成人读的样子 */
export function printBenchResult(
  result: BenchResult,
  message: string,
  write: (line: string) => void = (line) => console.log(line),
): void {
  write('本机基准 · 投递材料 → 判定 → 出异常清单');
  write(`  输入      ${result.input}（${result.file_count} 个文件 · ${result.observation_count} 条标本）`);
  write(`  复跑      ${result.iterations} 次，取中位数（波动 ${result.spread_ms}ms）`);
  for (const stage of result.stages) {
    write(`  ${stage.stage}    ${stage.ms} ms`);
  }
  write(`  单轮合计  ${result.total_ms} ms（${result.total_seconds} 秒）`);
  write(`  说明      ${result.note}`);
  write(`  产物      ${result.artifact}`);
  write(`  ${message}`);
}
