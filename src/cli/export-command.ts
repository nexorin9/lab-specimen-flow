/**
 * 导出命令（异常清单 / 交接班摘要）—— **逻辑与参数解析都在这里**，
 * 入口只有两个：`src/cli/export.ts`（单命令脚本）与 `src/cli/index.ts`（四子命令总入口）。
 *
 * 为什么要抽出来：两个入口跑的是**同一件事**，若各写一份，
 * 「界面导出」与「命令行导出」迟早对不上 —— 而这张表是要贴进交班记录的，
 * 两份口径不一致等于给现场制造两套事实。
 *
 * 取数按**界面同款**口径，导出结果与屏幕上看到的清单一致：
 *   1. `--snapshot` 指定的快照文件；
 *   2. 界面那份快照（`data/anomaly-snapshot.json` → `data/lab-snapshot.json`）；
 *   3. 都没有就用 `--data-dir` 的事件流目录重建索引。
 *
 * 产物只走字段白名单：姓名、住院号、身份证、patient_ref 一律不落盘。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { RunStore } from '../engine/store.ts';
import {
  ANOMALY_LIST_TITLE,
  exportAnomalyList,
  type AnomalyExportFilter,
} from '../export/anomaly-list.ts';
import {
  HANDOVER_TITLE,
  exportHandover,
} from '../export/handover.ts';
import { toAnomalyRows } from '../ui/anomaly-list.ts';
import { normalizeSnapshot, type SpecimenSnapshot } from '../ui/data-source.ts';
import type { RunRecord } from '../core/types.ts';

/** 导出命令参数 */
export interface ExportCommandOptions {
  /** 导出格式：csv / xlsx / both */
  format: 'csv' | 'xlsx' | 'both';
  /** 快照文件路径（不给则按默认顺序找） */
  snapshot: string | null;
  /** 事件流目录（快照没有时从这里重建） */
  dataDir: string;
  /** 产物目录 */
  outDir: string;
  /** 产物文件名（不含扩展名） */
  name: string;
  /** 筛选条件 */
  filter: AnomalyExportFilter;
  /** 只生成交接班摘要草稿 */
  handover: boolean;
  /** 交接班摘要的文件名（不含扩展名） */
  handoverName: string;
  /** 卡住超阈的阈值（毫秒）；null = 用默认值 */
  stuckThresholdMs: number | null;
  /** 每段明细上限；null = 用默认值 */
  detailLimit: number | null;
}

/** 导出结果（结构化，供 `--json` 输出） */
export interface ExportCommandResult {
  /** 导出的是哪一份产物 */
  kind: 'anomaly' | 'handover';
  /** 数据来源说明 */
  source: string;
  /** 事件流里重建出来的运行条数 */
  run_count: number;
  /** 异常清单筛出来的条数 */
  total: number;
  /** 交接班摘要的三段计数 */
  counts: {
    total_runs: number;
    pending: number;
    stuck: number;
    pending_confirm: number;
  } | null;
  /** 产物相对路径 */
  artifacts: string[];
  /** 前几条预览（脱敏后） */
  preview: string[];
  /** 附加元信息 */
  meta: Record<string, unknown>;
}

/** 默认参数 */
export function defaultExportOptions(): ExportCommandOptions {
  return {
    format: 'both',
    snapshot: null,
    dataDir: 'data/store',
    outDir: 'out',
    name: 'anomaly-list',
    filter: {},
    handover: false,
    handoverName: 'handover',
    stuckThresholdMs: null,
    detailLimit: null,
  };
}

/**
 * 解析导出参数。
 *
 * 认两种写法：`--flag value` 与 `--flag=value`（后者在 CI 里更常见）。
 * 取值不合法时**立刻报错退出**，不静默套默认值 —— 导出一张少筛了条件的表，
 * 比直接报错危险得多。
 */
