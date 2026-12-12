import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { parseOrUR01 } from '../../src/adapters/hl7/parser.ts';
import { toSpecimenRun } from '../../src/adapters/normalize.ts';
import {
  adjudicateSpecimen,
  adjudicateWithBinding,
  type AdjudicationOutcome,
  type CriticalContext,
} from '../../src/adjudicate/verdict.ts';
import { CRITICAL_ERROR_CODES, ERROR_CODES } from '../../src/core/codes.ts';
import {
  criticalValueListFromRows,
  loadCriticalValueList,
  thresholdSourceOf,
  type CriticalValueRow,
} from '../../src/critical/list.ts';
import type { HisOrderCandidate } from '../../src/binding/binding.ts';

/**
 * 判定内核（任务 13）的验收。
 *
 * 三类判定统一裁决：绑定成立与否 / 结果是否已审核态可回传 / 是否为危急值需挂起确认。
 * 输出统一为 verdict + evidence_span + rule_id。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLD_PATH = resolve(HERE, '../gold/cases.jsonl');

/** 院内危急值清单（血钾 2.8 / 6.2 mmol/L，危急值清单 v2026-03） */
const K_LIST_ROWS: CriticalValueRow[] = [
  {
    test_code: 'K',
    test_name: '血钾',
    low: 2.8,
    high: 6.2,
    unit: 'mmol/L',
    version: '危急值清单 v2026-03',
    source: '检验科',
  },
];

/** 清单读不到时的原话（加载层给的，直接进异常清单） */
const LIST_MISSING = {
  error_code: 'CRITICAL_LIST_MISSING',
  reason: '院内危急值清单未配置（环境变量 LAB_CRITICAL_LIST 为空），阈值来源缺失',
};

interface MessageOptions {
  specimen_no?: string;
  order_no?: string;
  patient_ref?: string;
  test_code?: string;
  test_name?: string;
  value?: string;
  unit?: string;
  ref_range?: string;
  flag?: string;
  result_status?: string;
  order_result_status?: string;
  reported_at?: string;
  bed_no?: string;
}

/** 造一份真实形态的 ORU^R01 报文（字段位与本院约定一致） */
function buildOru(options: MessageOptions = {}): string {
  const o = {
    specimen_no: 'SP-0020',
    order_no: 'ORD-0020',
    patient_ref: 'PT-0020',
    test_code: 'K',
    test_name: '血钾',
    value: '6.8',
    unit: 'mmol/L',
    ref_range: '3.9-6.1',
    flag: 'HH',
    result_status: 'F',
    order_result_status: 'F',
    reported_at: '20261210094700',
    bed_no: 'V-0020',
    ...options,
  };
  return [
    'MSH|^~\\&|AU680^1.0.0|AULAB^A|CHLAB^LAB|ANL^HIS|20261210093600||ORU^R01|MSG-T13|P|2.5.1',
    `PID|||${o.patient_ref}^^^HOSP^A|||||19900101|M|||^^^HOSP^A`,
    `PV1|1|O|住院^普通病区|||||||||||||||||${o.bed_no}`,
    `ORC|RE|${o.order_no}|${o.specimen_no}`,
    `OBR|1|${o.order_no}|${o.specimen_no}|${o.test_code}^${o.test_name}^L|||20261210085500|||||||20261210090200||TECH01^检验科||||||${o.reported_at}|||${o.order_result_status}`,
    `OBX|1|NM|${o.test_code}^${o.test_name}||${o.value}|${o.unit}|${o.ref_range}|${o.flag}|||${o.result_status}|||20261210094100`,
  ].join('\r\n');
}

