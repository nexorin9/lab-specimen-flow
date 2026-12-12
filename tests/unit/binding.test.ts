import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  bindSpecimen,
  bindingGuardOf,
  segmentOf,
  type HisOrderCandidate,
  type ReportIdentity,
} from '../../src/binding/binding.ts';
import { reportIdentityOf } from '../../src/binding/reject.ts';
import { DEFAULT_TEST_CODES, findBaseTestCode } from '../../src/binding/test-codes.ts';
import { ERROR_CODES } from '../../src/core/codes.ts';
import { parseOrUR01 } from '../../src/adapters/hl7/parser.ts';
import { checkTransition } from '../../src/engine/state-machine.ts';

/**
 * 三元绑定（任务 12）。
 *
 * 依据：国卫医发〔2018〕8 号《医疗质量安全核心制度要点》第十条 查对制度
 * （二）基本要求 2（至少两种身份查对方式、严禁以床号作标识）与 3（标本查对要求）。
 *
 * 这份测试的落点不是「函数返回了什么」，而是**这条结果能不能进回传队列**：
 * 绑不上的结果一条都不许回传，歧义的结果更不许自动取第一条。
 */

const GOLD_PATH = fileURLToPath(new URL('../gold/cases.jsonl', import.meta.url));

/** 一份「材料内自洽」的报告身份 */
function report(overrides: Partial<ReportIdentity> = {}): ReportIdentity {
  return {
    specimen_no: 'SP-0101',
    order_no: 'ORD-0101',
    patient_ref: 'PT-0101',
    bed_no: '',
    test_code: 'K',
    test_name: '血钾',
    ...overrides,
  };
}

/** HIS 侧唯一候选 */
function candidate(overrides: Partial<HisOrderCandidate> = {}): HisOrderCandidate {
  return {
    specimen_no: 'SP-0101',
    order_no: 'ORD-0101',
    patient_ref: 'PT-0101',
    ...overrides,
  };
}

describe('三元绑定 · 绑定成立', () => {
  it('三方齐备且互不矛盾 → 绑定成立', () => {
    const result = bindSpecimen({
      report: report(),
      his_candidates: [candidate()],
      his_queried: true,
    });
    expect(result.bound).toBe(true);
    expect(result.conclusion).toBe('bound');
    expect(result.error_code).toBeNull();
    expect(result.candidate_count).toBe(1);
    expect(result.bound_specimen_no).toBe('SP-0101');
    expect(result.bound_order_no).toBe('ORD-0101');
    expect(result.bound_patient_ref).toBe('PT-0101');
    expect(result.rule_id).toBe('R1');
  });

  it('尚未接入 HIS 查询时只做材料内自洽核对，并如实说明', () => {
    const result = bindSpecimen({ report: report() });
    expect(result.bound).toBe(true);
    expect(result.candidate).toBeNull();
    expect(result.candidate_count).toBe(0);
    expect(result.reason).toContain('尚未接入 HIS 查询');
  });

  it('仪器导出表没有患者标识时，患者身份由 HIS 侧补齐，不误判为缺患者', () => {
    const result = bindSpecimen({
      report: report({ patient_ref: '' }),
      his_candidates: [candidate({ patient_ref: 'PT-0101' })],
      his_queried: true,
    });
    expect(result.bound).toBe(true);
    expect(result.bound_patient_ref).toBe('PT-0101');
  });
});

