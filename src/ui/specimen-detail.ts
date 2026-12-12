/**
 * 标本详情面板的视图适配层（纯 TS，不依赖 react / electron）。
 *
 * 输入是运行引擎的索引投影（`RunRecord`），输出是详情面板直接可用的
 * **时间轴段 + 每步三态时刻 + 失败证据 + 绑定结论 + 危急值分支**。
 *
 * 四条硬规矩：
 *
 * 1. **各段时长之和 = 该标本总时长** —— 面板上看到的段和总时长必须对得上，
 *    否则组长会怀疑时间轴在骗人。
 * 2. **缺时间戳就说「未知时长」**，绝不按 0 计（画成 0 段会被读成「瞬间完成」）。
 * 3. **不知道就说不知道**：取不到候选数就写 null（面板显示「未知」），
 *    绝不编一个候选数；模型不可达时也不编失败类别。
 * 4. **界面不碰患者标识**：`RunRecord` 里本来就没有 `patient_ref`，
 *    这一层也不去别处取它。
 */
import { buildTimeline } from '../timeline/segments.ts';
import type { RunRecord, RunStep } from '../core/types.ts';
import { UNKNOWN_TEXT } from './copy.ts';
import { toTimelineSegments } from './timeline-view.ts';
import type {
  BindingView,
  CriticalView,
  FailureView,
  SpecimenDetailView,
  StepTrace,
} from './types.ts';

/**
 * 绑定结论 → 面板上显示的说法。
 *
 * 口径与 `src/binding/binding.ts` 的 `BindingConclusion` 一一对应：
 * 组长的三种处置只有三类 —— **绑上了 / 没绑上（说清是哪一种没绑上） /
 * 绑不唯一（歧义，等人确认哪张单）**。
 */
const BINDING_LABEL: Record<string, string> = {
  bound: '绑定成立',
  missing: '绑定不上 · 缺身份标识',
  invalid_format: '绑定不上 · 条码不合规',
  single_identity: '绑定不上 · 查对方式不足两种',
  bed_as_identity: '绑定不上 · 以床号作唯一标识',
  conflict: '绑定不上 · 标识互相矛盾',
  ambiguous: '绑定不唯一 · 歧义',
  not_found: '绑定不上 · 查无此单',
  test_not_on_order: '绑定不上 · 回报项目不在申请单上',
  test_code_unknown: '绑定不上 · 项目代码不在院内字典',
};

/** 结论是不是「歧义」 */
function isAmbiguous(conclusion: string): boolean {
  return conclusion === 'ambiguous';
}

/**
 * 三态时刻齐不齐。
 *
 * 缺一个就算不齐 —— 时长按「未知」显示，不按 0 计。
 */
function timestampsComplete(step: RunStep): boolean {
  return Boolean(step.timestamps?.queued_at && step.timestamps?.started_at && step.timestamps?.ended_at);
}

/**
 * 一步的时长文案：按开始→结束算；缺时刻写「未知时长」。
 */
