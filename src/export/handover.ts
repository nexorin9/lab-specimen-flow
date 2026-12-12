/**
 * 交接班摘要草稿 —— 技术组长早交班时直接念的那一段。
 *
 * 这是本产品的第二份正式产物（第一份是《标本流转异常清单》）。两者分工不同：
 *
 * - **异常清单**按仪器与失败类别分组，给质控岗与厂商工程师看；
 * - **交接班摘要**按班次给早交班用 —— 夜班交到早班，第一句该说的是
 *   「昨夜有几条没写回、哪几条卡住了、哪几条等着签字」。
 *
 * 三段（顺序固定，交班时从头念到尾）：
 *
 * 1. **待回传** —— 结果已产出、还没拿到 LIS 回执的标本；
 * 2. **卡住超阈** —— 写回失败转「待人工处理」、且等待已超过阈值的标本；
 * 3. **挂起待确认** —— 危急值报出前挂着、等双人核对签字的标本。
 *
 * 六条纪律（每一条都对应一次真实翻车）：
 *
 * 1. **只写建议，不自动执行**：本模块不 import 任何出站 / 重放代码，
 *    「重放」「联系厂商」「催签字」都只是**建议动作**，执行与否在人。
 *    摘要自己跑一遍把写回发了出去，交班记录就不可信了；
 * 2. **模型不可达就如实写**：失败类别写「未归因（模型不可达）」，
 *    **不写推测性结论**（不猜「大概是通信问题」）—— 交班时被追问「哪台机器」
 *    却说不出依据，比说不知道更麻烦；
 * 3. **草稿不是事实**：抬头写明这是草稿；写回成功的判据是 LIS 回执号，
 *    本摘要不宣布「已写回」；
 * 4. **不静默丢条目**：每段列前若干条，但总条数照实写，截断了写明
 *    「另有 N 条未列」；卡住但未超阈的条目也单列出来，不让它从摘要里消失；
 * 5. **口径与界面一致**：待回传 / 卡住 / 挂起待确认三个数字取自
 *    `src/core/desk-stats.ts` 的同一份口径（托盘角标也是它），
 *    失败类别取自 `src/ui/anomaly-list.ts` 的同一份判定 ——
 *    摘要上的数和清单上的数必须对得上，否则交班会当场被质疑；
 * 6. **不带患者标识**：姓名、住院号、身份证、patient_ref 一律不出现
 *    （这份摘要会进科室微信群）。
 */
import { assertKeysWithin, assertNoPatientIdentifiers } from '../core/allowlist.ts';
import { computeDeskStats, waitingMsOf } from '../core/desk-stats.ts';
import type { RunRecord } from '../core/types.ts';
import { categoryOf } from '../ui/anomaly-list.ts';
import { UNKNOWN_TEXT } from '../ui/copy.ts';
import { formatWaiting } from '../ui/specimen-list.ts';
import type { AnomalyAttribution } from '../ui/types.ts';

/** 摘要标题（抬头与文件首行都用它） */
export const HANDOVER_TITLE = '检验科交接班摘要（草稿）';

/** 卡住超阈的默认阈值：等待超过 10 分钟才算「卡住」，值得占用交班时间 */
export const DEFAULT_STUCK_THRESHOLD_MS = 10 * 60 * 1000;

/** 每段明细最多列几条 */
export const DEFAULT_DETAIL_LIMIT = 5;

/** 模型不可达时的失败类别文案（与界面 / 异常清单同一口径） */
export const UNREACHABLE_LABEL = '未归因（模型不可达）';

/** 原文含患者标识时的占位（宁可少一句证据，也不让患者明细进摘要） */
export const WITHHELD_TEXT = '（原文含患者标识，未留存）';

/** 白班：08:00 – 20:00 */
export const DAY_SHIFT = { name: '白班', start_hour: 8, end_hour: 20 } as const;

