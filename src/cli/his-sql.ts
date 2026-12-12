#!/usr/bin/env node
/**
 * HIS 只读数据库视图自检：按标本号查申请单 → 三元绑定 → 打印结论。
 *
 *   node src/cli/his-sql.ts --specimen-no SP-20261209-0007 \
 *        [--order-no ORD-20261209-0007] [--patient-ref PID-9999] [--test-code K] \
 *        [--out out/his-sql-query.json]
 *
 * 这是形态 C2 的排障通道：**院内 HIS 只给了只读账号 + 视图、不开 HTTP 接口**时，
 * 技术组长用它确认「这张单在视图里是不是真的存在、是不是这一张、是不是这个人的」。
 *
 * 与 HTTP 那条命令（`src/cli/his.ts`）**结论口径完全一致**：
 * 「查没查成」「查到几条」「结论能不能点回原文」三件事同样要说清楚。
 *
 * 退出码：
 * - 0：绑定成立；
 * - 2：查到了但绑不上 / 有歧义 / 取数失败（调度方看得见）；
 * - 3：视图协议不可用（没装驱动或没配连接串）—— **请改用 HTTP 协议**；
 * - 1：用法错误（缺标本号 / 缺配置）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { HisSqlOrdersClient } from '../adapters/his/orders-sql.ts';
import { DRIVER_MISSING_HINT, SqlConnectionError, SqlDriverMissingError } from '../adapters/his/sql-executor.ts';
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
    out: 'out/his-sql-query.json',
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

  if (!runtime.hisSql.available) {
    console.error('只读视图查询能力不可用：未配置 LAB_SQL_CONNECT_STRING / LAB_SQL_USER（见 .env.example）');
    for (const missing of resolved.missingRequired) {
      console.error(`  缺项 ${missing}`);
    }
    console.error(`  提示：${DRIVER_MISSING_HINT}`);
    process.exitCode = 3;
    return;
  }

  // 驱动缺失 / 连不上在这里就报清楚，不让它沉到第一次查询时才发现
  const { createSqlExecutor } = await import('../adapters/his/sql-executor.ts');
  let executor;
  try {
    executor = await createSqlExecutor(runtime.hisSql);
  } catch (error) {
    if (error instanceof SqlDriverMissingError) {
      console.error(`视图协议不可用：${error.message}`);
      console.error(`  提示：${DRIVER_MISSING_HINT}`);
      process.exitCode = 3;
      return;
    }
    if (error instanceof SqlConnectionError) {
      console.error(`连不上只读视图：${error.evidence_span}`);
      console.error(`  错误码 ${error.code}（${error.error_class}）｜这条标本的绑定未走通 HIS 侧核对，不等于查无此单`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }

  const client = new HisSqlOrdersClient({
    executor,
    view: runtime.hisSql.view,
    columns: runtime.hisSql.columns,
    onFailure: (entry) => {
      console.error(`  [${entry.level}] ${entry.error_code} ${entry.evidence_span}`);
    },
  });

  const orders = await client.fetchOrders(options.specimenNo);

  console.log(`视图      ${orders.view}`);
  console.log(`列映射    ${orders.columns_source === 'config' ? '按 LAB_SQL_COLUMNS' : '按视图公开列名（未配 LAB_SQL_COLUMNS）'}`);
  console.log(`SQL       ${orders.sql_template?.replace(/\s+/g, ' ') ?? '—'}`);
  console.log(`标本号    ${orders.queried_specimen_no}`);
  console.log(
    `取数结果  ${orders.ok ? '查到了' : '没查成'}${orders.error_code ? `｜错误码 ${orders.error_code}` : ''}`,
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
    console.log(
      `  第 ${attempt.attempt} 次：${attempt.error_code ?? '成功'}（视图 ${attempt.view}），耗时 ${attempt.waited_ms}ms`,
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
        reason: orders.reason,
        evidence_span: orders.evidence_span ?? '',
        source_kind: 'his_sql',
        source_ref: orders.view,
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

  await executor.close();

  // 绑定不成立 / 歧义 / 取数失败：这三种都进不了回传队列，退出码 2 让调度方看得见
  if (outcome.status !== 'bound') {
    process.exitCode = 2;
  }
}

await main();
