/**
 * 仪器导出表的列名别名表。
 *
 * 现场真相：同一份「检验结果导出表」，甲机器叫「标本号」、乙机器叫「样本编号」、
 * 丙机器叫「SampleID」、工作站导出来的又叫「标本条码」—— 字段含义一样，叫法全不一样。
 *
 * 本产品**不猜列**：列名对不上就报差集（缺哪几列、都是哪些名字），
 * 让信息科去要一份列名说明，而不是让程序「差不多取一个」——
 * 取错列的后果是标本号取成申请单号，后面每一步都错。
 *
 * 别名表是**配置**，不是硬编码散落：厂家换列名时改这一张表即可。
 */

/** 内部标准列（四条取数路最终都对齐到这一组） */
export const STANDARD_COLUMNS = [
  'specimen_no',
  'order_no',
  'analyzer_id',
  'test_code',
  'test_name',
  'result_value',
  'unit',
  'ref_range',
  'abnormal_flag',
  'result_status',
  'sampled_at',
  'received_at',
  'reported_at',
  'observed_at',
  'patient_ref',
  'patient_class',
  'bed_no',
  'visit_no',
  'ordering_provider',
] as const;

export type StandardColumn = (typeof STANDARD_COLUMNS)[number];

/** 必需列：缺任何一列都做不出可回传的观测，直接报差集 */
export const REQUIRED_COLUMNS: readonly StandardColumn[] = [
  'specimen_no',
  'test_code',
  'result_value',
  'result_status',
];

/**
 * 标准列的院内叫法。
 *
 * 缺列提示给的是「结果状态」这样的中文列名，不是 `result_status` 这样的内部标识 ——
 * 信息科拿着这张差集去要列名说明，看得懂。
 */
export const STANDARD_COLUMN_LABELS: Record<StandardColumn, string> = {
  specimen_no: '标本号',
  order_no: '申请单号',
  analyzer_id: '仪器号',
  test_code: '项目代码',
  test_name: '项目名称',
  result_value: '结果值',
  unit: '单位',
  ref_range: '参考区间',
  abnormal_flag: '异常标志',
  result_status: '结果状态',
  sampled_at: '采样时间',
  received_at: '收样时间',
  reported_at: '报告时间',
  observed_at: '检测时间',
  patient_ref: '患者标识',
  patient_class: '患者类别',
  bed_no: '床号',
  visit_no: '就诊号',
  ordering_provider: '开单人',
};

/** 可选列 */
export const OPTIONAL_COLUMNS: readonly StandardColumn[] = STANDARD_COLUMNS.filter(
  (column) => !REQUIRED_COLUMNS.includes(column),
);

/**
 * 列名别名表：标准列 → 各家仪器/工作站的列名写法。
 *
 * 写别名时按「院内人怎么念」来收（标本号 / 样本编号 / 标本条码），
 * 而不是按厂商手册的英文标题。
 */
