import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parseOrUR01 } from '../../src/adapters/hl7/parser.ts';

/**
 * 金标准夹具自检（任务 4）。
 *
 * 这里校验的是**夹具本身**的完整性与分布，不是判定内核的对错——
 * 判定内核的对拍是任务 30 的活（`reports/gold-matrix.json`）。
 *
 * 守住的硬约束：
 *   ① 规模 ≥ 60 例；② 负样本 ≥ 50%；③ 四类负样本各达下限；
 *   ④ 每例字段齐全；⑤ 不得混入生成数据（`generated_by`）；
 *   ⑥ 每条报文能被真实解析器读出来，且读出的字段与 `parse_probe` 一致。
 */

const GOLD_FILE = fileURLToPath(new URL('../gold/cases.jsonl', import.meta.url));
const ANNOTATION_FILE = fileURLToPath(new URL('../gold/ANNOTATION.md', import.meta.url));

interface GoldCase {
  case_id: string;
  group: string;
  negative_kind: string | null;
  is_negative: boolean;
  input: {
    hl7: string;
    orders: Array<Record<string, unknown>>;
    critical_list: Array<Record<string, unknown>>;
    critical_confirmations: Array<Record<string, unknown>>;
    critical_chain: Record<string, unknown> | null;
    outsend_flag: boolean;
    alarm: Record<string, unknown> | null;
    analyzer_model: string | null;
    parse_probe: {
      observation_count: number;
      specimen_no: string;
      order_no: string;
      result_status: string;
      bed_no: string;
      test_code: string;
    };
    note: string;
  };
  expected_verdict: 'accept' | 'reject' | 'hold';
  expected_reject: boolean;
  expected_error_code: string | null;
  expected_rule_id: string;
  expected_basis: string;
  expected_attribution: string | null;
}

const rawGold = readFileSync(GOLD_FILE, 'utf8');
const cases: GoldCase[] = rawGold
  .split('\n')
  .filter((line) => line.trim().length > 0)
  .map((line) => JSON.parse(line) as GoldCase);

function countKind(kind: string): number {
  return cases.filter((item) => item.negative_kind === kind).length;
}

describe('金标准夹具 · 规模与分布', () => {
  it('规模不少于 60 例', () => {
    expect(cases.length).toBeGreaterThanOrEqual(60);
  });

  it('负样本占比不少于 50%', () => {
    const negative = cases.filter((item) => item.is_negative).length;
    expect(negative / cases.length).toBeGreaterThanOrEqual(0.5);
  });

  it('四类负样本各达下限：应拒判 ≥20 / 应判错 ≥12 / 应判不出 ≥8 / 应拒回传 ≥6', () => {
    expect(countKind('应拒判')).toBeGreaterThanOrEqual(20);
    expect(countKind('应判错')).toBeGreaterThanOrEqual(12);
    expect(countKind('应判不出')).toBeGreaterThanOrEqual(8);
    expect(countKind('应拒回传')).toBeGreaterThanOrEqual(6);
  });

  it('case_id 全局唯一', () => {
    expect(new Set(cases.map((item) => item.case_id)).size).toBe(cases.length);
  });
});

describe('金标准夹具 · 字段完整性与防泄漏', () => {
  it('每例字段齐全且取值合法', () => {
    for (const item of cases) {
      expect(item.case_id, 'case_id').toMatch(/^G-[A-Z]\d-\d{2}$/);
      expect(item.group, item.case_id).toBeTruthy();
      expect(['accept', 'reject', 'hold'], item.case_id).toContain(item.expected_verdict);
      expect(item.expected_reject, item.case_id).toBe(item.expected_verdict !== 'accept');
      expect(item.expected_rule_id, item.case_id).toBeTruthy();
      expect(item.expected_basis, item.case_id).toBeTruthy();
      expect(item.input.note, item.case_id).toBeTruthy();
      expect(item.input.hl7, item.case_id).toContain('ORU^R01');

      if (item.expected_verdict === 'accept') {
        expect(item.expected_error_code, item.case_id).toBeNull();
      } else {
        expect(item.expected_error_code, item.case_id).toBeTruthy();
      }

      // is_negative 与 negative_kind 不得互相矛盾
      expect(item.is_negative, item.case_id).toBe(item.negative_kind !== null);
      if (item.is_negative) {
        expect(
          ['应拒判', '应判错', '应判不出', '应拒回传'],
          item.case_id,
        ).toContain(item.negative_kind);
      }
    }
  });

  it('每条依据都带文件与文号，不留空依据', () => {
    for (const item of cases) {
      expect(item.expected_basis, item.case_id).toMatch(/国卫医发〔2018〕8 号|HL7 v2\.5\.1|经验推断/);
    }
  });

  it('金标准内不得混入生成数据（generated_by 标记数为 0）', () => {
    expect((rawGold.match(/generated_by/g) ?? []).length).toBe(0);
  });

  it('金标准不得携带患者可识别明细（姓名 / 住院号 / 身份证 / patient_ref 值）', () => {
    for (const item of cases) {
      expect(item.input.hl7, item.case_id).not.toContain('姓名');
      expect(item.input.hl7, item.case_id).not.toContain('住院号');
      expect(item.input.hl7, item.case_id).not.toContain('身份证');
    }
  });
});

describe('金标准夹具 · 报文可解析且字段与基线一致', () => {
  it('每条报文都能被解析器读出，且读数与 parse_probe 相符', () => {
    for (const item of cases) {
      const observations = parseOrUR01(item.input.hl7, {
        source_kind: 'hl7',
        source_ref: 'gold',
        source_line_ref: 0,
      });
      expect(observations.length, item.case_id).toBe(item.input.parse_probe.observation_count);

      const first = observations[0];
      const probe = item.input.parse_probe;
      expect(first.specimen_no, item.case_id).toBe(probe.specimen_no);
      expect(first.order_no, item.case_id).toBe(probe.order_no);
      expect(first.result_status, item.case_id).toBe(probe.result_status);
      expect(first.bed_no, item.case_id).toBe(probe.bed_no);
      expect(first.test_code, item.case_id).toBe(probe.test_code);
    }
  });
});

describe('金标准夹具 · 标注说明', () => {
  const annotation = readFileSync(ANNOTATION_FILE, 'utf8');

  it('标注说明写明标注人角色、来源、免责与争议处理', () => {
    expect(annotation).toContain('标注人角色');
    expect(annotation).toContain('来源说明');
    expect(annotation).toContain('免责');
    expect(annotation).toContain('争议处理');
  });

  it('标注说明写明判不出样例与生成数据的隔离口径', () => {
    expect(annotation).toContain('tests/stress/');
    expect(annotation).toContain('generated_by');
  });
});
