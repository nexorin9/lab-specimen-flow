#!/usr/bin/env node
/**
 * 合成语料生成器（CLI）。
 *
 * 真实院内报文、导出表与视图数据本轮拿不到，于是提供一条**脚本化、可重跑、断网可降级**
 * 的合成语料生产线，供规模压测与鲁棒性观察（任务 48 / 49 / 56）使用。
 *
 *   npm run gen:corpus                                  # 默认 2000 条、seed 42
 *   npm run gen:corpus -- --count 500 --seed 7          # 换规模与种子
 *   npm run gen:corpus -- --out data/corpus-small       # 换输出目录
 *   npm run gen:corpus -- --fetch-public --public-url <url>   # 可选：拉公开数据集
 *
 * 三条纪律：
 *
 * 1. **不参与通过判定** —— 合成语料只用于压测与鲁棒性；金标准只认 `tests/gold/` 的人工标注，
 *    拿这批数据的准确率说事就是自证循环。
 * 2. **断网可降级** —— 生成过程**零公网依赖**；可选的公开数据集拉取拉不到就提示一句、
 *    继续用本地合成语料，绝不中断。
 * 3. **同 seed 同产物** —— 产物逐字节可复现（manifest 里的 `content_hash` 就是自证）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { generateCorpus, type CorpusArtifact, type CorpusManifest } from './corpus/generate.ts';
import { sha256 } from './corpus/lib.ts';

/** 命令行参数 */
interface Options {
  count: number;
  seed: number;
  out: string;
  baseDate: string;
  /** manifest 里的生成时刻；不给就用当前时刻 */
  now: string;
  /** 是否尝试拉公开数据集 */
  fetchPublic: boolean;
  /** 公开数据集地址 */
  publicUrl: string;
}

/** 默认值 */
const DEFAULTS: Options = {
  count: 2000,
  seed: 42,
  out: 'data/corpus',
  baseDate: '20261209',
  now: '',
  fetchPublic: false,
  publicUrl: '',
};

/** 拉公开数据集的超时（毫秒）—— 拉不到就降级，不能把生成卡住 */
const PUBLIC_FETCH_TIMEOUT_MS = 5_000;

/** 解析参数 */
export function parseArgs(argv: readonly string[]): { options: Options; error: string | null } {
  const options: Options = { ...DEFAULTS };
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
      case '--out':
        options.out = take();
        break;
      case '--base-date': {
        const raw = take();
        if (!/^\d{8}$/.test(raw)) {
          error = `--base-date 要 YYYYMMDD 八位数字，收到「${raw}」`;
          break;
        }
        options.baseDate = raw;
        break;
      }
      case '--now':
        options.now = take();
        break;
      case '--fetch-public':
        options.fetchPublic = true;
        break;
      case '--public-url':
        options.publicUrl = take();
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
    '合成语料生成器（规模压测与鲁棒性用；不参与通过判定）',
    '',
    '用法：',
    '  npm run gen:corpus -- [参数]',
    '',
    '参数：',
    '  --count <n>        标本条数（默认 2000）',
    '  --seed <n>         随机种子（默认 42；同 seed 产物逐字节一致）',
    '  --out <dir>        输出目录（默认 data/corpus；已进 .gitignore）',
    '  --base-date <d>    语料业务日期 YYYYMMDD（默认 20261209）',
    '  --now <iso>        固定 manifest 里的生成时刻（用于逐字节比对）',
    '  --fetch-public     可选：尝试拉一份公开数据集（拉不到就降级，不中断）',
    '  --public-url <url> 公开数据集地址（配合 --fetch-public 使用）',
    '',
    '产物：',
    '  hl7/oru-messages.jsonl    每行一条 ORU^R01 报文',
    '  hl7/oru-messages.hl7     全部报文的批文件',
    '  filedrop/export-main.*   仪器导出表（CSV / xlsx）',
    '  filedrop/export-dirty.csv        空值、脏行、同批次重复行',
    '  filedrop/export-missing-column.csv 缺列（应当报差集）',
    '  filedrop/export-gbk.csv / export-gb18030.csv  老仪器导出的 GB 系字节',
    '  his/http-orders.json     HIS 只读 HTTP 响应',
    '  his/sql-view-rows.json   HIS 只读视图行',
    '  specimens.jsonl          语料索引（按标本取用）',
    '  manifest.json            条数、字段清单、脏数据条数、seed、生成时刻',
  ].join('\n');
}