export function parseExportArgs(argv: string[]): {
  options: ExportCommandOptions;
  error: string | null;
} {
  const options = defaultExportOptions();
  let error: string | null = null;

  const valueOf = (
    arg: string,
    inline: string | null,
    index: number,
  ): { value: string; nextIndex: number } => {
    if (inline !== null) return { value: inline, nextIndex: index };
    return { value: argv[index + 1] ?? '', nextIndex: index + 1 };
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const equals = arg.indexOf('=');
    const flag = equals > 0 ? arg.slice(0, equals) : arg;
    const inline = equals > 0 ? arg.slice(equals + 1) : null;

    switch (flag) {
      case '--format':
      case '-f': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        const wanted = value.toLowerCase().split(',').map((item) => item.trim()).filter(Boolean);
        const unknown = wanted.filter((item) => !['csv', 'xlsx', 'both', 'all'].includes(item));
        if (unknown.length > 0) {
          error = `--format 只认 csv / xlsx / both，收到「${unknown.join(',')}」`;
          break;
        }
        const csv = wanted.includes('csv') || wanted.includes('both') || wanted.includes('all');
        const xlsx = wanted.includes('xlsx') || wanted.includes('both') || wanted.includes('all');
        options.format = csv && xlsx ? 'both' : xlsx ? 'xlsx' : 'csv';
        break;
      }
      case '--snapshot':
      case '-s': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        options.snapshot = value;
        break;
      }
      case '--data-dir': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        options.dataDir = value;
        break;
      }
      case '--out-dir':
      case '-o': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        options.outDir = value;
        break;
      }
      case '--name': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        options.name = value;
        break;
      }
      case '--analyzer': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        options.filter.analyzer_id = value;
        break;
      }
      case '--category': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        options.filter.category_key = value;
        break;
      }
      case '--from': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        options.filter.from = value;
        break;
      }
      case '--to': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        options.filter.to = value;
        break;
      }
      case '--handover': {
        options.handover = true;
        break;
      }
      case '--handover-name': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        options.handoverName = value;
        break;
      }
      case '--stuck-threshold-min': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        const minutes = Number(value);
        if (!Number.isFinite(minutes) || minutes < 0) {
          error = `--stuck-threshold-min 要一个非负分钟数，收到「${value}」`;
          break;
        }
        options.stuckThresholdMs = Math.round(minutes * 60_000);
        break;
      }
      case '--detail-limit': {
        const { value, nextIndex } = valueOf(arg, inline, index);
        index = nextIndex;
        const count = Number(value);
        if (!Number.isInteger(count) || count < 0) {
          error = `--detail-limit 要一个非负整数，收到「${value}」`;
          break;
        }
        options.detailLimit = count;
        break;
      }
      default:
        break;
    }
  }

  return { options, error };
}

/** 导出命令的帮助文本 */
export function exportCommandHelp(): string {
  return [
    '导出《标本流转异常清单》与交接班摘要草稿',
    '',
    '  --format csv,xlsx,both   异常清单导出格式（默认 both）',
    '  --handover                只生成交接班摘要草稿（Markdown + 纯文本）',
    '  --handover-name <name>    交接班摘要文件名（默认 handover）',
    '  --stuck-threshold-min <n> 「卡住超阈」阈值分钟数（默认 10）',
    '  --detail-limit <n>        每段明细最多列几条（默认 5）',
    '  --snapshot <path>         快照文件（界面同款数据源）',
    '  --data-dir <dir>          事件流目录（没有快照时从这里重建）',
    '  --out-dir <dir>           产物目录（默认 out）',
    '  --name <basename>         产物文件名（默认 anomaly-list）',
    '  --analyzer <id>           按仪器筛',
    '  --category <key>          按失败类别筛',
    '  --from / --to <iso>       按失败时刻的时间窗筛',
  ].join('\n');
}

/** 异常清单那份快照的默认候选（先异常那份，再正常那份） */
const SNAPSHOT_CANDIDATES = ['data/anomaly-snapshot.json', 'data/lab-snapshot.json'];

/**
 * 来源材料根目录 —— 用来核对清单里的「来源定位」指到哪一行。
 *
 * 现场就一处：仪器导出表的投递目录（`LAB_DROP_DIR`）。
 * 没配时导出仍会写清「未核对原文」，不会假装核过。
 */
function resolveMaterialRoots(): string[] {
  const roots: string[] = [];
  const dropDir = process.env.LAB_DROP_DIR?.trim();
  if (dropDir) roots.push(resolve(dropDir));
  return roots;
}

/**
 * 交接班摘要那份快照的默认候选。
 *
 * 交接班摘要要同时展示三段（待回传 / 卡住超阈 / 挂起待确认），
 * 演示数据另播了一份三段齐全的（`npm run seed:handover`）。
 * 真机上两者读的是**同一个事件流**（`--data-dir` 指到应用的数据目录即可）。
 */
const HANDOVER_SNAPSHOT_CANDIDATES = ['data/handover-snapshot.json', ...SNAPSHOT_CANDIDATES];

/** 取数：返回运行记录、归因表与数据来源说明 */
function loadRuns(options: ExportCommandOptions): {
  runs: RunRecord[];
  attributions: SpecimenSnapshot['attributions'];
  source: string;
} {
  const candidates = options.snapshot
    ? [options.snapshot]
    : options.handover
      ? HANDOVER_SNAPSHOT_CANDIDATES
      : SNAPSHOT_CANDIDATES;

  for (const candidate of candidates) {
    const path = resolve(candidate);
    if (!existsSync(path)) continue;
    const payload: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const snapshot = normalizeSnapshot(payload);
    return {
      runs: snapshot.runs,
      attributions: snapshot.attributions ?? {},
      source: `快照 ${candidate}`,
    };
  }

  // 没有快照：回到事件流（真源）重建索引
  const store = new RunStore({ rootDir: resolve(options.dataDir) });
  const restored = store.restore();
  return {
    runs: store.list(),
    attributions: {},
    source: `事件流 ${options.dataDir}（重建 ${restored} 条运行）`,
  };
}

