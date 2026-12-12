#!/usr/bin/env node
/**
 * 规则依据导出：把规则注册表与待确认清单落成一份可人工核对的文档。
 *
 *   node src/cli/rule-basis.ts --out docs/rule-basis.md
 *
 * 这份文档给两拨人看：
 * - **检验科 / 质控岗**：想知道「这条为什么判成这样」时，翻到规则表看依据行；
 * - **院方（医务科 / 信息科）**：待确认清单逐条写着「现状 / 待谁定」，
 *   拿去过会就能定。
 *
 * 文档由代码生成，不手写 —— 手写的依据表迟早和代码里的判定口径脱节。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { RULE_IDS, formatRuleTable, ruleOf } from '../adjudicate/rules.ts';
import {
  PENDING_ITEMS,
  auditRuleRegistry,
  formatPendingReport,
  pendingSummary,
} from '../adjudicate/pending.ts';

interface Options {
  out: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { out: 'docs/rule-basis.md' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' || arg === '-o') {
      options.out = argv[i + 1] ?? options.out;
      i += 1;
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
    }
  }
  return options;
}

function buildDocument(): string {
  const summary = pendingSummary();
  const problems = auditRuleRegistry();
  const official = RULE_IDS.filter((id) => ruleOf(id).basis.source_type === '官方文件');
  const inferred = RULE_IDS.filter((id) => ruleOf(id).inferred === true);

  const lines: string[] = [
    '# 规则依据与待确认口径',
    '',
    '> 本文件由 `npm run rules:export` 从代码生成（真源：`src/adjudicate/rules.ts` 与',
    '> `src/adjudicate/pending.ts`），请勿手工编辑。判定口径改了先改代码，再重新导出。',
    '',
    '## 一、规则依据表',
    '',
    '每条规则都带着依据（文件 + 文号 + 条款）与判定算子。判定结论里的规则号',
    '（如 `R1,R2,R7`）可以逐条点回本表；界面「规则依据」视图用的是同一份数据。',
    '',
    formatRuleTable(),
    '',
    '## 二、待确认口径清单',
    '',
    `共 ${summary.total} 项，其中 ${summary.blocking} 项在定下来之前**不得据此放行**`,
    '（`阻断放行` 列标「是」的项，口径没定就按拒判 / 挂起处理，不放行）。',
    '',
    formatPendingReport(),
    '',
    '## 三、统计',
    '',
    '| 维度 | 值 |',
    '|---|---|',
    `| 规则总数 | ${RULE_IDS.length} |`,
    `| 有院内官方文件依据 | ${official.length}（${official.join(' / ')}） |`,
    `| 经验推断项（已进待确认清单） | ${inferred.length}（${inferred.join(' / ')}） |`,
    `| 待确认事项 | ${summary.total} |`,
    `| 其中阻断放行 | ${summary.blocking} |`,
    `| 依据待补 | ${summary.by_category['依据待补']} |`,
    `| 口径待定 | ${summary.by_category['口径待定']} |`,
    `| 字典待回校 | ${summary.by_category['字典待回校']} |`,
    `| 清单待确认 | ${summary.by_category['清单待确认']} |`,
    '',
    '## 四、一致性自检',
    '',
    problems.length === 0
      ? '注册表与待确认清单一致：无空依据条目，经验推断项均已登记待确认事项。'
      : `发现 ${problems.length} 个问题：\n${problems.map((p) => `- ${p}`).join('\n')}`,
    '',
  ];
  return lines.join('\n');
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const problems = auditRuleRegistry();

  if (problems.length > 0) {
    console.error('规则注册表自检未通过，拒绝导出：');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, buildDocument(), 'utf8');

  const summary = pendingSummary();
  console.log('规则依据导出');
  console.log(`  规则      ${RULE_IDS.length} 条（R1–R8）`);
  console.log(`  待确认    ${summary.total} 项（其中 ${summary.blocking} 项阻断放行）`);
  console.log(`  产物      ${options.out}`);
  console.log(`  事项      ${PENDING_ITEMS.map((item) => item.item_id).join(' / ')}`);
}

main();
