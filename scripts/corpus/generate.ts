/**
 * 合成语料生成器：把一批「标本」投影成产品能吃的四种取数形态。
 *
 * 为什么要造这批东西：**真实院内报文、导出表与视图数据本轮拿不到**。
 * 没有原料就没法压测（2000 条要跑多久、内存涨不涨），也没法验证
 * 「同一份样例走四条路产出同一个内部结构」。
 *
 * 但有一条纪律必须守住：
 *
 *   **合成语料不参与通过判定。**
 *   金标准（`tests/gold/`）是人写的，混淆矩阵只跑它。
 *   这批数据只用于**规模压测与鲁棒性观察**（任务 48 / 49 / 56），
 *   拿它的准确率说事就是自证循环。
 *
 * 四种形态与真实接缝一一对应：
 *
 * | 形态 | 产物 | 现场长什么样 |
 * |------|------|--------------|
 * | A | `hl7/oru-messages.*` | 前置机 / 仪器网关推的 ORU^R01 报文 |
 * | B | `filedrop/export-*.csv/xlsx` | 仪器导出表落到共享目录，技术组长拖进窗口 |
 * | C | `his/http-orders.json` | HIS 只读 HTTP 接口 `/api/v1/lab/orders` |
 * | C2 | `his/sql-view-rows.json` | HIS 只读视图 `V_LAB_ORDER` |
 *
 * 同一份标本在四条路里的**业务字段逐字段相等**（来源标记除外），
 * 这样任务 27 的一致性测试在真实规模的语料上同样成立。
 */
import { buildXlsx, createGb18030Encoder, createRng, sha256, type Rng, type XlsxMerge } from './lib.ts';

/* ------------------------------------------------------------------ *
 * 模型
 * ------------------------------------------------------------------ */

/** 一个检验项目（一条结果） */
export interface CorpusResult {
  /** 项目代码 */
  test_code: string;
  /** 项目名称 */
  test_name: string;
  /** 结果值 */
  result_value: string;
  /** 单位 */
  unit: string;
  /** 参考区间 */
  ref_range: string;
  /** 异常标志（H / L / 空） */
  abnormal_flag: string;
  /** 院内叫法的结果状态（已审核 / 待审核 / 已作废） */
  result_status: string;
  /** HL7 口径的结果状态（OBX-11：F / P / X） */
  hl7_status: string;
  /** 是否命中院内危急值清单 */
  critical: boolean;
  /** 危急值方向 */
  critical_side: 'high' | 'low' | null;
}

/** 一份标本 */
export interface CorpusSpecimen {
  /** 序号（0 基） */
  index: number;
  /** 标本号 */
  specimen_no: string;
  /** 申请单号 */
  order_no: string;
  /** 第二张申请单号（歧义标本才有） */
  sibling_order_no: string;
  /** 患者标识（合成） */
  patient_ref: string;
  /** 患者类别（O 门诊 / I 住院） */
  patient_class: string;
  /** 床号 */
  bed_no: string;
  /** 就诊号 */
  visit_no: string;
  /** 仪器号 */
  analyzer_id: string;
  /** 仪器网关送来的发送应用 */
  sending_application: string;
  /** 批次号（同批次重复行靠它认） */
  batch_no: string;
  /** 采样时刻 */
  sampled_at: string;
  /** 收样时刻 */
  received_at: string;
  /** 检测时刻 */
  observed_at: string;
  /** 报告时刻 */
  reported_at: string;
  /** 审核态口径 */
  review_mode: ReviewMode;
  /** 报文里是否先来一条初步结果再更正（P 与 F 并存，生效的是 F） */
  preliminary_then_final: boolean;
  /** 结果 */
  results: CorpusResult[];
  /** 脏数据标记 */
  dirty: string[];
}

/** 审核态口径 */
export type ReviewMode = 'final' | 'preliminary' | 'void' | 'conflict';

/** 生成器入参 */
export interface GenerateCorpusOptions {
  /** 标本数 */
  count: number;
  /** 随机种子 */
  seed: number;
  /** manifest 里的生成时刻（ISO 8601） */
  generatedAt: string;
  /** 语料的业务日期（YYYYMMDD） */
  baseDate: string;
}

/** 一件产物 */
export interface CorpusArtifact {
  /** 相对语料根目录的路径 */
  path: string;
  /** 内容 */
  data: Buffer;
}

/** manifest */
export interface CorpusManifest {
  generator: string;
  version: number;
  seed: number;
  count: number;
  observation_count: number;
  generated_at: string;
  base_date: string;
  content_hash: string;
  determinism_note: string;
  fields: Record<string, string[]>;
  artifacts: Array<{ path: string; bytes: number; sha256: string }>;
  dirty_data: Record<string, number>;
  critical_thresholds: Record<string, string>;
  public_dataset: { status: string; note: string; url?: string; bytes?: number; sha256?: string };
  notes: string[];
  disclaimer: string;
}

