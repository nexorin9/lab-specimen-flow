import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  Hl7ParseError,
  parseHl7Message,
  parseMessage,
  parseOrUR01,
  repetitionsOf,
  splitRepeatedSegments,
} from '../../src/adapters/hl7/parser.ts';
import {
  FIELD_SPECS,
  MSH_FIELD,
  OBX_FIELD,
  OBR_FIELD,
  ORC_FIELD,
  PID_FIELD,
  PV1_FIELD,
  RETURNABLE_STATUSES,
  SPM_FIELD,
  fieldSpec,
  fieldSpecList,
} from '../../src/adapters/hl7/fields.ts';
import { SOURCE_MARKER_FIELDS, sourceMarkerOf } from '../../src/adapters/types.ts';
import { toSpecimenRun } from '../../src/adapters/normalize.ts';
import { ERROR_CODES, HL7_ERROR_CODES } from '../../src/core/codes.ts';
import { adjudicate } from '../../src/adjudicate/verdict.ts';
import { createRun } from '../../src/engine/run.ts';

/**
 * HL7 v2.5.1 ORU^R01 适配层（任务 10）。
 *
 * 覆盖现场真实会遇到的六类报文：正常报文 / MSH 段字段序号错位 /
 * 半截包 / 未知段 / OBX 多值 / 审核态不一致；
 * 外加字段位规范表的覆盖性检查（规范表漏字段位 = 解析器会悄悄读错）。
 */

const FIXTURE = fileURLToPath(new URL('../fixtures/oru-sample.hl7', import.meta.url));

function readFixture(): string {
  return readFileSync(FIXTURE, 'utf8');
}

const SOURCE = { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 0 } as const;

