#!/usr/bin/env node
/**
 * 竖切自检：一份真实形态的 HL7 报文 → 一条带原文锚点的判定 → 落盘产物。
 *
 *   node src/cli/slice.ts --input tests/fixtures/oru-sample.hl7 --out out/verdicts.jsonl
 *
 * 这是本产品主路径的最窄一条：报文到达 → 建运行 → 推进具名步骤 → 裁决 → 落盘。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

import { parseOrUR01, parseMessage } from '../adapters/hl7/parser.ts';
import { toSpecimenRun } from '../adapters/normalize.ts';
import { adjudicate } from '../adjudicate/verdict.ts';
import {
  adjudicationStep,
  createRun,
  recordStep,
  runDurationSeconds,
  sourceSteps,
} from '../engine/run.ts';
import { advanceState } from '../engine/state-machine.ts';
import { stripToAllowlist } from '../core/allowlist.ts';
import { stateView } from '../engine/states.ts';

interface Options {
  input: string;
  out: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    input: 'tests/fixtures/oru-sample.hl7',
    out: 'out/verdicts.jsonl',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--input' || arg === '-i') {
      options.input = argv[i + 1] ?? options.input;
      i += 1;
    } else if (arg === '--out' || arg === '-o') {
      options.out = argv[i + 1] ?? options.out;
      i += 1;
    } else if (arg.startsWith('--input=')) {
      options.input = arg.slice('--input='.length);
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
    }
  }
  return options;
}

/** 读取原文的某一行（用于锚点回原文） */
function rawLineAt(lines: string[], lineNumber: number): string {
  return lines[lineNumber - 1] ?? '';
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const inputPath = resolve(options.input);
  const outPath = resolve(options.out);

  const raw = readFileSync(inputPath, 'utf8');
  const lines = raw.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);

  const message = parseMessage(raw);
  const observations = parseOrUR01(raw, {
    source_kind: 'hl7',
    source_ref: basename(inputPath),
    source_line_ref: 0,
  });

  const rows: Record<string, unknown>[] = [];
  const now = new Date().toISOString();

  for (const observation of observations) {
    const run = createRun(observation);
    for (const step of sourceSteps(observation)) {
      recordStep(run, step);
      advanceState(run, step.name === '收样' ? '已收样' : '已上机', { actor: 'program' });
    }

    const verdict = adjudicate({
      run,
      observation,
      line: observation.source.source_line_ref,
      rawSegment: rawLineAt(lines, observation.source.source_line_ref),
    });

    recordStep(run, adjudicationStep(now, verdict.verdict !== 'accept', verdict.error_code));
    if (verdict.verdict === 'accept') {
      advanceState(run, '结果已产出', { actor: 'program' });
    } else {
      // 拒判 → 转待人工处理，须带失败错误码（迁移表门禁 error_evidence）
      advanceState(run, '待人工处理', {
        actor: 'program',
        error_code: verdict.error_code ?? 'REJECT_UNCLASSIFIED',
        evidence_span: verdict.reason,
      });
    }

    const waited = runDurationSeconds(run);
    rows.push(
      stripToAllowlist({
        specimen_no: run.specimen_no,
        order_no: run.order_no,
        test_code: run.test_code,
        test_name: observation.test_name,
        result_value: run.result_value,
        unit: run.unit,
        ref_range: run.ref_range,
        abnormal_flag: run.abnormal_flag,
        result_status: run.result_status,
        result_version: run.result_version,
        state: stateView(run.state).label,
        attempts: run.attempts,
        verdict: verdict.verdict,
        rule_id: verdict.rule_id,
        reason: verdict.reason,
        error_code: verdict.error_code,
        evidence_span: verdict.evidence_span,
        source_kind: run.source.source_kind,
        source_ref: run.source.source_ref,
        source_line_ref: run.source.source_line_ref,
        waited_seconds: waited,
        retries: run.attempts,
        generated_at: now,
      }),
    );
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8');

  // ---- 终端输出 -----------------------------------------------------------
  console.log('标本流转 · 竖切自检（HL7 ORU^R01 → 判定 → 落盘）');
  console.log(`  输入      ${options.input}`);
  console.log(
    `  报文      ${message.messageType} · 控制号 ${message.controlId} · 版本 ${message.versionId} · 段数 ${message.segments.length}`,
  );
  console.log(`  观测      ${observations.length} 条`);

  rows.forEach((row, index) => {
    const evidence = row.evidence_span as { field: string; value: string; segment: string; line: number };
    console.log(`  ── 判定 ${index + 1}/${rows.length}`);
    console.log(`     标本      ${row.specimen_no} · 申请单 ${row.order_no} · 项目 ${row.test_code} ${row.test_name ?? ''}`);
    console.log(`     结论      ${row.verdict} · 规则 ${row.rule_id} · 状态 ${row.state}`);
    console.log(`     理由      ${row.reason}`);
    console.log(`     锚点      ${evidence.field} = ${evidence.value}（${row.source_ref} 第 ${evidence.line} 行）`);
    console.log(`     证据句    ${evidence.segment}`);
  });

  console.log(`  产物      ${options.out}（${rows.length} 行）`);
}

main();
