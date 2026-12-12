#!/usr/bin/env node
/**
 * HIS 只读查询自检：按标本号查申请单 → 三元绑定 → 打印结论。
 *
 *   node src/cli/his.ts --specimen-no SP-20261209-0007 \
 *        [--order-no ORD-20261209-0007] [--patient-ref PID-9999] [--test-code K] \
 *        [--out out/his-query.json]
 *
 * 这条命令对应技术组长手上的真实动作：手上有一条标本结果，
 * 要先确认「这张单在 HIS 上是不是真的存在、是不是这一张、是不是这个人的」。
 *
 * 三条它必须让组长看见的事：
 * 1. **查没查成**（取数失败 ≠ 查无此单，两回事，处置人不一样）；
 * 2. **查到几条**（命中多条就是歧义，绝不自动取第一条）；
 * 3. **每条结论都能点回原文**（错误码 + 证据句 + 尝试留痕）。
 *
 * 落盘产物走字段白名单：患者标识、姓名、住院号一律不落盘。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { HisOrdersClient } from '../adapters/his/orders.ts';
import { bindWithHisOrders, ambiguitySummary } from '../binding/his-bridge.ts';
import { stripToAllowlist } from '../core/allowlist.ts';
import { resolveEnv } from '../config/env.ts';
import { toRuntimeConfig } from '../config/runtime.ts';

interface Options {
  specimenNo: string;
  orderNo: string;
  patientRef: string;
  testCode: string;
  out: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    specimenNo: '',
    orderNo: '',
    patientRef: '',
    // 回报项目代码：项目对账要用（默认血钾，院内字典里的项目）
    testCode: 'K',
    out: 'out/his-query.json',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--specimen-no' || arg === '-s') {
      options.specimenNo = argv[index + 1] ?? options.specimenNo;
      index += 1;
    } else if (arg === '--order-no' || arg === '-o') {
      options.orderNo = argv[index + 1] ?? options.orderNo;
      index += 1;
    } else if (arg === '--patient-ref' || arg === '-p') {
      options.patientRef = argv[index + 1] ?? options.patientRef;
      index += 1;
    } else if (arg === '--test-code' || arg === '-t') {
      options.testCode = argv[index + 1] ?? options.testCode;
      index += 1;
    } else if (arg === '--out') {
      options.out = argv[index + 1] ?? options.out;
      index += 1;
    } else if (arg.startsWith('--specimen-no=')) {
      options.specimenNo = arg.slice('--specimen-no='.length);
    } else if (arg.startsWith('--order-no=')) {
      options.orderNo = arg.slice('--order-no='.length);
    } else if (arg.startsWith('--patient-ref=')) {
      options.patientRef = arg.slice('--patient-ref='.length);
    } else if (arg.startsWith('--test-code=')) {
      options.testCode = arg.slice('--test-code='.length);
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
    }
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (options.specimenNo.trim() === '') {
    console.error('缺标本号：--specimen-no SP-20261209-0007');
    process.exitCode = 1;
    return;
  }

  const resolved = resolveEnv(process.env);
  const runtime = toRuntimeConfig(resolved);

  if (!runtime.hisHttp.available) {
    console.error('HIS 查询能力不可用：未配置 LAB_HIS_BASE_URL（见 .env.example）');
    for (const missing of resolved.missingRequired) {
      console.error(`  缺项 ${missing}`);
    }
    process.exitCode = 1;
    return;
  }

  const client = new HisOrdersClient({
    baseUrl: runtime.hisHttp.baseUrl,
    apiKey: runtime.hisHttp.apiKey,
    ordersPath: runtime.hisHttp.ordersPath,
    timeoutMs: runtime.hisHttp.timeoutMs,
    maxAttempts: runtime.hisHttp.maxAttempts,
    retryBaseMs: runtime.hisHttp.retryBaseMs,
    onFailure: (entry) => {
      console.error(`  [${entry.level}] ${entry.error_code} ${entry.evidence_span}`);
    },
  });

  const orders = await client.fetchOrders(options.specimenNo);

  console.log(`查询地址  ${orders.url}`);
  console.log(`标本号    ${orders.queried_specimen_no}`);
  console.log(
    `取数结果  ${orders.ok ? '查到了' : '没查成'}${orders.status ? `（HTTP ${orders.status}）` : ''}` +
      `${orders.error_code ? `｜错误码 ${orders.error_code}` : ''}`,
  );
  console.log(`候选行数  ${orders.candidate_count}${orders.ambiguous ? '（命中多条不同申请单 → 判歧义）' : ''}`);
  for (const row of orders.rows) {
    console.log(
      `  · ${row.specimen_no} → 申请单 ${row.order_no || '—'}${row.test_codes.length > 0 ? `｜项目 ${row.test_codes.join('、')}` : ''}`,
    );
  }
  for (const mismatch of orders.mismatched_rows) {
    console.log(`  ! 第 ${mismatch.index + 1} 行未匹配：${mismatch.reason}`);
  }
  for (const skipped of orders.skipped_rows) {
    console.log(`  ! 第 ${skipped.index + 1} 行已跳过：${skipped.reason}`);
  }
  for (const warning of orders.warnings) {
    console.log(`告警      ${warning}`);
  }
  if (orders.evidence_span) {
    console.log(`证据句    ${orders.evidence_span}`);
  }
  console.log(`理由      ${orders.reason}`);
  orders.attempts.forEach((attempt) => {
    const tail = attempt.backoff_ms > 0 ? `，退避 ${attempt.backoff_ms}ms` : '';
    console.log(
      `  第 ${attempt.attempt} 次：${attempt.error_code ?? '成功'}${attempt.status ? ` / HTTP ${attempt.status}` : ''}，耗时 ${attempt.waited_ms}ms${tail}`,
    );
  });

  // 桥到三元绑定：查没查成与绑不绑得上，分开说
  const outcome = bindWithHisOrders(
    {
      specimen_no: options.specimenNo,
      order_no: options.orderNo,
      patient_ref: options.patientRef,
      bed_no: '',
      test_code: options.testCode,
    },
    orders,
  );

  console.log('');
  console.log(`绑定结论  ${outcome.status}｜${outcome.reason}`);
  const ambiguity = ambiguitySummary(outcome);
  if (ambiguity) console.log(`歧义清单  ${ambiguity}`);
  console.log(`门禁凭据  ${outcome.guard}（只有 confirmed 才能进回传队列）`);

  const outPath = resolve(options.out);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    `${JSON.stringify(
      stripToAllowlist({
        specimen_no: orders.queried_specimen_no,
        order_no: outcome.binding?.bound_order_no ?? '',
        error_code: outcome.error_code ?? '',
        error_class: orders.error_class ?? '',
        // 取数层的理由（只含标本号与错误分类）；绑定层理由可能带着患者标识，不落盘
        reason: orders.reason,
        evidence_span: orders.evidence_span ?? '',
        source_kind: 'his_http',
        source_ref: orders.url,
        source_line_ref: 0,
        candidate_count: outcome.candidate_count,
        binding_status: outcome.status,
      }),
      null,
      2,
    )}\n`,
    'utf8',
  );
  console.log(`产物      ${options.out}`);

  // 绑定不成立 / 歧义 / 取数失败：这三种都进不了回传队列，退出码 2 让调度方看得见
  if (outcome.status !== 'bound') {
    process.exitCode = 2;
  }
}

await main();