/** 生成结果 */
export interface GeneratedCorpus {
  specimens: CorpusSpecimen[];
  artifacts: CorpusArtifact[];
  manifest: CorpusManifest;
}

/* ------------------------------------------------------------------ *
 * 目录与口径
 * ------------------------------------------------------------------ */

/** 检验项目目录（代码 / 名称 / 单位 / 参考区间 / 取值范围 / 小数位） */
interface TestItem {
  code: string;
  name: string;
  unit: string;
  range: string;
  low: number;
  high: number;
  decimals: number;
  /** 危急值阈值（只填院内清单里有的项目，其余留空 —— 不凭空造阈值） */
  criticalLow?: number;
  criticalHigh?: number;
}

/**
 * 项目目录。
 *
 * 危急值阈值**只填 `tests/fixtures/critical-list.csv` 里已有的两项**（血钾 / 白细胞）——
 * 阈值是临床口径，不能由生成器凭空编；其余项目一律不判危急值。
 */
const TEST_ITEMS: readonly TestItem[] = [
  { code: 'K', name: '血钾', unit: 'mmol/L', range: '3.9-6.1', low: 3.9, high: 6.1, decimals: 1, criticalLow: 2.8, criticalHigh: 6.2 },
  { code: 'NA', name: '钠', unit: 'mmol/L', range: '137-147', low: 137, high: 147, decimals: 0 },
  { code: 'CL', name: '氯', unit: 'mmol/L', range: '99-110', low: 99, high: 110, decimals: 0 },
  { code: 'GLU', name: '葡萄糖', unit: 'mmol/L', range: '3.9-6.1', low: 3.9, high: 6.1, decimals: 1 },
  { code: 'CREA', name: '肌酐', unit: 'umol/L', range: '45-84', low: 45, high: 84, decimals: 0 },
  { code: 'CRP', name: 'C反应蛋白', unit: 'mg/L', range: '0-8', low: 0, high: 8, decimals: 1 },
  { code: 'WBC', name: '白细胞', unit: '10^9/L', range: '3.5-9.5', low: 3.5, high: 9.5, decimals: 1, criticalHigh: 30 },
  { code: 'HGB', name: '血红蛋白', unit: 'g/L', range: '115-150', low: 115, high: 150, decimals: 0 },
  { code: 'PLT', name: '血小板', unit: '10^9/L', range: '125-350', low: 125, high: 350, decimals: 0 },
  { code: 'ALT', name: '丙氨酸氨基转移酶', unit: 'U/L', range: '7-40', low: 7, high: 40, decimals: 0 },
];

/** 仪器号（各家仪器网关 / 工作站的编号） */
const ANALYZERS: readonly string[] = ['AU6000', 'AU6800', 'BC6800', 'BS8600'];

/** 病区（住院标本的科室） */
const WARDS: readonly string[] = ['血液内科', '肾内科', '急诊内科', '呼吸内科', '消化内科', '心血管内科'];

/** 开单医生（工号） */
const PROVIDERS: readonly string[] = ['TECH01', 'TECH02', 'TECH03', 'TECH04', 'TECH05', 'TECH06'];

/** 导出表列名（与产品样例一致：仪器导出表的列名各家不同，靠别名表映射） */
const EXPORT_HEADER: readonly string[] = [
  '标本号',
  '申请单号',
  '仪器号',
  '项目代码',
  '项目名称',
  '结果值',
  '单位',
  '参考区间',
  '异常标志',
  '结果状态',
  '采样时间',
  '收样时间',
  '检测时间',
  '报告时间',
  '患者标识',
  '患者类别',
  '床号',
  '就诊号',
  '开单人',
];

/** 生僻字候选：四字节区（补充平面，如 U+20000） */
const RARE_FOUR_BYTE: readonly string[] = ['\u{20000}', '\u{2a6d6}', '\u{2a700}', '\u{3134a}'];
/** 生僻字候选：双字节扩展区（GBK 扩展，如 U+4DAE） */
const RARE_TWO_BYTE: readonly string[] = ['\u{4dae}', '\u{4e59}', '\u{4e5d}'];

/** 导出表标题行（主体那份） */
const MAIN_TITLE = '市第一人民医院检验科检测报告';

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

/** 时间戳（毫秒）→ HL7 / 导出表口径的 14 位数字 */
function stamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace(/[-:T]/g, '');
}

/** 数字按小数位格式化（去掉多余的尾随 0） */
function formatValue(value: number, decimals: number): string {
  return value.toFixed(decimals);
}

/**
 * 拼 HL7 段：字段位用 1 基的字段号定位，缺位留空。
 *
 * **MSH 段特殊**：MSH-1 就是分隔符本身，不占字段位 ——
 * 所以 MSH 从 MSH-2 开始拼（`MSH|^~\&|…`），否则后面的字段位会整体错一位。
 */
