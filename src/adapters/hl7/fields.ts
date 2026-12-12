/**
 * HL7 v2.5.1 字段位规范表。
 *
 * 字段位号集中在这里，不散落成 magic number；每一处字段位都带
 * 「字段名 / 数据类型 / 院内叫法 / 本产品拿它做什么」，
 * 事后有人问「这条 OBX-8 凭什么算异常标志」时能当场答。
 *
 * ## MSH 段字段序号错位的处理约定
 *
 * HL7 规定 **MSH-1 就是字段分隔符本身**、MSH-2 才是编码字符。
 * 直接把 MSH 段按分隔符切开时，第 0 段是段名、第 1 段是编码字符，
 * 直接按「下标 = 字段号」读会把 MSH-2 读成 MSH-1、把 MSH-3 读成 MSH-2。
 *
 * 本模块统一约定：解析器把 MSH 段重排为
 * `values[0]='MSH'`、`values[1]=分隔符`(=MSH-1)、`values[2]=编码字符`(=MSH-2)、
 * `values[3]` 起为 MSH-3…，
 * 于是**所有段统一满足 `values[n] 即 n 号字段`**，
 * 业务代码读 MSH-9 时不需要任何特判。
 */

export const HL7_VERSION = '2.5.1';

/** 段名 */
export const SEG = {
  MSH: 'MSH',
  PID: 'PID',
  PV1: 'PV1',
  ORC: 'ORC',
  OBR: 'OBR',
  OBX: 'OBX',
  SPM: 'SPM',
} as const;

/** 字段位号常量（业务代码只读常量，不写 magic number） */
export const MSH_FIELD = {
  FIELD_SEPARATOR: 1,
  ENCODING_CHARACTERS: 2,
  SENDING_APPLICATION: 3,
  SENDING_FACILITY: 4,
  RECEIVING_APPLICATION: 5,
  RECEIVING_FACILITY: 6,
  MESSAGE_TYPE: 9,
  MESSAGE_CONTROL_ID: 10,
  PROCESSING_ID: 11,
  VERSION_ID: 12,
} as const;

export const PID_FIELD = {
  PATIENT_IDENTIFIER_LIST: 3,
  PATIENT_NAME: 5,
  DATE_OF_BIRTH: 7,
  PATIENT_SEX: 8,
} as const;

export const PV1_FIELD = {
  PATIENT_CLASS: 2,
  ASSIGNED_PATIENT_LOCATION: 3,
  VISIT_NUMBER: 19,
} as const;

export const ORC_FIELD = {
  ORDER_CONTROL: 1,
  PLACER_ORDER_NUMBER: 2,
  FILLER_ORDER_NUMBER: 3,
  ORDERING_PROVIDER: 16,
} as const;

export const OBR_FIELD = {
  PLACER_ORDER_NUMBER: 2,
  FILLER_ORDER_NUMBER: 3,
  UNIVERSAL_SERVICE_ID: 4,
  OBSERVATION_DATETIME: 7,
  SPECIMEN_RECEIVED_DATETIME: 14,
  ORDERING_PROVIDER: 16,
  RESULTS_REPORT_DATETIME: 22,
  RESULT_STATUS: 25,
} as const;

export const OBX_FIELD = {
  VALUE_TYPE: 2,
  OBSERVATION_IDENTIFIER: 3,
  OBSERVATION_VALUE: 5,
  UNITS: 6,
  REFERENCES_RANGE: 7,
  ABNORMAL_FLAGS: 8,
  STATUS: 11,
  OBSERVATION_DATETIME: 14,
} as const;

export const SPM_FIELD = {
  SPECIMEN_ID: 2,
  SPECIMEN_COLLECTION_DATETIME: 17,
  SPECIMEN_RECEIVED_DATETIME: 18,
} as const;

/** HL7 数据类型（本产品关心的那几种） */
export type Hl7Datatype =
  | 'ST' // 字符串
  | 'ID' // 标识符
  | 'IS' // 数值型字符串
  | 'NM' // 数值
  | 'CE' // 编码元素
  | 'TS' // 时间戳
  | 'CX' // 扩展复合 ID
  | 'XCN' // 人员
  | 'HD' // 机构
  | 'PT' // 处理类型
  | 'MSG' // 消息类型
  | 'DTM' // 日期时间
  | 'EI' // 实体标识
  | 'XPN' // 姓名
  | 'PL' // 地点
  | 'SPE' // 标本
  | 'DR' // 日期范围
  | 'Varies'; // 随值类型而定（OBX-5）

