/**
 * 落盘前的患者标识剥离 —— 实现层的最后一道闸。
 *
 * 为什么要有这一层：
 *
 * - **患者标识只在内存里有用**。三元绑定（标本号 ↔ 申请单号 ↔ 患者标识）
 *   必须拿着患者标识才能核对；但它一旦落进事件流、异常清单、交接班摘要、
 *   运行日志或模型审计，就会顺着这些产物进早交班、进周质控会、进科室微信群 ——
 *   那就是患者明细外流。
 * - **剥离必须发生在实现层，不是导出层**。只在导出层过滤，等于赌「每个出口
 *   都记得过滤」；出口一多（清单 / 摘要 / 日志 / 审计 / 将来新增的导出）
 *   就必然漏一个。所以本模块把剥离放在**唯一的落盘边界**（事件流仓储）上：
 *   调用方声明哪些值是患者标识，落盘前统一剥掉，剥完再断言。
 *
 * 两道动作，缺一不可：
 *
 * 1. **剥字段**：键名是患者标识（`patient_ref` / `姓名` / `住院号` …）的字段
 *    直接不落盘 —— 白名单本来也拦得住，这里再兜一层底，
 *    免得将来有人给某个事件类型误加了患者字段；
 * 2. **隐值**：值是患者标识的字符串（`PT-0105` 出现在一句人话里）按值替换成
 *    「（患者标识已隐去）」—— 字段过滤管得住「键叫 patient_ref」，
 *    管不住「值是 PT-0105 出现在一句人话里」。
 */
import { assertNoPatientIdentifiers, redactPatientValues } from './allowlist.ts';

/**
 * 患者标识字段名（归一化后**精确**匹配）。
 *
 * 精确匹配是刻意的：`test_name` / `step_name` 这类合法键不能被 `name` 误伤，
 * 而 `patient_ref` / `patientRef` / `PATIENT_REF` 三种写法必须一网打尽，
 * 所以比对前先归一化（去下划线、连字符与空格，转小写）。
 */
export const PATIENT_IDENTIFIER_KEYS: readonly string[] = [
  // 报文与接口里的患者标识字段
  'patient_ref',
  'patient_name',
  'patient_id',
  'patient_no',
  // 通用姓名字段（精确匹配，不误伤 test_name / step_name）
  'name',
  '姓名',
  '患者姓名',
  '病人姓名',
  // 院内常见的中文患者标识列名
  '住院号',
  '住院病案号',
  '病历号',
  '身份证',
  '身份证号',
  // 英文写法
  'id_card',
  'idcard',
  'inpatient_no',
  'outpatient_no',
];

/** 键名归一化：去下划线、连字符与空格后转小写 */
function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[_\-\s]/g, '');
}

const NORMALIZED_PATIENT_KEYS: readonly string[] = PATIENT_IDENTIFIER_KEYS.map(normalizeKey);

/**
 * 键名是否属于患者标识。
 *
 * 精确匹配（归一化后）：`test_name` 不是患者标识，`patientRef` 是。
 */
export function isPatientIdentifierKey(key: string): boolean {
  return NORMALIZED_PATIENT_KEYS.includes(normalizeKey(key));
}

/**
 * 参与「按值隐去」的最小长度。
 *
 * 短于 4 位的值**不参与**按值隐去，两个原因：
 *
 * 1. 一两个字符的片段会命中整段文字里的普通词（`K`、`AB`），
 *    换完之后证据句就没法看了 —— 这种值本来也不构成可识别明细；
 * 2. 短的纯数字值会误伤无关数字（时间戳里的 `12`、床号 `12`），
 *    把无关字段改坏，比留着一个两位的号更糟。
 */
export const PATIENT_VALUE_MIN_LENGTH = 4;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 递归剥离患者标识：**字段**直接不落盘，**值**替换成占位文案。
 *
 * 递归到底：证据锚点、来源标记这类嵌套结构里同样可能藏患者标识，
 * 只处理顶层等于给嵌套留了后门。
 *
 * 本函数**不抛错**（纯剥离）：抛不抛由调用方决定 ——
 * 事件流仓储选择「剥完再断言」，导出层选择「命中即拒绝导出」。
 */
export function stripPatientIdentifiers<T>(value: T, patientValues: readonly string[] = []): T {
  const values = patientValues.filter((item) => item.trim().length >= PATIENT_VALUE_MIN_LENGTH);

  if (typeof value === 'string') {
    return redactPatientValues(value, values) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripPatientIdentifiers(item, values)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (isPatientIdentifierKey(key)) continue;
      out[key] = stripPatientIdentifiers(item, values);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * 落盘前的统一闸：**剥离 → 断言**。
 *
 * 断言用 `assertNoPatientIdentifiers`：剥完还剩患者标识就抛错 ——
 * 宁可让这次落盘失败，也不让带患者明细的产物落到本机磁盘上。
 *
 * 与 `stripPatientIdentifiers` 的分工：前者是「剥完再说」，后者是「剥完还脏就停」。
 */
export function persistableRecord<T extends Record<string, unknown>>(
  record: T,
  patientValues: readonly string[] = [],
): T {
  const stripped = stripPatientIdentifiers(record, patientValues) as Record<string, unknown>;
  assertNoPatientIdentifiers(stripped);
  return stripped as T;
}