/** 拉取公开数据集（可选）：失败只提示，不中断 */
async function tryFetchPublicDataset(
  url: string,
): Promise<{ status: string; note: string; bytes?: number; sha256?: string; data?: Buffer }> {
  if (!url) {
    return {
      status: 'skipped',
      note: '未提供 --public-url，跳过公网数据集拉取，继续用本地合成语料。',
    };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PUBLIC_FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        return {
          status: 'failed',
          note: `公网数据集拉取失败（HTTP ${response.status}），已改用本地合成语料，不中断生成。`,
        };
      }
      const data = Buffer.from(await response.arrayBuffer());
      return {
        status: 'fetched',
        note: `已拉取公开数据集 ${url}（${data.length} 字节），与本地合成语料一并落盘。`,
        bytes: data.length,
        sha256: sha256(data),
        data,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'failed',
      note: `公网数据集拉取失败（${message}），已改用本地合成语料，不中断生成。`,
    };
  }
}

/** 写一件产物 */
function writeArtifact(outDir: string, artifact: CorpusArtifact): string {
  const target = resolve(outDir, artifact.path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, artifact.data);
  return target;
}

/** 重算 manifest 的产物清单与 content_hash（公开数据集落盘后要补一次） */
function refreshManifest(manifest: CorpusManifest, artifacts: readonly CorpusArtifact[]): void {
  const entries = artifacts
    .map((artifact) => ({
      path: artifact.path,
      bytes: artifact.data.length,
      sha256: sha256(artifact.data),
    }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  manifest.artifacts = entries;
  manifest.content_hash = sha256(entries.map((entry) => `${entry.path}:${entry.sha256}`).join('\n'));
}

/** 跑生成器 */
export async function runGenCorpus(
  argv: readonly string[],
  write: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  const { options, error } = parseArgs(argv);
  if (error) {
    write(error);
    write(helpText());
    return 1;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    write(helpText());
    return 0;
  }

  const outDir = resolve(options.out);
  const generatedAt = options.now || new Date().toISOString();

  const corpus = generateCorpus({
    count: options.count,
    seed: options.seed,
    generatedAt,
    baseDate: options.baseDate,
  });

  const artifacts: CorpusArtifact[] = [...corpus.artifacts];
  const manifest: CorpusManifest = { ...corpus.manifest };

  // ---- 可选：拉一份公开数据集（拉不到就降级，绝不中断） --------------------
  if (options.fetchPublic) {
    const fetched = await tryFetchPublicDataset(options.publicUrl);
    if (fetched.status === 'fetched' && fetched.data) {
      const path = `public/${basename(options.publicUrl || 'public-dataset.csv') || 'public-dataset.csv'}`;
      artifacts.push({ path, data: fetched.data });
    }
    manifest.public_dataset = {
      status: fetched.status,
      note: fetched.note,
      ...(options.publicUrl ? { url: options.publicUrl } : {}),
      ...(fetched.bytes !== undefined ? { bytes: fetched.bytes } : {}),
      ...(fetched.sha256 ? { sha256: fetched.sha256 } : {}),
    };
    refreshManifest(manifest, artifacts);
  }

  // ---- 落盘 ---------------------------------------------------------------
  for (const artifact of artifacts) writeArtifact(outDir, artifact);
  writeFileSync(resolve(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // ---- 摘要 ---------------------------------------------------------------
  write('合成语料生成完成');
  write(`  输出目录  ${outDir}`);
  write(`  标本条数  ${manifest.count}`);
  write(`  结果行数  ${manifest.observation_count}`);
  write(`  随机种子  ${manifest.seed}`);
  write(`  内容哈希  ${manifest.content_hash}`);
  write('  产物清单');
  for (const entry of manifest.artifacts) {
    write(`    ${entry.path}（${entry.bytes} 字节）`);
  }
  write('  脏数据分布');
  for (const [key, count] of Object.entries(manifest.dirty_data)) {
    write(`    ${key}  ${count}`);
  }
  write(`  公开数据集  ${manifest.public_dataset.status} · ${manifest.public_dataset.note}`);
  write('  说明  合成语料不参与通过判定；金标准只认 tests/gold/ 的人工标注。');

  return 0;
}

/** 入口 */
async function main(): Promise<void> {
  const code = await runGenCorpus(process.argv.slice(2));
  process.exitCode = code;
}

// 直接执行时才跑（被 import 时不跑 —— 测试要能直接调 runGenCorpus）
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  void main();
}