/** 字段位规范条目 */
export interface FieldSpec {
  /** 段名 */
  segment: string;
  /** 字段序号（1 基；MSH-1 为分隔符本身） */
  position: number;
  /** HL7 v2.5.1 字段名 */
  name: string;
  /** 数据类型 */
  datatype: Hl7Datatype;
  /** 院内叫法 */
  label: string;
  /** 本产品拿它做什么 */
  usage: string;
}

function spec(
  segment: string,
  position: number,
  name: string,
  datatype: Hl7Datatype,
  label: string,
  usage: string,
): FieldSpec {
  return { segment, position, name, datatype, label, usage };
}

/**
 * 字段位规范表：段 → 字段序号 → 条目。
 *
 * 覆盖本产品在 ORU^R01 里实际用到的全部字段位；
 * 其余字段位不在表内（表外字段位一律不读，也不猜）。
 */
export const FIELD_SPECS: Record<string, Record<number, FieldSpec>> = {
  MSH: {
    1: spec('MSH', 1, 'Field Separator', 'ST', '字段分隔符', '切段用；本身即 MSH-1，是 MSH 段序号错位的根源'),
    2: spec('MSH', 2, 'Encoding Characters', 'ST', '编码字符', '组件分隔符 / 重复符 / 转义符 / 子组件分隔符，取值随报文走'),
    3: spec('MSH', 3, 'Sending Application', 'HD', '发送应用（仪器）', '取第一个组件作为仪器号（analyzer_id）'),
    4: spec('MSH', 4, 'Sending Facility', 'HD', '发送科室', '仪器号缺失时兜底'),
    5: spec('MSH', 5, 'Receiving Application', 'HD', '接收应用', '本轮不消费，仅留痕'),
    6: spec('MSH', 6, 'Receiving Facility', 'HD', '接收科室', '本轮不消费，仅留痕'),
    9: spec('MSH', 9, 'Message Type', 'MSG', '消息类型', '必须是 ORU^R01，否则拒收该报文'),
    10: spec('MSH', 10, 'Message Control ID', 'ST', '消息控制号', '报文级追踪号'),
    11: spec('MSH', 11, 'Processing ID', 'IS', '处理标识', 'P=生产；用于判断测试报文'),
    12: spec('MSH', 12, 'Version ID', 'ST', '版本号', '本轮接受 2.5.1'),
  },
  PID: {
    3: spec('PID', 3, 'Patient Identifier List', 'CX', '患者标识列表', '取第一个组件作为患者标识；只在内存，落盘前剥离'),
    5: spec('PID', 5, 'Patient Name', 'XPN', '患者姓名', '不读、不落盘（患者可识别明细）'),
    7: spec('PID', 7, 'Date of Birth', 'TS', '出生日期', '不读、不落盘（患者可识别明细）'),
    8: spec('PID', 8, 'Patient Sex', 'IS', '性别', '不读、不落盘（患者可识别明细）'),
  },
  PV1: {
    2: spec('PV1', 2, 'Patient Class', 'IS', '患者类别', '门诊 / 住院等，用于清单分组'),
    3: spec('PV1', 3, 'Assigned Patient Location', 'PL', '住院地点', '取第 4 个组件作床号，仅用于识别「以床号作唯一标识」的违规样例'),
    19: spec('PV1', 19, 'Visit Number', 'CX', '就诊号', '就诊级追踪'),
  },
  ORC: {
    1: spec('ORC', 1, 'Order Control', 'ID', '订单控制码', 'RE=申请 / 采集执行单'),
    2: spec('ORC', 2, 'Placer Order Number', 'EI', '申请单号', '与 OBR-2 交叉核对，不一致即绑定矛盾'),
    3: spec('ORC', 3, 'Filler Order Number', 'EI', '执行单号（标本号）', '与 OBR-3 交叉核对，不一致即绑定矛盾'),
    16: spec('ORC', 16, 'Ordering Provider', 'XCN', '开单人', '留痕，不作唯一标识'),
  },
  OBR: {
    2: spec('OBR', 2, 'Placer Order Number', 'EI', '申请单号', '三元绑定的第二身份查对方式'),
    3: spec('OBR', 3, 'Filler Order Number', 'EI', '执行单号（标本号）', '三元绑定的第一身份查对方式'),
    4: spec('OBR', 4, 'Universal Service ID', 'CE', '检验项目', '缺 OBX-3 时作为项目代码兜底'),
    7: spec('OBR', 7, 'Observation DateTime', 'TS', '观察（采样）时间', 'SPM 缺失时降级取此时间'),
    14: spec('OBR', 14, 'Specimen Received DateTime', 'TS', '收样时间', 'SPM 缺失时降级取此时间'),
    16: spec('OBR', 16, 'Ordering Provider', 'XCN', '开单医师', '留痕，不作唯一标识'),
    22: spec('OBR', 22, 'Results Report DateTime', 'TS', '报告时间', '运行时间轴的结束时刻'),
    25: spec('OBR', 25, 'Result Status', 'ID', '申请单级结果状态', '与 OBX-11 交叉核对，矛盾即拒判'),
  },
  OBX: {
    2: spec('OBX', 2, 'Value Type', 'ID', '值类型', 'NM=数值 / ST=字符串 / SN=结构化数值'),
    3: spec('OBX', 3, 'Observation Identifier', 'CE', '观察项目代码', '取第一个组件作为项目代码，第二个组件作项目名'),
    5: spec('OBX', 5, 'Observation Value', 'Varies', '结果值', '含重复符时按多值展开（同一项目多次测量）'),
    6: spec('OBX', 6, 'Units', 'CE', '单位', '与参考区间一起进异常清单'),
    7: spec('OBX', 7, 'References Range', 'ST', '参考区间', '与结果值一起进异常清单'),
    8: spec('OBX', 8, 'Abnormal Flags', 'IS', '异常标志', 'H=偏高 / L=偏低 / N=正常 / HH / LL 等'),
    11: spec('OBX', 11, 'Status', 'ID', '结果状态', 'F=已审核 / C=更正 / P=初步；仅 F、C 可回传'),
    14: spec('OBX', 14, 'Observation DateTime', 'TS', '观察（检测）时间', '检测时刻'),
  },
  SPM: {
    2: spec('SPM', 2, 'Specimen ID', 'SPE', '标本号', '标本号首选来源（SPM → OBR-3 → ORC-3 逐级降级）'),
    17: spec('SPM', 17, 'Specimen Collection DateTime', 'DR', '采集时间', '采样时刻首选来源'),
    18: spec('SPM', 18, 'Specimen Received DateTime', 'TS', '收样时间', '收样时刻首选来源'),
  },
};