function hl7Segment(name: string, fields: Record<number, string>): string {
  const numbers = Object.keys(fields).map(Number);
  const max = numbers.length > 0 ? Math.max(...numbers) : 0;
  const start = name === 'MSH' ? 2 : 1;
  const parts: string[] = [];
  for (let index = start; index <= max; index += 1) parts.push(fields[index] ?? '');
  return `${name}|${parts.join('|')}`;
}

/** CSV 单元格（值里带逗号 / 引号 / 换行时加引号） */
function csvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** CSV 行 */
function csvRow(values: readonly string[]): string {
  return values.map(csvCell).join(',');
}

/** 前导零补齐 */
function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/* ------------------------------------------------------------------ *
 * 标本生成
 * ------------------------------------------------------------------ */

/** 审核态口径的中文结果状态 */
const STATUS_TEXT: Record<ReviewMode, { text: string; hl7: string; order: string }> = {
  final: { text: '已审核', hl7: 'F', order: 'F' },
  preliminary: { text: '待审核', hl7: 'P', order: 'P' },
  void: { text: '无法获得', hl7: 'X', order: 'X' },
  conflict: { text: '已审核', hl7: 'F', order: 'P' },
};

/**
 * 生成一批标本。
 *
 * 时间轴从 `2026-12-09 08:00` 起，每份标本往后推 15 秒 ——
 * 2000 份正好铺满一个工作日（08:00 → 16:20），与「上午回传高峰」的现场口径对得上。
 */
export function generateSpecimens(options: GenerateCorpusOptions): CorpusSpecimen[] {
  const rng = createRng(options.seed);
  const baseMs = Date.UTC(
    Number(options.baseDate.slice(0, 4)),
    Number(options.baseDate.slice(4, 6)) - 1,
    Number(options.baseDate.slice(6, 8)),
    8,
    0,
    0,
  );
  const specimens: CorpusSpecimen[] = [];

  for (let index = 0; index < options.count; index += 1) {
    const serial = index + 1;

    // ---- 脏数据计划（比例写死在这里，manifest 里逐类记数） ----------------
    const reviewMode: ReviewMode = pickReviewMode(rng);
    const hisAmbiguous = rng.bool(0.01);
    const hisLeadingZero = rng.bool(0.01);
    const criticalPlan = rng.bool(0.02);

    const inpatient = rng.bool(0.55);
    const analyzerId = rng.pick(ANALYZERS);
    const bedNo = inpatient ? `${rng.int(1, 48)}床` : '';
    const patientClass = inpatient ? 'I' : 'O';

    // 标本号：前导零标本用 4 位号段（老系统条码就是这么短）
    const specimenNo = hisLeadingZero
      ? `LAB${options.baseDate}${pad(serial % 10000, 4)}`
      : `LAB${options.baseDate}${pad(serial, 6)}`;
    const orderNo = `ORD${options.baseDate}${pad(serial, 6)}`;
    const siblingOrderNo = hisAmbiguous ? `${orderNo}-2` : '';

    const sampledMs = baseMs + index * 15_000;
    const receivedMs = sampledMs + (4 + rng.int(0, 6)) * 60_000;
    const observedMs = receivedMs + (25 + rng.int(0, 20)) * 60_000;
    const reportedMs = observedMs + (4 + rng.int(0, 8)) * 60_000;

    const testCount = 1 + (rng.bool(0.45) ? 1 : 0) + (rng.bool(0.18) ? 1 : 0);
    const picked = rng.shuffle([...TEST_ITEMS]).slice(0, testCount);
    // 计划命中危急值的标本：必须真的带上院内清单里有的项目（血钾 / 白细胞），
    // 否则「命中」只是运气 —— 语料里就要看得见这条线
    if (criticalPlan && !picked.some((item) => item.criticalHigh !== undefined)) {
      picked[0] = rng.pick(TEST_ITEMS.filter((item) => item.criticalHigh !== undefined));
    }
    const results: CorpusResult[] = picked.map((item) => buildResult(rng, item, criticalPlan));

    // 审核态口径落到每条结果上：导出表的「结果状态」列与报文的 OBX-11 必须同口径，
    // 否则两条取数路对同一份标本的判定会打架
    const statusText = STATUS_TEXT[reviewMode];
    for (const result of results) {
      result.result_status = statusText.text;
      result.hl7_status = statusText.hl7;
    }

    // 一部分标本先来一条初步结果再更正（报文里 P 与 F 并存，生效的是 F）
    const preliminaryThenFinal = reviewMode === 'final' && rng.bool(0.03);

    const dirty: string[] = [];
    if (reviewMode !== 'final') dirty.push('hl7_review_status_not_final');
    if (reviewMode === 'conflict') dirty.push('hl7_order_status_conflict');
    if (preliminaryThenFinal) dirty.push('hl7_preliminary_then_final');
    if (hisAmbiguous) dirty.push('his_ambiguous_order');
    if (hisLeadingZero) dirty.push('his_leading_zero_mismatch');
    if (results.some((result) => result.critical)) dirty.push('critical_hit');

    specimens.push({
      index,
      specimen_no: specimenNo,
      order_no: orderNo,
      sibling_order_no: siblingOrderNo,
      patient_ref: `TESTP${pad(serial, 5)}`,
      patient_class: patientClass,
      bed_no: bedNo,
      visit_no: `V${options.baseDate}${pad(serial % 100000, 5)}`,
      analyzer_id: analyzerId,
      sending_application: `${analyzerId}^1.0.0`,
      batch_no: `B${options.baseDate}${pad(Math.floor(index / 20) + 1, 4)}`,
      sampled_at: stamp(sampledMs),
      received_at: stamp(receivedMs),
      observed_at: stamp(observedMs),
      reported_at: stamp(reportedMs),
      review_mode: reviewMode,
      preliminary_then_final: preliminaryThenFinal,
      results,
      dirty,
    });
  }

  return specimens;
}

