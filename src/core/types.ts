/**
 * 内部数据结构 —— 全部模块共用的类型真源。
 *
 * 取数适配层（四种形态）产出 `NormalizedObservation`，
 * 经同一条「规范化 → 校验 → 拒判标记」管道后成为 `SpecimenRun`。
 * 四条取数路必须产出逐字段相等的 `SpecimenRun`，差异只允许出现在来源标记字段。
 */

/** 取数来源形态 */
export type SourceKind = 'hl7' | 'filedrop' | 'his_http' | 'his_sql';

/** 来源标记：每条记录都能点回它是从哪份材料、哪一行来的 */
export interface SourceRef {
  source_kind: SourceKind;
  /** 文件名 / 报文文件名 / 接口名 */
  source_ref: string;
  /** 1 基行号（HL7 段行号 / 导出表行号） */
  source_line_ref: number;
}

/**
 * 来源可回溯状态。
 *
 * 五个状态对应五种「点得回去吗」的答案，缺一不可 ——
 * 尤其要把「材料没了」与「没配目录」与「本来就没有本地原文行」分开：
 * 这三件事的处置完全不同（前者要找回文件，第二件要配目录，第三件是正常的）。
 */
export type SourceTraceStatus =
  /** 定位到了原文那一行 */
  | 'resolved'
  /** 来源材料已不在原处（文件找不到 / 已被移走） */
  | 'not_available'
  /** 没配来源材料目录，这一轮没核对原文 */
  | 'not_configured'
  /** 本来就没有本地原文行（HIS 接口 / MLLP 报文 / 未记录行号） */
  | 'no_locator'
  /** 行号超出材料范围 */
  | 'line_out_of_range';

/**
 * 来源可回溯结论（渲染进程只读这几样）。
 *
 * 异常清单上的每一条都要能回答「点回原始材料那一行」——
 * 这条结论就是那个答案：定位串、原文那一行、以及说不清时的原因。
 * 形态与 `src/export/traceability.ts` 的 `TraceabilityEntry` 同形，
 * 核心类型里只留渲染进程用得到的最小那一份。
 */
export interface SourceTrace {
  /** 状态 */
  status: SourceTraceStatus;
  /** 人话定位串：「oru-sample.hl7 第 7 行」 */
  location_text: string;
  /** 原文那一行（脱敏后）；仅 `resolved` 时有 */
  line_text: string | null;
  /** 说不清时的中文理由（直接给人看） */
  reason: string | null;
}

/**
 * 每步三个时刻：排队 / 开始 / 结束。
 *
 * 这一组三态时刻是本产品运行引擎的骨架（时间轴分段、等待时长、重试耗时都从它派生），
 * 与源产品运行详情里的 `queued_at` / `started_at` / `ended_at` 三态语义一致。
 */
export interface TraceTimestamps {
  queued_at: string | null;
  started_at: string | null;
  ended_at: string | null;
}

/** 运行状态：8 态 + 两个分支态 */
export type RunState =
  | '已登记'
  | '已收样'
  | '已上机'
  | '结果已产出'
  | '回传中'
  | '已回传'
  | '已归档'
  | '待人工处理'
  | '危急值待确认'
  | '危急值已通知';

/** 步骤类型：普通执行步 / 等待人工回执步 */
export type StepType = 'step.run' | 'step.waitForEvent';

export type StepStatus = 'pending' | 'running' | 'done' | 'failed';

/**
 * 挂起类型。
 *
 * 目前只有一种：**危急值报出前等双人核对签字回执**。
 * 源产品侧的对应能力是「运行挂起，匹配事件到达才恢复」（`pkg/execution/pauses/` +
 * `StepTypeWaitForEvent`），医院侧把它落成「危急值报出前挂起，等签字回执到达才继续」。
 */
export type PauseKind = 'critical-signoff';

/** 挂起类型常量（放在类型真源里，避免 engine/store 与 engine/pause 互相 import） */
export const PAUSE_KIND_CRITICAL_SIGNOFF: PauseKind = 'critical-signoff';

/**
 * 挂起状态。
 *
 * - `waiting`：挂着，等人工回执；
 * - `resumed`：签字回执已到，放行；
 * - `timed_out`：挂起超时 → 标「待确认超时」，**不自动升级、不自动发送、不推进到回传队列**。
 */
export type PauseStatus = 'waiting' | 'resumed' | 'timed_out';

/**
 * 挂起记录。
 *
 * 落进 append-only 事件流（`run.paused` / `run.resumed` / `run.pause_expired`），
 * 所以进程崩溃重启后仍能恢复「这条标本还挂着等人签字」这件事。
 */
