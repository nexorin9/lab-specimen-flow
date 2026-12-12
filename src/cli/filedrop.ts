#!/usr/bin/env node
/**
 * 文件投递自检：一份仪器导出表 → 逐条规范化观测 → 落盘产物。
 *
 *   node src/cli/filedrop.ts --input tests/fixtures/export-sample.csv --out out/filedrop.jsonl
 *
 * 这条命令对应技术组长手上的真实动作：把仪器导出的表丢进来，
 * 看清楚「这份表按什么编码读的、表头认出了哪几列、哪几行是脏的、
 * 哪几行被合并了、每条标本来自第几行」。
 *
 * 落盘产物走字段白名单：患者标识、姓名、住院号一律不落盘。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { FileDropError, readFileDrop } from '../adapters/filedrop/reader.ts';
import { stripToAllowlist } from '../core/allowlist.ts';

interface Options {
  input: string;
  out: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    input: 'tests/fixtures/export-sample.csv',
    out: 'out/filedrop.jsonl',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--input' || arg === '-i') {
      options.input = argv[index + 1] ?? options.input;
      index += 1;
    } else if (arg === '--out' || arg === '-o') {
      options.out = argv[index + 1] ?? options.out;
      index += 1;
    } else if (arg.startsWith('--input=')) {
      options.input = arg.slice('--input='.length);
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
    }
  }
  return options;
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const inputPath = resolve(options.input);

  let result;
  try {
    result = readFileDrop(inputPath);
  } catch (error) {
    if (error instanceof FileDropError) {
      console.error(`读取失败 [${error.code}]：${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const { meta, observations } = result;

  console.log(`文件      ${meta.file}（${meta.format.toUpperCase()}）`);
  console.log(`编码      ${meta.decoded_with}${meta.bom ? '（带 BOM，已剥离）' : ''}${meta.lossy ? ' ⚠ 有损' : ''}`);
  console.log(`表头      第 ${meta.header_row} 行${meta.header_span > 1 ? `（占 ${meta.header_span} 行）` : ''}`);
  console.log(
    `列映射    ${meta.columns.map((column) => `${column.header}→${column.column}`).join('，')}`,
  );
  if (meta.unknown_headers.length > 0) {
    console.log(`未识别列  ${meta.unknown_headers.join('，')}（不影响导入）`);
  }
  console.log(`观测      ${observations.length} 条`);

  observations.forEach((observation, index) => {
    const flag = observation.rejection ? '✗' : '✓';
    console.log(`  ${flag} ${index + 1}/${observations.length}  ${observation.specimen_no} · ${observation.test_code} ${observation.result_value} ${observation.unit}`);
    console.log(
      `      状态 ${observation.result_status}｜仪器 ${observation.analyzer_id || '—'}｜来源 ${observation.source.source_ref} 第 ${observation.source.source_line_ref} 行`,
    );
    if (observation.rejection) {
      console.log(`      拒判 ${observation.rejection.code}：${observation.rejection.reason}`);
    }
  });

  if (meta.skipped_rows.length > 0) {
    console.log(`脏行      ${meta.skipped_rows.length} 行已跳过`);
    for (const skipped of meta.skipped_rows) {
      console.log(`      第 ${skipped.row} 行：${skipped.detail}`);
    }
  }
  if (meta.merged_duplicates > 0) {
    console.log(`重复行    ${meta.merged_duplicates} 行按幂等键合并（第 ${meta.merged_rows.join('、')} 行）`);
  }
  if (meta.superseded_rows.length > 0) {
    console.log(`被取代    ${meta.superseded_rows.length} 行（同标本同项目的其他结果版本）`);
  }
  for (const warning of meta.warnings) {
    console.log(`告警      ${warning}`);
  }

  const outPath = resolve(options.out);
  mkdirSync(dirname(outPath), { recursive: true });
  const lines = observations.map((observation) =>
    JSON.stringify(
      stripToAllowlist({
        specimen_no: observation.specimen_no,
        order_no: observation.order_no,
        analyzer_id: observation.analyzer_id,
        test_code: observation.test_code,
        test_name: observation.test_name,
        result_value: observation.result_value,
        unit: observation.unit,
        ref_range: observation.ref_range,
        abnormal_flag: observation.abnormal_flag,
        result_status: observation.result_status,
        error_code: observation.rejection?.code ?? null,
        reason: observation.rejection?.reason ?? null,
        evidence_span: observation.rejection
          ? {
              field: observation.rejection.field,
              value: observation.rejection.value,
              segment: observation.rejection.segment,
              line: observation.rejection.line,
            }
          : null,
        source_kind: observation.source.source_kind,
        source_ref: observation.source.source_ref,
        source_line_ref: observation.source.source_line_ref,
      }),
    ),
  );
  writeFileSync(outPath, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8');
  console.log(`产物      ${options.out}（${lines.length} 行）`);
}

main();
