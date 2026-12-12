/**
 * 渲染进程视图模型（界面层与业务层之间的唯一边界类型）。
 *
 * 渲染进程只认这几个字段，不直接 import 运行引擎的 SpecimenRun：
 * 视图模型是「已经过业务层挑选与格式化」的形态，避免界面里出现
 * patient_ref 之类不该出现在界面上的字段。
 */
import type { RunState, SourceKind } from '../core/types.ts';
import type { FailureCategory } from '../model/schema.ts';

/** 标本清单表的一行 */
export interface SpecimenListRow {
  /** 行内唯一键（运行 ID） */
  key: string;
  /** 标本号（带前导零的字符串，按字符串域比对） */
  specimen_no: string;
  /** 仪器号 */
  analyzer_id: string;
  /** 项目名（院内说法） */
  test_name: string;
  /** 当前步骤名 */
  current_step: string;
  /** 等待时长文案：mm:ss，超 1 小时用 h:mm */
  waiting_text: string;
  /**
   * 等待时长（毫秒）；未知为 null。
   *
   * 单独留一个数值字段：顶部「最久等待」要按数值取最大值，
   * 不能反过来解析 `waiting_text` 那串文案。
   */
  waiting_ms: number | null;
  /** 重试次数 */
  attempts: number;
  /** 失败类别；未失败为 null。模型不可达时由界面显示「未归因（模型不可达）」 */
  failure_category: string | null;
  /** 运行状态 */
  state: RunState;
  /**
   * 是否还在办（未走完）。
   *
   * 未完成的行画**斜纹**：一眼看出「这条还在跑 / 还卡着」，
   * 不用去逐行读状态列。
   */
  in_progress: boolean;
  /**
   * 是否失败待人工处理。
   *
   * 失败行画**实心底色**：这一行要人去处理，颜色比状态文字更早被看到。
   */
  failed: boolean;
  /** 来源文件 / 报文名 */
  source_ref: string;
  /** 来源行号（1 基），用于点回原始材料 */
  source_line_ref: number;
}

/**
 * 顶部四个关键数字。
 *
 * 四个数各有明确口径（见 `src/ui/specimen-list.ts` 的 `computeSpecimenStats`），
 * 界面不重新解释它们。
 */
export interface SpecimenStats {
  /** 待回传：结果已产出或正在回传、还没拿到 LIS 回执 */
  pending: number;
  /** 卡住：回传失败待人工处理 */
  stuck: number;
  /** 最久等待：文案（mm:ss，超 1 小时 h:mm） */
  longestWaiting: string;
  /** 最久等待的毫秒数；无在办标本时为 null */
  longestWaitingMs: number | null;
  /** 挂起待确认：危急值等双人核对签字 */
  pendingConfirm: number;
}

/** 详情面板里的时间轴段 */
export type TimelineSegmentStyle = 'queued' | 'run' | 'waiting' | 'concurrency' | 'failed';

/**
 * 时间轴段的图案。
 *
 * - `solid`：实心（执行段 / 失败段 / 已完成的等签字段）；
 * - `dotted`：点阵（普通排队段，弱化）；
 * - `dashed`：虚线（并发等待段）；
 * - `striped`：斜纹（**未完成段** —— 这一步还没走完）。
 */
export type TimelinePattern = 'solid' | 'dotted' | 'dashed' | 'striped';

export interface TimelineSegment {
  id: string;
  /** 段标题：步骤名 · 段类型 */
  label: string;
  /** 步骤名 */
  step_name: string;
  /** 段样式 → 时间轴段令牌 */
  style: TimelineSegmentStyle;
  /** 图案：实心 / 点阵 / 虚线 / 斜纹 */
  pattern: TimelinePattern;
  /** 时长（毫秒）；未知时长为 null —— **不按 0 计** */
  duration_ms: number | null;
  /** 时长文案；未知时长显示「未知时长」 */
  duration_text: string;
  /** 该段是否已走完（未走完 = 斜纹） */
  complete: boolean;
  /** 失败分类；未失败为 null */
  error_class: string | null;
  /** 失败证据句（原文摘录，可直接粘给厂商工程师）；未失败为 null */
  evidence_span: string | null;
}

/** 详情面板里的阻断项 */
export interface BlockedItem {
  key: string;
  state: RunState;
  specimen_no: string;
  /** 一句话说明，例：等待双人核对签字 */
  hint: string;
}

/** 详情面板里每一步的三态时刻 */
export interface StepTrace {
  /** 步骤名（院内具名步骤） */
  name: string;
  /** 步骤状态：pending / running / done / failed */
  status: string;
  /** 排队时刻 */
  queued_at: string | null;
  /** 开始时刻 */
  started_at: string | null;
  /** 结束时刻 */
  ended_at: string | null;
  /** 排队时刻的显示文案（同一日只显示时分秒，跨日显示完整日期） */
  queued_clock: string;
  /** 开始时刻的显示文案 */
  started_clock: string;
  /** 结束时刻的显示文案 */
  ended_clock: string;
  /** 三态时刻是否齐全（缺一个就标「未知时长」，不按 0 计） */
  complete: boolean;
  /** 该步时长文案；缺时刻为「未知时长」 */
  duration_text: string;
  /** 失败分类；未失败为 null */
  error_class: string | null;
  /** 失败证据句；未失败为 null */
  evidence_span: string | null;
}