/** 取某个字段位的规范条目；表外字段位返回 undefined（不猜、不编） */
export function fieldSpec(segment: string, position: number): FieldSpec | undefined {
  return FIELD_SPECS[segment]?.[position];
}

/** 取某段已登记的全部字段位（按序号升序） */
export function fieldSpecList(segment: string): FieldSpec[] {
  const table = FIELD_SPECS[segment];
  if (!table) return [];
  return Object.keys(table)
    .map((key) => Number(key))
    .sort((a, b) => a - b)
    .map((position) => table[position] as FieldSpec);
}

/** HL7 结果状态取值（OBX-11 / OBR-25 口径） */
export const RESULT_STATUS = {
  /** Preliminary：初步结果，未审核 */
  PRELIMINARY: 'P',
  /** Final：已审核最终结果 */
  FINAL: 'F',
  /** Corrected：已审核更正结果 */
  CORRECTED: 'C',
  /** Cannot be obtained：无法获得 */
  CANNOT_BE_OBTAINED: 'X',
  /** Deleted：作废 */
  DELETED: 'D',
} as const;

/** 可进入回传队列的结果状态 */
export const RETURNABLE_STATUSES: readonly string[] = [RESULT_STATUS.FINAL, RESULT_STATUS.CORRECTED];

/** ORU^R01 消息类型 */
export const MESSAGE_TYPE_ORU_R01 = 'ORU^R01';

/** 标准编码字符：组件分隔符 ^、重复符 ~、转义符 \、子组件分隔符 & */
export const STANDARD_ENCODING_CHARS = '^~\\&';

/** 编码字符的四个位置（MSH-2 内的次序，固定不变） */
export const ENCODING_CHAR_POSITION = {
  COMPONENT: 0,
  REPETITION: 1,
  ESCAPE: 2,
  SUBCOMPONENT: 3,
} as const;

export type EncodingCharName = keyof typeof ENCODING_CHAR_POSITION;
