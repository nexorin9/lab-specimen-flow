import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  CRITICAL_CHAIN_ORDER_RULES,
  CRITICAL_CHAIN_STEPS,
  OUTSEND_BASIS,
  TRACE_BASIS,
  auditCriticalChain,
  buildCriticalRecord,
  criticalLedgerRows,
  evaluateCriticalRecord,
  type CriticalValueRecord,
} from '../../src/critical/chain.ts';
import type { CriticalChain } from '../../src/critical/trace.ts';
import { CRITICAL_ERROR_CODES } from '../../src/core/codes.ts';
import { stripToAllowlist } from '../../src/core/allowlist.ts';
import { parseOrUR01 } from '../../src/adapters/hl7/parser.ts';
import { toSpecimenRun } from '../../src/adapters/normalize.ts';
import { adjudicateWithBinding, type CriticalContext } from '../../src/adjudicate/verdict.ts';
import {
  criticalValueListFromRows,
  thresholdSourceOf,
  type CriticalValueRow,
} from '../../src/critical/list.ts';
import type { HisOrderCandidate } from '../../src/binding/binding.ts';

/**
 * 危急值记录完整链（任务 29）的验收。
 *
 * 依据国卫医发〔2018〕8 号第十四条：
 * - （二）1「确保危急值信息准确，传递及时，信息传递各环节无缝衔接且可追溯。」→ R4
 * - （二）4「外送的检验标本或检查项目存在危急值项目的……建立可追溯的危急值报告流程，
 *   确保临床科室或患方能够及时接收危急值。」→ R5
 *
 * 四条口径：
 * 1. 六环节齐全 → 传递链可追溯；
 * 2. 任一环节缺失 → 判「不完整」并进《标本流转异常清单》（含缺失环节名），**不拦回传**；
 * 3. 外送标本命中危急值却没有接报记录 → **挂起不推进**；
 * 4. 每条记录带清单版本行，事后可回溯「当时按哪一版清单判的」。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CORPUS_TXT = resolve(
  HERE,
  '../../../domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.txt',
);

/** 六环节齐全的传递链 */
const FULL_CHAIN: CriticalChain = {
  noticed_at: '2026-12-10T09:42:00Z',
  notified_at: '2026-12-10T09:48:00Z',
  channel: '电话',
  received_at: '2026-12-10T09:49:00Z',
  received_by: 'RN-0042',
  final_state: '已接报',
};

/** 双人核对签字（两人各签一次，早于报出时刻） */
const TWO_SIGNERS = [
  { by: 'TECH01', signed_at: '2026-12-10T09:45:00Z', round: 1 },
  { by: 'TECH02', signed_at: '2026-12-10T09:46:00Z', round: 1 },
];

/** 院内危急值清单（血钾 2.8 / 6.2 mmol/L） */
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

/** 造一条危急值记录 */
function makeRecord(overrides: Partial<CriticalValueRecord> = {}): CriticalValueRecord {
  return buildCriticalRecord({
    run_id: 'RUN-CR-0001',
    specimen_no: 'SP-20261210-0020',
    order_no: 'ORD-20261210-0020',
    test_code: 'K',
    result_value: '6.8',
    unit: 'mmol/L',
    hit: true,
    side: 'high',
    threshold: 6.2,
    threshold_source: '危急值清单 v2026-03（检验科）',
    outsend: false,
    chain: FULL_CHAIN,
    confirmations: TWO_SIGNERS,
    reported_at: '2026-12-10T09:47:00Z',
    ...overrides,
  });
}