/** 详情面板里的绑定与拒判 */
export interface BindingView {
  /** 绑定结论（绑定层的 conclusion 原样） */
  conclusion: string;
  /** 结论的中文说法 */
  label: string;
  /** 是否绑定成立 */
  bound: boolean;
  /** 候选数：歧义时 ≥2；取不到候选时为 null（显示「未知」，不编） */
  candidate_count: number | null;
  /** 申请单号（绑定成立时写回用的那张单） */
  order_no: string;
  /** 触发的规则号 */
  rule_id: string | null;
  /** 拒绝原因码 */
  error_code: string | null;
  /** 中文理由 */
  reason: string | null;
}

/** 详情面板里的危急值分支 */
export interface CriticalView {
  /** 是否挂起等人（危急值待确认） */
  pending: boolean;
  /** 院内危急值清单版本行 */
  threshold_source: string | null;
  /** 命中的危急值阈值；未记录为 null（**不编一个阈值出来**） */
  threshold: number | null;
  /** 命中方向：低于下限 / 高于上限 */
  side: 'low' | 'high' | null;
  /** 挂起状态：waiting / resumed / timed_out；无挂起记录为 null */
  status: 'waiting' | 'resumed' | 'timed_out' | null;
  /** 双人核对确认人 */
  confirmed_by: string[];
  /** 签字时刻 */
  signed_at: string | null;
  /** 一句话说明（未确认时写明「等待双人核对签字」） */
  hint: string;
}

/** 详情面板里的失败信息 */
export interface FailureView {
  /** 失败发生在哪一步 */
  step_name: string | null;
  /** 错误码 */
  error_code: string | null;
  /** 失败分类（受控类别名；错误码原样重复不算分类） */
  error_class: string | null;
  /** 失败证据句（原文摘录，可直接粘给厂商工程师） */
  evidence_span: string | null;
  /** 原文锚点：字段位 / 取值 / 行号，组长据此点回原始材料那一行 */
  anchor: {
    field: string;
    value: string;
    line: number;
  } | null;
  /** 重试次数 */
  attempts: number;
  /** 原始响应体（脱敏后）；留存时才有 */
  raw_body: string | null;
}

/** 标本详情面板的视图模型 */
export interface SpecimenDetailView {
  /** 运行 ID */
  run_id: string;
  /** 标本号 */
  specimen_no: string;
  /** 项目名 */
  test_name: string;
  /** 仪器号 */
  analyzer_id: string;
  /** 运行状态 */
  state: RunState;
  /** 来源文件名 */
  source_ref: string;
  /** 来源行号（点回原始材料） */
  source_line_ref: number;
  /** 时间轴段（TimelineBar 消费） */
  segments: TimelineSegment[];
  /** 每步三态时刻 */
  steps: StepTrace[];
  /** 总时长（各段之和，毫秒） */
  total_ms: number;
  /** 总时长文案 */
  total_text: string;
  /** 挂钟跨度文案 */
  wall_span_text: string | null;
  /** 是否有未知时长段 */
  has_unknown: boolean;
  /** 未知时长段条数 */
  unknown_count: number;
  /** 失败信息；没失败为 null */
  failure: FailureView | null;
  /** 绑定与拒判 */
  binding: BindingView;
  /** 危急值分支；与危急值无关为 null */
  critical: CriticalView | null;
}

/** 出站失败的分色（与 src/core/codes.ts 的 FAILURE_BUCKETS 一一对应） */
export type FailureBucket = 'config' | 'service' | 'network' | 'manual';

/**
 * 人工处理队列的一行（写回失败、等着组长处理）。
 *
 * 界面只认这个结构：它已经把「该不该重试、该找谁」翻译成了
 * **可显示的中文 + 色值令牌名**，界面不需要再判断错误码的含义。
 */
export interface ManualQueueRow {
  /** 行内唯一键（幂等键） */
  key: string;
  /** 幂等键：{标本号}:{结果版本}，重放按它认位 */
  idempotency_key: string;
  /** 标本号 */
  specimen_no: string;
  /** 仪器号（队列按它筛） */
  analyzer_id: string;
  /** 项目代码 */
  test_code: string;
  /** 运行状态 */
  state: RunState;
  /** 失败错误码（队列按它筛） */
  error_code: string;
  /** 失败分色 */
  failure_bucket: FailureBucket;
  /** 分色中文名：配置错 / 服务异常 / 网络错 / 待人工核对 */
  failure_label: string;
  /** 分色色值令牌名（界面按它取色，不在代码里写死颜色） */
  failure_token: string;
  /** 处置方 */
  owner: string;
  /** 处置建议（一句话） */
  failure_hint: string;
  /** 是否值得重试 */
  retryable: boolean;
  /** 已尝试次数（累计） */
  attempts: number;
  /** 失败时刻 */
  failed_at: string;
  /** 失败证据句 */
  evidence_span: string | null;
  /** 原始响应体（脱敏后）；留存时才有 */
  raw_body: string | null;
  /** 是否可重放 */
  replayable: boolean;
}