/** 解析报文并跑一次统一裁决 */
function judge(
  hl7: string,
  options?: { critical?: CriticalContext; orders?: HisOrderCandidate[] },
): AdjudicationOutcome {
  const observations = parseOrUR01(hl7, {
    source_kind: 'hl7',
    source_ref: 'unit-test.hl7',
    source_line_ref: 0,
  });
  const lines = hl7.split('\r\n');
  const outcomes = observations.map((observation) =>
    adjudicateWithBinding({
      run: toSpecimenRun(observation),
      observation,
      line: observation.source.source_line_ref,
      rawSegment: lines[observation.source.source_line_ref - 1] ?? '',
      his_candidates: options?.orders,
      his_queried: options?.orders !== undefined,
      critical: options?.critical,
    }),
  );
  return outcomes[0];
}

/** 完整无缺的传递链六环节 */
const FULL_CHAIN = {
  noticed_at: '2026-12-10T09:42:00Z',
  notified_at: '2026-12-10T09:48:00Z',
  channel: '电话',
  received_at: '2026-12-10T09:49:00Z',
  received_by: 'RN-0042',
  final_state: '已接报',
};

/** 双人核对签字（两位确认人） */
const TWO_SIGNERS = [
  { by: 'TECH01', signed_at: '2026-12-10T09:45:00Z', round: 1 },
  { by: 'TECH02', signed_at: '2026-12-10T09:46:00Z', round: 1 },
];

describe('判定内核 · 审核态判定', () => {
  it('OBX-11 非已审核态 → 拒判，不进回传队列', () => {
    const outcome = judge(buildOru({ result_status: 'P', order_result_status: 'P' }));
    expect(outcome.verdict.verdict).toBe('reject');
    expect(outcome.verdict.rule_id).toBe('R7');
    expect(outcome.verdict.error_code).toBe(ERROR_CODES.RESULT_NOT_FINAL);
    expect(outcome.verdict.evidence_span.field).toBe('OBX-11');
  });

  it('OBR-25 与 OBX-11 矛盾 → 拒判，错误码为状态矛盾', () => {
    const outcome = judge(buildOru({ result_status: 'F', order_result_status: 'P' }));
    expect(outcome.verdict.verdict).toBe('reject');
    expect(outcome.verdict.rule_id).toBe('R7');
    expect(outcome.verdict.error_code).toBe(ERROR_CODES.RESULT_STATUS_CONFLICT);
    expect(outcome.verdict.evidence_span.field).toBe('OBR-25');
  });

  it('裁决输出含 verdict / evidence_span / rule_id 三件套', () => {
    const outcome = judge(buildOru());
    const { verdict } = outcome;
    expect(verdict.verdict).toBe('accept');
    expect(verdict.rule_id).toBe('R1,R2,R7');
    expect(verdict.evidence_span).toMatchObject({ field: 'OBX-11', value: 'F' });
    expect(verdict.evidence_span.line).toBe(6);
    expect(verdict.evidence_span.segment.startsWith('OBX|1|NM|K^血钾')).toBe(true);
    expect(verdict.error_code).toBeNull();
  });
});

describe('判定内核 · 危急值清单缺失', () => {
  it('清单缺失且仪器标了危急 → 挂起，不出危急值判定也不放行', () => {
    const outcome = judge(buildOru({ flag: 'HH', value: '6.8' }), {
      critical: { list: null, list_error: LIST_MISSING },
    });
    expect(outcome.verdict.verdict).toBe('hold');
    expect(outcome.verdict.rule_id).toBe('R6');
    expect(outcome.verdict.error_code).toBe(CRITICAL_ERROR_CODES.THRESHOLD_SOURCE_MISSING);
    expect(outcome.verdict.reason).toContain('阈值来源缺失');
    // 不出危急值判定：既不判命中，也不判非危急
    expect(outcome.critical?.hit).toBe(false);
    expect(outcome.critical?.determinable).toBe(false);
    expect(outcome.critical?.required).toBe(true);
    expect(outcome.critical?.hold).toBe(true);
    expect(outcome.verdict.threshold_source).toBeNull();
  });

  it('清单缺失但仪器没标危急 → 放行，阈值来源缺失进异常清单提示', () => {
    const outcome = judge(buildOru({ flag: 'H', value: '5.4' }), {
      critical: { list: null, list_error: LIST_MISSING },
    });
    expect(outcome.verdict.verdict).toBe('accept');
    expect(outcome.verdict.rule_id).toBe('R1,R2,R7');
    expect(outcome.verdict.error_code).toBeNull();
    expect(outcome.critical?.warnings.join(' ')).toContain('阈值来源缺失');
  });
});