describe('危急值记录完整链 · 逐环节校验（R4）', () => {
  it('六环节齐全 → 传递链完整且可追溯', () => {
    const audit = auditCriticalChain(FULL_CHAIN);
    expect(audit.complete).toBe(true);
    expect(audit.traceable).toBe(true);
    expect(audit.missing).toEqual([]);
    expect(audit.missing_fields).toEqual([]);
    expect(audit.order_violations).toEqual([]);
    expect(audit.receipt).toBe(true);
    expect(audit.reason).toContain('齐全');
  });

  it('六个环节逐个缺一个都要被检出，并点名缺的是哪一环', () => {
    const expected: Record<string, string> = {
      noticed_at: '判出时刻',
      notified_at: '通知时刻',
      channel: '通知渠道',
      received_at: '接报时刻',
      received_by: '接报人',
      final_state: '最终状态',
    };
    for (const step of CRITICAL_CHAIN_STEPS) {
      const chain: CriticalChain = { ...FULL_CHAIN, [step.key]: null };
      const audit = auditCriticalChain(chain);
      expect(audit.complete, `${step.key} 缺失时 complete 应为 false`).toBe(false);
      expect(audit.traceable).toBe(false);
      expect(audit.missing).toContain(expected[step.key]);
      expect(audit.missing_fields).toContain(step.key);
    }
  });

  it('缺接报人 / 缺渠道 / 缺最终状态三种不完整情形各被检出', () => {
    const noReceiver = auditCriticalChain({ ...FULL_CHAIN, received_by: null });
    expect(noReceiver.complete).toBe(false);
    expect(noReceiver.missing).toEqual(['接报人']);
    expect(noReceiver.receipt).toBe(false);

    const noChannel = auditCriticalChain({ ...FULL_CHAIN, channel: null });
    expect(noChannel.complete).toBe(false);
    expect(noChannel.missing).toEqual(['通知渠道']);

    const noFinalState = auditCriticalChain({ ...FULL_CHAIN, final_state: null });
    expect(noFinalState.complete).toBe(false);
    expect(noFinalState.missing).toEqual(['最终状态']);
  });

  it('环节齐全但时序倒挂 → 完整但不可追溯，进异常清单', () => {
    const inverted: CriticalChain = {
      ...FULL_CHAIN,
      notified_at: '2026-12-10T09:40:00Z',
      received_at: '2026-12-10T09:41:00Z',
    };
    const audit = auditCriticalChain(inverted);
    expect(audit.complete).toBe(true);
    expect(audit.traceable).toBe(false);
    expect(audit.order_violations.length).toBeGreaterThan(0);
    expect(audit.order_violations.join(' ')).toContain('通知时刻早于判出时刻');

    const evaluation = evaluateCriticalRecord(makeRecord({ chain: inverted }));
    expect(evaluation.hold).toBe(false);
    expect(evaluation.ledger_rows).toHaveLength(1);
    expect(evaluation.ledger_rows[0].error_code).toBe(CRITICAL_ERROR_CODES.TRACE_ORDER_VIOLATION);
    expect(evaluation.ledger_rows[0].blocks_release).toBe(false);
  });

  it('时序规则覆盖三条前后关系', () => {
    expect(CRITICAL_CHAIN_ORDER_RULES).toHaveLength(3);
    expect(CRITICAL_CHAIN_ORDER_RULES.map((rule) => `${rule.later}<${rule.earlier}`)).toEqual([
      'notified_at<noticed_at',
      'received_at<notified_at',
      'received_at<noticed_at',
    ]);
  });
});

describe('危急值记录完整链 · 异常清单元信息', () => {
  it('缺环节 → 判「不完整」并进异常清单（含缺失环节名），不拦回传', () => {
    const record = makeRecord({ chain: { ...FULL_CHAIN, received_by: null, final_state: null } });
    const evaluation = evaluateCriticalRecord(record);

    expect(evaluation.hold).toBe(false);
    expect(evaluation.error_code).toBe(null);
    expect(evaluation.chain.complete).toBe(false);
    expect(evaluation.ledger_rows).toHaveLength(1);

    const row = evaluation.ledger_rows[0];
    expect(row.error_code).toBe(CRITICAL_ERROR_CODES.TRACE_INCOMPLETE);
    expect(row.error_class).toBe('传递链');
    expect(row.missing_steps).toBe('接报人、最终状态');
    expect(row.blocks_release).toBe(false);
    expect(row.specimen_no).toBe('SP-20261210-0020');
    expect(row.test_code).toBe('K');
    expect(row.reason).toContain('不完整');
    expect(evaluation.warnings.join(' ')).toContain('已标「不完整」进异常清单');
  });

  it('元信息行字段齐全且能过白名单落盘', () => {
    const row = criticalLedgerRows(makeRecord({ chain: { ...FULL_CHAIN, channel: null } }))[0];
    expect(Object.keys(row).sort()).toEqual(
      [
        'blocks_release',
        'error_class',
        'error_code',
        'missing_steps',
        'outsend',
        'reason',
        'specimen_no',
        'test_code',
        'threshold_source',
      ].sort(),
    );

    const stripped = stripToAllowlist({ ...row });
    expect(stripped.threshold_source).toBe('危急值清单 v2026-03（检验科）');
    expect(stripped.missing_steps).toBe('通知渠道');
    expect(stripped.outsend).toBe(false);
    expect(stripped.specimen_no).toBe('SP-20261210-0020');
  });

  it('记录与元信息里都不含患者标识', () => {
    const record = makeRecord({ chain: { ...FULL_CHAIN, received_by: null } });
    const serialized = JSON.stringify(record);
    expect(serialized).not.toMatch(/patient_ref|姓名|住院号|身份证/);
    const row = criticalLedgerRows(record)[0];
    expect(row).toBeDefined();
    expect(JSON.stringify(row)).not.toMatch(/patient_ref|姓名|住院号|身份证/);
  });
});