describe('三元绑定 · 绑定不上', () => {
  it('HIS 按标本号查不到申请单 → 拒判，提示人工核对撤单还是错标本号', () => {
    const result = bindSpecimen({
      report: report(),
      his_candidates: [],
      his_queried: true,
    });
    expect(result.bound).toBe(false);
    expect(result.conclusion).toBe('not_found');
    expect(result.error_code).toBe(ERROR_CODES.BIND_ORDER_NOT_FOUND);
    expect(result.candidate_count).toBe(0);
    expect(result.reason).toContain('查不到对应申请单');
  });

  it('HIS 侧标本号与报文不一致 → 拒判并指出两边的号', () => {
    const result = bindSpecimen({
      report: report({ specimen_no: 'SP-0104' }),
      his_candidates: [candidate({ specimen_no: 'SP-0103' })],
      his_queried: true,
    });
    expect(result.bound).toBe(false);
    expect(result.error_code).toBe(ERROR_CODES.BIND_SPECIMEN_CONFLICT);
    expect(result.reason).toContain('SP-0104');
    expect(result.reason).toContain('SP-0103');
  });

  it('HIS 侧申请单号与报文不一致 → 拒判', () => {
    const result = bindSpecimen({
      report: report({ order_no: 'ORD-0106' }),
      his_candidates: [candidate({ order_no: 'ORD-9006' })],
      his_queried: true,
    });
    expect(result.bound).toBe(false);
    expect(result.error_code).toBe(ERROR_CODES.BIND_ORDER_CONFLICT);
  });

  it('HIS 侧该条码挂在另一位患者名下 → 拒判（三元绑定中患者标识冲突）', () => {
    const result = bindSpecimen({
      report: report({ patient_ref: 'PT-0105' }),
      his_candidates: [candidate({ patient_ref: 'PT-9005' })],
      his_queried: true,
    });
    expect(result.bound).toBe(false);
    expect(result.error_code).toBe(ERROR_CODES.BIND_PATIENT_CONFLICT);
    // 理由里写的是**字段位**（PID-3），不是内部键名，更不是患者标识的值 ——
    // 理由会顺着事件流落盘、再顺着异常清单进交班会与周质控会，
    // 值一旦落盘就是外流（`patient_ref` 这个词本身也在产物的禁止词里）。
    expect(result.reason).toContain('患者标识冲突');
    expect(result.reason).toContain('PID-3');
    expect(result.reason).not.toContain('patient_ref');
    expect(result.reason).not.toContain('PT-0105');
    expect(result.reason).not.toContain('PT-9005');
  });

  it('报文与 HIS 两侧都没有患者标识 → 拒判（无法完成三方查对）', () => {
    const result = bindSpecimen({
      report: report({ patient_ref: '' }),
      his_candidates: [candidate({ patient_ref: '' })],
      his_queried: true,
    });
    expect(result.bound).toBe(false);
    expect(result.error_code).toBe(ERROR_CODES.BIND_PATIENT_MISSING);
  });

  it('材料内试管标签与申请单条码不一致 → 拒判（串管）', () => {
    const result = bindSpecimen({
      report: report({ specimen_no: 'SP-0202', specimen_no_secondary: 'SP-0201' }),
    });
    expect(result.bound).toBe(false);
    expect(result.error_code).toBe(ERROR_CODES.BIND_SPECIMEN_CONFLICT);
  });
});

describe('三元绑定 · 同标本多申请单歧义', () => {
  it('同一标本号命中两条申请单 → 判歧义，清单标「歧义 + 候选数」，绝不自动取第一条', () => {
    const result = bindSpecimen({
      report: report(),
      his_candidates: [
        candidate({ order_no: 'ORD-0107' }),
        candidate({ order_no: 'ORD-0707' }),
      ],
      his_queried: true,
    });
    expect(result.bound).toBe(false);
    expect(result.conclusion).toBe('ambiguous');
    expect(result.error_code).toBe(ERROR_CODES.BIND_ORDER_AMBIGUOUS);
    expect(result.candidate_count).toBe(2);
    expect(result.candidate).toBeNull();
    expect(result.reason).toContain('2 条申请单');
    expect(result.reason).toContain('绝不自动取第一条');
  });

  it('报文里写了其中一条申请单号，也不算绑定唯一 → 仍判歧义', () => {
    const result = bindSpecimen({
      report: report({ order_no: 'ORD-0109' }),
      his_candidates: [
        candidate({ order_no: 'ORD-0109' }),
        candidate({ order_no: 'ORD-0909' }),
      ],
      his_queried: true,
    });
    expect(result.conclusion).toBe('ambiguous');
    expect(result.candidate_count).toBe(2);
  });

  it('同一份材料里同一个标本号挂在两张单上 → 判歧义（批量导出拼单）', () => {
    const result = bindSpecimen({
      report: report({ sibling_order_nos: ['ORD-0207', 'ORD-0277'] }),
    });
    expect(result.conclusion).toBe('ambiguous');
    expect(result.error_code).toBe(ERROR_CODES.BIND_ORDER_AMBIGUOUS);
    expect(result.candidate_count).toBe(2);
  });

  it('歧义与「压根没绑上」在状态机里走不同的门禁凭据', () => {
    const ambiguous = bindSpecimen({
      report: report(),
      his_candidates: [candidate({ order_no: 'ORD-1' }), candidate({ order_no: 'ORD-2' })],
      his_queried: true,
    });
    const absent = bindSpecimen({ report: report(), his_candidates: [], his_queried: true });
    expect(bindingGuardOf(ambiguous)).toBe('ambiguous');
    expect(bindingGuardOf(absent)).toBe('absent');
  });
});