/**
 * 跑一次导出。
 *
 * 返回结构化结果 —— 终端打印与 `--json` 输出共用它，
 * 不会出现「终端说导出了 3 行、JSON 里写着 5 行」这种事。
 */
export function runExportCommand(options: ExportCommandOptions): ExportCommandResult {
  const loaded = loadRuns(options);
  const { runs, attributions, source } = loaded;
  const now = new Date().toISOString();
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });

  if (options.handover) {
    const result = exportHandover({
      runs,
      attributions,
      now,
      source,
      ...(options.stuckThresholdMs === null ? {} : { stuckThresholdMs: options.stuckThresholdMs }),
      ...(options.detailLimit === null ? {} : { detailLimit: options.detailLimit }),
    });

    const mdPath = resolve(outDir, `${options.handoverName}.md`);
    const txtPath = resolve(outDir, `${options.handoverName}.txt`);
    writeFileSync(mdPath, result.markdown, 'utf8');
    writeFileSync(txtPath, result.text, 'utf8');

    const summary = result.summary;
    const preview: string[] = [];
    for (const section of summary.sections) {
      preview.push(`${section.title}  ${section.count} 条`);
      for (const item of section.items.slice(0, 3)) {
        preview.push(
          `  · ${item.specimen_no} · ${item.analyzer_id} · ${item.failure_category ?? item.state} · 等待 ${item.waiting_text}`,
        );
      }
    }

    return {
      kind: 'handover',
      source,
      run_count: runs.length,
      total: summary.counts.total_runs,
      counts: {
        total_runs: summary.counts.total_runs,
        pending: summary.counts.pending,
        stuck: summary.counts.stuck,
        pending_confirm: summary.counts.pending_confirm,
      },
      artifacts: [`${options.outDir}/${options.handoverName}.md`, `${options.outDir}/${options.handoverName}.txt`],
      preview,
      meta: {
        title: HANDOVER_TITLE,
        generated_at: summary.generated_at_text,
        shift: summary.shift.text,
      },
    };
  }

  const rows = toAnomalyRows(runs, now, attributions);
  const result = exportAnomalyList({
    rows,
    filter: options.filter,
    generated_at: now,
    material_roots: resolveMaterialRoots(),
  });
  const artifacts: string[] = [];

  if (options.format === 'csv' || options.format === 'both') {
    const path = resolve(outDir, `${options.name}.csv`);
    // 带 BOM：Excel 打开中文 CSV 不会乱码（科室里绝大多数人用 Excel）
    writeFileSync(path, `﻿${result.csv}`, 'utf8');
    artifacts.push(`${options.outDir}/${options.name}.csv`);
  }

  if (options.format === 'xlsx' || options.format === 'both') {
    const path = resolve(outDir, `${options.name}.xlsx`);
    writeFileSync(path, result.xlsx);
    artifacts.push(`${options.outDir}/${options.name}.xlsx`);
  }

  const preview = result.rows.slice(0, 3).map((row) =>
    `${row.specimen_no} · ${row.analyzer_id} · ${row.category_label} · 重试 ${row.attempts} 次 · 等待 ${row.waiting_text}`,
  );

  return {
    kind: 'anomaly',
    source,
    run_count: runs.length,
    total: result.meta.total,
    counts: null,
    artifacts,
    preview,
    meta: {
      title: ANOMALY_LIST_TITLE,
      filter_text: result.meta.filter_text,
      excluded_no_time: result.meta.excluded_no_time,
      anomaly_rows: rows.length,
    },
  };
}

/** 把导出结果打印成人读的样子 */
export function printExportResult(
  result: ExportCommandResult,
  write: (line: string) => void = (line) => console.log(line),
): void {
  if (result.kind === 'handover') {
    write(HANDOVER_TITLE);
    write(`  生成时刻  ${result.meta.generated_at}`);
    write(`  班次      ${result.meta.shift}`);
    write(`  数据来源  ${result.source}`);
    write(
      `  计数      运行 ${result.counts?.total_runs} · 待回传 ${result.counts?.pending} · 卡住 ${result.counts?.stuck} · 挂起待确认 ${result.counts?.pending_confirm}`,
    );
    for (const line of result.preview) write(`  ${line}`);
    for (const artifact of result.artifacts) write(`  产物      ${artifact}`);
    return;
  }

  write(ANOMALY_LIST_TITLE);
  write(`  数据来源  ${result.source}`);
  write(`  运行条数  ${result.run_count}（异常 ${result.meta.anomaly_rows} 条）`);
  write(`  筛选条件  ${result.meta.filter_text}`);
  if (Number(result.meta.excluded_no_time) > 0) {
    write(`  时间窗    另有 ${result.meta.excluded_no_time} 条因缺失败时刻未计入`);
  }
  for (const line of result.preview) write(`    · ${line}`);
  if (result.total > result.preview.length) {
    write(`    …… 其余 ${result.total - result.preview.length} 条见产物文件`);
  }
  for (const artifact of result.artifacts) write(`  产物      ${artifact}`);
}