describe('HL7 字段位规范表', () => {
  it('覆盖本产品用到的全部字段位，且每条都有名称 / 类型 / 院内叫法 / 用途', () => {
    const required: Array<[string, number]> = [
      ['MSH', MSH_FIELD.FIELD_SEPARATOR],
      ['MSH', MSH_FIELD.ENCODING_CHARACTERS],
      ['MSH', MSH_FIELD.SENDING_APPLICATION],
      ['MSH', MSH_FIELD.SENDING_FACILITY],
      ['MSH', MSH_FIELD.MESSAGE_TYPE],
      ['MSH', MSH_FIELD.MESSAGE_CONTROL_ID],
      ['MSH', MSH_FIELD.PROCESSING_ID],
      ['MSH', MSH_FIELD.VERSION_ID],
      ['PID', PID_FIELD.PATIENT_IDENTIFIER_LIST],
      ['PV1', PV1_FIELD.PATIENT_CLASS],
      ['PV1', PV1_FIELD.ASSIGNED_PATIENT_LOCATION],
      ['PV1', PV1_FIELD.VISIT_NUMBER],
      ['ORC', ORC_FIELD.ORDER_CONTROL],
      ['ORC', ORC_FIELD.PLACER_ORDER_NUMBER],
      ['ORC', ORC_FIELD.FILLER_ORDER_NUMBER],
      ['OBR', OBR_FIELD.PLACER_ORDER_NUMBER],
      ['OBR', OBR_FIELD.FILLER_ORDER_NUMBER],
      ['OBR', OBR_FIELD.UNIVERSAL_SERVICE_ID],
      ['OBR', OBR_FIELD.OBSERVATION_DATETIME],
      ['OBR', OBR_FIELD.SPECIMEN_RECEIVED_DATETIME],
      ['OBR', OBR_FIELD.ORDERING_PROVIDER],
      ['OBR', OBR_FIELD.RESULTS_REPORT_DATETIME],
      ['OBR', OBR_FIELD.RESULT_STATUS],
      ['OBX', OBX_FIELD.VALUE_TYPE],
      ['OBX', OBX_FIELD.OBSERVATION_IDENTIFIER],
      ['OBX', OBX_FIELD.OBSERVATION_VALUE],
      ['OBX', OBX_FIELD.UNITS],
      ['OBX', OBX_FIELD.REFERENCES_RANGE],
      ['OBX', OBX_FIELD.ABNORMAL_FLAGS],
      ['OBX', OBX_FIELD.STATUS],
      ['OBX', OBX_FIELD.OBSERVATION_DATETIME],
      ['SPM', SPM_FIELD.SPECIMEN_ID],
      ['SPM', SPM_FIELD.SPECIMEN_COLLECTION_DATETIME],
      ['SPM', SPM_FIELD.SPECIMEN_RECEIVED_DATETIME],
    ];

    for (const [segment, position] of required) {
      const spec = fieldSpec(segment, position);
      expect(spec, `${segment}-${position} 缺规范条目`).toBeTruthy();
      expect(spec?.name, `${segment}-${position}`).toBeTruthy();
      expect(spec?.datatype, `${segment}-${position}`).toBeTruthy();
      expect(spec?.label, `${segment}-${position}`).toBeTruthy();
      expect(spec?.usage, `${segment}-${position}`).toBeTruthy();
    }
  });

  it('每个字段位常量都能在规范表里找到条目（表外字段位一律不读）', () => {
    const tables = [
      ['MSH', MSH_FIELD],
      ['PID', PID_FIELD],
      ['PV1', PV1_FIELD],
      ['ORC', ORC_FIELD],
      ['OBR', OBR_FIELD],
      ['OBX', OBX_FIELD],
      ['SPM', SPM_FIELD],
    ] as const;

    for (const [segment, table] of tables) {
      for (const position of Object.values(table)) {
        expect(fieldSpec(segment, position), `${segment}-${position}`).toBeTruthy();
      }
    }
  });

  it('MSH-1 是分隔符本身、MSH-2 是编码字符，规范表写明这条约定', () => {
    const msh1 = fieldSpec('MSH', 1);
    const msh2 = fieldSpec('MSH', 2);
    expect(msh1?.name).toBe('Field Separator');
    expect(msh1?.usage).toContain('MSH-1');
    expect(msh2?.name).toBe('Encoding Characters');
  });

  it('规范表按序号升序可枚举，供文档与核对使用', () => {
    const obrSpecs = fieldSpecList('OBR');
    expect(obrSpecs.length).toBeGreaterThan(0);
    const positions = obrSpecs.map((item) => item.position);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(Object.keys(FIELD_SPECS)).toContain('OBX');
  });
});