describe('三元绑定 · 前导零数值域陷阱', () => {
  it('报文 SP-0012 与 HIS 侧 SP-12 数值相等但字符串不同 → 判不匹配', () => {
    const result = bindSpecimen({
      report: report({ specimen_no: 'SP-0012', order_no: 'ORD-0118' }),
      his_candidates: [candidate({ specimen_no: 'SP-12', order_no: 'ORD-0118' })],
      his_queried: true,
    });
    expect(result.bound).toBe(false);
    expect(result.error_code).toBe(ERROR_CODES.BIND_SPECIMEN_CONFLICT);
    expect(result.reason).toContain('字符串域');
  });

  it('HIS 侧把整段条码转成数字返回 → 同样判不匹配，绝不按数值相等放行', () => {
    const result = bindSpecimen({
      report: report({ specimen_no: 'SP-0007', order_no: 'ORD-0119' }),
      his_candidates: [candidate({ specimen_no: '7', order_no: 'ORD-0119' })],
      his_queried: true,
    });
    expect(result.bound).toBe(false);
    expect(result.error_code).toBe(ERROR_CODES.BIND_SPECIMEN_CONFLICT);
  });

  it('号段识别：字母前缀是号段，纯数字号认不出号段', () => {
    expect(segmentOf('SP-0101')).toBe('SP');
    expect(segmentOf('EXT-0203')).toBe('EXT');
    expect(segmentOf('LAB202612091234')).toBe('LAB');
    expect(segmentOf('7')).toBe('');
  });
});

describe('三元绑定 · 床号作唯一标识', () => {
  it('报出时只剩床号可查对 → 拒判（严禁以床号作为身份查对的标识）', () => {
    const result = bindSpecimen({
      report: report({ order_no: '', bed_no: '12床' }),
    });
    expect(result.bound).toBe(false);
    expect(result.conclusion).toBe('bed_as_identity');
    expect(result.error_code).toBe(ERROR_CODES.BIND_BED_AS_IDENTITY);
    expect(result.field).toBe('PV1-3');
    expect(result.value).toBe('12床');
  });

  it('标本号与申请单号都缺、只剩床号 → 同样拒判，不降级成「缺标本号」', () => {
    const result = bindSpecimen({
      report: report({ specimen_no: '', order_no: '', bed_no: '12床' }),
    });
    expect(result.error_code).toBe(ERROR_CODES.BIND_BED_AS_IDENTITY);
  });

  it('床号存在但两种身份标识齐备 → 床号不作身份标识，不影响绑定', () => {
    const result = bindSpecimen({
      report: report({ bed_no: '12床' }),
      his_candidates: [candidate()],
      his_queried: true,
    });
    expect(result.bound).toBe(true);
  });

  it('申请单号与标本号填成同一个号 → 身份标识去重后只剩一种 → 拒判', () => {
    const result = bindSpecimen({
      report: report({ specimen_no: 'SP-0122', order_no: 'SP-0122' }),
    });
    expect(result.bound).toBe(false);
    expect(result.error_code).toBe(ERROR_CODES.BIND_SINGLE_IDENTITY_ONLY);
  });

  it('缺申请单号（无床号）→ 拒判，身份查对方式不足两种', () => {
    const result = bindSpecimen({ report: report({ order_no: '' }) });
    expect(result.error_code).toBe(ERROR_CODES.BIND_ORDER_MISSING);
  });

  it('缺标本号 → 拒判', () => {
    const result = bindSpecimen({ report: report({ specimen_no: '' }) });
    expect(result.error_code).toBe(ERROR_CODES.BIND_SPECIMEN_MISSING);
  });
});