describe('判定内核 · 危急值命中与挂起', () => {
  const list = criticalValueListFromRows(K_LIST_ROWS);

  it('命中清单但无双人核对签字 → 挂起等签字，错误码为待签字', () => {
    const outcome = judge(buildOru(), {
      critical: { list: list.list, confirmations: [], chain: FULL_CHAIN },
    });
    expect(outcome.verdict.verdict).toBe('hold');
    expect(outcome.verdict.rule_id).toBe('R3');
    expect(outcome.verdict.error_code).toBe(CRITICAL_ERROR_CODES.SIGNOFF_PENDING);
    expect(outcome.critical?.hit).toBe(true);
    // 清单版本写进记录行
    expect(outcome.verdict.threshold_source).toBe('危急值清单 v2026-03（检验科）');
    expect(outcome.critical?.threshold).toBe(6.2);
    expect(outcome.critical?.side).toBe('high');
  });

  it('命中清单 + 双人签字齐全 + 传递链完整 → 放行，规则号含 R3/R4/R6', () => {
    const outcome = judge(buildOru(), {
      critical: { list: list.list, confirmations: TWO_SIGNERS, chain: FULL_CHAIN },
    });
    expect(outcome.verdict.verdict).toBe('accept');
    expect(outcome.verdict.rule_id).toBe('R1,R2,R3,R4,R6,R7');
    expect(outcome.verdict.error_code).toBeNull();
    expect(outcome.critical?.signoff?.ok).toBe(true);
    expect(outcome.critical?.chain?.complete).toBe(true);
    expect(outcome.critical?.warnings).toHaveLength(0);
  });

  it('夜班单人双次核对 → 放行（国卫医发〔2018〕8 号 第十四条（二）3 夜班例外）', () => {
    const outcome = judge(buildOru({ value: '6.9', reported_at: '20261211023500' }), {
      critical: {
        list: list.list,
        confirmations: [
          { by: 'TECH07', signed_at: '2026-12-11T02:30:00Z', round: 1 },
          { by: 'TECH07', signed_at: '2026-12-11T02:33:00Z', round: 2 },
        ],
        chain: FULL_CHAIN,
      },
    });
    expect(outcome.verdict.verdict).toBe('accept');
    expect(outcome.critical?.signoff?.ok).toBe(true);
    expect(outcome.critical?.signoff?.confirmers).toEqual(['TECH07']);
  });

  it('签字晚于报出时刻 → 挂起（R3 时序不成立）', () => {
    const outcome = judge(buildOru(), {
      critical: {
        list: list.list,
        confirmations: [
          { by: 'TECH01', signed_at: '2026-12-10T10:30:00Z', round: 1 },
          { by: 'TECH02', signed_at: '2026-12-10T10:31:00Z', round: 1 },
        ],
        chain: FULL_CHAIN,
      },
    });
    expect(outcome.verdict.verdict).toBe('hold');
    expect(outcome.verdict.rule_id).toBe('R3');
    expect(outcome.critical?.signoff?.missing.join(' ')).toContain('报出前签字');
  });

  it('外送标本命中且有接报记录 → 放行，规则号含 R5', () => {
    const outcome = judge(buildOru(), {
      critical: { list: list.list, confirmations: TWO_SIGNERS, chain: FULL_CHAIN, outsend: true },
    });
    expect(outcome.verdict.verdict).toBe('accept');
    expect(outcome.verdict.rule_id).toBe('R1,R2,R3,R4,R5,R6,R7');
    expect(outcome.critical?.receipt).toBe(true);
  });

  it('外送标本命中但无接报记录 → 挂起不推进（R5）', () => {
    const outcome = judge(buildOru(), {
      critical: {
        list: list.list,
        confirmations: TWO_SIGNERS,
        chain: { ...FULL_CHAIN, received_at: null, received_by: null },
        outsend: true,
      },
    });
    expect(outcome.verdict.verdict).toBe('hold');
    expect(outcome.verdict.rule_id).toBe('R5');
    expect(outcome.verdict.error_code).toBe(CRITICAL_ERROR_CODES.OUTSEND_RECEIPT_MISSING);
  });

  it('传递链缺环节 → 放行但标「不完整」进异常清单（R4 不拦回传）', () => {
    const outcome = judge(buildOru(), {
      critical: {
        list: list.list,
        confirmations: TWO_SIGNERS,
        chain: { ...FULL_CHAIN, channel: null, received_by: null },
      },
    });
    expect(outcome.verdict.verdict).toBe('accept');
    expect(outcome.critical?.chain?.complete).toBe(false);
    expect(outcome.critical?.chain?.missing.join(' ')).toContain('通知渠道');
    expect(outcome.critical?.warnings.join(' ')).toContain('不完整');
  });
});

