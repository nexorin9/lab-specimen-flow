/**
 * 产物字段白名单。
 *
 * 异常清单、交接班摘要、运行日志、模型审计记录四类产物都会进早交班与周质控会，
 * 一旦混进姓名、住院号、身份证就是事故。白名单在**实现层**生效（落盘前剥离），
 * 不是只在导出层过滤。
 */

/** 允许落盘的键 */
export const PERSISTED_FIELD_ALLOWLIST = [
  'specimen_no',
  'order_no',
  'test_code',
  'test_name',
  'result_value',
  'unit',
  'ref_range',
  'abnormal_flag',
  'result_status',
  'result_version',
  'state',
  'attempts',
  'verdict',
  'rule_id',
  'reason',
  'error_code',
  'evidence_span',
  'source_kind',
  'source_ref',
  'source_line_ref',
  'waited_seconds',
  'retries',
  'generated_at',
  // 仪器号：清单里按台分组的依据
  'analyzer_id',
  // 失败类别：受控类别名（comm_lost / barcode_mismatch …）
  'error_class',
  // 确认人：危急值双人核对签字的确认人
  'confirmed_by',
  // 回执号：LIS 侧写回回执
  'receipt_no',
  // 幂等键：{标本号}:{结果版本}，重复投递与重启后认位的依据
  'idempotency_key',
  // 重复投递次数：同一幂等键被反复投递了几次（质控岗看重复来源）
  'duplicate_count',
  // 重复投递来源：每次重复到达的出处
  'duplicate_sources',
  // 批次号：去抖合并的批次判定依据（同一批次重复投递才合并）
  'batch_no',
  // 合并次数：同批次同幂等键在合并窗口内被合并了几次
  'merged_count',
  // 差异字段：重复投递内容不一致时逐项列出差在哪个字段
  'differing_fields',
  // 限速上限：每台仪器每窗口最多回传多少条（清单按仪器看水位）
  'throttle_limit',
  // 限速已发条数：当前窗口内已发出的条数
  'throttle_sent',
  // 限速剩余名额：本窗口还剩多少条
  'throttle_remaining',
  // 还要等多久有名额（毫秒）；限并发挡住时为空（时长不可知）
  'retry_after_ms',
  // 挡住放行的闸门：throttle（额度用完）/ concurrency（在途到顶）
  'binding_constraint',
  // 候选数：HIS 查询命中几条申请单（歧义时 ≥2，清单「歧义 + 候选数」那一列）
  'candidate_count',
  // 绑定结论：bound / not_found / ambiguous / unavailable（取数失败与查无此单分得开）
  'binding_status',
  // 绑定是否成立：结论是「绑上了」还是「绑不上」
  'binding_bound',
  // 待确认事项号：逗号分隔（P-01,P-03），指这条判定依赖着哪几项没定的口径
  'pending_item_ids',
  // 待确认口径摘要：人可读的一句话，异常清单上让人知道「这条还欠什么」
  'pending_note',
  // 危急值依据的院内清单版本行：事后回溯「当时按哪一版清单判的」
  'threshold_source',
  // 危急值通知序号：同一份标本的第几次危急值通知（幂等键 {标本号}:{通知序号} 的一部分）
  'notice_seq',
  // 危急值双人核对签字时刻：报出前签的字，事后追「谁在什么时候签的」
  'signed_at',
  // 危急值传递链缺失环节（中文名逗号分隔）：异常清单上让人知道断在哪一环
  'missing_steps',
  // 是否外送标本：外送命中危急值必须有接报记录（R5）
  'outsend',
  // 出站原始响应体（脱敏后）：写回失败时留给厂商工程师的原始凭据
  'raw_body',

  // ---- 运行日志字段（结构化运行日志，一行一条 JSON）------------------------
  // 运行 ID
  'run_id',
  // 事件时刻（ISO 8601）
  'at',
  // 日志级别：info / warn / error
  'level',
  // 日志类别（与事件类型同名，便于按事件筛日志）
  'event',
  // 步骤名（院内具名步骤：收样 / 上机 / 产出与裁决 / 危急值通知 / 回传）
  'step_name',
  // 日志摘要（一行说明）
  'message',

  // ---- 归档记录字段 -------------------------------------------------------
  // 归档终态
  'final_state',
  // 归档总耗时（毫秒）；缺失为 null，**不按 0 计**
  'duration_ms',
  // 重试总次数
  'retries_total',
  // 归档时刻（归档事件发生的时刻）
  'archived_at',
  // 记录写入时刻（记录落盘的时刻，与归档时刻可能相差几毫秒）
  'recorded_at',
  // 归档翻页游标（复合游标，base64 编码）
  'cursor',
  // 归档记录里的完整状态序列（逐条状态变更）
  'state_sequence',

  // ---- 模型调用审计字段（events/model-audit.jsonl，一行一条 JSON）------------
  // 模型名：这次归因是哪个模型给的
  'model',
  // 端点主机名：只留主机名，**不落路径、查询串与凭据**（路径里常带租户号 / 会话标识）
  'endpoint_host',
  // 请求序号：本机第几次模型调用（跨进程按序号续排，用于对账）
  'request_seq',
  // 输入摘要哈希：只落哈希不落原文（厂商告警里可能夹带患者信息）
  'input_digest',
  // 单次调用总耗时（毫秒）
  'elapsed_ms',
  // HTTP 状态码；连接就失败为 null（与「真的是 0」分得开）
  'http_status',
  // 模型输出是否通过结构校验
  'parsed',
  // 输入 token 数；服务端没报为 null
  'prompt_tokens',
  // 输出 token 数；服务端没报为 null
  'completion_tokens',
  // 合计 token 数；服务端没报为 null
  'total_tokens',
  // 归因结论（受控失败类别名，模型给不出时为 unknown）
  'failure_category',
  // 模型侧降级文案（如「未归因（模型不可达）」）；未降级为 null
  'degrade_reason',
] as const;