/** 抽审核态口径 */
function pickReviewMode(rng: Rng): ReviewMode {
  const roll = rng.next();
  if (roll < 0.945) return 'final';
  if (roll < 0.975) return 'preliminary';
  if (roll < 0.983) return 'void';
  return 'conflict';
}

/** 造一条结果 */
function buildResult(rng: Rng, item: TestItem, criticalPlan: boolean): CorpusResult {
  const status = STATUS_TEXT.final;
  const hasCritical = criticalPlan && item.criticalHigh !== undefined;
  let value: number;
  let abnormal = '';

  if (hasCritical && item.criticalHigh !== undefined) {
    value = item.criticalHigh + (1 + rng.int(0, 8)) / 10;
    abnormal = 'H';
  } else if (rng.bool(0.12)) {
    // 轻度异常：刚出参考区间一点点
    if (rng.bool(0.5)) {
      value = item.high + (1 + rng.int(0, 20)) / 10;
      abnormal = 'H';
    } else {
      value = item.low - (1 + rng.int(0, 20)) / 10;
      abnormal = 'L';
    }
  } else {
    value = item.low + rng.next() * (item.high - item.low);
  }

  const critical = hasCritical && value >= (item.criticalHigh as number);

  return {
    test_code: item.code,
    test_name: item.name,
    result_value: formatValue(value, item.decimals),
    unit: item.unit,
    ref_range: item.range,
    abnormal_flag: abnormal,
    result_status: status.text,
    hl7_status: status.hl7,
    critical,
    critical_side: critical ? 'high' : null,
  };
}

/* ------------------------------------------------------------------ *
 * 形态 A：HL7 ORU^R01
 * ------------------------------------------------------------------ */

/**
 * 造一条 ORU^R01 报文。
 *
 * 现场真相（这条决定了报文长什么样）：
 *   - SPM 段一半仪器不给 —— 不给就靠 OBR-7 / OBR-14 降级取时间；
 *   - 同一个项目先来一条 P 再来一条 F（初步结果后更正）；
 *   - 偶尔夹着 NTE（产品认识但不用）与 ZZZ（自定义段）。
 */