describe('判定内核 · 危急值判不了的情形', () => {
  const list = criticalValueListFromRows(K_LIST_ROWS);

  it('仪器标危急但清单未命中 → 挂起（两套口径打架）', () => {
    const outcome = judge(buildOru({ value: '5.0', flag: 'HH' }), {
      critical: { list: list.list, confirmations: TWO_SIGNERS, chain: FULL_CHAIN },
    });
    expect(outcome.verdict.verdict).toBe('hold');
    expect(outcome.verdict.error_code).toBe(CRITICAL_ERROR_CODES.FLAG_LIST_MISMATCH);
  });

  it('结果单位与清单单位不一致 → 挂起（两套口径不能直接比）', () => {
    const outcome = judge(buildOru({ unit: 'mg/dL', flag: 'HH' }), {
      critical: { list: list.list, confirmations: TWO_SIGNERS, chain: FULL_CHAIN },
    });
    expect(outcome.verdict.verdict).toBe('hold');
    expect(outcome.verdict.error_code).toBe(CRITICAL_ERROR_CODES.UNIT_MISMATCH);
    expect(outcome.verdict.evidence_span.field).toBe('OBX-6');
  });

  it('结果值不是数值 → 挂起（无从比较）', () => {
    const outcome = judge(buildOru({ value: '阴性', flag: 'HH' }), {
      critical: { list: list.list, confirmations: TWO_SIGNERS, chain: FULL_CHAIN },
    });
    expect(outcome.verdict.verdict).toBe('hold');
    expect(outcome.verdict.error_code).toBe(CRITICAL_ERROR_CODES.VALUE_NOT_NUMERIC);
  });

  it('清单未覆盖该项目且仪器没标危急 → 放行（R6 参与了判定）', () => {
    const outcome = judge(buildOru({ test_code: 'WBC', test_name: '白细胞', value: '6.2', flag: 'N' }), {
      critical: { list: list.list, confirmations: TWO_SIGNERS, chain: FULL_CHAIN },
    });
    expect(outcome.verdict.verdict).toBe('accept');
    expect(outcome.verdict.rule_id).toBe('R1,R2,R6,R7');
  });
});