describe('三元绑定 · 条码格式与号段', () => {
  it('条码混入非法字符 → 判格式不合规，须人工重扫', () => {
    const result = bindSpecimen({ report: report({ specimen_no: 'SP#0011' }) });
    expect(result.error_code).toBe(ERROR_CODES.BIND_SPECIMEN_FORMAT_INVALID);
  });

  it('条码被拼成一长串（27 位）→ 判长度超限', () => {
    const result = bindSpecimen({
      report: report({ specimen_no: 'SP-202612090000000000001' }),
    });
    expect(result.error_code).toBe(ERROR_CODES.BIND_SPECIMEN_LENGTH_EXCEEDED);
    expect(result.reason).toContain('20 位');
  });

  it('试管标签是外院号段（EXT-）→ 判格式不合规（不是本院标本号）', () => {
    const result = bindSpecimen({
      report: report({ specimen_no: 'EXT-0203', specimen_no_secondary: 'SP-0203' }),
    });
    expect(result.error_code).toBe(ERROR_CODES.BIND_SPECIMEN_FORMAT_INVALID);
    expect(result.reason).toContain('号段');
  });

  it('同号段不同流水号（贴错管）→ 判绑定矛盾，不判格式不合规', () => {
    const result = bindSpecimen({
      report: report({ specimen_no: 'SP-0202', specimen_no_secondary: 'SP-0201' }),
    });
    expect(result.error_code).toBe(ERROR_CODES.BIND_SPECIMEN_CONFLICT);
  });
});

describe('三元绑定 · 回报项目对账', () => {
  it('回报项目不在申请单项目上（开的是血钾、回来的是血钠）→ 拒判', () => {
    const result = bindSpecimen({
      report: report({ test_code: 'NA', test_name: '血钠' }),
      his_candidates: [candidate({ test_codes: ['K'] })],
      his_queried: true,
    });
    expect(result.bound).toBe(false);
    expect(result.error_code).toBe(ERROR_CODES.BIND_TEST_NOT_ON_ORDER);
  });

  it('同名不同码（K 写成 K2）→ 判不在同一项目上', () => {
    const result = bindSpecimen({
      report: report({ test_code: 'K2', test_name: '血钾' }),
      his_candidates: [candidate({ test_codes: ['K'] })],
      his_queried: true,
    });
    expect(result.error_code).toBe(ERROR_CODES.BIND_TEST_NOT_ON_ORDER);
  });

  it('代码根本不在院内字典里（POT）→ 判项目代码未知', () => {
    const result = bindSpecimen({
      report: report({ test_code: 'POT', test_name: '血钾' }),
      his_candidates: [candidate({ test_codes: ['K'] })],
      his_queried: true,
    });
    expect(result.error_code).toBe(ERROR_CODES.BIND_TEST_CODE_UNKNOWN);
  });

  it('代码带尾随空格（"K "）→ 判项目代码未知（空格不是能被抹掉的噪声）', () => {
    const result = bindSpecimen({
      report: report({ test_code: 'K ', test_name: '血钾' }),
      his_candidates: [candidate({ test_codes: ['K'] })],
      his_queried: true,
    });
    expect(result.error_code).toBe(ERROR_CODES.BIND_TEST_CODE_UNKNOWN);
  });

  it('基准代码只认字母数字后缀：K2→K，POT 认不出', () => {
    expect(findBaseTestCode('K2', DEFAULT_TEST_CODES)).toBe('K');
    expect(findBaseTestCode('K ', DEFAULT_TEST_CODES)).toBeNull();
    expect(findBaseTestCode('POT', DEFAULT_TEST_CODES)).toBeNull();
  });
});

