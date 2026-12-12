import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseOrUR01, parseMessage } from '../../src/adapters/hl7/parser.ts';
import { toSpecimenRun } from '../../src/adapters/normalize.ts';
import { adjudicate, ERROR_CODES } from '../../src/adjudicate/verdict.ts';
import { createRun, recordStep, sourceSteps } from '../../src/engine/run.ts';
import { stripToAllowlist } from '../../src/core/allowlist.ts';

const FIXTURE = fileURLToPath(new URL('../fixtures/oru-sample.hl7', import.meta.url));

function readFixture(): string {
  return readFileSync(FIXTURE, 'utf8');
}

function parse(raw: string) {
  return parseOrUR01(raw, { source_kind: 'hl7', source_ref: 'inline.hl7', source_line_ref: 0 });
}

function judge(raw: string) {
  const observation = parse(raw)[0];
  const run = createRun(observation);
  for (const step of sourceSteps(observation)) {
    recordStep(run, step);
  }
  const lines = raw.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);
  const verdict = adjudicate({
    run,
    observation,
    line: observation.source.source_line_ref,
    rawSegment: lines[observation.source.source_line_ref - 1] ?? '',
  });
  return { observation, run, verdict };
}

describe('HL7 ORU^R01 解析（竖切）', () => {
  it('解析脱敏报文头：消息类型 / 控制号 / 版本', () => {
    const message = parseMessage(readFixture());
    expect(message.messageType).toBe('ORU^R01');
    expect(message.controlId).toBe('MSG00001');
    expect(message.versionId).toBe('2.5.1');
    expect(message.fieldSeparator).toBe('|');
  });

  it('同项目多条 OBX 时取已审核的那条，被取代条数留痕', () => {
    const [observation] = parse(readFixture());
    expect(observation.specimen_no).toBe('LAB202612091234');
    expect(observation.order_no).toBe('ORD20261209001');
    expect(observation.test_code).toBe('K');
    expect(observation.result_status).toBe('F');
    expect(observation.result_value).toBe('5.4');
    expect(observation.superseded_count).toBe(1);
  });

  it('SPM 缺失时降级到 OBR-7 / OBR-14，不拒收', () => {
    const [observation] = parse(readFixture());
    expect(observation.sampled_at).toBe('2026-12-09T08:55:00Z');
    expect(observation.received_at).toBe('2026-12-09T09:02:00Z');
  });

  it('报文内不出现床号被当作唯一身份标识', () => {
    const [observation] = parse(readFixture());
    expect(observation.bed_no).toBe('');
  });
});

describe('统一裁决器（竖切）', () => {
  it('三关齐过 → accept，锚点落在 OBX-11 与具体行号', () => {
    const { verdict } = judge(readFixture());
    expect(verdict.verdict).toBe('accept');
    expect(verdict.rule_id).toBe('R1,R2,R7');
    expect(verdict.error_code).toBeNull();
    expect(verdict.evidence_span.field).toBe('OBX-11');
    expect(verdict.evidence_span.value).toBe('F');
    expect(verdict.evidence_span.line).toBe(7);
    expect(verdict.evidence_span.segment.startsWith('OBX|1|NM|K^血钾')).toBe(true);
  });

  it('结果状态为初步 P → 拒判，不进回传队列', () => {
    const raw = readFixture().replace('|||F|||20261209094100', '|||P|||20261209094100');
    const { verdict } = judge(raw);
    expect(verdict.verdict).toBe('reject');
    expect(verdict.rule_id).toBe('R7');
    expect(verdict.error_code).toBe(ERROR_CODES.RESULT_NOT_FINAL);
  });

  it('OBR-25 与 OBX-11 矛盾 → 拒判并指出矛盾字段', () => {
    const raw = readFixture().replace('||||||20261209094700|||F', '||||||20261209094700|||P');
    const { verdict } = judge(raw);
    expect(verdict.verdict).toBe('reject');
    expect(verdict.error_code).toBe(ERROR_CODES.RESULT_STATUS_CONFLICT);
    expect(verdict.evidence_span.field).toBe('OBR-25');
  });

  it('只剩床号可查对 → 拒判（严禁以床号作身份查对的标识）', () => {
    const raw = readFixture()
      .replace('|住院^普通病房|', '|住院^普通病区^12病室^12床|')
      .replace('|ORD20261209001|LAB202612091234|', '||LAB202612091234|')
      .replace('|RE|ORD20261209001|', '|RE||');
    const { verdict } = judge(raw);
    expect(verdict.verdict).toBe('reject');
    expect(verdict.rule_id).toBe('R2');
    expect(verdict.error_code).toBe(ERROR_CODES.BIND_BED_AS_IDENTITY);
  });

  it('缺申请单号 → 身份查对方式不足两种 → 拒判', () => {
    const raw = readFixture()
      .replace('|ORD20261209001|LAB202612091234|', '||LAB202612091234|')
      .replace('|RE|ORD20261209001|', '|RE||');
    const { verdict } = judge(raw);
    expect(verdict.verdict).toBe('reject');
    expect(verdict.error_code).toBe(ERROR_CODES.BIND_ORDER_MISSING);
  });

  it('ORC 与 OBR 的标本号不一致 → 绑定矛盾 → 拒判', () => {
    const raw = readFixture().replace('|RE|ORD20261209001|LAB202612091234', '|RE|ORD20261209001|LAB999999999999');
    const { verdict } = judge(raw);
    expect(verdict.verdict).toBe('reject');
    expect(verdict.rule_id).toBe('R1');
    expect(verdict.error_code).toBe(ERROR_CODES.BIND_SPECIMEN_CONFLICT);
  });
});

describe('产物字段白名单（竖切）', () => {
  it('落盘行不含患者可识别明细', () => {
    const { run, verdict, observation } = judge(readFixture());
    const row = stripToAllowlist({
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
      state: run.state,
      attempts: run.attempts,
      verdict: verdict.verdict,
      rule_id: verdict.rule_id,
      reason: verdict.reason,
      error_code: verdict.error_code,
      evidence_span: verdict.evidence_span,
      source_kind: run.source.source_kind,
      source_ref: run.source.source_ref,
      source_line_ref: run.source.source_line_ref,
      waited_seconds: 0,
      retries: run.attempts,
      generated_at: new Date().toISOString(),
    });
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain('patient_ref');
    expect(serialized).not.toContain('TESTP0001');
    expect(serialized).not.toContain('住院号');
    expect(serialized).not.toContain('身份证');
  });
});