describe('判定内核 · 院内危急值清单加载', () => {
  const LIST_FILE = resolve(HERE, '../fixtures/critical-list.csv');

  it('从 LAB_CRITICAL_LIST 指向的文件加载清单，版本号与条目齐备', () => {
    const loaded = loadCriticalValueList({
      env: { LAB_CRITICAL_LIST: LIST_FILE },
      now: '2026-12-10T10:00:00Z',
    });
    expect(loaded.ok).toBe(true);
    expect(loaded.error_code).toBeNull();
    expect(loaded.list?.version).toBe('危急值清单 v2026-03');
    expect(loaded.list?.source).toBe('检验科');
    expect(loaded.list?.entries).toHaveLength(2);
    expect(thresholdSourceOf(loaded.list)).toBe('危急值清单 v2026-03（检验科）');
    // 版本行写进每条记录（事后回溯「当时按哪一版判的」）
    expect(loaded.list?.entries[0].version).toBe('危急值清单 v2026-03');
  });

  it('环境变量未配置清单路径 → 阈值来源缺失（不是崩溃）', () => {
    const loaded = loadCriticalValueList({ env: {} });
    expect(loaded.ok).toBe(false);
    expect(loaded.error_code).toBe('CRITICAL_LIST_MISSING');
    expect(loaded.reason).toContain('阈值来源缺失');
  });

  it('清单文件不存在 → 阈值来源缺失', () => {
    const loaded = loadCriticalValueList({ env: { LAB_CRITICAL_LIST: '/tmp/不存在的清单.csv' } });
    expect(loaded.ok).toBe(false);
    expect(loaded.error_code).toBe('CRITICAL_LIST_NOT_FOUND');
  });

  it('清单表头缺「项目代码」列 → 解析失败并报差集，不猜列', () => {
    const loaded = loadCriticalValueList({
      env: { LAB_CRITICAL_LIST: resolve(HERE, '../fixtures/critical-list-bad-header.csv') },
    });
    expect(loaded.ok).toBe(false);
    expect(loaded.error_code).toBe('CRITICAL_LIST_PARSE_FAILED');
    expect(loaded.reason).toContain('项目代码');
    expect(loaded.reason).toContain('阈值来源缺失');
  });

  it('文件清单加载后直接喂给裁决器：命中即挂起等签字', () => {
    const loaded = loadCriticalValueList({ env: { LAB_CRITICAL_LIST: LIST_FILE } });
    const outcome = judge(buildOru({ value: '6.8', flag: 'HH' }), {
      critical: { list: loaded.list, confirmations: TWO_SIGNERS, chain: FULL_CHAIN },
    });
    expect(outcome.verdict.verdict).toBe('accept');
    expect(outcome.verdict.threshold_source).toBe('危急值清单 v2026-03（检验科）');

    const unsigned = judge(buildOru({ value: '6.8', flag: 'HH' }), {
      critical: { list: loaded.list, confirmations: [], chain: FULL_CHAIN },
    });
    expect(unsigned.verdict.verdict).toBe('hold');
    expect(unsigned.verdict.error_code).toBe(CRITICAL_ERROR_CODES.SIGNOFF_PENDING);
  });
});