export function buildOruMessage(specimen: CorpusSpecimen, rng: Rng): string {
  const status = STATUS_TEXT[specimen.review_mode];
  const segments: string[] = [];

  segments.push(
    hl7Segment('MSH', {
      2: '^~\\&',
      3: specimen.sending_application,
      4: 'AULAB^A',
      5: 'CHLAB^LAB',
      6: 'ANL^HIS',
      7: specimen.reported_at,
      9: 'ORU^R01',
      10: `MSG${pad(specimen.index + 1, 6)}`,
      11: 'P',
      12: '2.5.1',
    }),
  );

  segments.push(
    hl7Segment('PID', {
      3: `${specimen.patient_ref}^^^HOSP^A`,
      5: `测试患者${pad(specimen.index + 1, 5)}`,
      7: `19${pad(60 + (specimen.index % 40), 2)}${pad(1 + (specimen.index % 12), 2)}${pad(1 + (specimen.index % 28), 2)}`,
      8: specimen.index % 2 === 0 ? 'M' : 'F',
      11: `${specimen.patient_class}^^^HOSP^A`,
    }),
  );

  const location =
    specimen.patient_class === 'I'
      ? `${rng.pick(WARDS)}病区^3楼^2病室^${specimen.bed_no}`
      : `门诊^1诊^3诊室^`;
  segments.push(
    hl7Segment('PV1', {
      1: '1',
      2: specimen.patient_class,
      3: location,
      19: specimen.visit_no,
    }),
  );

  segments.push(
    hl7Segment('ORC', {
      1: 'RE',
      2: specimen.order_no,
      3: specimen.specimen_no,
      16: `${rng.pick(PROVIDERS)}^检验科`,
    }),
  );

  // 一半报文带 SPM（另一半靠 OBR-7 / OBR-14 降级）
  if (rng.bool(0.5)) {
    segments.push(
      hl7Segment('SPM', {
        1: '1',
        2: specimen.specimen_no,
        17: specimen.sampled_at,
        18: specimen.received_at,
      }),
    );
  }

  const first = specimen.results[0];
  if (!first) return segments.join('\r');

  segments.push(
    hl7Segment('OBR', {
      1: '1',
      2: specimen.order_no,
      3: specimen.specimen_no,
      4: `${first.test_code}^${first.test_name}`,
      7: specimen.sampled_at,
      14: specimen.received_at,
      16: `${rng.pick(PROVIDERS)}^检验科`,
      22: specimen.reported_at,
      25: status.order,
    }),
  );

  let obxIndex = 0;
  for (const result of specimen.results) {
    // 「先初步、后更正」的标本：同一个项目先来一条 P，再来一条 F，生效的是 F
    if (specimen.preliminary_then_final && obxIndex === 0) {
      obxIndex += 1;
      segments.push(
        hl7Segment('OBX', {
          1: String(obxIndex),
          2: 'NM',
          3: `${result.test_code}^${result.test_name}`,
          5: result.result_value,
          6: result.unit,
          7: result.ref_range,
          8: result.abnormal_flag,
          11: 'P',
          14: specimen.observed_at,
        }),
      );
    }
    obxIndex += 1;
    segments.push(
      hl7Segment('OBX', {
        1: String(obxIndex),
        2: 'NM',
        3: `${result.test_code}^${result.test_name}`,
        5: result.result_value,
        6: result.unit,
        7: result.ref_range,
        8: result.abnormal_flag,
        11: result.hl7_status,
        14: specimen.observed_at,
      }),
    );
  }

  // 偶尔夹一段备注（NTE）与一段自定义段（ZZZ）
  if (rng.bool(0.05)) {
    segments.push(hl7Segment('NTE', { 1: '1', 3: '仪器复测后更正，以最终结果为准' }));
  }
  if (rng.bool(0.02)) {
    segments.push(hl7Segment('ZZZ', { 1: '1', 2: '信息科自建段', 3: '本产品不消费' }));
  }

  return segments.join('\r');
}

/* ------------------------------------------------------------------ *
 * 形态 B：仪器导出表
 * ------------------------------------------------------------------ */

/** 一行导出表（列序与 EXPORT_HEADER 一致） */
export function exportRow(specimen: CorpusSpecimen, result: CorpusResult): string[] {
  return [
    specimen.specimen_no,
    specimen.order_no,
    specimen.analyzer_id,
    result.test_code,
    result.test_name,
    result.result_value,
    result.unit,
    result.ref_range,
    result.abnormal_flag,
    result.result_status,
    specimen.sampled_at,
    specimen.received_at,
    specimen.observed_at,
    specimen.reported_at,
    specimen.patient_ref,
    specimen.patient_class,
    specimen.bed_no,
    specimen.visit_no,
    'TECH01',
  ];
}

/** 导出表正文行（标本 × 项目） */
export function exportRows(specimens: readonly CorpusSpecimen[]): string[][] {
  const rows: string[][] = [];
  for (const specimen of specimens) {
    for (const result of specimen.results) rows.push(exportRow(specimen, result));
  }
  return rows;
}

/** 主体导出表（CSV）：标题行 + 表头行 + 正文，UTF-8 带 BOM，CRLF */
export function buildExportCsv(options: {
  title: string;
  header: readonly string[];
  rows: readonly string[][];
  bom?: boolean;
}): Buffer {
  const lines = [csvRow([options.title]), csvRow([...options.header]), ...options.rows.map(csvRow)];
  const text = `${lines.join('\r\n')}\r\n`;
  const body = Buffer.from(text, 'utf8');
  return options.bom === false ? body : Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]);
}

/* ------------------------------------------------------------------ *
 * 生成主体
 * ------------------------------------------------------------------ */