export interface PauseRecord {
  /** 属于哪条运行 */
  run_id: string;
  /** 等待键：与回执匹配，同一标本同一份结果的签字回执只对得上它 */
  wait_key: string;
  /** 挂起类型 */
  kind: PauseKind;
  /** 挂起状态 */
  status: PauseStatus;
  /** 挂起时刻 */
  paused_at: string;
  /** 挂起时限（超时即标「待确认超时」） */
  deadline_at: string;
  /** 依据的院内危急值清单版本行 */
  threshold_source: string;
  /** 恢复时刻（未恢复为 null） */
  resumed_at: string | null;
  /** 双人核对确认人（夜间单人双次记两条核对记录） */
  confirmed_by: string[];
  /** 签字时刻 */
  signed_at: string | null;
  /** 超时时刻（仅超时后有值） */
  expired_at: string | null;
}

/**
 * 挂起 / 恢复的签名回执。
 *
 * 这是「人工确认」的凭据形态：谁签的、什么时候签的、依据哪一版院内危急值清单。
 * 危急值报出**之前**必须有它；没有它，出站 `/critical-values` 一次都不会被调用。
 */
export interface SignoffReceipt {
  /** 等待键：必须与挂起记录的 wait_key 一致 */
  wait_key: string;
  /** 双人核对确认人（≥2 人；夜间单人双次记两条核对记录） */
  confirmed_by: string[];
  /** 签字时刻 */
  signed_at: string;
  /** 依据的院内危急值清单版本行 */
  threshold_source: string;
  /** 核对结论 */
  conclusion: '一致' | '不一致';
}

/**
 * 排队期间等待的原因。
 *
 * - `concurrency`：等这台仪器的并发槽位（回传在途数已到上限）；
 * - `throttle`：等限速窗口（这台机器每分钟回传条数已到上限）。
 *
 * 不填或填 null 表示普通排队：收到了，只是还没轮到开跑。
 */
export type QueueWaitReason = 'concurrency' | 'throttle';

/** 具名步骤：院内口径的收样 / 上机 / 产出 / 回传 / 危急值通知 */
export interface RunStep {
  name: string;
  type: StepType;
  timestamps: TraceTimestamps;
  status: StepStatus;
  /** 失败分类（如 comm_lost / barcode_mismatch）；未失败为 null */
  error_class: string | null;
  /** 失败证据句：原文摘录，便于直接粘给厂商工程师 */
  evidence_span: string | null;
  /**
   * 排队期间等待的原因。
   *
   * 时间轴据此区分「普通排队段」与「并发等待段」——同样是等，
   * 等机器槽位和等限速窗口是两种不同的现场问题。
   */
  wait_reason?: QueueWaitReason | null;
}

/** 一份标本的一次结果运行 */
export interface SpecimenRun {
  run_id: string;
  specimen_no: string;
  order_no: string;
  /**
   * 患者标识（患者主索引）。
   * 只允许存在于内存中的绑定结果；落盘前由 `stripPatientIdentifiers` 统一剥离。
   */
  patient_ref: string;
  analyzer_id: string;
  test_code: string;
  result_value: string;
  unit: string;
  ref_range: string;
  abnormal_flag: string;
  result_status: string;
  sampled_at: string | null;
  reported_at: string | null;
  result_version: string;
  state: RunState;
  attempts: number;
  timestamps: TraceTimestamps;
  steps: RunStep[];
  source: SourceRef;
}

/**
 * 裁决摘要（索引投影）。
 *
 * 详情面板要回答组长的三个问题：**这条为什么判成这样**、
 * **绑没绑上**（绑不上是哪种绑不上、歧义时命中了几条申请单）、
 * **危急值按哪一版院内清单判的**。这三件事的答案只在裁决那一刻产生，
 * 所以裁决完就落一条 `run.adjudicated` 事件，进索引后界面随时能取。
 *
 * 不落在这里的东西：患者标识（只在内存）、明细候选行（只留候选数）。
 */
export interface AdjudicationSummary {
  /** 裁决结论：放行 / 拒判 / 挂起 */
  verdict: VerdictKind;
  /** 触发的规则号（R1…R8） */
  rule_id: string;
  /** 中文理由（直接进异常清单与详情面板） */
  reason: string;
  /** 拒判 / 挂起时的错误码；放行为 null */
  error_code: string | null;
  /** 绑定结论（`src/binding/binding.ts` 的 BindingConclusion 原样落盘） */
  binding_status: string;
  /** 绑定是否成立 */
  binding_bound: boolean;
  /** 候选数：歧义时 ≥2，查无此单时 0；未取到候选时为 0 */
  candidate_count: number;
  /** 危急值依据的院内清单版本行；与危急值无关时为 null */
  threshold_source: string | null;
  /**
   * 命中的危急值阈值（清单行里的下限 / 上限值）。
   *
   * 挂着等签字的人要对着**阈值**核对，光看一句「命中了」没法核对 ——
   * 抽屉里得把这一行摆出来（数值 + 方向 + 单位）。
   * 与危急值无关、或判不了时为 null（**不编一个阈值出来**）。
   */
  critical_threshold: number | null;
  /** 命中方向：低于下限 / 高于上限 */
  critical_side: 'low' | 'high' | null;
  /**
   * 原文锚点：这条判定落在源报文的哪个字段、哪个取值、哪一行。
   *
   * 详情面板据此显示「OBX-11 = P（第 6 行）」，
   * 组长点得回原始材料那一行 —— 没有锚点的理由只是一句话，锚点才是证据。
   */
  evidence: EvidenceSpan | null;
}