describe('HL7 ORU^R01 正常报文', () => {
  it('报文头读出消息类型 / 控制号 / 版本 / 仪器号', () => {
    const message = parseMessage(readFixture());
    expect(message.messageType).toBe('ORU^R01');
    expect(message.controlId).toBe('MSG00001');
    expect(message.versionId).toBe('2.5.1');
    expect(message.sendingApplication).toBe('AU6000^1.0.0');
    expect(message.fieldSeparator).toBe('|');
    expect(message.encodingChars).toBe('^~\\&');
    expect(message.encoding).toEqual({
      component: '^',
      repetition: '~',
      escape: '\\',
      subcomponent: '&',
    });
    expect(message.incomplete).toBe(false);
  });

  it('一条项目一条观测，字段齐整', () => {
    const observations = parseOrUR01(readFixture(), SOURCE);
    expect(observations).toHaveLength(1);
    const [observation] = observations;
    expect(observation.specimen_no).toBe('LAB202612091234');
    expect(observation.order_no).toBe('ORD20261209001');
    expect(observation.test_code).toBe('K');
    expect(observation.test_name).toBe('血钾');
    expect(observation.result_value).toBe('5.4');
    expect(observation.unit).toBe('mmol/L');
    expect(observation.ref_range).toBe('3.9-6.1');
    expect(observation.abnormal_flag).toBe('H');
    expect(observation.result_status).toBe('F');
    expect(observation.analyzer_id).toBe('AU6000');
    expect(observation.value_index).toBe(0);
    expect(observation.value_count).toBe(1);
    expect(observation.rejection).toBeNull();
  });

  it('保留来源标记字段，能点回原始报文行', () => {
    const [observation] = parseOrUR01(readFixture(), SOURCE);
    const marker = sourceMarkerOf(observation);
    expect(SOURCE_MARKER_FIELDS).toEqual(['source_kind', 'source_ref', 'source_line_ref']);
    expect(marker.source_kind).toBe('hl7');
    expect(marker.source_ref).toBe('oru-sample.hl7');
    expect(marker.source_line_ref).toBe(7);
  });

  it('解析结果经同一条规范化管道落成内部结构，来源标记原样带过去', () => {
    const [observation] = parseOrUR01(readFixture(), SOURCE);
    const run = toSpecimenRun(observation);
    expect(run.specimen_no).toBe(observation.specimen_no);
    expect(run.order_no).toBe(observation.order_no);
    expect(run.test_code).toBe(observation.test_code);
    expect(run.result_value).toBe(observation.result_value);
    expect(run.result_status).toBe(observation.result_status);
    expect(run.source.source_kind).toBe('hl7');
    expect(run.source.source_ref).toBe('oru-sample.hl7');
    expect(run.source.source_line_ref).toBe(7);
  });

  it('SPM 缺失时降级到 OBR-7 / OBR-14，不拒收', () => {
    const [observation] = parseOrUR01(readFixture(), SOURCE);
    expect(observation.sampled_at).toBe('2026-12-09T08:55:00Z');
    expect(observation.received_at).toBe('2026-12-09T09:02:00Z');
    expect(observation.rejection).toBeNull();
  });
});

describe('MSH 段字段序号错位', () => {
  it('MSH-9 / MSH-10 / MSH-12 读的是真字段位，不受 MSH-1 是分隔符本身的影响', () => {
    const raw = readFixture();
    const header = raw.split(/\r\n|\r|\n/).filter((line) => line.trim()).at(0) as string;
    const naive = header.split('|');

    // 朴素切分会把编码字符当成 MSH-1，整体错位一格
    expect(naive[1]).toBe('^~\\&');
    expect(naive[9]).toBe('MSG00001');

    const message = parseMessage(raw);
    const msh = message.segments.find((segment) => segment.name === 'MSH');
    expect(msh?.values[MSH_FIELD.FIELD_SEPARATOR]).toBe('|');
    expect(msh?.values[MSH_FIELD.ENCODING_CHARACTERS]).toBe('^~\\&');
    expect(msh?.values[MSH_FIELD.MESSAGE_TYPE]).toBe('ORU^R01');
    expect(msh?.values[MSH_FIELD.MESSAGE_CONTROL_ID]).toBe('MSG00001');
    expect(msh?.values[MSH_FIELD.VERSION_ID]).toBe('2.5.1');
    expect(message.messageType).toBe('ORU^R01');
    expect(message.controlId).toBe('MSG00001');
  });

  it('所有段统一满足 values[n] 即 n 号字段', () => {
    const message = parseMessage(readFixture());
    for (const segment of message.segments) {
      expect(segment.values[0]).toBe(segment.name);
    }
    const obr = message.segments.find((segment) => segment.name === 'OBR');
    expect(obr?.values[OBR_FIELD.RESULT_STATUS]).toBe('F');
    const obxSegments = message.segments.filter((segment) => segment.name === 'OBX');
    expect(obxSegments.map((segment) => segment.values[OBX_FIELD.OBSERVATION_VALUE])).toEqual([
      '5.2',
      '5.4',
    ]);
    expect(obxSegments.map((segment) => segment.values[OBX_FIELD.STATUS])).toEqual(['P', 'F']);
  });
});

