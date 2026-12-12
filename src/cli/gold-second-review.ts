#!/usr/bin/env node
/**
 * 金标准双标复核（任务 52）。
 *
 *   npm run gold:review
 *   npm run gold:review -- --gold tests/gold/cases.jsonl --out-dir reports
 *
 * 抽 20 例交「独立规则复读通道」盲读一遍，算一致率，把分歧逐条写明并裁决，
 * 落 `tests/gold/second-review.jsonl` 与 `reports/gold-second-review.md`。
 *
 * 退出码：0 = 严格层一致率 ≥ 门槛（0.85）；1 = 未达标（须先修标注手册与样例表述）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { loadGoldCases } from '../adjudicate/evaluate.ts';
import {
  AGREEMENT_THRESHOLD,
  REVIEW_QUEUE_FILE,
  REVIEW_SAMPLE_SIZE,
  TARGETED_CASE_IDS,
  compareReview,
  computeAgreement,
  formatSecondReviewMarkdown,
  loadReviewQueue,
  selectQueuedCases,
  selectReviewSample,
  selectTargetedCases,
  toBlindCase,
  type Adjudication,
  type ReviewQueue,
  type ReviewRecord,
} from '../gold/second-review.ts';
import { reviewCase, type ManualVersion } from '../gold/second-reviewer.ts';

interface Options {
  gold: string;
  outDir: string;
  outJsonl: string;
  adjudications: string;
  manual: ManualVersion;
  queue: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    gold: 'tests/gold/cases.jsonl',
    outDir: 'reports',
    outJsonl: 'tests/gold/second-review.jsonl',
    adjudications: 'tests/gold/adjudications.json',
    manual: 'v2',
    queue: REVIEW_QUEUE_FILE,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--gold' || arg === '-g') {
      options.gold = argv[1 + i] ?? options.gold;
      i += 1;
    } else if (arg.startsWith('--gold=')) {
      options.gold = arg.slice('--gold='.length);
    } else if (arg === '--out-dir' || arg === '-o') {
      options.outDir = argv[1 + i] ?? options.outDir;
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      options.outDir = arg.slice('--out-dir='.length);
    } else if (arg === '--out-jsonl') {
      options.outJsonl = argv[1 + i] ?? options.outJsonl;
      i += 1;
    } else if (arg.startsWith('--out-jsonl=')) {
      options.outJsonl = arg.slice('--out-jsonl='.length);
    } else if (arg === '--adjudications') {
      options.adjudications = argv[1 + i] ?? options.adjudications;
      i += 1;
    } else if (arg.startsWith('--adjudications=')) {
      options.adjudications = arg.slice('--adjudications='.length);
    } else if (arg === '--manual') {
      options.manual = (argv[1 + i] ?? options.manual) as ManualVersion;
      i += 1;
    } else if (arg.startsWith('--manual=')) {
      options.manual = arg.slice('--manual='.length) as ManualVersion;
    } else if (arg === '--queue') {
      options.queue = argv[1 + i] ?? options.queue;
      i += 1;
    } else if (arg.startsWith('--queue=')) {
      options.queue = arg.slice('--queue='.length);
    }
  }
  return options;
}

function loadAdjudications(path: string): Record<string, Adjudication> {
  try {
    const raw = readFileSync(resolve(path), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, Adjudication>;
    return parsed ?? {};
  } catch {
    return {};
  }
}

/** 复核通道取到的字段 vs 标注人写的解析基线（取数差异，不是判定差异） */
function extractionMismatches(
  gold: ReturnType<typeof loadGoldCases>[number],
  record: ReviewRecord,
): { case_id: string; field: string; reviewer: string; annotator: string }[] {
  const probe = (gold.input as { parse_probe?: Record<string, unknown> }).parse_probe;
  if (!probe) return [];
  const mismatches: { case_id: string; field: string; reviewer: string; annotator: string }[] = [];
  const fields: [string, string, string][] = [
    ['specimen_no', String(probe.specimen_no ?? ''), record.extracted.specimen_no],
    ['order_no', String(probe.order_no ?? ''), record.extracted.order_no],
    ['result_status', String(probe.result_status ?? ''), record.extracted.result_status],
    ['bed_no', String(probe.bed_no ?? ''), record.extracted.bed_no],
    ['test_code', String(probe.test_code ?? ''), record.extracted.test_code],
    ['observation_count', String(probe.observation_count ?? ''), String(record.extracted.observation_count)],
  ];
  for (const [field, annotator, reviewer] of fields) {
    if (annotator !== reviewer) {
      mismatches.push({ case_id: gold.case_id, field, reviewer, annotator });
    }
  }
  return mismatches;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const goldPath = resolve(options.gold);
  const cases = loadGoldCases(goldPath);
  const sample = selectReviewSample(cases);
  const adjudications = loadAdjudications(options.adjudications);
  const reviewedAt = new Date().toISOString();

  // 第一遍：手册修订前的口径（v1）
  const firstPass: ReviewRecord[] = sample.map((gold) => {
    const label = reviewCase(toBlindCase(gold), { manual: 'v1', reviewed_at: reviewedAt });
    return compareReview(gold, label, adjudications[gold.case_id] ?? null);
  });

  // 第二遍：按裁决补过口径后的手册（v2）
  const records: ReviewRecord[] = sample.map((gold) => {
    const label = reviewCase(toBlindCase(gold), { manual: options.manual, reviewed_at: reviewedAt });
    const record = compareReview(gold, label, adjudications[gold.case_id] ?? null);
    const previous = firstPass.find((item) => item.case_id === gold.case_id);
    record.first_pass_verdict = previous?.verdict ?? null;
    record.first_pass_error_code = previous?.error_code ?? null;
    record.first_pass_divergence_kind = previous?.divergence_kind ?? null;
    return record;
  });

  const stats = computeAgreement(records);
  const firstPassStats = computeAgreement(firstPass);

  // 定向补录：抽样没覆盖、但踩在 §8 待确认口径上的样例（单独一节，不混进 20 例）
  const targetedCases = selectTargetedCases(cases);
  const targetedFirstPass: ReviewRecord[] = targetedCases.map((gold) => {
    const label = reviewCase(toBlindCase(gold), { manual: 'v1', reviewed_at: reviewedAt });
    return compareReview(gold, label, adjudications[gold.case_id] ?? null);
  });
  const targetedRecords: ReviewRecord[] = targetedCases.map((gold) => {
    const label = reviewCase(toBlindCase(gold), { manual: options.manual, reviewed_at: reviewedAt });
    const record = compareReview(gold, label, adjudications[gold.case_id] ?? null);
    const previous = targetedFirstPass.find((item) => item.case_id === gold.case_id);
    record.first_pass_verdict = previous?.verdict ?? null;
    record.first_pass_error_code = previous?.error_code ?? null;
    record.first_pass_divergence_kind = previous?.divergence_kind ?? null;
    return record;
  });
  const targetedStats = computeAgreement(targetedRecords);
  const targetedFirstPassStats = computeAgreement(targetedFirstPass);

  // 回流复核队列（任务 53）：被改规则 / 判完之后退回来的样例，重新读一遍。
  // 单独成节，**不混进 20 例协议样本的一致率**。
  let queue: ReviewQueue | null = null;
  let queuedCases: ReturnType<typeof loadGoldCases> = [];
  let queuedMissing: string[] = [];
  if (existsSync(resolve(options.queue))) {
    queue = loadReviewQueue(resolve(options.queue));
    const picked = selectQueuedCases(cases, queue);
    queuedCases = picked.cases;
    queuedMissing = picked.missing;
  }
  const queuedRecords: ReviewRecord[] = queuedCases.map((gold) => {
    const label = reviewCase(toBlindCase(gold), { manual: options.manual, reviewed_at: reviewedAt });
    return compareReview(gold, label, adjudications[gold.case_id] ?? null);
  });
  const queuedStats = computeAgreement(queuedRecords);

  const mismatches = records.flatMap((record) => {
    const gold = sample.find((item) => item.case_id === record.case_id);
    return gold ? extractionMismatches(gold, record) : [];
  });

  mkdirSync(dirname(resolve(options.outJsonl)), { recursive: true });
  mkdirSync(resolve(options.outDir), { recursive: true });
  writeFileSync(
    resolve(options.outJsonl),
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
  writeFileSync(
    resolve(options.outJsonl.replace(/\.jsonl$/, '-targeted.jsonl')),
    `${targetedRecords.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
  writeFileSync(
    resolve(options.outJsonl.replace(/\.jsonl$/, '-queued.jsonl')),
    `${queuedRecords.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );

  // 回流队列状态回写：pending → reviewed（结论写进队列文件，闭环看得见）
  if (queue) {
    const updated: ReviewQueue = {
      ...queue,
      generated_at: reviewedAt,
      cases: queue.cases.map((entry) => {
        const record = queuedRecords.find((item) => item.case_id === entry.case_id);
        if (!record) return entry;
        const level = record.full_matched
          ? '完全一致'
          : record.strict_matched
            ? '严格一致'
            : record.verdict_matched
              ? '结论一致'
              : '不一致';
        return {
          ...entry,
          status: 'reviewed' as const,
          review_result: `${record.verdict}${record.error_code ? ` / ${record.error_code}` : ''}（规则 ${record.rule_id}）· ${level}`,
        };
      }),
    };
    writeFileSync(resolve(options.queue), `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    queue = updated;
  }

  const markdown = formatSecondReviewMarkdown({
    generated_at: reviewedAt,
    gold_file: options.gold,
    sample,
    records,
    stats,
    firstPass,
    firstPassStats,
    extractionMismatches: mismatches,
    targeted: {
      records: targetedRecords,
      stats: targetedStats,
      firstPassStats: targetedFirstPassStats,
    },
    queued: queue
      ? {
          queue_file: options.queue,
          queue,
          records: queuedRecords,
          stats: queuedStats,
          missing: queuedMissing,
        }
      : undefined,
  });
  writeFileSync(resolve(options.outDir, 'gold-second-review.md'), markdown, 'utf8');
  writeFileSync(
    resolve(options.outDir, 'gold-second-review.json'),
    `${JSON.stringify({ generated_at: reviewedAt, stats, first_pass_stats: firstPassStats, records }, null, 2)}\n`,
    'utf8',
  );

  console.log('金标准双标复核（独立规则复读通道）');
  console.log(`  抽样        ${sample.length} 例 / 目标 ${REVIEW_SAMPLE_SIZE} 例`);
  console.log(
    `  结论一致    ${stats.verdict_agreements}/${stats.n}（${(stats.verdict_agreement_rate * 100).toFixed(1)}%）`,
  );
  console.log(
    `  严格一致    ${stats.strict_agreements}/${stats.n}（${(stats.strict_agreement_rate * 100).toFixed(1)}%）` +
      `　门槛 ≥ ${AGREEMENT_THRESHOLD}　${stats.strict_agreement_rate >= AGREEMENT_THRESHOLD ? '达标' : '未达标'}`,
  );
  console.log(
    `  完全一致    ${stats.full_agreements}/${stats.n}（${(stats.full_agreement_rate * 100).toFixed(1)}%）`,
  );
  console.log(`  kappa       ${stats.kappa.toFixed(4)}`);
  console.log(
    `  分歧        ${stats.divergence_count} 条（` +
      Object.entries(stats.divergence_breakdown)
        .map(([kind, count]) => `${kind} ${count}`)
        .join(' / ') +
      '）',
  );
  console.log(
    `  手册前/后   严格一致 ${(firstPassStats.strict_agreement_rate * 100).toFixed(1)}% → ${(stats.strict_agreement_rate * 100).toFixed(1)}%`,
  );
  console.log(
    `  定向补录    ${TARGETED_CASE_IDS.join(' / ')}：严格一致 ${targetedFirstPassStats.strict_agreements}/${targetedFirstPassStats.n}` +
      ` → ${targetedStats.strict_agreements}/${targetedStats.n}`,
  );
  if (queue) {
    console.log(
      `  回流复核    ${queuedRecords.length} 例（${options.queue}）：严格一致 ${queuedStats.strict_agreements}/${queuedStats.n}` +
        `${queuedMissing.length > 0 ? `　⚠ 队列里有 ${queuedMissing.length} 条在金标准中找不到` : ''}`,
    );
  }
  console.log(`  产物        ${options.outJsonl}`);
  console.log(`  产物        ${options.outDir}/gold-second-review.md`);
  console.log(`  产物        ${options.outDir}/gold-second-review.json`);
  process.exitCode = stats.strict_agreement_rate >= AGREEMENT_THRESHOLD ? 0 : 1;
}

main();