/**
 * 重复投递的来源标记。
 *
 * 同一份标本的同一版结果被反复投递时，每次重复到达的出处都记在这里 ——
 * 质控岗据此判断「是哪台仪器、哪个投递目录在反复推同一批」，
 * 而不是只看到一个「重复 N 次」的数字。
 */
export interface DuplicateSource {
  /** 重复到达的时刻 */
  at: string;
  /** 来源形态 */
  source_kind: SourceKind;
  /** 来源文件名 / 报文名 / 接口名 */
  source_ref: string;
  /** 1 基行号 */
  source_line_ref: number;
}

/**
 * 写回回执。
 *
 * LIS 侧确认收到了这一次写回才给的回执号 —— **没有回执号就不算写回成功**，
 * 本地状态也不许标「已回传」。回执号落盘后可追查「这条标本到底进没进 LIS」，
 * 也是异常清单里「回执号」一列的来源。
 */
export interface Receipt {
  /** LIS 侧回执号 */
  receipt_no: string;
  /** 幂等键：{specimen_no}:{result_version}，重放同一批时用它去重 */
  idempotency_key: string;
  /** 回执时刻 */
  at: string;
}

/** 裁决结果类型 */
export type VerdictKind = 'accept' | 'reject' | 'hold';

/**
 * 危急值双人核对签字的提交结果。
 *
 * 这是**跨层契约**：抽屉（渲染进程）负责收集双人核对与签字，
 * 主进程（跑运行引擎的那一侧）负责写入确认记录并解除挂起 ——
 * 两边只靠这一个结构对话，渲染进程拿不到事件流，也不该拿到。
 */
export interface SignoffOutcome {
  /** 是否提交成功（确认记录已写入、挂起已解除） */
  ok: boolean;
  /** 失败错误码；成功为 null */
  error_code: string | null;
  /** 中文结果说明（直接上屏） */
  message: string;
  /** 提交后的运行状态；失败时为提交前的状态（状态不变） */
  state: RunState | null;
  /** 双人核对确认人 */
  confirmed_by: string[];
  /** 签字时刻 */
  signed_at: string | null;
  /** 依据的院内危急值清单版本行 */
  threshold_source: string | null;
}

/** 失败摘要：清单「失败类别 / 失败证据句」两列的来源 */
export interface LastError {
  error_code: string | null;
  error_class: string | null;
  evidence_span: string | null;
}

/**
 * 危急值通知回执（索引投影）。
 *
 * 与结果写回回执（`receipt`）**分开放**：两条是不同的事 ——
 * `receipt` 是「这条结果进没进 LIS」，`critical_notice` 是「这条危急值通知发没发出去」。
 * 共用一个字段会让后来的那条把先来的那条盖掉，事后追「回执号」就追错了。
 */
export interface CriticalNoticeIndex {
  /** LIS 侧通知回执号 */
  receipt_no: string;
  /** 幂等键：{specimen_no}:{notice_seq} */
  idempotency_key: string;
  /** 通知序号：同一份标本的第几次危急值通知 */
  notice_seq: number;
  /** 回执时刻 */
  at: string;
}

/**
 * 待重放的写回请求（写回失败后留在本机的那一份）。
 *
 * 留它是为了**能原样重发**：重放时用的请求体必须是当初失败的那一份，
 * 而不是事后重建的一份 —— 重建可能已经变了（结果被改过、字段被补过），
 * 发出去的东西和当初失败的东西对不上，就没法说清「重放的是哪一次」。
 *
 * 字段全部是标本级业务字段，**不含患者标识**（患者标识本就不进写回请求体）。
 */
export interface PendingWriteback {
  /** 幂等键：{标本号}:{结果版本} */
  idempotency_key: string;
  /** 当初发出的写回请求体（逐字段） */
  request_body: Record<string, string | null>;
  /** 失败错误码 */
  error_code: string;
  /** 失败归类（config / network / timeout / client / server / protocol / receipt） */
  error_class: string;
  /** 失败分色（配置错 / 服务异常 / 网络错 / 待人工核对） */
  error_bucket: string;
  /** 失败证据句 */
  evidence_span: string | null;
  /** 原始响应体（脱敏后） */
  raw_body: string | null;
  /** 已尝试次数 */
  attempts: number;
  /** 失败时刻 */
  failed_at: string;
}