/**
 * 归因来源：这条失败类别是谁给的。
 *
 * 与 `src/model/fallback.ts` 的 `AttributionSource` 同一组取值。
 * 界面据此把「模型不可达」与「模型给了但不确定」**分开展示** ——
 * 两件事混成一类，周质控会上「本周通信中断 37 条」这句话就不作数了。
 */
export type AnomalyAttributionSource =
  | 'model'
  | 'low_confidence'
  | 'unreachable'
  | 'schema'
  | 'config'
  | 'privacy'
  | null;

/**
 * 归因结论（模型网关给出的那一份）。
 *
 * 渲染进程只认这四样：受控类别、来源、置信度、证据句 ——
 * 模型层的其余元信息（审计、尝试次数、关键词提示）界面用不上，
 * 也不该跟着进渲染进程。
 *
 * 与 `src/model/fallback.ts` 的 `ResolvedAttribution` **结构兼容**：
 * 主进程把那份结论原样传过来即可，不必再翻译一遍。
 */
export interface AnomalyAttribution {
  /** 受控失败类别 */
  failure_category: FailureCategory;
  /** 归因来源 */
  source: Exclude<AnomalyAttributionSource, null>;
  /** 置信度 0–1 */
  confidence: number;
  /** 证据句（原文摘录） */
  evidence_span: string;
}

/**
 * 《标本流转异常清单》的一行。
 *
 * 这一行是质控岗周会上真正要看的东西：**哪台机器、哪种错、几条**，
 * 每条还得带得住证据（原文摘录 + 置信度 + 重试次数 + 等待时长 + 来源行号）。
 */
export interface AnomalyRow {
  /** 行内唯一键 */
  key: string;
  /** 运行 ID */
  run_id: string;
  /** 标本号 */
  specimen_no: string;
  /** 仪器号 */
  analyzer_id: string;
  /** 项目名（院内说法） */
  test_name: string;
  /** 失败发生在哪一步 */
  step_name: string | null;
  /** 错误码 */
  error_code: string | null;
  /** 受控失败类别；未归因或非模型类失败为 null */
  failure_category: FailureCategory | null;
  /** 聚合键（同一键 = 同一类错，机器可聚合） */
  category_key: string;
  /** 聚合键的中文名（清单「失败类别」列显示的就是它） */
  category_label: string;
  /** 归因来源；没有归因结论为 null */
  attribution_source: AnomalyAttributionSource;
  /** 置信度 0–1；没归因过为 null（**不写 0 冒充**） */
  confidence: number | null;
  /** 失败证据句（原文摘录，可直接粘给厂商工程师） */
  evidence_span: string | null;
  /** 重试次数 */
  attempts: number;
  /** 等待时长文案 */
  waiting_text: string;
  /** 等待时长（毫秒）；未知为 null */
  waiting_ms: number | null;
  /** 来源文件名 / 报文名 */
  source_ref: string;
  /** 来源行号（1 基，点回原始材料那一行） */
  source_line_ref: number;
  /**
   * 来源形态（HL7 报文 / 仪器导出表 / HIS 接口）。
   *
   * 界面据此写来源那一列：报文与导出表有本地原文行可点回去，
   * HIS 接口来源本来就没有本机原文行 —— 两件事不能写成同一个样子。
   */
  source_kind?: SourceKind | null;
  /**
   * 人话定位串：「oru-sample.hl7 第 7 行」。
   *
   * 点不回去时会带上标记（如「…（来源不可回溯）」）——
   * **不静默给空**：清单上看着有行号、点过去是空白，最容易让人以为自己找错了地方。
   */
  source_location?: string | null;
  /** 原文那一行（脱敏后）；点得回去才有 */
  source_line_text?: string | null;
  /** 点不回去时的中文理由（悬停提示用） */
  source_trace_reason?: string | null;
  /** 失败时刻 */
  failed_at: string | null;
  /**
   * 运行状态（院内说法，如「待人工处理」）。
   *
   * 导出清单要带这一列：周质控会上被问「这条现在到底卡在哪一步」，
   * 状态与当前步骤是两件事 —— 步骤说「在哪一步出的错」，状态说「现在停在哪儿」。
   */
  state: RunState;
  /** LIS 回执号；这条没写回成功过就是 null */
  receipt_no: string | null;
}