describe('半截包', () => {
  it('报文头被截断（缺 MSH-9）→ 明确报错，不静默当成一条空结果', () => {
    const raw = 'MSH|^~\\&|AU6000^1.0.0|AULAB^A';
    expect(() => parseMessage(raw)).toThrowError(Hl7ParseError);
    try {
      parseMessage(raw);
    } catch (error) {
      expect((error as Hl7ParseError).code).toBe(HL7_ERROR_CODES.TRUNCATED);
    }
  });

  it('报文体被截断（缺 OBX）→ 不产出观测，报文标为不完整并给出提示', () => {
    const raw = readFixture()
      .split(/\r\n|\r|\n/)
      .filter((line) => line.trim().length > 0)
      .filter((line) => !line.startsWith('OBX'))
      .join('\r\n');

    const result = parseHl7Message(raw, SOURCE);
    expect(result.observations).toHaveLength(0);
    expect(result.message.incomplete).toBe(true);
    expect(result.message.warnings.join('；')).toContain('缺少 OBX 段');
  });

  it('MLLP 帧缺收尾 → 提示末段可能不完整', () => {
    const body = readFixture()
      .split(/\r\n|\r|\n/)
      .filter((line) => line.trim().length > 0)
      .join('\r');
    const framed = `\x0b${body}`; // 有帧头、无 FS + CR 收尾
    const result = parseHl7Message(framed, SOURCE);
    expect(result.message.incomplete).toBe(true);
    expect(result.message.warnings.join('；')).toContain('末段可能不完整');
    // 有帧头无帧尾：内容仍读得出来，不丢数据
    expect(result.observations.length).toBeGreaterThan(0);
  });

  it('报文为空 → 明确报错', () => {
    expect(() => parseMessage('   ')).toThrowError(Hl7ParseError);
  });
});

describe('未知段', () => {
  it('不认识的自定义段跳过并留痕，不影响其余段的解析', () => {
    const lines = readFixture()
      .split(/\r\n|\r|\n/)
      .filter((line) => line.trim().length > 0);
    const withUnknown = [
      ...lines.slice(0, 5),
      'ZZZ|1|自定义段|值',
      ...lines.slice(5),
    ];
    const raw = withUnknown.join('\r\n');

    const result = parseHl7Message(raw, SOURCE);
    expect(result.observations).toHaveLength(1);
    expect(result.observations[0].test_code).toBe('K');
    expect(result.message.skipped).toHaveLength(1);
    expect(result.message.skipped[0].name).toBe('ZZZ');
    expect(result.message.skipped[0].reason).toBe('unknown_segment');
  });

  it('认识但不消费的段（NTE 备注）标为未使用，不当成未知段', () => {
    const raw = readFixture()
      .split(/\r\n|\r|\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => (line.startsWith('OBX') ? 'NTE|1|检验科备注\n' + line : line))
      .join('\r\n');

    const result = parseHl7Message(raw, SOURCE);
    expect(result.message.skipped[0].name).toBe('NTE');
    expect(result.message.skipped[0].reason).toBe('unused_segment');
    expect(result.observations).toHaveLength(1);
  });
});