/** 夜班：20:00 – 次日 08:00 */
export const NIGHT_SHIFT = { name: '夜班', start_hour: 20, end_hour: 8 } as const;

/** 来源形态 → 院内叫法（头部「来源形态分布」用） */
const SOURCE_KIND_LABELS: Record<string, string> = {
  hl7: 'HL7 报文',
  filedrop: '仪器导出表',
  his_http: 'HIS 接口查询',
  his_sql: 'HIS 只读视图',
};

/** 三段的键（顺序即交班时的念诵顺序） */
export type HandoverSectionKey = 'pending' | 'stuck' | 'pending_confirm';

/** 班次时间段 */
export interface HandoverShift {
  /** 班次名：白班 / 夜班 */
  name: string;
  /** 班次起始（ISO 8601） */
  from: string;
  /** 班次结束（ISO 8601） */
  to: string;
  /** 人话描述：白班 2026-12-09 08:00 → 2026-12-09 20:00 */
  text: string;
}

/** 摘要头部的数据来源计数 */
export interface HandoverCounts {
  /** 运行总条数 */
  total_runs: number;
  /** 待回传条数（与界面「待回传」同口径） */
  pending: number;
  /** 卡住条数（待人工处理全部，与界面「卡住」同口径） */
  stuck: number;
  /** 挂起待确认条数（与界面「挂起待确认」同口径） */
  pending_confirm: number;
  /** 按来源形态的条数 */
  by_source: Record<string, number>;
}

/**
 * 摘要一条标本的**允许键集合**（白名单）。
 *
 * 摘要会进科室微信群，所以它的键集合是**逐字核对**的：
 * 出现白名单外的键即失败 —— 悄悄丢掉就没人知道这份摘要多带了一列。
 */
export const HANDOVER_ITEM_KEYS: readonly string[] = [
  'specimen_no',
  'analyzer_id',
  'test_name',
  'state',
  'step_name',
  'waiting_text',
  'attempts',
  'failure_category',
  'evidence_span',
  'source_ref',
  'source_line_ref',
  'receipt_no',
  'result_value',
  'unit',
  'threshold_source',
  'critical_threshold',
  'critical_side',
];

/** 摘要一段的允许键集合 */
export const HANDOVER_SECTION_KEYS: readonly string[] = [
  'key',
  'title',
  'summary',
  'count',
  'items',
  'truncated',
  'limit',
  'actions',
  'unattributed',
  'attribution_note',
  'deferred',
  'deferred_note',
];

/** 摘要整体的允许键集合 */
export const HANDOVER_SUMMARY_KEYS: readonly string[] = [
  'generated_at',
  'generated_at_text',
  'shift',
  'source',
  'counts',
  'stuck_threshold_ms',
  'sections',
];

/** 摘要里的一条标本 */
export interface HandoverItem {
  /** 标本号 */
  specimen_no: string;
  /** 仪器号 */
  analyzer_id: string;
  /** 项目名 */
  test_name: string;
  /** 运行状态（院内说法） */
  state: string;
  /** 当前步骤名 */
  step_name: string;
  /** 等待时长文案（mm:ss，超 1 小时 h:mm） */
  waiting_text: string;
  /** 重试次数 */
  attempts: number;
  /** 失败类别；未失败为 null（模型不可达时是「未归因（模型不可达）」） */
  failure_category: string | null;
  /** 失败证据句（原文摘录）；未失败为 null */
  evidence_span: string | null;
  /** 来源文件名 / 报文名 */
  source_ref: string;
  /** 来源行号（1 基，点回原始材料） */
  source_line_ref: number;
  /** LIS 回执号；没写回成功过就是 null */
  receipt_no: string | null;
  /** 结果值 */
  result_value: string;
  /** 单位 */
  unit: string;
  /** 危急值依据的院内清单版本行；与危急值无关为 null */
  threshold_source: string | null;
  /** 命中的危急值阈值；未记录为 null（**不编一个阈值出来**） */
  critical_threshold: number | null;
  /** 命中方向：低于下限 / 高于上限 */
  critical_side: 'low' | 'high' | null;
}

