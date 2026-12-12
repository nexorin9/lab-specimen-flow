/**
 * 错误码真源。
 *
 * 取数适配层与判定内核共用同一份错误码：
 * - **适配层**做报文级校验（审核态不一致、字段缺失、报文截断）；
 * - **判定内核**做业务级裁决（绑定、身份查对、危急值）。
 *
 * 两层共用同一批码，《标本流转异常清单》按码聚合时不必再做一层映射，
 * 也避免同一个问题在两层各起一个名字、聚不出来。
 */

/** 判定内核 / 适配层共用的业务错误码 */
export const ERROR_CODES = {
  /** 只有床号可查对，缺第二种身份标识 */
  BIND_BED_AS_IDENTITY: 'BIND_BED_AS_IDENTITY',
  /** 缺标本号 */
  BIND_SPECIMEN_MISSING: 'BIND_SPECIMEN_MISSING',
  /** 缺申请单号（身份查对方式不足两种） */
  BIND_ORDER_MISSING: 'BIND_ORDER_MISSING',
  /** 标本号在 OBR 与 ORC 之间不一致 */
  BIND_SPECIMEN_CONFLICT: 'BIND_SPECIMEN_CONFLICT',
  /** 申请单号在 OBR 与 ORC 之间不一致 */
  BIND_ORDER_CONFLICT: 'BIND_ORDER_CONFLICT',
  /** 三元绑定中 patient_ref 冲突：报文 PID-3 与 HIS 查回的患者不是同一人 */
  BIND_PATIENT_CONFLICT: 'BIND_PATIENT_CONFLICT',
  /** 三元绑定缺 patient_ref：报文与 HIS 行都没有患者标识 */
  BIND_PATIENT_MISSING: 'BIND_PATIENT_MISSING',
  /** 同一标本号命中多条申请单：绑定不唯一，判歧义 */
  BIND_ORDER_AMBIGUOUS: 'BIND_ORDER_AMBIGUOUS',
  /** 按标本号在 HIS 查不到对应申请单 */
  BIND_ORDER_NOT_FOUND: 'BIND_ORDER_NOT_FOUND',
  /** 条码格式不合规（含混入非法字符、号段不属于本院） */
  BIND_SPECIMEN_FORMAT_INVALID: 'BIND_SPECIMEN_FORMAT_INVALID',
  /** 条码长度超出本院上限 */
  BIND_SPECIMEN_LENGTH_EXCEEDED: 'BIND_SPECIMEN_LENGTH_EXCEEDED',
  /** 身份标识去重后不足两种（申请单号与标本号填成了同一个号） */
  BIND_SINGLE_IDENTITY_ONLY: 'BIND_SINGLE_IDENTITY_ONLY',
  /** 回报项目不在申请单项目上 */
  BIND_TEST_NOT_ON_ORDER: 'BIND_TEST_NOT_ON_ORDER',
  /** 回报项目代码不在院内项目字典内 */
  BIND_TEST_CODE_UNKNOWN: 'BIND_TEST_CODE_UNKNOWN',
  /** 结果状态不是已审核态 */
  RESULT_NOT_FINAL: 'RESULT_NOT_FINAL',
  /** OBR-25 与 OBX-11 互相矛盾 */
  RESULT_STATUS_CONFLICT: 'RESULT_STATUS_CONFLICT',
  /** 结果值为空：状态写成 F 也只是一张空报告，不能当已审核结果回传 */
  RESULT_VALUE_MISSING: 'RESULT_VALUE_MISSING',
  /** 结果不唯一：同一标本同一项目出现两条已审核结果（最终态与最终态），无法判定哪条有效 */
  RESULT_NOT_UNIQUE: 'RESULT_NOT_UNIQUE',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/**
 * 危急值判定错误码。
 *
 * 单独一族：危急值这一支的失败原因与绑定、审核态**不是同一件事**，
 * 清单按码聚合时要能一眼分开「绑不上」「没审核」「危急值判不了」。
 *
 * 危急值这一族最要紧的一条是 `THRESHOLD_SOURCE_MISSING`：
 * **没有院内清单就不出危急值判定**，也不按经验阈值猜 —— 猜出来的阈值
 * 会让人以为这条已经按本院口径判过了。
 */
export const CRITICAL_ERROR_CODES = {
  /** 阈值来源缺失：院内危急值清单读不到 / 解析不了 / 没覆盖这个项目 */
  THRESHOLD_SOURCE_MISSING: 'CRITICAL_THRESHOLD_SOURCE_MISSING',
  /** 结果值不是数值：与阈值无从比较 */
  VALUE_NOT_NUMERIC: 'CRITICAL_VALUE_NOT_NUMERIC',
  /** 结果单位与清单单位不一致：两个口径的数不能直接比 */
  UNIT_MISMATCH: 'CRITICAL_UNIT_MISMATCH',
  /** 仪器已标危急（HH/LL）但院内清单未命中：两套口径打架 */
  FLAG_LIST_MISMATCH: 'CRITICAL_FLAG_LIST_MISMATCH',
  /** 命中危急值但双人核对签字尚未完成 */
  SIGNOFF_PENDING: 'CRITICAL_SIGNOFF_PENDING',
  /** 危急值传递链缺环节：判出 / 通知 / 渠道 / 接报时刻 / 接报人 / 最终状态 */
  TRACE_INCOMPLETE: 'CRITICAL_TRACE_INCOMPLETE',
  /** 危急值传递链时序倒挂：环节都在，但接报早于通知之类 —— 齐而不通，同样不可追溯 */
  TRACE_ORDER_VIOLATION: 'CRITICAL_TRACE_ORDER_VIOLATION',
  /** 外送标本命中危急值但没有接报记录 */
  OUTSEND_RECEIPT_MISSING: 'CRITICAL_OUTSEND_RECEIPT_MISSING',
} as const;

export type CriticalErrorCode = (typeof CRITICAL_ERROR_CODES)[keyof typeof CRITICAL_ERROR_CODES];

/**
 * 失败归因错误码（模型出站那一条腿）。
 *
 * 归因判不出来时**不许编一个类别**，也不许因为归因不了就静默把标本放过去 ——
 * 归因失败本身就是要人看的事。
 */
export const ATTRIBUTION_ERROR_CODES = {
  /** 告警文本映射不到受控失败类别 */
  UNRESOLVED: 'ATTRIBUTION_UNRESOLVED',
  /** 告警是型号专属语义，但本次运行缺仪器型号上下文 */
  ANALYZER_CONTEXT_MISSING: 'ATTRIBUTION_ANALYZER_CONTEXT_MISSING',
} as const;

export type AttributionErrorCode = (typeof ATTRIBUTION_ERROR_CODES)[keyof typeof ATTRIBUTION_ERROR_CODES];

/**
 * 出站写回错误码（写回 LIS / 危急值通知这一条腿）。
 *
 * 这一族码的分类口径与院内处置口径一一对应 ——
 * **4xx 是配置错**（改配置 / 找信息科，重试没用）、**5xx 与网络错是服务问题**（退避重试）、
 * **协议错**（LIS 回了但格式不对，要人看）。分错类的代价是组长对着一条 4xx
 * 等了三次退避才发现该改的是配置。
 */
export const OUTBOUND_ERROR_CODES = {
  /** 关键配置缺失：LAB_LIS_BASE_URL 或 LAB_LIS_API_KEY 没配 */
  CONFIG_MISSING: 'OUTBOUND_CONFIG_MISSING',
  /** 连接失败 / 网络错（可重试） */
  NETWORK_ERROR: 'OUTBOUND_NETWORK_ERROR',
  /** 请求超时（可重试） */
  TIMEOUT: 'OUTBOUND_TIMEOUT',
  /** 4xx：请求本身不对（配置错 / 字段不被接受），重试无意义 */
  CLIENT_ERROR: 'OUTBOUND_CLIENT_ERROR',
  /** 5xx：LIS 侧服务异常，可退避重试 */
  SERVER_ERROR: 'OUTBOUND_SERVER_ERROR',
  /** 响应不是 JSON / 结构对不上：协议错 */
  RESPONSE_INVALID: 'OUTBOUND_RESPONSE_INVALID',
  /** 响应缺 receipt_no：LIS 回了但没给回执号，**不算写回成功** */
  RECEIPT_MISSING: 'OUTBOUND_RECEIPT_MISSING',
  /** 重试超次仍未成功：转「待人工处理」 */
  RETRY_EXHAUSTED: 'OUTBOUND_RETRY_EXHAUSTED',
} as const;

export type OutboundErrorCode = (typeof OUTBOUND_ERROR_CODES)[keyof typeof OUTBOUND_ERROR_CODES];

/**
 * 出站失败的归类（异常清单「失败类别」列的分色依据）。
 *
 * - `config`：改配置才能好，**不重试**；
 * - `network` / `timeout` / `server`：服务侧问题，**退避重试**；
 * - `client`：请求本身不对，**不重试**；
 * - `protocol`：LIS 回了但说的不是这个协议，**不重试**，要人看；
 * - `receipt`：回了但没给回执号，**不重试**，要人核对 LIS 侧。
 */
export type OutboundErrorClass = 'config' | 'network' | 'timeout' | 'client' | 'server' | 'protocol' | 'receipt';

/** 出站错误码元信息：中文说明 + 归类 + 是否值得重试 */
export const OUTBOUND_ERROR_CODE_META: Record<
  OutboundErrorCode,
  { label: string; category: string; error_class: OutboundErrorClass; retryable: boolean }
> = {
  [OUTBOUND_ERROR_CODES.CONFIG_MISSING]: { label: '缺出站配置', category: '配置', error_class: 'config', retryable: false },
  [OUTBOUND_ERROR_CODES.NETWORK_ERROR]: { label: '连接失败', category: '网络', error_class: 'network', retryable: true },
  [OUTBOUND_ERROR_CODES.TIMEOUT]: { label: '请求超时', category: '网络', error_class: 'timeout', retryable: true },
  [OUTBOUND_ERROR_CODES.CLIENT_ERROR]: { label: '请求被拒', category: '请求', error_class: 'client', retryable: false },
  [OUTBOUND_ERROR_CODES.SERVER_ERROR]: { label: 'LIS 服务异常', category: '服务', error_class: 'server', retryable: true },
  [OUTBOUND_ERROR_CODES.RESPONSE_INVALID]: { label: '响应格式不对', category: '协议', error_class: 'protocol', retryable: false },
  [OUTBOUND_ERROR_CODES.RECEIPT_MISSING]: { label: '缺回执号', category: '回执', error_class: 'receipt', retryable: false },
  [OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED]: { label: '重试超次', category: '重试', error_class: 'server', retryable: false },
};

/**
 * 出站失败的**分色**（异常清单「失败类别」列的口径）。
 *
 * 分色只回答一件事：**这条失败该找谁、该不该再试**。
 * 组长的处置动作就三档：
 *
 * 1. **配置错**（4xx 请求被拒 / 缺出站配置）：找信息科改配置，**重试没有意义**；
 * 2. **服务异常**（5xx）：LIS 那边在抖，**值得退避重试**；
 * 3. **网络错**（连接失败 / 超时）：链路问题，**值得退避重试**；
 * 4. **待人工核对**（缺回执号 / 响应格式不对）：LIS 回了但说的不是这个协议，
 *    重试也不一定好，要人拿原始响应体去对。
 *
 * 前三档就是任务书里点的「4xx / 5xx / 网络错三类分色」；第四档单列，
 * 是因为「回了但没给回执号」既不是配置错也不是服务异常 ——
 * 混进任何一档都会让人做出错的处置动作。
 */
export const FAILURE_BUCKETS = {
  /** 4xx 请求被拒 / 缺出站配置：改配置才能好，不重试 */
  CONFIG: 'config',
  /** 5xx 服务异常：退避重试 */
  SERVICE: 'service',
  /** 网络错 / 超时：退避重试 */
  NETWORK: 'network',
  /** 缺回执号 / 协议错：要人拿原始响应体去对，不重试 */
  MANUAL: 'manual',
} as const;

export type FailureBucketKey = (typeof FAILURE_BUCKETS)[keyof typeof FAILURE_BUCKETS];

/** 分色元信息：中文名 + 色值令牌 + 是否值得重试 + 处置方 + 处置建议 */
export const FAILURE_BUCKET_META: Record<
  FailureBucketKey,
  {
    /** 清单上显示的中文名 */
    label: string;
    /** 分色令牌名（界面按它取色，不在代码里写死颜色） */
    token: string;
    /** 是否值得重试 */
    retryable: boolean;
    /** 处置方：这条失败该找谁 */
    owner: string;
    /** 处置建议（一句话，进交接班摘要） */
    hint: string;
  }
> = {
  [FAILURE_BUCKETS.CONFIG]: {
    label: '配置错',
    token: '--failure-config',
    retryable: false,
    owner: '信息科',
    hint: 'LIS 拒收了这次写回，请信息科核对写回地址、凭据与字段规范，改完再重放。',
  },
  [FAILURE_BUCKETS.SERVICE]: {
    label: '服务异常',
    token: '--failure-service',
    retryable: true,
    owner: '厂商 / 信息科',
    hint: 'LIS 侧服务异常，可退避重放；连续多次请让厂商查服务状态。',
  },
  [FAILURE_BUCKETS.NETWORK]: {
    label: '网络错',
    token: '--failure-network',
    retryable: true,
    owner: '信息科',
    hint: '本机到 LIS 的链路不通（连接失败或超时），确认网络与前置机后重放。',
  },
  [FAILURE_BUCKETS.MANUAL]: {
    label: '待人工核对',
    token: '--failure-manual',
    retryable: false,
    owner: '技术组长',
    hint: 'LIS 回了但没给回执号或响应格式不对，请拿原始响应体与厂商核对后再重放。',
  },
};

/** 失败归类 → 分色 */
const CLASS_TO_BUCKET: Record<string, FailureBucketKey> = {
  config: FAILURE_BUCKETS.CONFIG,
  client: FAILURE_BUCKETS.CONFIG,
  server: FAILURE_BUCKETS.SERVICE,
  network: FAILURE_BUCKETS.NETWORK,
  timeout: FAILURE_BUCKETS.NETWORK,
  receipt: FAILURE_BUCKETS.MANUAL,
  protocol: FAILURE_BUCKETS.MANUAL,
};

/** 错误码 → 分色（归类缺失时的兜底） */
const CODE_TO_BUCKET: Record<string, FailureBucketKey> = {
  [OUTBOUND_ERROR_CODES.CONFIG_MISSING]: FAILURE_BUCKETS.CONFIG,
  [OUTBOUND_ERROR_CODES.CLIENT_ERROR]: FAILURE_BUCKETS.CONFIG,
  [OUTBOUND_ERROR_CODES.SERVER_ERROR]: FAILURE_BUCKETS.SERVICE,
  [OUTBOUND_ERROR_CODES.NETWORK_ERROR]: FAILURE_BUCKETS.NETWORK,
  [OUTBOUND_ERROR_CODES.TIMEOUT]: FAILURE_BUCKETS.NETWORK,
  [OUTBOUND_ERROR_CODES.RESPONSE_INVALID]: FAILURE_BUCKETS.MANUAL,
  [OUTBOUND_ERROR_CODES.RECEIPT_MISSING]: FAILURE_BUCKETS.MANUAL,
  // 重试超次本身不带信息量，归类由 error_class 决定；这里给服务异常的兜底
  [OUTBOUND_ERROR_CODES.RETRY_EXHAUSTED]: FAILURE_BUCKETS.SERVICE,
};

/**
 * 由错误码与失败归类推出分色。
 *
 * **优先看归类**：重试超次（`OUTBOUND_RETRY_EXHAUSTED`）既可能来自 5xx
 * 也可能来自网络错，只看错误码会分错色 —— 分错色的代价是组长对着一条网络错
 * 去改配置。
 */
export function failureBucketOf(
  errorCode: string | null | undefined,
  errorClass?: string | null,
): FailureBucketKey {
  if (errorClass) {
    const byClass = CLASS_TO_BUCKET[errorClass];
    if (byClass) return byClass;
  }
  if (errorCode) {
    const byCode = CODE_TO_BUCKET[errorCode];
    if (byCode) return byCode;
  }
  return FAILURE_BUCKETS.MANUAL;
}

/**
 * 重放（人工处理队列里单条重发）的错误码。
 *
 * 单独一族的理由：重放失败与写回失败是两件事 ——
 * 写回失败是「LIS 那边怎么了」，重放被拒是「这条现在还不该重发」，
 * 混在一族里，组长分不清「该找厂商」还是「该找自己」。
 */
export const REPLAY_ERROR_CODES = {
  /** 幂等键为空 */
  KEY_MISSING: 'OUTBOUND_REPLAY_KEY_MISSING',
  /** 按幂等键找不到对应的运行 */
  NOT_FOUND: 'OUTBOUND_REPLAY_NOT_FOUND',
  /** 该运行不在「待人工处理」态：不该重放 */
  STATE_INVALID: 'OUTBOUND_REPLAY_STATE_INVALID',
  /** 没有留存的写回请求体：无从重放 */
  NO_PENDING_REQUEST: 'OUTBOUND_REPLAY_NO_PENDING_REQUEST',
  /** 前置条件不满足（状态机门禁拒绝）：不外发 */
  BLOCKED: 'OUTBOUND_REPLAY_BLOCKED',
} as const;

export type ReplayErrorCode = (typeof REPLAY_ERROR_CODES)[keyof typeof REPLAY_ERROR_CODES];

/** 重放错误码元信息 */
export const REPLAY_ERROR_CODE_META: Record<
  ReplayErrorCode,
  { label: string; category: string; retryable: boolean }
> = {
  [REPLAY_ERROR_CODES.KEY_MISSING]: { label: '缺幂等键', category: '重放', retryable: false },
  [REPLAY_ERROR_CODES.NOT_FOUND]: { label: '找不到该条目', category: '重放', retryable: false },
  [REPLAY_ERROR_CODES.STATE_INVALID]: { label: '状态不该重放', category: '重放', retryable: false },
  [REPLAY_ERROR_CODES.NO_PENDING_REQUEST]: { label: '没有留存请求体', category: '重放', retryable: false },
  [REPLAY_ERROR_CODES.BLOCKED]: { label: '前置条件不满足', category: '重放', retryable: false },
};

/**
 * 步骤层错误码（运行引擎的具名步骤这一层）。
 *
 * 单独一族的理由：出站写回那族码说的是「LIS 那边怎么了」，
 * 步骤层这族码说的是「这一步本身怎么了」——
 * 重试超次、压根不该重试、失败没留证据、步骤顺序不对。
 * 混在一族里，组长分不清「是 LIS 拒了」还是「是我们这一步跑错了」。
 */
export const STEP_ERROR_CODES = {
  /** 重试超次仍未成功：转「待人工处理」，绝不本地标成功 */
  RETRY_EXHAUSTED: 'STEP_RETRY_EXHAUSTED',
  /** 失败归类不可重试（配置错 / 请求被拒 / 协议错 / 业务不通过）：重试没有意义 */
  NOT_RETRYABLE: 'STEP_NOT_RETRYABLE',
  /** 步骤失败但没留下证据句：转待人工处理时状态机要求带归因 */
  EVIDENCE_MISSING: 'STEP_EVIDENCE_MISSING',
  /** 抛出的错误未归类：不猜，按不可重试处理 */
  UNCLASSIFIED: 'STEP_UNCLASSIFIED',
  /** 步骤顺序非法：当前状态不是这一步的起点，不执行、不静默改数据 */
  ORDER_VIOLATION: 'STEP_ORDER_VIOLATION',
} as const;

export type StepErrorCode = (typeof STEP_ERROR_CODES)[keyof typeof STEP_ERROR_CODES];

/** 步骤层错误码元信息：中文说明 + 归类（清单按归类聚合） */
export const STEP_ERROR_CODE_META: Record<StepErrorCode, { label: string; category: string }> = {
  [STEP_ERROR_CODES.RETRY_EXHAUSTED]: { label: '重试超次', category: '重试' },
  [STEP_ERROR_CODES.NOT_RETRYABLE]: { label: '不该重试', category: '重试' },
  [STEP_ERROR_CODES.EVIDENCE_MISSING]: { label: '失败缺证据句', category: '留痕' },
  [STEP_ERROR_CODES.UNCLASSIFIED]: { label: '错误未归类', category: '留痕' },
  [STEP_ERROR_CODES.ORDER_VIOLATION]: { label: '步骤顺序不对', category: '编排' },
};

/**
 * 失败归因模型网关的错误码。
 *
 * 单独一族：模型这条腿的失败原因与 LIS 写回、与判定内核都不是同一件事。
 * 清单按码聚合时要能一眼分开「LIS 写回失败」「判不出结果」「归因模型没给出答案」——
 * 三者的处置完全不同（改配置 / 找科室核对 / 等模型或转人工）。
 *
 * 处置口径：
 * - `config`：端点或模型名没配，改配置才能好，**不重试**；
 * - `network` / `timeout` / `server`：服务端侧问题，**退避重试**；
 * - `client`：请求本身被拒（4xx），**不重试**；
 * - `protocol`：端点回了但说的不是这个协议（响应结构不对 / content 非 JSON / 结构校验不过），**不重试**，要人看；
 * - `privacy`：待归因的原始材料里混进了患者标识，**不发出去**。
 */
export const MODEL_ERROR_CODES = {
  /** 关键配置缺失：MODEL_BASE_URL 或 MODEL_NAME 没配 */
  CONFIG_MISSING: 'MODEL_CONFIG_MISSING',
  /** 连接失败 / 网络错 */
  NETWORK_ERROR: 'MODEL_NETWORK_ERROR',
  /** 请求超时 */
  TIMEOUT: 'MODEL_TIMEOUT',
  /** 4xx：请求被端点拒绝（凭据不对、模型名不存在、限流） */
  CLIENT_ERROR: 'MODEL_CLIENT_ERROR',
  /** 5xx：端点侧服务异常 */
  SERVER_ERROR: 'MODEL_SERVER_ERROR',
  /** 响应结构不对：不是 OpenAI-compatible 约定（choices 缺失 / content 非 JSON） */
  RESPONSE_INVALID: 'MODEL_RESPONSE_INVALID',
  /** 模型输出未通过 JSON Schema 校验（字段缺失 / 类型不对 / 类别不在受控枚举内） */
  SCHEMA_INVALID: 'MODEL_SCHEMA_INVALID',
  /** 待归因材料里混进了患者可识别字段，拒绝发往模型端点 */
  PRIVACY_VIOLATION: 'MODEL_PRIVACY_VIOLATION',
} as const;

export type ModelErrorCode = (typeof MODEL_ERROR_CODES)[keyof typeof MODEL_ERROR_CODES];

/** 模型网关失败的归类（清单「失败类别」列的分色依据） */
export type ModelErrorClass = 'config' | 'network' | 'timeout' | 'client' | 'server' | 'protocol' | 'privacy';

/** 模型网关错误码元信息：中文说明 + 归类 + 是否值得重试 */
export const MODEL_ERROR_CODE_META: Record<
  ModelErrorCode,
  { label: string; category: string; error_class: ModelErrorClass; retryable: boolean }
> = {
  [MODEL_ERROR_CODES.CONFIG_MISSING]: { label: '缺模型配置', category: '配置', error_class: 'config', retryable: false },
  [MODEL_ERROR_CODES.NETWORK_ERROR]: { label: '连接失败', category: '网络', error_class: 'network', retryable: true },
  [MODEL_ERROR_CODES.TIMEOUT]: { label: '请求超时', category: '网络', error_class: 'timeout', retryable: true },
  [MODEL_ERROR_CODES.CLIENT_ERROR]: { label: '请求被拒', category: '请求', error_class: 'client', retryable: false },
  [MODEL_ERROR_CODES.SERVER_ERROR]: { label: '模型服务异常', category: '服务', error_class: 'server', retryable: true },
  [MODEL_ERROR_CODES.RESPONSE_INVALID]: { label: '响应格式不对', category: '协议', error_class: 'protocol', retryable: false },
  [MODEL_ERROR_CODES.SCHEMA_INVALID]: { label: '输出未过结构校验', category: '协议', error_class: 'protocol', retryable: false },
  [MODEL_ERROR_CODES.PRIVACY_VIOLATION]: { label: '材料含患者标识', category: '合规', error_class: 'privacy', retryable: false },
};

/**
 * 模型降级层的错误码。
 *
 * 这一族记的不是「模型为什么没给出答案」（那是 `MODEL_ERROR_CODES`），
 * 而是「降级路径自己有没有守住规矩」——
 *
 * - `OUTPUT_NOT_A_SIGNOFF`：模型输出被当成了推进凭据（归因只是元信息）；
 * - `PIPELINE_BLOCKED`：模型这一腿挂了却把整条流水线带停；
 * - `STATE_ADVANCED`：降级路径推进了业务状态。
 *
 * 正常运行时这三个码一个都不该出现；它们是**内部一致性校验**用的 ——
 * 一旦出现，说明有人把归因结果接到了状态推进上，必须当场拦下。
 */
export const MODEL_DEGRADE_ERROR_CODES = {
  /** 模型输出不得作为需人工确认状态的推进凭据（危急值待确认只能由双人签字解除） */
  OUTPUT_NOT_A_SIGNOFF: 'MODEL_DEGRADE_OUTPUT_NOT_A_SIGNOFF',
  /** 降级路径不得阻塞流水线 */
  PIPELINE_BLOCKED: 'MODEL_DEGRADE_PIPELINE_BLOCKED',
  /** 降级路径不得推进业务状态 */
  STATE_ADVANCED: 'MODEL_DEGRADE_STATE_ADVANCED',
} as const;

export type ModelDegradeErrorCode = (typeof MODEL_DEGRADE_ERROR_CODES)[keyof typeof MODEL_DEGRADE_ERROR_CODES];

/** 模型降级层错误码元信息：中文说明 + 归类 */
export const MODEL_DEGRADE_ERROR_CODE_META: Record<ModelDegradeErrorCode, { label: string; category: string }> = {
  [MODEL_DEGRADE_ERROR_CODES.OUTPUT_NOT_A_SIGNOFF]: {
    label: '模型输出不是签字凭据',
    category: '人工确认',
  },
  [MODEL_DEGRADE_ERROR_CODES.PIPELINE_BLOCKED]: {
    label: '降级路径阻塞了流水线',
    category: '流水线',
  },
  [MODEL_DEGRADE_ERROR_CODES.STATE_ADVANCED]: {
    label: '降级路径推进了业务状态',
    category: '状态',
  },
};

/**
 * 配置层错误码。
 *
 * 配置这一族的失败原因与「数据对不上」「报文解析不了」都不是同一件事：
 * 《标本流转异常清单》按码聚合时要能一眼分开「配置没填对」（信息科改配置）
 * 与「标本有问题」（检验科核标本）。两者的处置人根本不是同一个岗位，
 * 混在一类里就等于让信息科去追标本。
 */
export const CONFIG_ERROR_CODES = {
  /** 关键配置缺失：写回 LIS 的端点或凭据没配 —— 主路径不可用 */
  REQUIRED_MISSING: 'CONFIG_REQUIRED_MISSING',
  /** 取值非法：写了但写错了（超时填成非数字、端口越界、绑了非本机地址） */
  VALUE_INVALID: 'CONFIG_VALUE_INVALID',
  /** 解析失败：JSON 类取值（视图列名映射）解析不了 */
  PARSE_FAILED: 'CONFIG_PARSE_FAILED',
  /** 能力块不可用：该能力块必需项缺失 */
  CAPABILITY_UNAVAILABLE: 'CONFIG_CAPABILITY_UNAVAILABLE',
} as const;

export type ConfigErrorCode = (typeof CONFIG_ERROR_CODES)[keyof typeof CONFIG_ERROR_CODES];

/** 配置错误码元信息：中文说明 + 归类（供 CLI doctor 与界面「连接配置」页展示） */
export const CONFIG_ERROR_CODE_META: Record<ConfigErrorCode, { label: string; category: string }> = {
  [CONFIG_ERROR_CODES.REQUIRED_MISSING]: { label: '关键配置缺失', category: '缺项' },
  [CONFIG_ERROR_CODES.VALUE_INVALID]: { label: '配置取值非法', category: '取值' },
  [CONFIG_ERROR_CODES.PARSE_FAILED]: { label: '配置解析失败', category: '解析' },
  [CONFIG_ERROR_CODES.CAPABILITY_UNAVAILABLE]: { label: '能力块不可用', category: '能力' },
};

/**
 * 优先级队列错误码（队列流控 · 优先级这一支）。
 *
 * 单独一族的理由：优先级这一支的失败原因与「限并发到顶」「限速到顶」都不是同一件事 ——
 * 限并发 / 限速是**等一会儿就好**（等的是机器槽位与时间窗），
 * 优先级这一支是**压根不该放行**（业务闸门没过）或**放行时取错了东西**（取值非法）。
 * 混在一类里，组长分不清「这条在排队等」和「这条根本不能回传」，
 * 前者不用管，后者必须有人去看。
 */
export const PRIORITY_ERROR_CODES = {
  /** 优先级取值不在受控枚举内：报错，不静默按普通标本处理（危急值可能被降级成普通） */
  INVALID_PRIORITY: 'PRIORITY_INVALID_PRIORITY',
  /** 入队条目不合法（缺运行 ID / 缺标本号） */
  INVALID_ITEM: 'PRIORITY_INVALID_ITEM',
  /** 业务闸门未过：不允许放行（审核态未过 / 危急值未双人核对签字） */
  RELEASE_BLOCKED: 'PRIORITY_RELEASE_BLOCKED',
} as const;

export type PriorityErrorCode = (typeof PRIORITY_ERROR_CODES)[keyof typeof PRIORITY_ERROR_CODES];

/** 优先级队列错误码元信息：中文说明 + 归类（清单按归类聚合） */
export const PRIORITY_ERROR_CODE_META: Record<PriorityErrorCode, { label: string; category: string }> = {
  [PRIORITY_ERROR_CODES.INVALID_PRIORITY]: { label: '优先级取值非法', category: '取值' },
  [PRIORITY_ERROR_CODES.INVALID_ITEM]: { label: '入队条目不合法', category: '取值' },
  [PRIORITY_ERROR_CODES.RELEASE_BLOCKED]: { label: '业务闸门未过不放行', category: '闸门' },
};

/**
 * 去抖合并错误码（队列流控 · 去抖这一支）。
 *
 * 单独一族的理由：去抖这一支的失败原因与「限并发到顶」「限速到顶」都不是同一件事 ——
 * 限并发 / 限速是**等一会儿就好**，去抖这一支是**这份投递本身有问题**：
 * 缺字段（说得清是哪个字段缺）、窗口配错（配置问题）、
 * 或者**同一批次同一份内容投递了两次却内容不一样**（真问题，要人核对）。
 * 最后这一条最要紧：把两次内容不同的投递当成重复静默合并掉，
 * 就等于把一次「结果对不上」藏进了系统里。
 */
export const DEBOUNCE_ERROR_CODES = {
  /** 合并窗口配置非法（非整数或 ≤ 0 毫秒） */
  INVALID_WINDOW: 'DEBOUNCE_INVALID_WINDOW',
  /** 入队条目不合法（缺批次号 / 幂等键 / 标本号 / 结果版本 / 运行 ID） */
  INVALID_ITEM: 'DEBOUNCE_INVALID_ITEM',
  /** 内容不一致：窗口内重复投递的内容与首条不同，标「内容不一致待人工核对」 */
  CONTENT_MISMATCH: 'DEBOUNCE_CONTENT_MISMATCH',
} as const;

export type DebounceErrorCode = (typeof DEBOUNCE_ERROR_CODES)[keyof typeof DEBOUNCE_ERROR_CODES];

/** 去抖错误码元信息：中文说明 + 归类（清单按归类聚合） */
export const DEBOUNCE_ERROR_CODE_META: Record<DebounceErrorCode, { label: string; category: string }> = {
  [DEBOUNCE_ERROR_CODES.INVALID_WINDOW]: { label: '合并窗口配置非法', category: '配置' },
  [DEBOUNCE_ERROR_CODES.INVALID_ITEM]: { label: '投递条目不合法', category: '取值' },
  [DEBOUNCE_ERROR_CODES.CONTENT_MISMATCH]: { label: '重复投递内容不一致', category: '核对' },
};

/**
 * 限速错误码（队列流控 · 限速这一支）。
 *
 * 单独一族的理由：限速到顶与「限并发到顶」解除条件不同 ——
 * 限并发到顶是「等在途的那条跑完就好」（事件驱动），
 * 限速到顶是「这个窗口的额度用完了，得等下一个窗口」（墙钟驱动）。
 * 异常清单要能一眼分开这两类「等一等」，否则组长分不清
 * 「机器慢」和「今天这台机器的额度用完了」。
 */
export const THROTTLE_ERROR_CODES = {
  /** 限速上限配置非法（非整数或 < 0；0 表示不限） */
  INVALID_LIMIT: 'THROTTLE_INVALID_LIMIT',
  /** 限速窗口配置非法（非整数或 ≤ 0 毫秒） */
  INVALID_WINDOW: 'THROTTLE_INVALID_WINDOW',
  /** 入参不合法（缺仪器号 / 运行 ID） */
  INVALID_ITEM: 'THROTTLE_INVALID_ITEM',
  /** 本窗口额度已用完：标本转等待，不丢弃 */
  RATE_LIMIT_REACHED: 'THROTTLE_RATE_LIMIT_REACHED',
  /** 退还限速名额时找不到对应记录 */
  REFUND_NOT_FOUND: 'THROTTLE_REFUND_NOT_FOUND',
} as const;

export type ThrottleErrorCode = (typeof THROTTLE_ERROR_CODES)[keyof typeof THROTTLE_ERROR_CODES];

/** 限速错误码元信息：中文说明 + 归类（清单按归类聚合） */
export const THROTTLE_ERROR_CODE_META: Record<ThrottleErrorCode, { label: string; category: string }> = {
  [THROTTLE_ERROR_CODES.INVALID_LIMIT]: { label: '限速上限配置非法', category: '配置' },
  [THROTTLE_ERROR_CODES.INVALID_WINDOW]: { label: '限速窗口配置非法', category: '配置' },
  [THROTTLE_ERROR_CODES.INVALID_ITEM]: { label: '限速入参不合法', category: '取值' },
  [THROTTLE_ERROR_CODES.RATE_LIMIT_REACHED]: { label: '本窗口回传额度已用完', category: '限速' },
  [THROTTLE_ERROR_CODES.REFUND_NOT_FOUND]: { label: '退还限速名额未找到记录', category: '限速' },
};

/** HL7 报文解析错误码 */
export const HL7_ERROR_CODES = {
  /** 报文为空 */
  EMPTY: 'HL7_EMPTY',
  /** 首段不是 MSH */
  NO_MSH: 'HL7_NO_MSH',
  /** MSH-1 字段分隔符非法 */
  BAD_SEPARATOR: 'HL7_BAD_SEPARATOR',
  /** 报文被截断（头不全或末段未终止） */
  TRUNCATED: 'HL7_TRUNCATED',
  /** 消息类型不是 ORU^R01 */
  NOT_ORU: 'HL7_NOT_ORU',
} as const;

export type Hl7ErrorCode = (typeof HL7_ERROR_CODES)[keyof typeof HL7_ERROR_CODES];

/**
 * MLLP 监听错误码（适配层 A′ 的收尾）。
 *
 * 单独一族的理由：这一族码说的是**采集端口自己怎么了** ——
 * 端口被占、连不上、帧没收全、字节解不开。
 * 它与「报文解析不了」（`HL7_ERROR_CODES`）、「绑定不上」（`ERROR_CODES` 的 BIND_*）
 * 都不是同一件事：前者是端口的毛病，中间是报文内容的毛病，后者是标本与申请单对不上。
 * 混在一类里，组长看到一条错根本不知道该找信息科还是找检验科。
 *
 * 处置口径：
 * - `config`：绑了非本机地址 / 端口被占 —— **改配置或停掉占端口的进程**，重试没用；
 * - `network`：连不上 / 超时 —— 前置机那边的问题，可以等它重连；
 * - `frame`：帧没收全 / 帧头前有噪声 —— 这一帧作废，**如实报出来，不当成一条完整结果**；
 * - `protocol`：字节解不开 / 报文解析不了 —— 要人看（多半是编码口径不对）。
 */
export const MLLP_ERROR_CODES = {
  /** 绑了非本机地址：采集口只允许开在本机，直接拒绝 */
  BIND_NOT_LOOPBACK: 'MLLP_BIND_NOT_LOOPBACK',
  /** 绑定失败（端口被占用、无权限等）：错误码按底层 errno 归类 */
  BIND_FAILED: 'MLLP_BIND_FAILED',
  /** 端口已被占用：另一个采集口还开着，或上次进程没退干净 */
  PORT_IN_USE: 'MLLP_PORT_IN_USE',
  /** 连不上采集口（无监听 / 对方拒绝） */
  CONNECTION_REFUSED: 'MLLP_CONNECTION_REFUSED',
  /** 连接采集口超时 */
  CONNECTION_TIMEOUT: 'MLLP_CONNECTION_TIMEOUT',
  /** 帧截断：收到了帧头没收到帧尾（连接中途断了），这一帧作废 */
  FRAME_TRUNCATED: 'MLLP_FRAME_TRUNCATED',
  /** 帧格式不对：帧头之前有噪声字节 */
  FRAME_MALFORMED: 'MLLP_FRAME_MALFORMED',
  /** 字节解不开：既不是合法 UTF-8 也不是合法 GB 系列 */
  DECODE_FAILED: 'MLLP_DECODE_FAILED',
  /** 报文解析失败：帧是完整的，但内容不是本产品能读的报文 */
  PARSE_FAILED: 'MLLP_PARSE_FAILED',
  /** 标本已收到但没推进：进待补传队列，等恢复后按序补传 */
  ADVANCE_DEFERRED: 'MLLP_ADVANCE_DEFERRED',
  /** 待补传队列已满：拒绝再收，避免无限堆积把内存吃光 */
  PENDING_OVERFLOW: 'MLLP_PENDING_OVERFLOW',
} as const;

export type MllpErrorCode = (typeof MLLP_ERROR_CODES)[keyof typeof MLLP_ERROR_CODES];

/** MLLP 错误码归类（清单按归类聚合） */
export type MllpErrorClass = 'config' | 'network' | 'frame' | 'protocol' | 'queue';

/** MLLP 错误码元信息：中文说明 + 归类 */
export const MLLP_ERROR_CODE_META: Record<MllpErrorCode, { label: string; category: string; error_class: MllpErrorClass }> = {
  [MLLP_ERROR_CODES.BIND_NOT_LOOPBACK]: { label: '绑了非本机地址', category: '配置', error_class: 'config' },
  [MLLP_ERROR_CODES.BIND_FAILED]: { label: '采集口绑定失败', category: '配置', error_class: 'config' },
  [MLLP_ERROR_CODES.PORT_IN_USE]: { label: '采集口端口被占用', category: '配置', error_class: 'config' },
  [MLLP_ERROR_CODES.CONNECTION_REFUSED]: { label: '连不上采集口', category: '网络', error_class: 'network' },
  [MLLP_ERROR_CODES.CONNECTION_TIMEOUT]: { label: '连接采集口超时', category: '网络', error_class: 'network' },
  [MLLP_ERROR_CODES.FRAME_TRUNCATED]: { label: '帧截断', category: '帧', error_class: 'frame' },
  [MLLP_ERROR_CODES.FRAME_MALFORMED]: { label: '帧格式不对', category: '帧', error_class: 'frame' },
  [MLLP_ERROR_CODES.DECODE_FAILED]: { label: '字节解不开', category: '协议', error_class: 'protocol' },
  [MLLP_ERROR_CODES.PARSE_FAILED]: { label: '报文解析失败', category: '协议', error_class: 'protocol' },
  [MLLP_ERROR_CODES.ADVANCE_DEFERRED]: { label: '标本未推进已入补传队列', category: '补传', error_class: 'queue' },
  [MLLP_ERROR_CODES.PENDING_OVERFLOW]: { label: '补传队列已满', category: '补传', error_class: 'queue' },
};

/**
 * 文件投递适配层错误码。
 *
 * 仪器导出表这条路的失败大多不是「数据错了」，而是「这份文件这份样」：
 * 读不到、被 Excel 占着、格式不认得、表头对不上。每一类都要能被清单按码聚合，
 * 否则技术组长只会看到一句「导入失败」。
 */
export const FILEDROP_ERROR_CODES = {
  /** 文件读不到（路径错、权限不足） */
  READ_FAILED: 'FILEDROP_READ_FAILED',
  /** 文件被占用（Excel 打开中、别的进程锁着） */
  FILE_BUSY: 'FILEDROP_FILE_BUSY',
  /** 文件格式认不出（既不是 xlsx 也不是 csv） */
  UNKNOWN_FORMAT: 'FILEDROP_UNKNOWN_FORMAT',
  /** 文件是坏的（xlsx 解不开、CSV 结构坏） */
  CORRUPT: 'FILEDROP_CORRUPT',
  /** 找不到表头行（没有任何一行能匹配出已知列名） */
  HEADER_NOT_FOUND: 'FILEDROP_HEADER_NOT_FOUND',
  /** 缺必需列：报差集，不猜 */
  MISSING_COLUMNS: 'FILEDROP_MISSING_COLUMNS',
  /** 编码无法无损解码（有字节既不是 UTF-8 也不是 GB 系列） */
  DECODE_LOSSY: 'FILEDROP_DECODE_LOSSY',
} as const;

export type FileDropErrorCode = (typeof FILEDROP_ERROR_CODES)[keyof typeof FILEDROP_ERROR_CODES];

/** 缺列时的中文说明（差集写清楚，别让组长自己数列） */
export function missingColumnsReason(columns: readonly string[]): string {
  return `导出表缺必需列：${columns.join('、')}（按别名表也匹配不上，不猜列）`;
}

/**
 * HIS 只读 HTTP 查询错误码（取数适配层 · 形态 C）。
 *
 * 单独一族的理由：这一族码说的是**HIS 那边怎么了** ——
 * 没配、连不上、超时、明确说没有这张单、回了但说的不是这个协议。
 * 它与「标本与申请单对不上」（`ERROR_CODES` 里的 BIND_*）**不是同一件事**：
 * 前者是取数路本身没走通（信息科去看），后者是标本有问题（检验科去核）。
 *
 * 混在一类里的代价很具体：**HIS 超时被当成「查无此单」** ——
 * 于是标本被判「绑定不上」进了异常清单，而真正的原因是取数路没走通，
 * 组长会去核标本、没人去查接口，白跑一趟。
 *
 * 处置口径：
 * - `config`：端点或凭据没配 —— **改配置**，重试没用；
 * - `network` / `timeout` / `server`：HIS 侧服务问题 —— 退避重试；
 * - `not_found`：HIS 明确回「没有这张单」—— 不重试，但要人工核（撤单 / 错标本号）；
 * - `client`：请求被拒（4xx）—— 不重试；
 * - `protocol`：回了但说的不是这个协议 —— 不重试，要人看。
 */
export const HIS_HTTP_ERROR_CODES = {
  /** 关键配置缺失：LAB_HIS_BASE_URL 没配，查询能力不可用 */
  CONFIG_MISSING: 'HIS_HTTP_CONFIG_MISSING',
  /** 连接失败 / 网络错（可重试） */
  NETWORK_ERROR: 'HIS_HTTP_NETWORK_ERROR',
  /** 请求超时（连接超时或读超时，可重试） */
  TIMEOUT: 'HIS_HTTP_TIMEOUT',
  /** 404：HIS 明确回「没有这张标本 / 申请单」（不重试） */
  NOT_FOUND: 'HIS_HTTP_NOT_FOUND',
  /** 4xx：请求本身不对（凭据不对、参数不被接受），重试无意义 */
  CLIENT_ERROR: 'HIS_HTTP_CLIENT_ERROR',
  /** 5xx：HIS 侧服务异常，可退避重试 */
  SERVER_ERROR: 'HIS_HTTP_SERVER_ERROR',
  /** 响应不是 JSON / 结构对不上：协议错，要人看 */
  RESPONSE_INVALID: 'HIS_HTTP_RESPONSE_INVALID',
} as const;

export type HisHttpErrorCode = (typeof HIS_HTTP_ERROR_CODES)[keyof typeof HIS_HTTP_ERROR_CODES];

/** HIS 查询失败的归类（清单「失败类别」列的分色依据） */
export type HisHttpErrorClass =
  | 'config'
  | 'network'
  | 'timeout'
  | 'not_found'
  | 'client'
  | 'server'
  | 'protocol';

/** HIS 查询错误码元信息：中文说明 + 归类 + 是否值得重试 */
export const HIS_HTTP_ERROR_CODE_META: Record<
  HisHttpErrorCode,
  { label: string; category: string; error_class: HisHttpErrorClass; retryable: boolean }
> = {
  [HIS_HTTP_ERROR_CODES.CONFIG_MISSING]: { label: '缺 HIS 查询配置', category: '配置', error_class: 'config', retryable: false },
  [HIS_HTTP_ERROR_CODES.NETWORK_ERROR]: { label: '连不上 HIS', category: '网络', error_class: 'network', retryable: true },
  [HIS_HTTP_ERROR_CODES.TIMEOUT]: { label: 'HIS 查询超时', category: '网络', error_class: 'timeout', retryable: true },
  [HIS_HTTP_ERROR_CODES.NOT_FOUND]: { label: 'HIS 查无此单', category: '单据', error_class: 'not_found', retryable: false },
  [HIS_HTTP_ERROR_CODES.CLIENT_ERROR]: { label: 'HIS 拒绝请求', category: '请求', error_class: 'client', retryable: false },
  [HIS_HTTP_ERROR_CODES.SERVER_ERROR]: { label: 'HIS 服务异常', category: '服务', error_class: 'server', retryable: true },
  [HIS_HTTP_ERROR_CODES.RESPONSE_INVALID]: { label: 'HIS 响应格式不对', category: '协议', error_class: 'protocol', retryable: false },
};

/**
 * HIS 只读数据库视图错误码（取数适配层 · 形态 C2）。
 *
 * 单独一族的理由与 `HIS_HTTP_ERROR_CODES` 同源：**这一族码说的是「HIS 那边怎么了」**，
 * 不是「标本与申请单对不上」。形态 C（HTTP）与形态 C2（视图）是**同一条查询的两套协议**，
 * 但**故障长得不一样**：HTTP 侧常见的是超时 / 404 / 5xx，
 * 视图侧常见的是**没驱动、账号被收权、视图改名、列改名、字符集错位**。
 *
 * 混进 HTTP 那一族的代价很具体：**只读账号被收权**若被归成「查无此单」，
 * 组长会去核标本，而真正的原因是信息科把账号收了 —— 白跑一趟，还容易得出
 * 「HIS 里没有这张单」的错误结论。
 *
 * 处置口径：
 * - `config` / `driver`：没配连接串、没装驱动 —— **改环境**，重试没用；
 * - `network` / `timeout`：网络与超时 —— 退避重试；
 * - `permission`：只读账号权限被回收 / 口令不对 —— 信息科去申请账号；
 * - `schema`：视图不存在或列改名 —— 信息科按差集改 `LAB_SQL_VIEW` / `LAB_SQL_COLUMNS`；
 * - `charset`：库字符集与客户端不一致 —— 改连接参数，别硬转码；
 * - `data`：查回多行导致歧义 —— 人工确认哪张单才对；
 * - `safety`：代码层拒绝了写语句 —— 这是程序问题，不是 HIS 的问题。
 */
export const HIS_SQL_ERROR_CODES = {
  /** 关键配置缺失：连接串 / 账号 / 列名映射没配，视图查询能力不可用 */
  CONFIG_MISSING: 'HIS_SQL_CONFIG_MISSING',
  /** 数据库驱动没装（视图协议不可用，请改用 HTTP 协议） */
  DRIVER_MISSING: 'SQL_DRIVER_MISSING',
  /** 连接失败（网络不可达 / 监听没起） */
  NETWORK_ERROR: 'HIS_SQL_NETWORK_ERROR',
  /** 连接或查询超时 */
  TIMEOUT: 'HIS_SQL_TIMEOUT',
  /** 只读账号权限不足 / 口令不对 / 账号被回收 */
  PERMISSION_DENIED: 'HIS_SQL_PERMISSION_DENIED',
  /** 视图不存在（视图名改了或视图被删） */
  VIEW_NOT_FOUND: 'HIS_SQL_VIEW_NOT_FOUND',
  /** 视图缺列 / 列改名：报差集，不猜列 */
  COLUMN_MISSING: 'HIS_SQL_COLUMN_MISSING',
  /** 库字符集与客户端不一致（生僻字 / 乱码） */
  CHARSET_MISMATCH: 'HIS_SQL_CHARSET_MISMATCH',
  /** 查回多行且申请单不唯一：判歧义，拒判不回写 */
  ROWS_AMBIGUOUS: 'HIS_SQL_ROWS_AMBIGUOUS',
  /** 结果集结构不认识：协议错，要人看 */
  RESPONSE_INVALID: 'HIS_SQL_RESPONSE_INVALID',
  /** 入参不合法（标本号为空 / 列名映射写反或含未知标准列） */
  PARAM_INVALID: 'HIS_SQL_PARAM_INVALID',
  /** 代码层拒绝了非 SELECT 语句（只读纪律，不是 HIS 的问题） */
  WRITE_NOT_ALLOWED: 'HIS_SQL_WRITE_NOT_ALLOWED',
} as const;

export type HisSqlErrorCode = (typeof HIS_SQL_ERROR_CODES)[keyof typeof HIS_SQL_ERROR_CODES];

/** 视图查询失败的归类（清单「失败类别」列的分色依据） */
export type HisSqlErrorClass =
  | 'config'
  | 'driver'
  | 'network'
  | 'timeout'
  | 'permission'
  | 'schema'
  | 'charset'
  | 'data'
  | 'protocol'
  | 'safety';

/** 视图查询错误码元信息：中文说明 + 归类 + 是否值得重试 */
export const HIS_SQL_ERROR_CODE_META: Record<
  HisSqlErrorCode,
  { label: string; category: string; error_class: HisSqlErrorClass; retryable: boolean }
> = {
  [HIS_SQL_ERROR_CODES.CONFIG_MISSING]: { label: '缺视图查询配置', category: '配置', error_class: 'config', retryable: false },
  [HIS_SQL_ERROR_CODES.DRIVER_MISSING]: { label: '没装数据库驱动', category: '驱动', error_class: 'driver', retryable: false },
  [HIS_SQL_ERROR_CODES.NETWORK_ERROR]: { label: '连不上数据库', category: '网络', error_class: 'network', retryable: true },
  [HIS_SQL_ERROR_CODES.TIMEOUT]: { label: '数据库查询超时', category: '网络', error_class: 'timeout', retryable: true },
  [HIS_SQL_ERROR_CODES.PERMISSION_DENIED]: { label: '只读账号权限不足', category: '权限', error_class: 'permission', retryable: false },
  [HIS_SQL_ERROR_CODES.VIEW_NOT_FOUND]: { label: '视图不存在', category: '结构', error_class: 'schema', retryable: false },
  [HIS_SQL_ERROR_CODES.COLUMN_MISSING]: { label: '视图缺列', category: '结构', error_class: 'schema', retryable: false },
  [HIS_SQL_ERROR_CODES.CHARSET_MISMATCH]: { label: '库字符集不一致', category: '字符集', error_class: 'charset', retryable: false },
  [HIS_SQL_ERROR_CODES.ROWS_AMBIGUOUS]: { label: '查回多行有歧义', category: '单据', error_class: 'data', retryable: false },
  [HIS_SQL_ERROR_CODES.RESPONSE_INVALID]: { label: '结果集结构不认识', category: '协议', error_class: 'protocol', retryable: false },
  [HIS_SQL_ERROR_CODES.PARAM_INVALID]: { label: '入参不合法', category: '取值', error_class: 'config', retryable: false },
  [HIS_SQL_ERROR_CODES.WRITE_NOT_ALLOWED]: { label: '拒绝非只读语句', category: '只读纪律', error_class: 'safety', retryable: false },
};

/** 视图缺列时的中文说明（差集写清楚，别让信息科自己数列） */
export function missingSqlColumnsReason(columns: readonly string[]): string {
  return `视图缺必需列：${columns.join('、')}（按 LAB_SQL_COLUMNS 映射也取不到，不猜列）`;
}

/**
 * 运维通道（CLI）错误码。
 *
 * 单独一族的理由：CLI 这一层的失败与「标本这条数据怎么了」**不是同一件事**。
 * 判定内核的码说的是「这条标本绑不上 / 没审核 / 危急值判不了」，
 * CLI 的码说的是「这台机器上的这套配置、这个端点、这个目录通不通」。
 *
 * 混在一类里的代价很具体：组长看到 `CONFIG_REQUIRED_MISSING` 会以为是标本有问题，
 * 去核标本；其实该找信息科补一个环境变量。**处置人不一样，码就不能一样。**
 *
 * 处置口径：
 * - `option`：命令本身写错了（子命令 / 参数）—— 改命令；
 * - `config`：环境变量缺项或取值非法 —— 信息科补环境变量；
 * - `connect`：端点 / 采集口 / 投递目录探不通 —— 分清「对方没起」与「链路不通」；
 * - `driver`：视图协议不可用 —— 改用 HTTP 协议；
 * - `replay`：重放未执行 —— 前置条件不满足，看清理由再决定放不放行。
 */
export const CLI_ERROR_CODES = {
  /** 子命令不认识 */
  UNKNOWN_COMMAND: 'CLI_UNKNOWN_COMMAND',
  /** 参数不合法（取值越界、路径为空等） */
  INVALID_OPTION: 'CLI_INVALID_OPTION',
  /** 缺必填环境变量，命令跑不起来 */
  CONFIG_INCOMPLETE: 'CLI_CONFIG_INCOMPLETE',
  /** 端点连不上（TCP / HTTP 层） */
  ENDPOINT_UNREACHABLE: 'CLI_ENDPOINT_UNREACHABLE',
  /** 端点探测超时 */
  ENDPOINT_TIMEOUT: 'CLI_ENDPOINT_TIMEOUT',
  /** 视图协议不可用（驱动缺失） */
  SQL_DRIVER_MISSING: 'CLI_SQL_DRIVER_MISSING',
  /** 投递目录不存在 */
  DROP_DIR_MISSING: 'CLI_DROP_DIR_MISSING',
  /** 投递目录不可写 */
  DROP_DIR_NOT_WRITABLE: 'CLI_DROP_DIR_NOT_WRITABLE',
  /** 采集口端口不可用 */
  MLLP_UNAVAILABLE: 'CLI_MLLP_UNAVAILABLE',
  /** 重放未执行（幂等键找不到 / 状态不对 / 门禁未过） */
  REPLAY_BLOCKED: 'CLI_REPLAY_BLOCKED',
  /** 基准输入不存在 */
  BENCH_INPUT_MISSING: 'CLI_BENCH_INPUT_MISSING',
} as const;

export type CliErrorCode = (typeof CLI_ERROR_CODES)[keyof typeof CLI_ERROR_CODES];

/** CLI 错误码归类 */
export type CliErrorClass = 'option' | 'config' | 'connect' | 'driver' | 'replay';

/** CLI 错误码元信息：中文说明 + 归类 + 该找谁 */
export const CLI_ERROR_CODE_META: Record<
  CliErrorCode,
  { label: string; category: string; error_class: CliErrorClass; owner: string }
> = {
  [CLI_ERROR_CODES.UNKNOWN_COMMAND]: { label: '子命令不认识', category: '命令', error_class: 'option', owner: '操作人' },
  [CLI_ERROR_CODES.INVALID_OPTION]: { label: '参数不合法', category: '命令', error_class: 'option', owner: '操作人' },
  [CLI_ERROR_CODES.CONFIG_INCOMPLETE]: { label: '缺必填环境变量', category: '配置', error_class: 'config', owner: '信息科' },
  [CLI_ERROR_CODES.ENDPOINT_UNREACHABLE]: { label: '端点连不上', category: '连通性', error_class: 'connect', owner: '信息科' },
  [CLI_ERROR_CODES.ENDPOINT_TIMEOUT]: { label: '端点探测超时', category: '连通性', error_class: 'connect', owner: '信息科' },
  [CLI_ERROR_CODES.SQL_DRIVER_MISSING]: { label: '视图协议不可用', category: '驱动', error_class: 'driver', owner: '信息科' },
  [CLI_ERROR_CODES.DROP_DIR_MISSING]: { label: '投递目录不存在', category: '投递目录', error_class: 'connect', owner: '信息科' },
  [CLI_ERROR_CODES.DROP_DIR_NOT_WRITABLE]: { label: '投递目录不可写', category: '投递目录', error_class: 'connect', owner: '信息科' },
  [CLI_ERROR_CODES.MLLP_UNAVAILABLE]: { label: '采集口端口不可用', category: '采集口', error_class: 'connect', owner: '信息科' },
  [CLI_ERROR_CODES.REPLAY_BLOCKED]: { label: '重放未执行', category: '重放', error_class: 'replay', owner: '技术组长' },
  [CLI_ERROR_CODES.BENCH_INPUT_MISSING]: { label: '基准输入不存在', category: '基准', error_class: 'option', owner: '操作人' },
};

/**
 * 出站调度层（把标本推进到 LIS 那一层）的错误码。
 *
 * 单独一族的理由：调度层说的是「**这条现在该不该发**」——
 * 与「LIS 那边怎么了」（出站写回族）、与「这一步本身怎么了」（步骤层）
 * 都不是同一件事。分不开的话，组长看到一条失败会分不清
 * 是我们没让它发出去，还是发出去了对方没接。
 *
 * 处置口径：
 * - `dispatch`：调度前置条件不满足（没裁决记录 / 状态不对 / 门禁被拒）；
 * - `not_found`：事件流里根本没有这一条。
 */
export const FLOW_ERROR_CODES = {
  /** 事件流里找不到这条运行 */
  RUN_NOT_FOUND: 'FLOW_RUN_NOT_FOUND',
  /** 这条还没有裁决记录：没有裁决结论就不进回传队列 */
  ADJUDICATION_MISSING: 'FLOW_ADJUDICATION_MISSING',
  /** 当前状态不在可调度集合内 */
  STATE_NOT_DISPATCHABLE: 'FLOW_STATE_NOT_DISPATCHABLE',
  /** 状态机门禁拒绝了这次推进 */
  TRANSITION_REJECTED: 'FLOW_TRANSITION_REJECTED',
} as const;

export type FlowErrorCode = (typeof FLOW_ERROR_CODES)[keyof typeof FLOW_ERROR_CODES];

/** 出站调度错误码元信息：中文说明 + 归类 */
export const FLOW_ERROR_CODE_META: Record<FlowErrorCode, { label: string; category: string }> = {
  [FLOW_ERROR_CODES.RUN_NOT_FOUND]: { label: '找不到该标本', category: '调度' },
  [FLOW_ERROR_CODES.ADJUDICATION_MISSING]: { label: '缺裁决记录', category: '调度' },
  [FLOW_ERROR_CODES.STATE_NOT_DISPATCHABLE]: { label: '当前状态不可调度', category: '调度' },
  [FLOW_ERROR_CODES.TRANSITION_REJECTED]: { label: '状态推进被拒', category: '调度' },
};

/** 审核态不通过的中文理由（适配层与判定内核共用同一句，避免两处说法不一致） */
export function notFinalReason(resultStatus: string): string {
  return `结果状态为 ${resultStatus || '空'}，不是已审核态（仅 F / C 可回传）`;
}

/** 申请单级与结果级状态矛盾的中文理由 */
export function statusConflictReason(orderStatus: string, resultStatus: string): string {
  return `申请单级结果状态 ${orderStatus} 与结果级状态 ${resultStatus} 矛盾`;
}