function stepDurationText(step: RunStep): string {
  const started = step.timestamps?.started_at ?? null;
  const ended = step.timestamps?.ended_at ?? null;
  if (!started || !ended) return '未知时长';
  const ms = Date.parse(ended) - Date.parse(started);
  if (!Number.isFinite(ms) || ms < 0) return '未知时长';
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 日期键（本地时区）：`2026-12-09` */
function dateKeyOf(parsed: number): string {
  const date = new Date(parsed);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 时刻 → `YYYY-MM-DD HH:mm:ss`（本地可读口径，缺时刻写占位符） */
export function formatMoment(value: string | null): string {
  if (!value) return UNKNOWN_TEXT;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return UNKNOWN_TEXT;
  const date = new Date(parsed);
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  );
}

/**
 * 时刻 → 表格式短文案。
 *
 * 同一天只显示 `HH:mm:ss`（详情面板只有 380px 宽，三列各写完整日期会挤成两行）；
 * **跨日的步骤显示完整日期** —— 那种情况必须一眼看出不是同一天，
 * 少了日期就会把「昨天排队的」误读成「今天排队的」。
 */
export function formatClock(value: string | null, refDateKey: string | null = null): string {
  if (!value) return UNKNOWN_TEXT;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return UNKNOWN_TEXT;
  const date = new Date(parsed);
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  const key = dateKeyOf(parsed);
  return refDateKey && key !== refDateKey ? `${key} ${clock}` : clock;
}

/** 每步三态时刻 */
export function toStepTraces(steps: readonly RunStep[]): StepTrace[] {
  // 首条有时刻的步骤定基准日：同一日的时刻只显示时分秒，跨日的显示完整日期
  const firstMoment = steps
    .map((step) => step.timestamps?.queued_at ?? step.timestamps?.started_at ?? null)
    .find((value): value is string => Boolean(value));
  const refDateKey = firstMoment ? dateKeyOf(Date.parse(firstMoment)) : null;

  return steps.map((step) => ({
    name: step.name,
    status: step.status,
    queued_at: step.timestamps?.queued_at ?? null,
    started_at: step.timestamps?.started_at ?? null,
    ended_at: step.timestamps?.ended_at ?? null,
    queued_clock: formatClock(step.timestamps?.queued_at ?? null, refDateKey),
    started_clock: formatClock(step.timestamps?.started_at ?? null, refDateKey),
    ended_clock: formatClock(step.timestamps?.ended_at ?? null, refDateKey),
    complete: timestampsComplete(step),
    duration_text: stepDurationText(step),
    error_class: step.error_class ?? null,
    evidence_span: step.evidence_span ?? null,
  }));
}

/**
 * 失败信息：先找失败的那一步，找不到再看待重放的写回请求。
 *
 * 证据句取的是**原文摘录** —— 组长要的就是能直接粘给厂商工程师的那一句，
 * 不是二次转述。
 */
export function toFailureView(run: RunRecord): FailureView | null {
  const failedStep = [...run.steps].reverse().find((step) => step.status === 'failed');
  const pending = run.pending_writeback;
  const adjudication = run.adjudication;

  // 原文锚点：裁决那一步落在报文的哪个字段、哪个取值、哪一行
  const anchor = adjudication?.evidence
    ? {
        field: adjudication.evidence.field,
        value: adjudication.evidence.value,
        line: adjudication.evidence.line,
      }
    : null;

  // 裁决判**拒**也是一次失败（结果不该回传），即便那一步没留下失败步骤 ——
  // 拒判理由本身就是判定依据，组长要看到它。
  // 挂起（hold）不算失败：那是等双人签字的正常等待，危急值区块负责说清。
  const adjudicationRejected = adjudication?.verdict === 'reject';

  if (!failedStep && !pending && !adjudicationRejected) {
    const last = run.last_error;
    // 状态变更事件会留下一条空的 last_error（错误码 / 分类 / 证据句全空）——
    // 那不是失败，**不据此硬造一个失败块**。
    if (!last || (!last.error_code && !last.error_class && !last.evidence_span)) return null;
    return {
      step_name: null,
      error_code: last.error_code,
      error_class: last.error_class,
      evidence_span: last.evidence_span,
      anchor,
      attempts: run.attempts ?? 0,
      raw_body: null,
    };
  }

  const errorCode =
    pending?.error_code ??
    run.last_error?.error_code ??
    adjudication?.error_code ??
    failedStep?.error_class ??
    null;
  // 失败分类只认**受控类别名**（server / network / config / 模型类别）：
  // 裁决步把错误码塞在 error_class 里，那是同一个码，不算第二类信息。
  const rawClass = pending?.error_class ?? failedStep?.error_class ?? run.last_error?.error_class ?? null;
  const errorClass = rawClass && rawClass !== errorCode ? rawClass : null;

  return {
    step_name: failedStep?.name ?? null,
    error_code: errorCode,
    error_class: errorClass,
    evidence_span:
      pending?.evidence_span ??
      failedStep?.evidence_span ??
      run.last_error?.evidence_span ??
      // 裁决失败但步骤没留证据句时，用裁决理由顶上 ——
      // 那句话本身就是判定依据（拒判 / 挂起都带原文锚点）。
      adjudication?.reason ??
      null,
    anchor,
    attempts: pending?.attempts ?? run.attempts ?? 0,
    raw_body: pending?.raw_body ?? null,
  };
}

/**
 * 绑定与拒判。
 *
 * 优先用裁决摘要（`run.adjudicated` 事件投影而来，含候选数）；
 * 没有裁决摘要时从错误码**退回**推断，能判到哪一层算哪一层，
 * 判不到就写「未记录」—— 不猜、不编候选数。
 */
export function toBindingView(run: RunRecord): BindingView {
  const adjudication = run.adjudication;
  const errorCode = run.last_error?.error_code ?? adjudication?.error_code ?? null;

  if (adjudication) {
    const conclusion = adjudication.binding_status || 'unknown';
    return {
      conclusion,
      label: BINDING_LABEL[conclusion] ?? '绑定结论未记录',
      bound: adjudication.binding_bound,
      candidate_count: adjudication.candidate_count > 0 ? adjudication.candidate_count : null,
      order_no: run.order_no ?? '',
      rule_id: adjudication.rule_id || null,
      error_code: adjudication.error_code,
      reason: adjudication.reason || null,
    };
  }

  // 没有裁决摘要：只能按错误码退回推断
  if (errorCode && errorCode.startsWith('BIND_')) {
    const conclusion = errorCode === 'BIND_ORDER_AMBIGUOUS' ? 'ambiguous' : 'not_found';
    return {
      conclusion,
      label: BINDING_LABEL[conclusion],
      bound: false,
      candidate_count: null,
      order_no: run.order_no ?? '',
      rule_id: null,
      error_code: errorCode,
      reason: null,
    };
  }

  if (run.state === '结果已产出' || run.state === '回传中' || run.state === '已回传' || run.state === '已归档') {
    return {
      conclusion: 'bound',
      label: BINDING_LABEL.bound,
      bound: true,
      candidate_count: null,
      order_no: run.order_no ?? '',
      rule_id: null,
      error_code: null,
      reason: null,
    };
  }

  return {
    conclusion: 'unknown',
    label: '绑定结论未记录',
    bound: false,
    candidate_count: null,
    order_no: run.order_no ?? '',
    rule_id: null,
    error_code: errorCode,
    reason: null,
  };
}

/**
 * 危急值分支。
 *
 * 只在**挂起记录**存在时给结论：挂起中 = 等双人核对签字，
 * 已恢复 = 已签字放行，超时 = 待确认超时（不自动升级、不自动发送）。
 */
export function toCriticalView(run: RunRecord): CriticalView | null {
  const pause = run.pause;
  const adjudication = run.adjudication;

  if (!pause && !adjudication?.threshold_source) return null;

  const thresholdSource = pause?.threshold_source ?? adjudication?.threshold_source ?? null;
  const status = pause?.status ?? null;
  const pending = status === 'waiting' || run.state === '危急值待确认';

  let hint: string;
  if (status === 'waiting' || pending) {
    hint = '等待双人核对签字，签字回执到位前不回传';
  } else if (status === 'timed_out') {
    hint = '待确认超时：不自动升级、不自动发送，仍需双人核对签字';
  } else if (status === 'resumed') {
    hint = '双人核对签字已到位，已放行';
  } else {
    hint = '危急值分支：按院内清单判定';
  }

  return {
    pending,
    threshold_source: thresholdSource,
    threshold: adjudication?.critical_threshold ?? null,
    side: adjudication?.critical_side ?? null,
    status,
    confirmed_by: pause?.confirmed_by ?? [],
    signed_at: pause?.signed_at ?? null,
    hint,
  };
}

/**
 * 标本详情面板的视图模型。
 *
 * `now` 只用于把**进行中**的段算到当下；不给就标「未知时长」，
 * 不用本机当前时间去凑一个编出来的数。
 */
export function buildSpecimenDetail(run: RunRecord, now?: string): SpecimenDetailView {
  const timeline = buildTimeline(
    { run_id: run.run_id, steps: run.steps },
    { as_of: now ?? null },
  );
  const segments = toTimelineSegments(timeline);

  return {
    run_id: run.run_id,
    specimen_no: run.specimen_no || UNKNOWN_TEXT,
    test_name: run.test_name || run.test_code || UNKNOWN_TEXT,
    analyzer_id: run.analyzer_id || UNKNOWN_TEXT,
    state: run.state,
    source_ref: run.source?.source_ref ?? '',
    source_line_ref: run.source?.source_line_ref ?? 0,
    segments,
    steps: toStepTraces(run.steps),
    total_ms: timeline.total_ms,
    total_text: timeline.total_text,
    wall_span_text: timeline.wall_span_text,
    has_unknown: timeline.has_unknown,
    unknown_count: timeline.unknown_count,
    failure: toFailureView(run),
    binding: toBindingView(run),
    critical: toCriticalView(run),
  };
}

/**
 * 候选数的显示文案（歧义时才用得上）。
 *
 * 取不到就说「未知」，**不编一个数** —— 歧义时候选数是组长判断依据，
 * 猜出来的数字比没有更糟。
 */
export function candidateCountText(binding: BindingView): string {
  if (!isAmbiguous(binding.conclusion)) return '不适用';
  return binding.candidate_count === null ? '未知' : `${binding.candidate_count} 条`;
}