/** 摘要的一段 */
export interface HandoverSection {
  /** 段键 */
  key: HandoverSectionKey;
  /** 段标题（不含条数） */
  title: string;
  /** 一句话说明这段是什么（交班时照着念） */
  summary: string;
  /** 本段条数（**全量**，不是列出来的条数） */
  count: number;
  /** 明细（最多 limit 条） */
  items: HandoverItem[];
  /** 明细是否被截断 */
  truncated: boolean;
  /** 明细上限 */
  limit: number;
  /** 建议动作（只写建议，不自动执行） */
  actions: string[];
  /** 本段有多少条没取得归因结论（模型不可达） */
  unattributed: number;
  /** 归因说明（模型不可达时的诚实标注）；没有则为 null */
  attribution_note: string | null;
  /** 另有几条同类但没进本段的（卡住但未超阈）；没有则为 0 */
  deferred: number;
  /** 没进本段的那几条是什么情况（人话） */
  deferred_note: string | null;
}

/** 交接班摘要（结构化） */
export interface HandoverSummary {
  /** 生成时刻（ISO 8601） */
  generated_at: string;
  /** 生成时刻（本地可读） */
  generated_at_text: string;
  /** 班次时间段 */
  shift: HandoverShift;
  /** 数据来源说明（人话：来自哪份快照 / 哪个事件流） */
  source: string;
  /** 数据来源计数 */
  counts: HandoverCounts;
  /** 卡住超阈的阈值（毫秒） */
  stuck_threshold_ms: number;
  /** 三段 */
  sections: HandoverSection[];
}

/** 生成交接班摘要的可选参数 */
export interface HandoverOptions {
  /** 运行记录（事件流索引投影） */
  runs: RunRecord[];
  /** 失败归因表（运行 ID → 归因结论）；没跑过模型就是空的 */
  attributions?: Readonly<Record<string, AnomalyAttribution>>;
  /** 生成时刻（ISO 8601） */
  now: string;
  /** 数据来源说明 */
  source?: string;
  /** 卡住超阈的阈值（毫秒），默认 10 分钟 */
  stuckThresholdMs?: number;
  /** 每段明细上限，默认 5 条 */
  detailLimit?: number;
  /** 班次时间段；不给则按生成时刻推 */
  shift?: HandoverShift;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 本地时刻文案：YYYY-MM-DD HH:mm（带秒时 YYYY-MM-DD HH:mm:ss） */
export function formatLocalMoment(iso: string, withSeconds = false): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return UNKNOWN_TEXT;
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return withSeconds ? `${day} ${clock}:${pad2(date.getSeconds())}` : `${day} ${clock}`;
}

function makeShift(name: string, from: Date, to: Date): HandoverShift {
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  return {
    name,
    from: fromIso,
    to: toIso,
    text: `${name} ${formatLocalMoment(fromIso)} → ${formatLocalMoment(toIso)}`,
  };
}

/**
 * 按生成时刻推班次时间段。
 *
 * 白班 08:00–20:00、夜班 20:00–次日 08:00 —— 早交班在 08:00，
 * 交的是**刚结束的那个夜班**，所以凌晨 08:00 前生成的摘要，
 * 班次归属仍是前一天的夜班（20:00 → 今晨 08:00）。
 */