/**
 * 索引里的一条运行（事件的内存投影）。
 *
 * 事件流重放得出的索引，进程重启后可由 JSONL 全量重建。
 * 渲染进程拿到的也是它（经快照），所以它**不含患者标识** ——
 * 患者标识只存在于内存中的绑定结果。
 */
export interface RunRecord {
  run_id: string;
  specimen_no: string;
  order_no: string;
  analyzer_id: string;
  test_code: string;
  test_name: string;
  result_value: string;
  unit: string;
  ref_range: string;
  abnormal_flag: string;
  result_status: string;
  result_version: string;
  state: RunState;
  attempts: number;
  steps: RunStep[];
  receipt: Receipt | null;
  /**
   * 待重放的写回请求。
   *
   * 有它 = 这条标本的写回失败过、等着人工处理；写回成功后清空。
   * 人工处理队列（按仪器 / 错误码筛选）就是按这个字段挑出来的。
   */
  pending_writeback: PendingWriteback | null;
  /**
   * 危急值通知回执。
   *
   * 与 `receipt` 分开：一条标本可能既写回了结果、又发了危急值通知，
   * 两个回执号要能分别追。缺它说明这条标本还没发过危急值通知。
   */
  critical_notice: CriticalNoticeIndex | null;
  source: SourceRef;
  /**
   * 来源可回溯结论。
   *
   * 由**主进程在推送快照时**补上（它才有文件系统访问权）：
   * 这条标本的来源材料还在不在、行号对不对得上原文。
   * 渲染进程只读不写 —— 渲染进程不碰磁盘，也就不该自己判断材料在不在。
   * 没补上时为 null，界面按「只标来源位置、不断言能不能点回去」显示。
   */
  source_trace?: SourceTrace | null;
  /** 该运行的事件条数 */
  event_count: number;
  first_event_at: string;
  last_event_at: string;
  /** 是否已归档 */
  archived: boolean;
  /** 总耗时（毫秒）；归档事件给出 */
  duration_ms: number | null;
  last_error: LastError | null;
  /**
   * 当前挂起记录。
   *
   * 崩溃重启后由事件流重建：挂起中的运行**不会**因为进程重启而自动恢复，
   * 仍需双人核对签字回执到达才继续（waitForEvent 语义）。
   */
  pause: PauseRecord | null;
  /** 已完成写回的步骤名集合：崩溃续跑时据此跳过已完成步骤，不重复写回 */
  completed_steps: string[];
  /**
   * 幂等键：`{specimen_no}:{result_version}`。
   *
   * 落盘下来是为了**重启后仍认得出这条运行占过位** ——
   * 幂等保护不随进程退出而失效（见 `src/engine/idempotency.ts`）。
   */
  idempotency_key: string;
  /**
   * 重复投递次数：同一幂等键被反复投递了几次。
   *
   * 供质控岗看「哪台机器在反复推同一批」；**不产生第二次出站写回**。
   */
  duplicate_count: number;
  /** 每次重复到达的出处（供质控岗定位重复来源） */
  duplicate_sources: DuplicateSource[];
  /**
   * 裁决摘要：这条为什么判成这样、绑没绑上、危急值按哪版清单判的。
   *
   * 由 `run.adjudicated` 事件投影而来；还没裁决过的运行（仍在排队）为 null。
   */
  adjudication: AdjudicationSummary | null;
}

/** 原文锚点：判定依据落在源材料的哪一段、哪个字段、哪一行 */
export interface EvidenceSpan {
  /** 字段位，如 OBX-11 / OBR-3 */
  field: string;
  /** 该字段的取值 */
  value: string;
  /** 原始段文本（截断到 200 字符） */
  segment: string;
  /** 1 基行号 */
  line: number;
}

/** 统一裁决结果 */
export interface Verdict {
  run_id: string;
  specimen_no: string;
  order_no: string;
  test_code: string;
  verdict: VerdictKind;
  /** 触发的规则号（R1…R8），可点回规则注册表看依据 */
  rule_id: string;
  /** 中文理由，直接进异常清单 */
  reason: string;
  evidence_span: EvidenceSpan;
  /** 拒判 / 挂起时的错误码 */
  error_code: string | null;
  /**
   * 依据的院内危急值清单版本行。
   *
   * 危急值判定的记录行必须带它 —— 事后才知道「当时按哪一版清单判的」。
   * 与危急值无关的判定为 null。
   */
  threshold_source?: string | null;
}