describe('OBX 多值与段重复', () => {
  it('同一条 OBX 里多个测量值 → 逐值展开，不丢值', () => {
    const raw = readFixture().replace(
      '||5.4|mmol/L|3.9-6.1|H|||F|||20261209094100',
      '||5.2~5.4|mmol/L|3.9-6.1|H|||F|||20261209094100',
    );
    const observations = parseOrUR01(raw, SOURCE);
    expect(observations).toHaveLength(2);
    expect(observations.map((item) => item.result_value)).toEqual(['5.2', '5.4']);
    expect(observations.map((item) => item.value_index)).toEqual([0, 1]);
    expect(observations.every((item) => item.value_count === 2)).toBe(true);
    expect(observations.every((item) => item.test_code === 'K')).toBe(true);
  });

  it('重复符串在同一行的多个段 → 拆开分别解析', () => {
    const raw = readFixture()
      .split(/\r\n|\r|\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) =>
        line.startsWith('OBX')
          ? `${line}~OBX|2|NM|WBC^白细胞||6.2|10^9/L|3.5-9.5|N|||F|||20261209094100`
          : line,
      )
      .join('\r\n');

    const observations = parseOrUR01(raw, SOURCE);
    expect(observations.map((item) => item.test_code).sort()).toEqual(['K', 'WBC']);
  });

  it('重复符拆段只认「重复符 + 段名 + 分隔符」，不误拆字段里的多值', () => {
    expect(splitRepeatedSegments('OBX|1|NM|K||5.2~5.4|mmol/L', '~', '|')).toEqual([
      'OBX|1|NM|K||5.2~5.4|mmol/L',
    ]);
    expect(
      splitRepeatedSegments('OBX|1|NM|K||5.2|mmol/L~OBX|2|NM|WBC||6.2', '~', '|'),
    ).toEqual(['OBX|1|NM|K||5.2|mmol/L', 'OBX|2|NM|WBC||6.2']);
    expect(repetitionsOf('5.2~5.4', '~')).toEqual(['5.2', '5.4']);
  });

  it('同项目多条 OBX 时取已审核的那条，被取代条数留痕', () => {
    const [observation] = parseOrUR01(readFixture(), SOURCE);
    expect(observation.result_status).toBe('F');
    expect(observation.result_value).toBe('5.4');
    expect(observation.superseded_count).toBe(1);
  });
});

describe('审核态不一致 → 报文级拒判，不进回传队列', () => {
  it('OBX-11 不是 F / C → 标拒判并给原因与锚点', () => {
    const raw = readFixture().replace('|||F|||20261209094100', '|||P|||20261209094100');
    const [observation] = parseOrUR01(raw, SOURCE);

    expect(observation.rejection).toBeTruthy();
    expect(observation.rejection?.code).toBe(ERROR_CODES.RESULT_NOT_FINAL);
    expect(observation.rejection?.rule_id).toBe('R7');
    expect(observation.rejection?.field).toBe('OBX-11');
    expect(observation.rejection?.value).toBe('P');
    expect(observation.rejection?.reason).toContain('不是已审核态');
    expect(observation.rejection?.line).toBe(6);
    expect(observation.rejection?.segment).toContain('OBX|1|NM|K');
  });

  it('OBR-25 与 OBX-11 矛盾 → 标拒判，锚点指向 OBR-25', () => {
    const raw = readFixture().replace('||||||20261209094700|||F', '||||||20261209094700|||P');
    const [observation] = parseOrUR01(raw, SOURCE);

    expect(observation.rejection?.code).toBe(ERROR_CODES.RESULT_STATUS_CONFLICT);
    expect(observation.rejection?.field).toBe('OBR-25');
    expect(observation.rejection?.reason).toContain('矛盾');
  });

  it('可回传状态只有 F / C', () => {
    expect([...RETURNABLE_STATUSES]).toEqual(['F', 'C']);
  });

  it('拒判标记被统一裁决器采信：结论为拒判且错误码一致', () => {
    const raw = readFixture().replace('|||F|||20261209094100', '|||P|||20261209094100');
    const [observation] = parseOrUR01(raw, SOURCE);
    const run = createRun(observation);
    const verdict = adjudicate({
      run,
      observation,
      line: observation.source.source_line_ref,
      rawSegment: 'OBX|1|NM|K^血钾||5.4|mmol/L|3.9-6.1|H|||P|||20261209094100',
    });

    expect(verdict.verdict).toBe('reject');
    expect(verdict.rule_id).toBe('R7');
    expect(verdict.error_code).toBe(ERROR_CODES.RESULT_NOT_FINAL);
    expect(verdict.evidence_span.field).toBe('OBX-11');
  });
});