export function shiftWindowOf(now: string): HandoverShift {
  const date = new Date(now);
  if (Number.isNaN(date.getTime())) {
    return {
      name: '未知班次',
      from: now,
      to: now,
      text: '未知班次（生成时刻无法解析）',
    };
  }

  const hours = date.getHours();
  const start = new Date(date.getTime());
  const end = new Date(date.getTime());

  if (hours >= DAY_SHIFT.start_hour && hours < DAY_SHIFT.end_hour) {
    start.setHours(DAY_SHIFT.start_hour, 0, 0, 0);
    end.setHours(DAY_SHIFT.end_hour, 0, 0, 0);
    return makeShift(DAY_SHIFT.name, start, end);
  }

  if (hours >= DAY_SHIFT.end_hour) {
    start.setHours(NIGHT_SHIFT.start_hour, 0, 0, 0);
    end.setDate(end.getDate() + 1);
    end.setHours(NIGHT_SHIFT.end_hour, 0, 0, 0);
    return makeShift(NIGHT_SHIFT.name, start, end);
  }

  // 凌晨 08:00 前：归属前一天的夜班段
  start.setDate(start.getDate() - 1);
  start.setHours(NIGHT_SHIFT.start_hour, 0, 0, 0);
  end.setHours(NIGHT_SHIFT.end_hour, 0, 0, 0);
  return makeShift(NIGHT_SHIFT.name, start, end);
}

/**
 * 证据句落盘前的同一道闸。
 *
 * 证据句是厂商告警或响应体的一段摘录，同样可能带患者标识。
 * 命中就换成占位 —— 宁可少一句证据，也不能让带患者明细的句子进摘要；
 * 更不能因为它让整份摘要崩掉（交班时间最怕的就是「记录失败本身又失败」）。
 */
function safeEvidence(text: string | null | undefined): string | null {
  if (!text) return null;
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length === 0) return null;
  const clipped = flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
  try {
    assertNoPatientIdentifiers({ evidence_span: clipped });
  } catch {
    return WITHHELD_TEXT;
  }
  return clipped;
}

/** 失败步骤：优先取失败过的那一步，取不到就取当前这一步 */
function stepOf(run: RunRecord): { name: string | null; evidence: string | null } {
  const failed = [...run.steps].reverse().find((step) => step.status === 'failed' || step.error_class);
  if (failed) return { name: failed.name, evidence: failed.evidence_span ?? null };
  const last = run.steps[run.steps.length - 1];
  return { name: last?.name ?? null, evidence: last?.evidence_span ?? null };
}

/**
 * 这条运行**失败类别**（没有失败就没有类别）。
 *
 * 只有真失败了的运行才有「失败类别」：
 * 待回传与挂起待确认那两段并没有失败，说它们「未归因（模型不可达）」是胡话。
 */
function failureCategoryLabel(
  run: RunRecord,
  attribution: AnomalyAttribution | null,
): string | null {
  const failed =
    run.state === '待人工处理' ||
    Boolean(run.pending_writeback) ||
    run.adjudication?.verdict === 'reject';
  if (!failed) return null;
  return categoryOf(run, attribution).label;
}

/** 运行记录 → 摘要里的一条标本 */
function toItem(
  run: RunRecord,
  nowMs: number,
  attributions: Readonly<Record<string, AnomalyAttribution>>,
): HandoverItem {
  const attribution = attributions[run.run_id] ?? null;
  const step = stepOf(run);

  // 等待时长与界面同一口径（`src/core/desk-stats.ts`）——
  // 摘要上写的 15:13 必须和清单上那一行是同一个数。
  const waitingText = formatWaiting(waitingMsOf(run, nowMs));

  const item: HandoverItem = {
    specimen_no: run.specimen_no || UNKNOWN_TEXT,
    analyzer_id: run.analyzer_id || UNKNOWN_TEXT,
    test_name: run.test_name || run.test_code || UNKNOWN_TEXT,
    state: run.state,
    step_name: step.name ?? UNKNOWN_TEXT,
    waiting_text: waitingText,
    attempts: run.attempts ?? 0,
    failure_category: failureCategoryLabel(run, attribution),
    evidence_span: safeEvidence(
      attribution?.evidence_span ??
        run.pending_writeback?.evidence_span ??
        run.last_error?.evidence_span ??
        step.evidence,
    ),
    source_ref: run.source?.source_ref ?? '',
    source_line_ref: run.source?.source_line_ref ?? 0,
    receipt_no: run.receipt?.receipt_no ?? null,
    result_value: run.result_value || UNKNOWN_TEXT,
    unit: run.unit || UNKNOWN_TEXT,
    threshold_source: run.adjudication?.threshold_source ?? null,
    critical_threshold: run.adjudication?.critical_threshold ?? null,
    critical_side: run.adjudication?.critical_side ?? null,
  };

  assertKeysWithin(item as unknown as Record<string, unknown>, HANDOVER_ITEM_KEYS, '交接班摘要条目');
  assertNoPatientIdentifiers(item as unknown as Record<string, unknown>);
  return item;
}