describe('危急值记录完整链 · 外送标本送达（R5）', () => {
  it('外送标本命中危急值且无接报记录 → 挂起不推进', () => {
    const record = makeRecord({
      outsend: true,
      chain: { ...FULL_CHAIN, received_at: null, received_by: null },
    });
    const evaluation = evaluateCriticalRecord(record);

    expect(evaluation.hold).toBe(true);
    expect(evaluation.error_code).toBe(CRITICAL_ERROR_CODES.OUTSEND_RECEIPT_MISSING);
    expect(evaluation.rule_id).toBe('R5');
    expect(evaluation.receipt).toBe(false);
    expect(evaluation.reason).toContain('挂起不推进');
    expect(evaluation.reason).toContain(OUTSEND_BASIS);

    const blocking = evaluation.ledger_rows.find((row) => row.blocks_release === true);
    expect(blocking).toBeDefined();
    expect(blocking?.error_code).toBe(CRITICAL_ERROR_CODES.OUTSEND_RECEIPT_MISSING);
    expect(blocking?.error_class).toBe('外送送达');
    expect(blocking?.outsend).toBe(true);
  });

  it('外送标本命中危急值且有接报记录 → 不挂起', () => {
    const evaluation = evaluateCriticalRecord(makeRecord({ outsend: true }));
    expect(evaluation.hold).toBe(false);
    expect(evaluation.error_code).toBe(null);
    expect(evaluation.receipt).toBe(true);
    expect(evaluation.ledger_rows).toHaveLength(0);
  });

  it('非外送标本缺接报记录 → 只进异常清单，不挂起', () => {
    const evaluation = evaluateCriticalRecord(
      makeRecord({ outsend: false, chain: { ...FULL_CHAIN, received_by: null } }),
    );
    expect(evaluation.hold).toBe(false);
    expect(evaluation.ledger_rows).toHaveLength(1);
    expect(evaluation.ledger_rows[0].blocks_release).toBe(false);
  });

  it('未命中危急值的外送标本不触发外送送达闸门', () => {
    const evaluation = evaluateCriticalRecord(
      makeRecord({ outsend: true, hit: false, chain: { ...FULL_CHAIN, received_by: null } }),
    );
    expect(evaluation.hold).toBe(false);
    expect(evaluation.error_code).toBe(null);
  });

  it('外送挂起时仍把传递链的缺口一并记进异常清单', () => {
    const evaluation = evaluateCriticalRecord(
      makeRecord({ outsend: true, chain: { ...FULL_CHAIN, received_at: null, channel: null } }),
    );
    expect(evaluation.hold).toBe(true);
    const classes = evaluation.ledger_rows.map((row) => row.error_class);
    expect(classes).toContain('传递链');
    expect(classes).toContain('外送送达');
  });
});

describe('危急值记录完整链 · 清单版本行', () => {
  it('每条记录都带清单版本行，事后可回溯「当时按哪一版清单判的」', () => {
    const listResult = criticalValueListFromRows(K_LIST_ROWS);
    expect(listResult.ok).toBe(true);
    const versionRow = thresholdSourceOf(listResult.list);
    expect(versionRow).toBe('危急值清单 v2026-03（检验科）');

    const record = buildCriticalRecord({
      specimen_no: 'SP-20261210-0020',
      test_code: 'K',
      hit: true,
      threshold_source: versionRow,
    });
    expect(record.threshold_source).toBe('危急值清单 v2026-03（检验科）');

    const row = criticalLedgerRows(record)[0];
    expect(row.threshold_source).toBe('危急值清单 v2026-03（检验科）');
  });

  it('清单版本行缺失时如实留空，不拿「未标版本」冒充', () => {
    const record = buildCriticalRecord({ specimen_no: 'SP-1', test_code: 'K', hit: true });
    expect(record.threshold_source).toBe(null);
  });
});

