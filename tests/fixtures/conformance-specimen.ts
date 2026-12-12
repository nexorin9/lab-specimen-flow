/**
 * 一致性测试用的**同一份脱敏样例**，四种现场形态各一份（任务 27）。
 *
 * 这份样例是手写的脱敏数据（不是任何代码生成的），
 * 表达的是**同一份标本结果**：一份血钾结果 + 它对应的那张申请单。
 * 四种形态分别是：
 *
 * | 形态 | 现场 | 本文件里的东西 |
 * |---|---|---|
 * | A | 前置机推来的 HL7 `ORU^R01` 报文 | `HL7_MESSAGE` |
 * | B | 仪器导出的结果表（列名各家不同，走别名表映射） | `EXPORT_CSV` |
 * | C | HIS 只读 HTTP 查询响应 | `HIS_HTTP_BODY` |
 * | C2 | HIS 只读数据库视图的一行 | `HIS_SQL_ROWS` |
 *
 * C / C2 两条路**只带绑定信息**（标本号 / 申请单号 / 患者标识 / 项目代码）——
 * 院内接口与视图本来就不回结果，这一点不能靠编造字段糊过去。
 * 所以一致性对拍的是「结果半边（A/B）+ 绑定半边（A/B 自带 / C / C2）」合成出来的规范档案。
 */

/** 同一份标本结果的字段真值（四种形态都必须解析成它） */
export const SPECIMEN = {
  specimen_no: 'SP-20261209-0007',
  order_no: 'ORD-20261209-0031',
  patient_ref: 'PID-8842',
  analyzer_id: 'BC-6800',
  test_code: 'K',
  test_name: '血钾',
  result_value: '5.4',
  unit: 'mmol/L',
  ref_range: '3.9-6.1',
  abnormal_flag: 'N',
  result_status: 'F',
  sampled_at: '2026-12-09T08:55:00Z',
  received_at: '2026-12-09T09:00:00Z',
  reported_at: '2026-12-09T09:41:00Z',
  observed_at: '2026-12-09T09:41:00Z',
  ordering_provider: 'TECH01^检验科',
  patient_class: 'O',
  visit_no: 'V20261209007',
  bed_no: '12床',
} as const;

/** 拼一个 HL7 段：数组第 0 项是 1 号字段 */
function hl7(name: string, fields: string[]): string {
  return [name, ...fields].join('|');
}

/** 形态 A · HL7 v2.5.1 `ORU^R01`（MSH-1 即分隔符本身，单独拼） */
export const HL7_MESSAGE = [
  'MSH|^~\\&|BC-6800^1.0.0|AULAB^A|CHLAB^LAB|ANL^HIS|20261209094100||ORU^R01|CONF0001|P|2.5.1',
  hl7('PID', ['', '', 'PID-8842^^^HOSP^A', '', '示例^脱敏', '', '19900101', 'M']),
  hl7('PV1', [
    '1',
    'O',
    '住院^普通病区^12病室^12床',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    'V20261209007',
  ]),
  hl7('ORC', [
    'RE',
    SPECIMEN.order_no,
    SPECIMEN.specimen_no,
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    SPECIMEN.ordering_provider,
  ]),
  hl7('OBR', [
    '1',
    SPECIMEN.order_no,
    SPECIMEN.specimen_no,
    'K^血钾^L',
    '',
    '',
    '20261209085500',
    '',
    '',
    '',
    '',
    '',
    '',
    '20261209090000',
    '',
    SPECIMEN.ordering_provider,
    '',
    '',
    '',
    '',
    '',
    '20261209094100',
    '',
    '',
    'F',
  ]),
  hl7('OBX', [
    '1',
    'NM',
    'K^血钾^L',
    '',
    '5.4',
    'mmol/L',
    '3.9-6.1',
    'N',
    '',
    '',
    'F',
    '',
    '',
    '20261209094100',
  ]),
].join('\r');

/** 形态 B · 仪器导出表（CSV；列名刻意用各家叫法，走别名表映射） */
export const EXPORT_CSV = [
  '标本号,申请单号,仪器号,项目代码,项目名称,结果值,单位,参考区间,异常标志,审核状态,采样时间,收样时间,报告时间,检测时间,患者标识,患者类别,床号,就诊号,开单人',
  'SP-20261209-0007,ORD-20261209-0031,BC-6800,K,血钾,5.4,mmol/L,3.9-6.1,N,已审核,2026-12-09 08:55:00,2026-12-09 09:00:00,2026-12-09 09:41:00,2026-12-09 09:41:00,PID-8842,O,12床,V20261209007,TECH01^检验科',
].join('\n');

/** 形态 C · HIS 只读 HTTP 查询响应（200；行数组挂在 `data` 下） */
export const HIS_HTTP_BODY = JSON.stringify({
  code: 0,
  data: [
    {
      specimen_no: 'SP-20261209-0007',
      order_no: 'ORD-20261209-0031',
      patient_ref: 'PID-8842',
      test_codes: ['K'],
    },
  ],
});

/** 形态 C2 · HIS 只读数据库视图的一行（视图列名大写，项目列按 LAB_SQL_COLUMNS 加进来） */
export const HIS_SQL_COLUMNS = ['SPECIMEN_NO', 'ORDER_NO', 'PATIENT_REF', 'ITEM_CODES'];

export const HIS_SQL_ROWS: Record<string, unknown>[] = [
  {
    SPECIMEN_NO: 'SP-20261209-0007',
    ORDER_NO: 'ORD-20261209-0031',
    PATIENT_REF: 'PID-8842',
    ITEM_CODES: 'K',
  },
];