/** 某条运行是否属于「待回传」 */
function isPendingState(run: RunRecord): boolean {
  return run.state === '结果已产出' || run.state === '回传中';
}

/** 某条运行是否属于「挂起待确认」 */
function isPendingConfirmState(run: RunRecord): boolean {
  return run.state === '危急值待确认';
}

/** 某条运行是否属于「卡住」 */
function isStuckState(run: RunRecord): boolean {
  return run.state === '待人工处理';
}

/** 来源形态分布 */
function countBySource(runs: RunRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const run of runs) {
    const kind = run.source?.source_kind ?? 'unknown';
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

/** 来源形态分布的人话描述 */
export function sourceCountsText(bySource: Record<string, number>): string {
  const entries = Object.entries(bySource).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (entries.length === 0) return '无';
  return entries
    .map(([kind, count]) => `${SOURCE_KIND_LABELS[kind] ?? kind} ${count} 条`)
    .join(' · ');
}

/** 卡住段的建议动作（模型不可达时多一条「人工判断」） */
function stuckActions(unattributed: number): string[] {
  const actions = [
    '在人工处理队列里按仪器 / 失败类别筛选，对本段标本逐条重放（重放按幂等键认位，不会重复写回）',
    '通信类失败先联系厂商工程师，把本段的失败证据句一起发过去',
  ];
  if (unattributed > 0) {
    actions.push(
      '本段有失败类别未取得归因结论（模型不可达），请人工判断后再联系厂商 —— 本摘要不写推测性结论',
    );
  }
  return actions;
}

/**
 * 生成交接班摘要（结构化）。
 *
 * 只做**读与写文本**两件事：不重放、不写回、不推进任何状态。
 */
export function buildHandoverSummary(options: HandoverOptions): HandoverSummary {
  const now = options.now;
  const nowMs = Date.parse(now);
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : 0;
  const attributions = options.attributions ?? {};
  const threshold =
    typeof options.stuckThresholdMs === 'number' && options.stuckThresholdMs >= 0
      ? options.stuckThresholdMs
      : DEFAULT_STUCK_THRESHOLD_MS;
  const limit =
    typeof options.detailLimit === 'number' && options.detailLimit >= 0
      ? options.detailLimit
      : DEFAULT_DETAIL_LIMIT;

  const runs = options.runs;
  const stats = computeDeskStats(runs, safeNowMs);

  const pendingRuns = runs.filter(isPendingState);
  const stuckRuns = runs.filter(isStuckState);
  const confirmRuns = runs.filter(isPendingConfirmState);

  // 卡住超阈：等得够久的才算「值得占用交班时间」；没超阈的单独计数，不让它消失
  const stuckOverThreshold: RunRecord[] = [];
  const stuckUnderThreshold: RunRecord[] = [];
  for (const run of stuckRuns) {
    const waited = waitingMsOf(run, safeNowMs);
    if (waited !== null && waited >= threshold) stuckOverThreshold.push(run);
    else stuckUnderThreshold.push(run);
  }

  const buildSection = (
    key: HandoverSectionKey,
    title: string,
    summary: string,
    sectionRuns: RunRecord[],
    actionsFor: (unattributed: number) => string[],
    deferred = 0,
    deferredNote: string | null = null,
  ): HandoverSection => {
    const items = sectionRuns
      .slice(0, limit)
      .map((run) => toItem(run, safeNowMs, attributions));
    // 「未取得归因结论」只对**真失败**的条目有意义：
    // 待回传与挂起待确认那两段没有失败，说它们未归因是胡话。
    const unattributed = sectionRuns.filter(
      (run) => failureCategoryLabel(run, attributions[run.run_id] ?? null) === UNREACHABLE_LABEL,
    ).length;

    const note =
      unattributed > 0
        ? `本段有 ${unattributed} 条未取得归因结论（模型不可达），失败类别如实写「${UNREACHABLE_LABEL}」，不写推测性结论。`
        : null;

    const section: HandoverSection = {
      key,
      title,
      summary,
      count: sectionRuns.length,
      items,
      truncated: sectionRuns.length > items.length,
      limit,
      actions: actionsFor(unattributed),
      unattributed,
      attribution_note: note,
      deferred,
      deferred_note: deferredNote,
    };
    assertKeysWithin(
      section as unknown as Record<string, unknown>,
      HANDOVER_SECTION_KEYS,
      '交接班摘要段',
    );
    return section;
  };

  const pendingSection = buildSection(
    'pending',
    '待回传',
    '结果已产出、还没拿到 LIS 回执。以下标本请逐条核对后批量写回。',
    pendingRuns,
    () => [
      '逐条核对标本号与项目名后，勾选本批次批量写回 LIS',
      '写回成功与否以 LIS 回执号为准；本摘要只列清单，不代为写回',
    ],
  );

  const stuckSection = buildSection(
    'stuck',
    '卡住超阈',
    `写回失败转「待人工处理」、等待已超过 ${Math.round(threshold / 60000)} 分钟。以下标本交班时要点名。`,
    stuckOverThreshold,
    stuckActions,
    stuckUnderThreshold.length,
    stuckUnderThreshold.length > 0
      ? `另有 ${stuckUnderThreshold.length} 条刚卡住未超阈（等待不足 ${Math.round(threshold / 60000)} 分钟），本段未列，可在异常清单里看。`
      : null,
  );

  const confirmSection = buildSection(
    'pending_confirm',
    '挂起待确认',
    '危急值报出前挂着，等双人核对签字。签字回执到位前这批标本不回传 LIS。',
    confirmRuns,
    () => [
      '催当班检验师补双人核对签字（两人 + 签字时刻 + 所依据的院内危急值清单版本行）',
      '签字回执没到之前，这批标本停在「危急值待确认」，不要手工放行',
    ],
  );

  const summary: HandoverSummary = {
    generated_at: now,
    generated_at_text: formatLocalMoment(now, true),
    shift: options.shift ?? shiftWindowOf(now),
    source: options.source ?? '未标注数据来源',
    counts: {
      total_runs: runs.length,
      pending: stats.pending,
      stuck: stats.stuck,
      pending_confirm: stats.pendingConfirm,
      by_source: countBySource(runs),
    },
    stuck_threshold_ms: threshold,
    sections: [pendingSection, stuckSection, confirmSection],
  };
  assertKeysWithin(
    summary as unknown as Record<string, unknown>,
    HANDOVER_SUMMARY_KEYS,
    '交接班摘要',
  );
  return summary;
}

/** 来源行号的人话描述：文件名 第 N 行 */
export function sourceRefText(item: HandoverItem): string {
  const file = item.source_ref || UNKNOWN_TEXT;
  return item.source_line_ref > 0 ? `${file} 第 ${item.source_line_ref} 行` : file;
}

/** 一条标本的明细行（Markdown 形态） */
function itemDetailLines(sectionKey: HandoverSectionKey, item: HandoverItem): string[] {
  const lines: string[] = [];

  if (sectionKey === 'pending_confirm') {
    const threshold =
      item.critical_threshold !== null
        ? `${item.critical_side === 'low' ? '低于危急值下限' : '高于危急值上限'} ${item.critical_threshold}`
        : '危急值阈值未记录';
    lines.push(
      `- **${item.specimen_no}** · ${item.test_name} · ${item.analyzer_id} · 结果 ${item.result_value} ${item.unit} · ${threshold}`,
    );
    lines.push(
      `  - 清单版本行：${item.threshold_source ?? UNKNOWN_TEXT} · 等待 ${item.waiting_text} · 来源 ${sourceRefText(item)}`,
    );
    return lines;
  }

  if (sectionKey === 'stuck') {
    lines.push(
      `- **${item.specimen_no}** · ${item.test_name} · ${item.analyzer_id} · 步骤 ${item.step_name} · 等待 ${item.waiting_text} · 重试 ${item.attempts} 次 · 失败类别 ${item.failure_category ?? UNKNOWN_TEXT}`,
    );
    lines.push(`  - 失败证据句：${item.evidence_span ?? UNKNOWN_TEXT}`);
    lines.push(`  - 来源：${sourceRefText(item)}`);
    return lines;
  }

  lines.push(
    `- **${item.specimen_no}** · ${item.test_name} · ${item.analyzer_id} · 步骤 ${item.step_name} · 等待 ${item.waiting_text} · 状态 ${item.state}`,
  );
  lines.push(`  - 来源：${sourceRefText(item)}`);
  return lines;
}

/** 段序号（一 / 二 / 三） */
const SECTION_ORDINALS = ['一', '二', '三'];

/**
 * 渲染 Markdown 版（进早交班的文档 / 贴进交班会纪要）。
 */
export function renderHandoverMarkdown(summary: HandoverSummary): string {
  const lines: string[] = [];

  lines.push(`# ${HANDOVER_TITLE}`);
  lines.push('');
  lines.push(
    '> 本文件是**草稿**：按当前事件流自动生成，供技术组长早交班时念或改。',
  );
  lines.push(
    '> 写回成功与否以 LIS 回执号为准；摘要只列事实与建议动作，不代写回、不推进任何状态。',
  );
  lines.push('');
  lines.push(`- 生成时刻：${summary.generated_at_text}`);
  lines.push(`- 班次时间段：${summary.shift.text}`);
  lines.push(`- 数据来源：${summary.source}`);
  lines.push(
    `- 数据来源计数：运行 ${summary.counts.total_runs} 条 · 待回传 ${summary.counts.pending} 条 · 卡住 ${summary.counts.stuck} 条 · 挂起待确认 ${summary.counts.pending_confirm} 条`,
  );
  lines.push(`- 来源形态分布：${sourceCountsText(summary.counts.by_source)}`);
  lines.push('');

  summary.sections.forEach((section, index) => {
    const ordinal = SECTION_ORDINALS[index] ?? String(index + 1);
    lines.push(`## ${ordinal}、${section.title}（${section.count} 条）`);
    lines.push('');
    lines.push(section.summary);
    lines.push('');

    if (section.items.length === 0) {
      lines.push(`本段无条目。`);
      lines.push('');
    } else {
      for (const item of section.items) {
        lines.push(...itemDetailLines(section.key, item));
      }
      if (section.truncated) {
        lines.push(`- …… 本段共 ${section.count} 条，此处列前 ${section.items.length} 条，其余 ${section.count - section.items.length} 条见《标本流转异常清单》。`);
      }
      lines.push('');
    }

    if (section.deferred_note) {
      lines.push(section.deferred_note);
      lines.push('');
    }

    if (section.attribution_note) {
      lines.push(section.attribution_note);
      lines.push('');
    }

    lines.push('**建议动作**');
    for (const action of section.actions) lines.push(`- ${action}`);
    lines.push('');
  });

  lines.push('---');
  lines.push('');
  lines.push(
    '本摘要由检验标本流转与回传系统按事件流自动生成（草稿）。逐条可点回原始材料核对；没有依据的结论不写。',
  );

  return `${lines.join('\n')}\n`;
}

/**
 * 渲染纯文本版（交班时念、贴科室群）。
 *
 * 与 Markdown 版**讲同一批事实**（同样的三段、同样的条数、同样的建议动作），
 * 只是排版更紧凑。
 */
export function renderHandoverText(summary: HandoverSummary): string {
  const lines: string[] = [];

  lines.push(HANDOVER_TITLE);
  lines.push(
    `生成时刻：${summary.generated_at_text} ｜ 班次：${summary.shift.text} ｜ 数据来源：${summary.source}`,
  );
  lines.push(
    `数据来源计数：运行 ${summary.counts.total_runs} 条 · 待回传 ${summary.counts.pending} 条 · 卡住 ${summary.counts.stuck} 条 · 挂起待确认 ${summary.counts.pending_confirm} 条`,
  );
  lines.push(`来源形态分布：${sourceCountsText(summary.counts.by_source)}`);
  lines.push('');

  summary.sections.forEach((section, index) => {
    const ordinal = SECTION_ORDINALS[index] ?? String(index + 1);
    lines.push(`【${ordinal}、${section.title}】${section.count} 条`);
    lines.push(section.summary);

    if (section.items.length === 0) {
      lines.push('  （本段无条目）');
    } else {
      section.items.forEach((item, position) => {
        if (section.key === 'pending_confirm') {
          lines.push(
            `  ${position + 1}. ${item.specimen_no} ${item.test_name} ${item.analyzer_id} 结果 ${item.result_value} ${item.unit} 等待 ${item.waiting_text} 清单 ${item.threshold_source ?? UNKNOWN_TEXT}`,
          );
        } else if (section.key === 'stuck') {
          lines.push(
            `  ${position + 1}. ${item.specimen_no} ${item.test_name} ${item.analyzer_id} 步骤 ${item.step_name} 等待 ${item.waiting_text} 重试 ${item.attempts} 次 失败类别 ${item.failure_category ?? UNKNOWN_TEXT}`,
          );
          lines.push(`     证据：${item.evidence_span ?? UNKNOWN_TEXT}`);
          lines.push(`     来源：${sourceRefText(item)}`);
        } else {
          lines.push(
            `  ${position + 1}. ${item.specimen_no} ${item.test_name} ${item.analyzer_id} 步骤 ${item.step_name} 等待 ${item.waiting_text} 状态 ${item.state}`,
          );
          lines.push(`     来源：${sourceRefText(item)}`);
        }
      });
      if (section.truncated) {
        lines.push(`  …… 共 ${section.count} 条，此处列前 ${section.items.length} 条，其余见《标本流转异常清单》。`);
      }
    }

    if (section.deferred_note) lines.push(section.deferred_note);
    if (section.attribution_note) lines.push(section.attribution_note);

    lines.push('  建议动作：');
    for (const action of section.actions) lines.push(`  - ${action}`);
    lines.push('');
  });

  lines.push('（草稿：写回成功与否以 LIS 回执号为准，本摘要不代写回。）');

  return `${lines.join('\n')}\n`;
}

/** 一次生成：结构化摘要 + Markdown + 纯文本 */
export interface HandoverExport {
  summary: HandoverSummary;
  markdown: string;
  text: string;
}

/**
 * 生成交接班摘要的两版文本。
 *
 * 两版**讲同一批事实**：同样的三段、同样的条数、同样的建议动作 ——
 * 交班时念纯文本，会后留 Markdown，两边不能打架。
 */
export function exportHandover(options: HandoverOptions): HandoverExport {
  const summary = buildHandoverSummary(options);
  return {
    summary,
    markdown: renderHandoverMarkdown(summary),
    text: renderHandoverText(summary),
  };
}