describe('危急值记录完整链 · 依据可溯源', () => {
  it('R4 / R5 的引文在官方原文里逐字存在', () => {
    const corpus = readFileSync(CORPUS_TXT, 'utf8');
    expect(corpus.includes('确保危急值信息准确，传递及时，信息传递各环节无缝衔接且可追溯。')).toBe(true);
    expect(
      corpus.includes(
        '外送的检验标本或检查项目存在危急值项目的，医院应当和相关机构协商危急值的通知方式，并建立可追溯的危急值报告流程，确保临床科室或患方能够及时接收危急值。',
      ),
    ).toBe(true);
    expect(TRACE_BASIS).toContain('第十四条（二）1');
    expect(OUTSEND_BASIS).toContain('第十四条（二）4');
  });
});

describe('危急值记录完整链 · 接线到判定内核', () => {
  const ORDERS: HisOrderCandidate[] = [
    { specimen_no: 'SP-0020', order_no: 'ORD-0020', patient_ref: 'PT-0020' },
  ];

  /** 造一份命中危急值的真实形态报文 */
  function buildOru(): string {
    return [
      'MSH|^~\\&|AU680^1.0.0|AULAB^A|CHLAB^LAB|ANL^HIS|20261210093600||ORU^R01|MSG-T29|P|2.5.1',
      'PID|||PT-0020^^^HOSP^A|||||19900101|M|||^^^HOSP^A',
      'PV1|1|O|住院^普通病区|||||||||||||||||V-0020',
      'ORC|RE|ORD-0020|SP-0020',
      'OBR|1|ORD-0020|SP-0020|K^血钾^L|||20261210085500|||||||20261210090200||TECH01^检验科||||||20261210094700|||F',
      'OBX|1|NM|K^血钾||6.8|mmol/L|3.9-6.1|HH|||F|||20261210094100',
    ].join('\r\n');
  }

  function judge(critical: CriticalContext) {
    const hl7 = buildOru();
    const observations = parseOrUR01(hl7, {
      source_kind: 'hl7',
      source_ref: 'critical-chain.hl7',
      source_line_ref: 0,
    });
    const lines = hl7.split('\r\n');
    const observation = observations[0];
    return adjudicateWithBinding({
      run: toSpecimenRun(observation),
      observation,
      line: observation.source.source_line_ref,
      rawSegment: lines[observation.source.source_line_ref - 1] ?? '',
      his_candidates: ORDERS,
      his_queried: true,
      critical,
    });
  }

  const list = criticalValueListFromRows(K_LIST_ROWS).list;

  it('外送标本无接报记录 → 判定内核挂起不推进', () => {
    const outcome = judge({
      list,
      confirmations: TWO_SIGNERS,
      chain: { ...FULL_CHAIN, received_at: null, received_by: null },
      outsend: true,
    });
    expect(outcome.verdict.verdict).toBe('hold');
    expect(outcome.verdict.error_code).toBe(CRITICAL_ERROR_CODES.OUTSEND_RECEIPT_MISSING);
    expect(outcome.verdict.rule_id).toBe('R5');
    expect(outcome.verdict.reason).toContain('挂起不推进');
    expect(outcome.critical?.chain?.complete).toBe(false);
  });

  it('外送标本有接报记录 → 放行，结论带 R5 与清单版本行', () => {
    const outcome = judge({ list, confirmations: TWO_SIGNERS, chain: FULL_CHAIN, outsend: true });
    expect(outcome.verdict.verdict).toBe('accept');
    expect(outcome.verdict.rule_id).toContain('R5');
    expect(outcome.verdict.threshold_source).toBe('危急值清单 v2026-03（检验科）');
    expect(outcome.critical?.receipt).toBe(true);
  });

  it('传递链缺环节 → 放行但进异常清单（缺环节名可见）', () => {
    const outcome = judge({
      list,
      confirmations: TWO_SIGNERS,
      chain: { ...FULL_CHAIN, channel: null },
      outsend: false,
    });
    expect(outcome.verdict.verdict).toBe('accept');
    expect(outcome.critical?.chain?.complete).toBe(false);
    expect(outcome.critical?.chain?.missing).toContain('通知渠道');
    expect(outcome.critical?.warnings.join(' ')).toContain('通知渠道');
  });
});