describe('判定内核 · 金标准对拍', () => {
  interface GoldCase {
    case_id: string;
    group: string;
    negative_kind: string | null;
    expected_verdict: 'accept' | 'reject' | 'hold';
    expected_error_code: string | null;
    expected_rule_id: string;
    input: {
      hl7: string;
      orders: HisOrderCandidate[];
      critical_list: CriticalValueRow[];
      critical_confirmations: { by: string; signed_at: string; round?: number }[];
      critical_chain: typeof FULL_CHAIN | null;
      outsend_flag: boolean;
    };
  }

  const cases: GoldCase[] = readFileSync(GOLD_PATH, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as GoldCase);

  // R8 失败归因（告警语义不明 / 缺仪器型号上下文）由 ModelGateway 判，
  // 归因能力在任务 15 / 33 / 35 落地，本任务不参与这 7 例的对拍。
  const attributionCases = new Set(
    cases.filter((c) => c.expected_rule_id === 'R8').map((c) => c.case_id),
  );

  /** 金标准样例的危急值上下文（清单行 → 清单对象；清单为空 = 读不到） */
  function criticalContextOf(gold: GoldCase): CriticalContext {
    const listResult =
      gold.input.critical_list.length > 0
        ? criticalValueListFromRows(gold.input.critical_list)
        : {
            ok: false,
            list: null,
            error_code: LIST_MISSING.error_code,
            reason: LIST_MISSING.reason,
            decoded_with: null,
          };
    return {
      list: listResult.list,
      list_error: listResult.ok ? null : { error_code: LIST_MISSING.error_code, reason: LIST_MISSING.reason },
      confirmations: gold.input.critical_confirmations,
      chain: gold.input.critical_chain,
      outsend: gold.input.outsend_flag,
    };
  }

  it('金标准 81 例全部可解析', () => {
    expect(cases.length).toBeGreaterThanOrEqual(60);
    expect(attributionCases.size).toBe(7);
  });

  it('非归因类样例逐条对拍：结论与错误码一致', () => {
    const mismatches: string[] = [];

    for (const gold of cases) {
      if (attributionCases.has(gold.case_id)) continue;

      const observations = parseOrUR01(gold.input.hl7, {
        source_kind: 'hl7',
        source_ref: `${gold.case_id}.hl7`,
        source_line_ref: 0,
      });
      const lines = gold.input.hl7.split('\r\n');

      const specimen = adjudicateSpecimen({
        observations,
        his_candidates: gold.input.orders,
        his_queried: true,
        critical: criticalContextOf(gold),
        rawLine: (line) => lines[line - 1] ?? '',
      });

      const accepted = specimen.outcomes.filter((outcome) => outcome.verdict.verdict === 'accept');
      const matched =
        specimen.verdict.verdict === gold.expected_verdict &&
        specimen.verdict.error_code === gold.expected_error_code;

      const ok =
        gold.expected_verdict === 'accept'
          ? matched && accepted.length === specimen.outcomes.length
          : matched;

      if (!ok) {
        mismatches.push(
          `${gold.case_id} 期望 ${gold.expected_verdict}/${gold.expected_error_code ?? '-'}，实得 ${specimen.verdict.verdict}/${
            specimen.verdict.error_code ?? '-'
          }（逐条 ${specimen.outcomes.map((o) => `${o.verdict.verdict}/${o.verdict.error_code ?? '-'}`).join(', ')}）`,
        );
      }
    }

    expect(mismatches).toEqual([]);
  });

  it('拒判与挂起的样例一次出站写回调用都不许发生（标本级结论非 accept）', () => {
    const checked: string[] = [];
    for (const gold of cases) {
      if (gold.expected_verdict === 'accept') continue;
      // R8 失败归因由 ModelGateway 判（任务 15 / 33 / 35），本任务不参与
      if (attributionCases.has(gold.case_id)) continue;
      const observations = parseOrUR01(gold.input.hl7, {
        source_kind: 'hl7',
        source_ref: `${gold.case_id}.hl7`,
        source_line_ref: 0,
      });
      const specimen = adjudicateSpecimen({
        observations,
        his_candidates: gold.input.orders,
        his_queried: true,
        critical: criticalContextOf(gold),
      });
      expect(specimen.verdict.verdict).not.toBe('accept');
      checked.push(gold.case_id);
    }
    // 拒判与挂起类样例（除 7 例归因）全部核过
    expect(checked.length).toBe(cases.length - 7 - 31);
  });

  it('同一标本里有一条坏结果时整份标本不回传（标本级取最严结论）', () => {
    const hl7 = [
      'MSH|^~\\&|AU680^1.0.0|AULAB^A|CHLAB^LAB|ANL^HIS|20261212104200||ORU^R01|MSG-C3-04|P|2.5.1',
      'PID|||PT-0217^^^HOSP^A|||||19900101|M|||^^^HOSP^A',
      'PV1|1|O|住院^普通病区|||||||||||||||||V-0217',
      'ORC|RE|ORD-0217|SP-0217',
      'OBR|1|ORD-0217|SP-0217|K^血钾^L|||20261212103700|||||||20261212104400||TECH01^检验科||||||20261212104900|||F',
      'OBX|1|NM|K^血钾||5.4|mmol/L|3.9-6.1|H|||F|||20261212104300',
      'OBX|2|NM|K ^血钾||5.4|mmol/L|3.9-6.1|H|||F|||20261212104300',
    ].join('\r\n');
    const observations = parseOrUR01(hl7, {
      source_kind: 'hl7',
      source_ref: 'c3-04.hl7',
      source_line_ref: 0,
    });
    expect(observations).toHaveLength(2);

    const specimen = adjudicateSpecimen({
      observations,
      his_candidates: [
        { specimen_no: 'SP-0217', order_no: 'ORD-0217', patient_ref: 'PT-0217', test_codes: ['K'] },
      ],
      his_queried: true,
    });

    expect(specimen.verdict.verdict).toBe('reject');
    expect(specimen.verdict.error_code).toBe('BIND_TEST_CODE_UNKNOWN');
    expect(specimen.observation_count).toBe(2);
    expect(specimen.verdict.reason).toContain('整份标本不回传');
  });
});