export type PersistedField = (typeof PERSISTED_FIELD_ALLOWLIST)[number];

/** 禁止落盘的患者可识别字段名（小写比对） */
const FORBIDDEN_KEYS = ['patient_ref', 'patient_name', 'name', '姓名', '住院号', '身份证', 'id_card', 'idcard', 'inpatient_no'];

/** 禁止出现在产物里的值片段（字段名落到中文列名时同样拦得住） */
const FORBIDDEN_VALUE_HINTS = ['patient_ref', '姓名', '住院号', '身份证'];

export class PrivacyViolationError extends Error {
  constructor(key: string) {
    super(`产物出现白名单外或患者可识别字段：${key}`);
    this.name = 'PrivacyViolationError';
  }
}

/** 嵌套检查的最大深度：正常产物两层足够，超出即视为结构异常 */
const MAX_NESTING_DEPTH = 8;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 判断一个键是否允许落盘。
 * 嵌套对象（evidence_span 这类）只要整体命中白名单即放行，其内部字段另行受控。
 */
export function isAllowedField(key: string): boolean {
  return (PERSISTED_FIELD_ALLOWLIST as readonly string[]).includes(key);
}

/**
 * 断言一个待落盘对象不含患者可识别明细。
 * 命中即抛错 —— 宁可让任务失败，也不让带患者明细的产物落盘。
 *
 * **递归**检查嵌套对象与数组：证据句、来源标记这类嵌套结构里同样不能藏患者标识，
 * 只看顶层等于给嵌套留了后门。
 */
export function assertNoPatientIdentifiers(record: Record<string, unknown>, depth = 0): void {
  if (depth > MAX_NESTING_DEPTH) {
    throw new PrivacyViolationError('嵌套层级过深，无法完成患者标识检查');
  }
  for (const [key, value] of Object.entries(record)) {
    // 键名按**精确匹配**判禁：'test_name' 这类合法键不能被 'name' 误伤。
    const lowered = key.toLowerCase();
    if (FORBIDDEN_KEYS.some((bad) => lowered === bad.toLowerCase())) {
      throw new PrivacyViolationError(key);
    }
    if (typeof value === 'string') {
      const loweredValue = value.toLowerCase();
      if (FORBIDDEN_VALUE_HINTS.some((bad) => loweredValue.includes(bad.toLowerCase()))) {
        throw new PrivacyViolationError(`${key}=${value}`);
      }
    } else if (isPlainObject(value)) {
      assertNoPatientIdentifiers(value, depth + 1);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (isPlainObject(item)) {
          assertNoPatientIdentifiers(item, depth + 1);
        } else if (typeof item === 'string') {
          const loweredItem = item.toLowerCase();
          if (FORBIDDEN_VALUE_HINTS.some((bad) => loweredItem.includes(bad.toLowerCase()))) {
            throw new PrivacyViolationError(`[${key}]=${item}`);
          }
        }
      }
    }
  }
}

/**
 * 落盘前剥离患者标识：返回只含白名单键的新对象。
 * 这是实现层的最后一道闸，不依赖调用方自觉。
 */
export function stripToAllowlist<T extends Record<string, unknown>>(record: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (isAllowedField(key)) {
      out[key] = value;
    }
  }
  assertNoPatientIdentifiers(out);
  return out;
}

/**
 * 按允许键集合核对一个对象的键集合。
 *
 * 比对是**逐字**的：出现白名单外的键即失败 ——
 * 悄悄丢掉就没人知道产物少了一列（或者多带了一列），
 * 而「产物少了一列」在交班会上是当场对不上的数。
 */
export function assertKeysWithin(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new PrivacyViolationError(`${label} 出现白名单外字段：${key}`);
    }
  }
}

/**
 * 患者标识值被隐去后的占位文案。
 *
 * 写「已隐去」而不是留空：空串会被读成「这里本来就没有」，
 * 与「有、但不给看」是两回事 —— 交班会上后者必须说得出来。
 */
export const REDACTED_PATIENT_VALUE = '（患者标识已隐去）';

/**
 * 隐去文本里出现的患者标识值。
 *
 * 患者标识值（主索引号 / PID-3）在**内存**里是绑定必需，
 * 但它一旦进了 reason、证据句或原文锚点，就会顺着事件流落盘，
 * 再顺着异常清单进早交班与周质控会 —— 那就是患者明细外流。
 *
 * 这里按**值**替换，而不是按字段名过滤：字段过滤管得住「键叫 patient_ref」，
 * 管不住「值是 PT-0105 出现在一句人话里」。
 */
export function redactPatientValues(text: string, values: readonly string[]): string {
  let out = text;
  for (const raw of values) {
    const value = raw.trim();
    // 少于两个字符的值不替换：一两个字符的片段会命中整段文字里的普通词，
    // 换完之后证据句就没法看了 —— 这种值本来也不构成可识别明细。
    if (value.length < 2) continue;
    out = out.split(raw).join(REDACTED_PATIENT_VALUE);
    if (value !== raw) out = out.split(value).join(REDACTED_PATIENT_VALUE);
  }
  return out;
}

/**
 * 递归隐去对象 / 数组里的患者标识值。
 *
 * 嵌套结构（证据锚点、载荷对象）同样要过一遍 ——
 * 只处理顶层等于给嵌套留了后门。
 */
export function redactPatientIdentifiers<T>(value: T, values: readonly string[]): T {
  if (typeof value === 'string') {
    return redactPatientValues(value, values) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPatientIdentifiers(item, values)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = redactPatientIdentifiers(item, values);
    }
    return out as unknown as T;
  }
  return value;
}