/** 生成语料（标本 + 产物 + manifest） */
export function generateCorpus(options: GenerateCorpusOptions): GeneratedCorpus {
  const rng = createRng(options.seed);
  const specimens = generateSpecimens(options);
  const artifacts: CorpusArtifact[] = [];
  /** 脏数据条数：统一在最后按「标本级 + 文件级」两处口径统计 */
  const dirtyCounter: Record<string, number> = {};

  const bump = (key: string, by = 1): void => {
    dirtyCounter[key] = (dirtyCounter[key] ?? 0) + by;
  };

  // ---- 形态 A：HL7 报文集 --------------------------------------------------
  const messages: string[] = [];
  for (const specimen of specimens) {
    const message = buildOruMessage(specimen, rng);
    messages.push(message);
  }
  // 每条报文一行（机器好读）；.hl7 是批文件（现场前置机导出的就是这个样子）
  artifacts.push({
    path: 'hl7/oru-messages.jsonl',
    data: Buffer.from(`${messages.map((line) => JSON.stringify({ message: line })).join('\n')}\n`, 'utf8'),
  });
  artifacts.push({
    path: 'hl7/oru-messages.hl7',
    data: Buffer.from(`${messages.join('\r\r')}\r`, 'utf8'),
  });

  // ---- 形态 B：仪器导出表 --------------------------------------------------
  const mainRows = exportRows(specimens);
  artifacts.push({
    path: 'filedrop/export-main.csv',
    data: buildExportCsv({ title: MAIN_TITLE, header: EXPORT_HEADER, rows: mainRows }),
  });

  // xlsx 版：标题行合并、标本号竖着合并（一份标本多个项目）
  // 合并区里只有锚点格有值，其余留空 —— 这正是 Excel 合并单元格的样子，
  // 产品读 xlsx 时会把锚点值按合并区填满（与真实导出表的行为一致）
  const sheetDataRows: string[][] = [];
  const merges: XlsxMerge[] = [{ row1: 1, col1: 1, row2: 1, col2: EXPORT_HEADER.length }];
  let sheetRow = 3;
  for (const specimen of specimens) {
    const count = specimen.results.length;
    for (let offset = 0; offset < count; offset += 1) {
      const row = [...(mainRows[sheetRow - 3 + offset] as string[])];
      if (offset > 0) row[0] = '';
      sheetDataRows.push(row);
    }
    if (count > 1) {
      merges.push({ row1: sheetRow, col1: 1, row2: sheetRow + count - 1, col2: 1 });
    }
    sheetRow += count;
  }
  const sheetRows: string[][] = [[MAIN_TITLE], [...EXPORT_HEADER], ...sheetDataRows];
  artifacts.push({
    path: 'filedrop/export-main.xlsx',
    data: buildXlsx(sheetRows, { sheetName: '检测报告', merges }),
  });
  bump('multi_header_export', 2);
  bump('merged_cell_export', 1);

  // 脏表：空值 + 脏行 + 同批次重复行
  const dirtyRows = buildDirtyRows(specimens, rng);
  artifacts.push({
    path: 'filedrop/export-dirty.csv',
    data: buildExportCsv({ title: MAIN_TITLE, header: EXPORT_HEADER, rows: dirtyRows.rows }),
  });
  bump('export_null_value', dirtyRows.nullValueRows);
  bump('export_dirty_row', dirtyRows.dirtyRows);
  bump('export_duplicate_row', dirtyRows.duplicateRows);

  // 缺列表：抽掉「结果值」列（产品应当报差集，不猜列）
  const missingIndex = EXPORT_HEADER.indexOf('结果值');
  const missingHeader = EXPORT_HEADER.filter((_, index) => index !== missingIndex);
  const missingRows = mainRows.slice(0, 20).map((row) => row.filter((_, index) => index !== missingIndex));
  artifacts.push({
    path: 'filedrop/export-missing-column.csv',
    data: buildExportCsv({ title: MAIN_TITLE, header: missingHeader, rows: missingRows, bom: false }),
  });
  bump('missing_column_export', 1);

  // GB 系导出表：老仪器导出的字节
  const encoder = createGb18030Encoder();
  const rareTwoByte = RARE_TWO_BYTE.find((char) => encoder.canEncode(char)) ?? '';
  const rareFourByte = RARE_FOUR_BYTE.find((char) => encoder.canEncode(char)) ?? '';

  const gbRows = mainRows.slice(0, 20).map((row) => [...row]);
  const gbHeader = [...EXPORT_HEADER, '申请科室'];
  for (const row of gbRows) row.push('检验科');

  // GBK 版：标题里放双字节扩展字（文件里没有四字节序列 → 产品判成 gbk）
  const gbkTitle = `${rareTwoByte}峰县人民医院检验科检测报告`;
  artifacts.push({
    path: 'filedrop/export-gbk.csv',
    data: encoder.encode(
      `${gbkTitle}\r\n${csvRow(gbHeader)}\r\n${gbRows.map((row) => `${csvRow(row)}\r\n`).join('')}`,
    ),
  });
  bump('gbk_rare_char_export', 1);

  // GB18030 版：标题里放四字节生僻字（文件里有四字节序列 → 产品判成 gb18030）
  const gb18030Title = `${rareFourByte}川县人民医院检验科检测报告`;
  artifacts.push({
    path: 'filedrop/export-gb18030.csv',
    data: encoder.encode(
      `${gb18030Title}\r\n${csvRow(gbHeader)}\r\n${gbRows.map((row) => `${csvRow(row)}\r\n`).join('')}`,
    ),
  });
  bump('gb18030_rare_char_export', 1);

  // ---- 形态 C：HIS 只读 HTTP 响应 ------------------------------------------
  const httpRows: Record<string, Array<Record<string, unknown>>> = {};
  for (const specimen of specimens) {
    const rows: Array<Record<string, unknown>> = [
      {
        specimen_no: hisSpecimenNo(specimen),
        order_no: specimen.order_no,
        patient_ref: specimen.patient_ref,
        test_codes: specimen.results.map((result) => result.test_code),
      },
    ];
    if (specimen.sibling_order_no) {
      rows.push({
        specimen_no: hisSpecimenNo(specimen),
        order_no: specimen.sibling_order_no,
        patient_ref: specimen.patient_ref,
        test_codes: specimen.results.map((result) => result.test_code),
      });
    }
    httpRows[specimen.specimen_no] = rows;
  }
  artifacts.push({
    path: 'his/http-orders.json',
    data: Buffer.from(
      `${JSON.stringify(
        {
          base_url_example: 'https://his.internal.example',
          path: '/api/v1/lab/orders',
          query: '?specimen_no=<标本号>',
          responses: httpRows,
        },
        null,
        2,
      )}\n`,
      'utf8',
    ),
  });

  // ---- 形态 C2：HIS 只读视图行 --------------------------------------------
  const sqlRows: Record<string, Array<Record<string, unknown>>> = {};
  for (const specimen of specimens) {
    const rows: Array<Record<string, unknown>> = [
      {
        SPECIMEN_NO: hisSpecimenNo(specimen),
        ORDER_NO: specimen.order_no,
        PATIENT_REF: specimen.patient_ref,
        ITEM_CODES: specimen.results.map((result) => result.test_code).join(','),
      },
    ];
    if (specimen.sibling_order_no) {
      rows.push({
        SPECIMEN_NO: hisSpecimenNo(specimen),
        ORDER_NO: specimen.sibling_order_no,
        PATIENT_REF: specimen.patient_ref,
        ITEM_CODES: specimen.results.map((result) => result.test_code).join(','),
      });
    }
    sqlRows[specimen.specimen_no] = rows;
  }
  artifacts.push({
    path: 'his/sql-view-rows.json',
    data: Buffer.from(
      `${JSON.stringify(
        {
          view: 'V_LAB_ORDER',
          column_map: {
            SPECIMEN_NO: 'specimen_no',
            ORDER_NO: 'order_no',
            PATIENT_REF: 'patient_ref',
          },
          responses: sqlRows,
        },
        null,
        2,
      )}\n`,
      'utf8',
    ),
  });

  // ---- 语料索引（便于压测脚本按标本取用） ---------------------------------
  const indexLines = specimens.map((specimen) =>
    JSON.stringify({
      specimen_no: specimen.specimen_no,
      order_no: specimen.order_no,
      analyzer_id: specimen.analyzer_id,
      batch_no: specimen.batch_no,
      review_mode: specimen.review_mode,
      critical: specimen.results.some((result) => result.critical),
      test_codes: specimen.results.map((result) => result.test_code),
      dirty: specimen.dirty,
    }),
  );
  artifacts.push({
    path: 'specimens.jsonl',
    data: Buffer.from(`${indexLines.join('\n')}\n`, 'utf8'),
  });

  // ---- manifest ------------------------------------------------------------
  const observationCount = specimens.reduce((sum, specimen) => sum + specimen.results.length, 0);
  // ---- 脏数据条数（标本级逐类统计 + 文件级各计一次） ----------------------
  const countBy = (kind: string): number =>
    specimens.filter((specimen) => specimen.dirty.includes(kind)).length;
  const criticalHits = countBy('critical_hit');
  dirtyCounter['hl7_review_status_not_final'] = countBy('hl7_review_status_not_final');
  dirtyCounter['hl7_order_status_conflict'] = countBy('hl7_order_status_conflict');
  dirtyCounter['hl7_preliminary_then_final'] = countBy('hl7_preliminary_then_final');
  dirtyCounter['his_ambiguous_order'] = countBy('his_ambiguous_order');
  dirtyCounter['his_leading_zero_mismatch'] = countBy('his_leading_zero_mismatch');
  dirtyCounter['critical_hit'] = criticalHits;
  dirtyCounter['critical_miss'] = specimens.length - criticalHits;

  const artifactEntries = artifacts
    .map((artifact) => ({
      path: artifact.path,
      bytes: artifact.data.length,
      sha256: sha256(artifact.data),
    }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

  const contentHash = sha256(
    artifactEntries.map((entry) => `${entry.path}:${entry.sha256}`).join('\n'),
  );

  const manifest: CorpusManifest = {
    generator: 'gen-corpus',
    version: 1,
    seed: options.seed,
    count: specimens.length,
    observation_count: observationCount,
    generated_at: options.generatedAt,
    base_date: options.baseDate,
    content_hash: contentHash,
    determinism_note:
      '同 seed 的两次运行产物逐字节一致；manifest 里的 generated_at 是生成时刻（可用 --now 固定），其余字段与 content_hash 不随运行时刻变化。',
    fields: {
      hl7: [
        'MSH-2', 'MSH-3', 'MSH-4', 'MSH-5', 'MSH-6', 'MSH-7', 'MSH-9', 'MSH-10', 'MSH-11', 'MSH-12',
        'PID-3', 'PID-5', 'PID-7', 'PID-8', 'PID-11',
        'PV1-1', 'PV1-2', 'PV1-3', 'PV1-19',
        'ORC-1', 'ORC-2', 'ORC-3', 'ORC-16',
        'SPM-1', 'SPM-2', 'SPM-17', 'SPM-18',
        'OBR-1', 'OBR-2', 'OBR-3', 'OBR-4', 'OBR-7', 'OBR-14', 'OBR-16', 'OBR-22', 'OBR-25',
        'OBX-1', 'OBX-2', 'OBX-3', 'OBX-5', 'OBX-6', 'OBX-7', 'OBX-8', 'OBX-11', 'OBX-14',
      ],
      filedrop: [...EXPORT_HEADER, '申请科室'],
      his_http: ['specimen_no', 'order_no', 'patient_ref', 'test_codes'],
      his_sql: ['SPECIMEN_NO', 'ORDER_NO', 'PATIENT_REF', 'ITEM_CODES'],
    },
    artifacts: artifactEntries,
    dirty_data: Object.fromEntries(Object.entries(dirtyCounter).sort(([a], [b]) => (a < b ? -1 : 1))),
    critical_thresholds: {
      K: '危急值清单 v2026-03（tests/fixtures/critical-list.csv）：下限 2.8 / 上限 6.2 mmol/L',
      WBC: '危急值清单 v2026-03（tests/fixtures/critical-list.csv）：上限 30 10^9/L',
    },
    public_dataset: {
      status: 'skipped',
      note: '默认不拉公网数据集：生成过程零网络依赖，断网也能跑出完整语料。',
    },
    notes: [
      '主体导出表（export-main.csv / .xlsx）与 HL7 报文**逐字段一致** —— 同一份标本在两条取数路上的业务字段相等，便于对拍。',
      '空值、脏行与同批次重复行集中在 export-dirty.csv，不混进主体表，避免对拍时两边对不上。',
      '危急值阈值只取 tests/fixtures/critical-list.csv 里已有的两项（血钾 / 白细胞），不凭空造临床阈值。',
      '生成过程零公网依赖：可选的公开数据集拉取拉不到就提示一句并继续用本地合成语料。',
    ],
    disclaimer:
      '本目录是**合成语料**，不是真实院内数据：标本号、患者标识、机构名均为编造，不参与通过判定（金标准只认 tests/gold/ 的人工标注）。',
  };

  return { specimens, artifacts, manifest };
}

/** HIS 侧回写的标本号（前导零标本会被 HIS 吃掉前导零 —— 这是现场最常见的坑） */
function hisSpecimenNo(specimen: CorpusSpecimen): string {
  if (!specimen.dirty.includes('his_leading_zero_mismatch')) return specimen.specimen_no;
  return specimen.specimen_no.replace(/0+(?=\d)/, '');
}

/** 造一张脏表：空值 + 脏行 + 同批次重复行 */
function buildDirtyRows(
  specimens: readonly CorpusSpecimen[],
  rng: Rng,
): { rows: string[][]; nullValueRows: number; dirtyRows: number; duplicateRows: number } {
  const rows: string[][] = [];
  let nullValueRows = 0;
  let dirtyRows = 0;
  let duplicateRows = 0;

  const pool = specimens.slice(0, 120);
  for (const specimen of pool) {
    const result = specimen.results[0];
    if (!result) continue;
    const row = exportRow(specimen, result);

    // 空值：结果值留空 / 异常标志留空
    if (rng.bool(0.2)) {
      row[5] = '';
      nullValueRows += 1;
    }
    if (rng.bool(0.3)) row[8] = '';
    rows.push(row);

    // 同批次重复行：同一份导出被导了两遍
    if (rng.bool(0.25)) {
      rows.push([...row]);
      duplicateRows += 1;
    }

    // 脏行：缺标本号的行、Excel 备注行、空行
    const roll = rng.next();
    if (roll < 0.08) {
      const broken = [...row];
      broken[0] = '';
      rows.push(broken);
      dirtyRows += 1;
    } else if (roll < 0.14) {
      rows.push(['备注：本页以下为补录数据']);
      dirtyRows += 1;
    } else if (roll < 0.2) {
      rows.push([]);
      dirtyRows += 1;
    }
  }

  return { rows, nullValueRows, dirtyRows, duplicateRows };
}