export const COLUMN_ALIASES: Record<StandardColumn, readonly string[]> = {
  specimen_no: [
    '标本号',
    '标本编号',
    '标本条码',
    '标本条码号',
    '样本编号',
    '样本号',
    '送检标本号',
    '样本条码',
    'specimenno',
    'specimennumber',
    'specimenid',
    'sampleid',
    'sampleno',
    'barcode',
  ],
  order_no: [
    '申请单号',
    '申请单编号',
    '检验申请单号',
    '医嘱号',
    '申请号',
    'orderno',
    'ordernumber',
    'orderid',
    'requestno',
    'requisitionno',
  ],
  analyzer_id: [
    '仪器号',
    '仪器编号',
    '仪器代码',
    '设备号',
    '设备编号',
    '分析仪编号',
    '工作站在编号',
    'analyzerid',
    'analyzerno',
    'analyzer',
    'deviceid',
    'deviceno',
    'instrumentid',
    'modulename',
  ],
  test_code: [
    '项目代码',
    '项目编码',
    '项目编号',
    '检验代码',
    '检测代码',
    '检验项目代码',
    '项目号',
    'testcode',
    'testno',
    'itemcode',
    'itemno',
    'itemid',
    'loinc',
  ],
  test_name: [
    '项目名称',
    '检验项目',
    '项目名',
    '检测项目',
    '项目',
    'testname',
    'itemname',
    'testitem',
    'item',
  ],
  result_value: [
    '结果',
    '结果值',
    '检测结果',
    '检验结果',
    '测定值',
    '检测值',
    '结果值(参考)',
    'result',
    'resultvalue',
    'value',
    'testvalue',
    'observedvalue',
  ],
  unit: ['单位', '计量单位', '参考单位', '结果单位', 'unit', 'units', 'unitname'],
  ref_range: [
    '参考区间',
    '参考范围',
    '参考值',
    '正常范围',
    '参考区间值',
    'refrange',
    'referencerange',
    'reference',
    'refvalue',
    'normalrange',
  ],
  abnormal_flag: [
    '异常标志',
    '异常标记',
    '异常提示',
    '结果标志',
    '是否异常',
    '异常情况',
    'abnormalflag',
    'abnormalflags',
    'flag',
    'hflag',
    'abnormal',
  ],
  result_status: [
    '结果状态',
    '审核状态',
    '结果审核状态',
    '报告状态',
    '状态',
    '审核状态',
    'resultstatus',
    'status',
    'reviewstatus',
    'auditedstatus',
  ],
  sampled_at: [
    '采样时间',
    '采样时刻',
    '采集时间',
    '采集时刻',
    '采样日期',
    '取样时间',
    'specimentime',
    'sampletime',
    'collectedat',
    'collectiontime',
    'collectiondatetime',
  ],
  received_at: [
    '收样时间',
    '接收时间',
    '接收时刻',
    '到达时间',
    '实验室接收时间',
    'receivedat',
    'receivedtime',
    'receivetime',
  ],
  reported_at: [
    '报告时间',
    '报告时刻',
    '审核时间',
    '报告日期',
    '发布时间',
    'reporttime',
    'reportdate',
    'auditedat',
    'reportdatetime',
  ],
  observed_at: [
    '检测时间',
    '检测时刻',
    '测定时间',
    '检验时间',
    '上机时间',
    '分析时间',
    '结果产生时间',
    'testtime',
    'testdate',
    'observedat',
    'analysistime',
    'resulttime',
  ],
  patient_ref: [
    '患者标识',
    '患者编号',
    '患者id',
    '病历号',
    '门诊号',
    '住院号',
    '病人编号',
    'patientid',
    'patientno',
    'pid',
    'mrn',
  ],
  patient_class: [
    '患者类别',
    '病人类别',
    '病人类型',
    '患者类型',
    '门诊住院',
    '就诊类别',
    'patientclass',
    'patienttype',
    'visitclass',
  ],
  bed_no: ['床号', '病床号', '床位号', 'bedno', 'bednumber', 'bed'],
  visit_no: ['就诊号', '就诊流水号', '诊疗号', 'visitno', 'visitnumber', 'encounterid'],
  ordering_provider: [
    '开单人',
    '开单医生',
    '申请医生',
    '送检医生',
    '申请医师',
    '医生姓名',
    'orderingprovider',
    'orderdoctor',
    'doctor',
    'provider',
    'requestingdoctor',
  ],
};

/**
 * 表头归一化：去空白（含全角空格）、去掉装饰性前后缀、统一小写。
 *
 * 现场表头常见形态：`标本号*`、`标本号：`、`  Specimen No `、`标本编号（条码）`
 */
export function normalizeHeader(raw: string): string {
  return String(raw ?? '')
    .replace(/[\s　 ]/g, '')
    .replace(/[：:]/g, '')
    .replace(/[（(].*?[)）]/g, '')
    .replace(/[*＊]/g, '')
    .trim()
    .toLowerCase();
}