/**
 * R8 失败归因闸门（任务 53）。
 *
 * 判定内核此前**没有**这一关：仪器告警在场的标本照常走完绑定与审核态，
 * 7 例归因金标准全部「期望 hold / 实得 accept」。本组用例守住补上之后的口径：
 *
 *   ① 归因判不出 → 挂起（R8），**不由机器自动回传**；
 *   ② 闸门排在绑定之前（ANNOTATION.md §4.7 优先级表第 1 条）：规则号只列 R8；
 *   ③ 归因判得出 → 不拦这条标本，继续按绑定与审核态判定。
 */
describe('R8 失败归因闸门（任务 53）', () => {
  interface AttributionGoldCase {
    case_id: string;
    expected_verdict: 'accept' | 'reject' | 'hold';
    expected_error_code: string | null;
    expected_rule_id: string;
    input: {
      hl7: string;
      orders: HisOrderCandidate[];
      critical_list: CriticalValueRow[];
      critical_confirmations: { by: string; signed_at: string; round?: number }[];
      critical_chain: typeof FULL_CHAIN | null;
      outsend_flag: boolean;
      alarm: { text: string; code: string; at: string } | null;
      analyzer_model: string | null;
    };
  }

  const attributionGold: AttributionGoldCase[] = readFileSync(GOLD_PATH, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as AttributionGoldCase)
    .filter((item) => item.expected_rule_id === 'R8');

  /** 危急值上下文（本组不判危急值，清单按「读不到」处理，隔离变量） */
  function criticalContextOf(gold: AttributionGoldCase): CriticalContext {
    return {
      list: null,
      list_error: { error_code: LIST_MISSING.error_code, reason: LIST_MISSING.reason },
      confirmations: gold.input.critical_confirmations,
      chain: gold.input.critical_chain,
      outsend: gold.input.outsend_flag,
    };
  }

  function adjudicateWithAlarm(gold: AttributionGoldCase): ReturnType<typeof adjudicateSpecimen> {
    const observations = parseOrUR01(gold.input.hl7, {
      source_kind: 'hl7',
      source_ref: `${gold.case_id}.hl7`,
      source_line_ref: 0,
    });
    const lines = gold.input.hl7.split('\r\n');
    return adjudicateSpecimen({
      observations,
      his_candidates: gold.input.orders,
      his_queried: true,
      critical: criticalContextOf(gold),
      rawLine: (line) => lines[line - 1] ?? '',
      attribution: {
        alarm: gold.input.alarm,
        analyzer_model: gold.input.analyzer_model,
      },
    });
  }

  it('7 例归因金标准逐条判对：挂起 + R8 + 期望错误码', () => {
    expect(attributionGold.length).toBe(7);
    const mismatches: string[] = [];
    for (const gold of attributionGold) {
      const specimen = adjudicateWithAlarm(gold);
      const ok =
        specimen.verdict.verdict === gold.expected_verdict &&
        specimen.verdict.error_code === gold.expected_error_code &&
        specimen.verdict.rule_id === gold.expected_rule_id;
      if (!ok) {
        mismatches.push(
          `${gold.case_id} 期望 ${gold.expected_verdict}/${gold.expected_error_code}（规则 ${gold.expected_rule_id}），` +
            `实得 ${specimen.verdict.verdict}/${specimen.verdict.error_code}（规则 ${specimen.verdict.rule_id}）`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('判不出时不进回传队列（结论是 hold，不是 accept）', () => {
    for (const gold of attributionGold) {
      const specimen = adjudicateWithAlarm(gold);
      expect(specimen.verdict.verdict, gold.case_id).toBe('hold');
      expect(specimen.verdict.rule_id, gold.case_id).toBe('R8');
      expect(specimen.verdict.reason).toContain('不由机器自动回传');
    }
  });

  it('闸门排在绑定之前：告警判不出时规则号只列 R8，不把没走到的关卡算进去', () => {
    // 故意用一条绑定不上的材料（标本号与申请单号打架）+ 一条判不出的告警
    const hl7 = [
      'MSH|^~\\&|AU680^1.0.0|AULAB^A|CHLAB^LAB|ANL^HIS|20261212114000||ORU^R01|MSG-R8-01|P|2.5.1',
      'PID|||PT-0401^^^HOSP^A|||||199',
      'PV1|1|O|住院^普通病区|||||||||||||||||V-0401',
      'ORC|RE|ORD-0401|SP-0401',
      'OBR|1|ORD-0401|SP-0401|K^血钾^L|||20261212103700|||||||20261212104400||TECH01^检验科||||||20261212104900|||F',
      'OBX|1|NM|K^血钾||5.4|mmol/L|3.9-6.1|H|||F|||20261212104300',
    ].join('\r\n');
    const observations = parseOrUR01(hl7, {
      source_kind: 'hl7',
      source_ref: 'r8-01.hl7',
      source_line_ref: 0,
    });
    const specimen = adjudicateSpecimen({
      observations,
      // HIS 侧只有另一个标本号 → 绑定不上
      his_candidates: [
        { specimen_no: 'SP-9999', order_no: 'ORD-0401', patient_ref: 'PT-0401', test_codes: ['K'] },
      ],
      his_queried: true,
      attribution: {
        alarm: { text: 'E-1130 通道 3 状态异常', code: 'E-1130', at: '2026-12-12T11:40:00Z' },
        analyzer_model: 'AU680',
      },
    });
    // 归因闸门先判：规则号只有 R8
    expect(specimen.verdict.verdict).toBe('hold');
    expect(specimen.verdict.rule_id).toBe('R8');
    expect(specimen.verdict.error_code).toBe('ATTRIBUTION_UNRESOLVED');
  });

  it('归因判得出时不拦这条标本（继续按绑定与审核态判定，规则号里带上 R8）', () => {
    const gold = attributionGold.find((c) => c.case_id === 'G-D1-01');
    expect(gold).toBeDefined();
    const observations = parseOrUR01(gold!.input.hl7, {
      source_kind: 'hl7',
      source_ref: 'g-d1-01.hl7',
      source_line_ref: 0,
    });
    const lines = gold!.input.hl7.split('\r\n');
    const specimen = adjudicateSpecimen({
      observations,
      his_candidates: gold!.input.orders,
      his_queried: true,
      critical: criticalContextOf(gold!),
      rawLine: (line) => lines[line - 1] ?? '',
      attribution: {
        alarm: { text: '通信中断 communication timeout', code: 'E-2001', at: '2026-12-12T11:31:20Z' },
        analyzer_model: gold!.input.analyzer_model,
      },
    });
    expect(specimen.verdict.verdict).toBe('accept');
    expect(specimen.verdict.rule_id).toContain('R8');
    expect(specimen.verdict.rule_id).toContain('R1');
  });

  it('不传告警上下文时这一关不参与（老路径不受影响）', () => {
    const gold = attributionGold.find((c) => c.case_id === 'G-D1-01');
    const observations = parseOrUR01(gold!.input.hl7, {
      source_kind: 'hl7',
      source_ref: 'g-d1-01.hl7',
      source_line_ref: 0,
    });
    const specimen = adjudicateSpecimen({
      observations,
      his_candidates: gold!.input.orders,
      his_queried: true,
      critical: criticalContextOf(gold!),
    });
    expect(specimen.verdict.verdict).not.toBe('hold');
    expect(specimen.verdict.rule_id).not.toContain('R8');
  });
});