describe('绑定不成立 → 一条都不进回传队列', () => {
  const cases: { name: string; result: ReturnType<typeof bindSpecimen>; expectCode: string }[] = [
    {
      name: '歧义',
      result: bindSpecimen({
        report: report(),
        his_candidates: [candidate({ order_no: 'ORD-1' }), candidate({ order_no: 'ORD-2' })],
        his_queried: true,
      }),
      expectCode: 'BINDING_AMBIGUOUS',
    },
    {
      name: '绑定不成立',
      result: bindSpecimen({ report: report(), his_candidates: [], his_queried: true }),
      expectCode: 'MISSING_REQUIRED_FIELD',
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.name} → 「结果已产出 → 回传中」被状态机拒绝`, () => {
      const check = checkTransition('结果已产出', '回传中', {
        actor: 'program',
        result_status: 'F',
        binding: bindingGuardOf(testCase.result),
      });
      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.error_code).toBe(testCase.expectCode);
    });
  }

  it('绑定成立时这道门禁放行', () => {
    const result = bindSpecimen({
      report: report(),
      his_candidates: [candidate()],
      his_queried: true,
    });
    const check = checkTransition('结果已产出', '回传中', {
      actor: 'program',
      result_status: 'F',
      binding: bindingGuardOf(result),
    });
    expect(check.ok).toBe(true);
  });
});

/**
 * 金标准对拍：绑定类负样本逐条比对。
 *
 * 金标准是任务 4 落盘的人工标注样例（不由本模块生成），
 * 这里拿它当外部裁判：绑定层判出来的错误码必须与标注逐条一致。
 */
describe('金标准对拍 · 绑定类样例', () => {
  interface GoldCase {
    case_id: string;
    expected_verdict: string;
    expected_error_code: string | null;
    input: {
      hl7: string;
      orders: { specimen_no: string; order_no: string; patient_ref: string; test_codes?: string[] }[];
      note: string;
    };
  }

  const goldCases = readFileSync(GOLD_PATH, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as GoldCase);
  const bindingCases = goldCases.filter(
    (item) => (item.expected_error_code ?? '').startsWith('BIND_'),
  );

  it('金标准里的绑定类样例不少于 20 条（防止对拍集被清空）', () => {
    expect(bindingCases.length).toBeGreaterThanOrEqual(20);
  });

  it('逐条比对：绑定层判出的错误码与人工标注一致', () => {
    const mismatches: string[] = [];
    for (const item of bindingCases) {
      const observations = parseOrUR01(item.input.hl7, {
        source_kind: 'hl7',
        source_ref: `${item.case_id}.hl7`,
        source_line_ref: 0,
      });
      const codes: (string | null)[] = [];
      for (const observation of observations) {
        const result = bindSpecimen({
          report: reportIdentityOf(observation),
          his_candidates: item.input.orders as HisOrderCandidate[],
          his_queried: true,
        });
        codes.push(result.error_code);
      }
      // 一份报文里的多条观测各自独立判定（金标准 §4.3）：
      //   ① 不得出现与标注不同的绑定类错误码；
      //   ② 至少有一条观测命中标注的错误码（否则这条样例没被拒判）。
      const wrong = codes.filter(
        (code) => code !== null && code !== item.expected_error_code && code.startsWith('BIND_'),
      );
      if (wrong.length > 0) {
        mismatches.push(`${item.case_id}：期望 ${item.expected_error_code}，实得 ${wrong.join('、')}`);
        continue;
      }
      if (!codes.includes(item.expected_error_code)) {
        mismatches.push(
          `${item.case_id}：期望 ${item.expected_error_code}，实得 ${codes.join('、') || '(无)'}（没有一条观测命中标注的拒判）`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('正样本的绑定结论为成立（金标准里 31 条 accept 全部绑得上）', () => {
    const positives = goldCases.filter((item) => item.expected_verdict === 'accept');
    const failures: string[] = [];
    for (const item of positives) {
      const observations = parseOrUR01(item.input.hl7, {
        source_kind: 'hl7',
        source_ref: `${item.case_id}.hl7`,
        source_line_ref: 0,
      });
      for (const observation of observations) {
        const result = bindSpecimen({
          report: reportIdentityOf(observation),
          his_candidates: item.input.orders as HisOrderCandidate[],
          his_queried: true,
        });
        if (!result.bound) {
          failures.push(`${item.case_id}：${result.error_code}（${result.reason}）`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});