/** 别名 → 标准列 的反查表（归一化后） */
function buildAliasIndex(): Map<string, StandardColumn> {
  const index = new Map<string, StandardColumn>();
  for (const column of STANDARD_COLUMNS) {
    for (const alias of COLUMN_ALIASES[column]) {
      const key = normalizeHeader(alias);
      if (!index.has(key)) index.set(key, column);
    }
  }
  return index;
}

const ALIAS_INDEX = buildAliasIndex();

export interface ColumnMatch {
  column: StandardColumn;
  /** 命中的原始表头文本 */
  header: string;
  /** 列下标（0 基） */
  index: number;
  /** 命中方式 */
  via: 'exact' | 'contains';
}

export interface ColumnResolution {
  /** 标准列 → 列下标 */
  mapping: Partial<Record<StandardColumn, number>>;
  /** 命中的列 */
  matched: ColumnMatch[];
  /** 缺的必需列（差集） */
  missing: StandardColumn[];
  /** 表头里认不出来的列名（不影响导入，但要让人看见） */
  unknown_headers: string[];
  /** 同一个标准列被多个表头命中（只取第一个，其余记在这里） */
  duplicate_headers: string[];
}

/**
 * 按表头解析列映射。
 *
 * 两轮匹配：
 *   1. **精确匹配**优先 —— 「结果状态」必须落到结果状态列，不能被「结果」抢走；
 *   2. 精确没命中才做**包含匹配**（「检验结果」→ 结果值），取最长的别名，
 *      且不会抢走别的列已经精确占住的别名。
 */
export function resolveColumns(headers: string[]): ColumnResolution {
  const mapping: Partial<Record<StandardColumn, number>> = {};
  const matched: ColumnMatch[] = [];
  const duplicateHeaders: string[] = [];
  const claimedHeaders = new Set<number>();

  const normalized = headers.map((header) => normalizeHeader(header));

  // ---- 第一轮：精确匹配 ----------------------------------------------------
  normalized.forEach((key, index) => {
    if (!key) return;
    const column = ALIAS_INDEX.get(key);
    if (!column) return;
    if (mapping[column] !== undefined) {
      duplicateHeaders.push(headers[index]);
      return;
    }
    mapping[column] = index;
    matched.push({ column, header: headers[index], index, via: 'exact' });
    claimedHeaders.add(index);
  });

  // ---- 第二轮：包含匹配（只处理第一轮没认领的表头） ------------------------
  normalized.forEach((key, index) => {
    if (!key || claimedHeaders.has(index)) return;
    let best: { column: StandardColumn; aliasLength: number } | null = null;
    for (const column of STANDARD_COLUMNS) {
      if (mapping[column] !== undefined) continue;
      for (const alias of COLUMN_ALIASES[column]) {
        const aliasKey = normalizeHeader(alias);
        if (!aliasKey || aliasKey.length < 2) continue;
        if (!key.includes(aliasKey)) continue;
        // 别名已经是别的列的精确表头时，不许在这里抢
        const owner = ALIAS_INDEX.get(aliasKey);
        if (owner && owner !== column && mapping[owner] !== undefined) continue;
        if (!best || aliasKey.length > best.aliasLength) {
          best = { column, aliasLength: aliasKey.length };
        }
      }
    }
    if (!best) return;
    mapping[best.column] = index;
    matched.push({ column: best.column, header: headers[index], index, via: 'contains' });
    claimedHeaders.add(index);
  });

  const missing = REQUIRED_COLUMNS.filter((column) => mapping[column] === undefined);
  const unknownHeaders = headers.filter(
    (header, index) => !claimedHeaders.has(index) && normalizeHeader(header) !== '',
  );

  return { mapping, matched, missing, unknown_headers: unknownHeaders, duplicate_headers: duplicateHeaders };
}

/** 只算差集：这份表头缺了哪几个必需列 */
export function missingColumns(headers: string[]): StandardColumn[] {
  return resolveColumns(headers).missing;
}
