/**
 * 《标本流转异常清单》的视图适配层（纯 TS，不依赖 react / electron）。
 *
 * 这一层回答质控岗周会上的两句话：
 *
 * 1. **「哪台机器、哪种错？」** —— 按仪器 × 失败类别两维聚合，给条数与占比；
 * 2. **「每条错凭什么这么说？」** —— 每条带原文证据句、置信度、重试次数、
 *    等待时长与来源行号，点得回原始材料那一行。
 *
 * 五条硬规矩（每一条都对应一次真实翻车）：
 *
 * 1. **不编类别**：模型不可达就写「未归因（模型不可达）」，
 *    与「未归因（模型不确定）」**分开展示** —— 两件事混成一类，
 *    周会上的「本周通信中断 37 条」就不作数；
 * 2. **类别为空也是「未归因（模型不可达）」**：宁可说不知道，
 *    也不拿一个猜出来的类别把清单填满；
 * 3. **占比的分母写清楚**：占比要么按该仪器的条数算、要么按全部异常条数算，
 *    两处都不混（`ratio_base` 标明分母是谁）；
 * 4. **证据句逐字摘录**：不改写、不补写、不换行重排；
 * 5. **导出只走白名单**：姓名、住院号、身份证、patient_ref 一律不出现。
 *
 * 「哪些运行算异常」也写在这里：**失败的才算**。
 * 挂着等人签字的危急值不是异常（那是待办，交给危急值确认抽屉），
 * 混进异常清单会让「卡住多少条」这个数字失真。
 */
import { FAILURE_BUCKET_META, MODEL_ERROR_CODES, failureBucketOf } from '../core/codes.ts';
import { sourcePointerText } from '../core/source-text.ts';
import type { RunRecord } from '../core/types.ts';
import { FAILURE_CATEGORY_META, isFailureCategory, type FailureCategory } from '../model/schema.ts';
import type { AttributionSource } from '../model/fallback.ts';
import { UNKNOWN_TEXT } from './copy.ts';
import { formatWaiting, waitingMsOf } from './specimen-list.ts';
import type { AnomalyAttribution, AnomalyRow } from './types.ts';

/**
 * 未归因的几种变体。
 *
 * 每一个变体在清单上是**分开的一类**，各有各的中文名与聚合键：
 * 「模型不可达」与「模型给了但不确定」必须能分开数。
 */
const ATTRIBUTION_GROUP: Record<
  Exclude<AttributionSource, 'model'>,
  { key: string; label: string }
> = {
  unreachable: { key: 'attr:unreachable', label: '未归因（模型不可达）' },
  low_confidence: { key: 'attr:uncertain', label: '未归因（模型不确定）' },
  schema: { key: 'attr:schema', label: '未归因（模型输出未通过结构校验）' },
  config: { key: 'attr:config', label: '未归因（未配置模型端点）' },
  privacy: { key: 'attr:privacy', label: '未归因（材料含患者标识，未发往模型端点）' },
};

/** 拒判类失败：按错误码族归类（与清单「失败类别」列同一口径） */
const REJECT_FAMILY: ReadonlyArray<{ key: string; prefix: string; label: string }> = [
  { key: 'reject:bind', prefix: 'BIND_', label: '绑定不上' },
  { key: 'reject:result', prefix: 'RESULT_', label: '结果不可回传' },
  { key: 'reject:critical', prefix: 'CRITICAL_', label: '危急值判不了' },
];

/** 模型错误码 → 未归因变体（模型这一腿为什么没给出结论） */
const ATTRIBUTION_BY_MODEL_ERROR_CODE: Record<string, Exclude<AttributionSource, 'model'>> = {
  [MODEL_ERROR_CODES.NETWORK_ERROR]: 'unreachable',
  [MODEL_ERROR_CODES.TIMEOUT]: 'unreachable',
  [MODEL_ERROR_CODES.SERVER_ERROR]: 'unreachable',
  [MODEL_ERROR_CODES.RESPONSE_INVALID]: 'schema',
  [MODEL_ERROR_CODES.SCHEMA_INVALID]: 'schema',
  [MODEL_ERROR_CODES.CONFIG_MISSING]: 'config',
  [MODEL_ERROR_CODES.PRIVACY_VIOLATION]: 'privacy',
};

/** 一个失败类别分组（键 + 中文名） */
export interface AnomalyCategory {
  key: string;
  label: string;
}

/**
 * 判断这条运行算不算异常。
 *
 * 判据是「这条没走成」，不是状态名：
 * 写回失败待人工、已转待人工处理、裁决判了拒判 —— 三种都算；
 * 挂着等人签字的危急值**不算**（那是待办，不是异常）。
 */
export function isAnomalyRun(run: RunRecord): boolean {
  if (run.pending_writeback) return true;
  if (run.state === '待人工处理') return true;
  if (run.adjudication?.verdict === 'reject') return true;
  return false;
}

/**
 * 这条运行的失败类别分组。
 *
 * 取值顺序（从具体到笼统）：
 * 1. **模型给了结论** → 采信模型的受控类别；
 * 2. **模型这一腿没给出结论** → 按来源分变体（不可达 / 不确定 / 结构错 / 没配 / 拒发）；
 * 3. **失败分类是受控类别**（最后一次错误或失败那一步记的）→ 用受控类别的中文名；
 * 4. **写回失败分色**（配置错 / 服务异常 / 网络错 / 待人工核对）；
 * 5. **拒判错误码族**（绑定不上 / 结果不可回传 / 危急值判不了）；
 * 6. 什么都没有 → 「未归因（模型不可达）」——**宁可说不知道**。
 */
export function categoryOf(
  run: RunRecord,
  attribution: AnomalyAttribution | null = null,
): AnomalyCategory {
  // 1) 模型给了结论
  if (attribution) {
    if (attribution.source === 'model' && attribution.failure_category !== 'unknown') {
      return {
        key: `cat:${attribution.failure_category}`,
        label: FAILURE_CATEGORY_META[attribution.failure_category].label,
      };
    }
    // 模型自己说「未归因」：证据不足，不是端点不可达
    if (attribution.source === 'model') {
      return ATTRIBUTION_GROUP.low_confidence;
    }
    return ATTRIBUTION_GROUP[attribution.source];
  }

  const errorCode = run.last_error?.error_code ?? run.adjudication?.error_code ?? null;

  // 2) 模型这一腿出过问题（错误码能说清是哪一类）
  if (errorCode && ATTRIBUTION_BY_MODEL_ERROR_CODE[errorCode]) {
    return ATTRIBUTION_GROUP[ATTRIBUTION_BY_MODEL_ERROR_CODE[errorCode]];
  }

  // 3) 失败分类是受控类别 → 模型给的结论
  //    （先看最后一次错误，再看失败的那一步；出站分色不是受控类别，会落到下一档）
  const step = failedStepOf(run);
  for (const candidate of [run.last_error?.error_class ?? null, step.error_class]) {
    if (!candidate || !isFailureCategory(candidate)) continue;
    if (candidate === 'unknown') {
      return ATTRIBUTION_GROUP.unreachable;
    }
    return { key: `cat:${candidate}`, label: FAILURE_CATEGORY_META[candidate].label };
  }

  // 4) 写回失败分色：这条错该找谁（信息科 / 厂商 / 待人工核对）
  if (run.pending_writeback) {
    const bucket = failureBucketOf(run.pending_writeback.error_code, run.pending_writeback.error_class);
    return { key: `bucket:${bucket}`, label: FAILURE_BUCKET_META[bucket].label };
  }

  // 5) 拒判类：按错误码族归类
  if (errorCode) {
    const family = REJECT_FAMILY.find((item) => errorCode.startsWith(item.prefix));
    if (family) return { key: family.key, label: family.label };
  }

  // 6) 说不出是哪一类 → 诚实写「未归因」，不编
  return ATTRIBUTION_GROUP.unreachable;
}

/**
 * 失败发生在哪一步：优先取失败过的那一步，取不到就取当前这一步。
 */
function failedStepOf(run: RunRecord): {
  name: string | null;
  evidence: string | null;
  error_class: string | null;
} {
  const failed = [...run.steps]
    .reverse()
    .find((step) => step.status === 'failed' || step.error_class);
  if (failed) {
    return {
      name: failed.name,
      evidence: failed.evidence_span ?? null,
      error_class: failed.error_class ?? null,
    };
  }
  const last = run.steps[run.steps.length - 1];
  return {
    name: last?.name ?? null,
    evidence: last?.evidence_span ?? null,
    error_class: last?.error_class ?? null,
  };
}

/**
 * 运行记录 → 异常清单的一行。
 *
 * `attributions` 是**可选**的归因表（键为运行 ID）：
 * 模型网关给出结论时由主进程传进来；没传时从运行记录里的失败信息推，
 * 推不出就如实写「未归因」。
 */
export function toAnomalyRows(
  runs: RunRecord[],
  now: string,
  attributions: Readonly<Record<string, AnomalyAttribution>> = {},
): AnomalyRow[] {
  const nowMs = Date.parse(now);
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : 0;

  const rows: AnomalyRow[] = [];

  for (const run of runs) {
    if (!isAnomalyRun(run)) continue;

    const attribution = attributions[run.run_id] ?? null;
    const category = categoryOf(run, attribution);
    const waitingMs = waitingMsOf(run, safeNowMs);
    const step = failedStepOf(run);

    // 证据句必须支撑类别：类别是模型给的就用模型的证据句；
    // 类别记在失败那一步就用那一步的证据句；
    // 都没有才退回写回失败 / 最后一次错误 / 裁决留的原文。
    const stepCarriesCategory = step.error_class !== null && isFailureCategory(step.error_class);
    const evidenceSpan =
      attribution?.evidence_span ??
      (stepCarriesCategory ? step.evidence : null) ??
      run.pending_writeback?.evidence_span ??
      run.last_error?.evidence_span ??
      step.evidence ??
      run.adjudication?.evidence?.segment ??
      null;

    /**
     * 置信度只在**模型真给了结论**时才有意义。
     *
     * 模型不可达 / 输出没过结构校验 / 未配置端点 / 材料含患者标识被拒发 ——
     * 这几种情况根本没有模型结论，那条记录里的 0 不是「模型有 0% 把握」，
     * 而是「压根没问成」。写出来会被读成「模型很确定地说不知道」，
     * 所以这里一律置空（清单上显示占位符「—」）。
     */
    const confidence =
      attribution && (attribution.source === 'model' || attribution.source === 'low_confidence')
        ? attribution.confidence
        : null;

    rows.push({
      key: run.run_id,
      run_id: run.run_id,
      specimen_no: run.specimen_no || UNKNOWN_TEXT,
      analyzer_id: run.analyzer_id || UNKNOWN_TEXT,
      test_name: run.test_name || run.test_code || UNKNOWN_TEXT,
      step_name: step.name,
      error_code:
        run.last_error?.error_code ??
        run.pending_writeback?.error_code ??
        run.adjudication?.error_code ??
        null,
      failure_category:
        attribution && attribution.failure_category !== 'unknown'
          ? attribution.failure_category
          : isFailureCategory(run.last_error?.error_class ?? '')
            ? (run.last_error?.error_class as FailureCategory)
            : null,
      category_key: category.key,
      category_label: category.label,
      attribution_source: attribution ? attribution.source : null,
      confidence,
      evidence_span: evidenceSpan,
      attempts: run.attempts ?? 0,
      waiting_text: formatWaiting(waitingMs),
      waiting_ms: waitingMs,
      source_ref: run.source?.source_ref ?? '',
      source_line_ref: run.source?.source_line_ref ?? 0,
      source_kind: run.source?.source_kind ?? null,
      /**
       * 来源定位：主进程核对过就用它的结论（含「来源不可回溯」的标记），
       * 没核对过就按来源标记**如实写出指向**（「文件名 第 N 行」），
       * 但**不断言**能不能点回去 —— 那是主进程才有资格下的判断。
       */
      source_location:
        run.source_trace?.location_text ??
        sourcePointerText(run.source?.source_ref ?? '', run.source?.source_line_ref ?? 0),
      source_line_text: run.source_trace?.line_text ?? null,
      source_trace_reason: run.source_trace?.reason ?? null,
      failed_at: run.pending_writeback?.failed_at ?? run.last_event_at ?? null,
      // 状态与回执号：导出清单要能回答「这条现在停在哪儿」「写回成功过没有」
      state: run.state,
      receipt_no: run.receipt?.receipt_no ?? null,
    });
  }

  // 排序：卡得最久的排最前（同组内按等待时长从长到短）
  return rows.sort((a, b) => (b.waiting_ms ?? -1) - (a.waiting_ms ?? -1));
}

/** 筛选条件：两项都可为空，空 = 不筛 */
export interface AnomalyFilter {
  /** 按仪器号筛 */
  analyzer_id?: string | null;
  /** 按失败类别分组键筛 */
  category_key?: string | null;
}

/** 按条件筛（空条件 = 不筛） */
export function filterAnomalyRows(rows: AnomalyRow[], filter: AnomalyFilter = {}): AnomalyRow[] {
  return rows.filter((row) => {
    if (filter.analyzer_id && row.analyzer_id !== filter.analyzer_id) return false;
    if (filter.category_key && row.category_key !== filter.category_key) return false;
    return true;
  });
}

/** 一类失败的统计 */
export interface AnomalyCategoryStat {
  key: string;
  label: string;
  count: number;
  /** 占该统计口径总数的比例（0–1） */
  ratio: number;
  /** 占比文案（整数百分比；分母为 0 时是占位符） */
  ratio_text: string;
  /** 占比的分母是谁：某台机器 / 全部异常 */
  ratio_base: 'analyzer' | 'total';
}

/** 一台机器的统计 */
export interface AnomalyAnalyzerStat {
  analyzer_id: string;
  count: number;
  /** 占全部异常条数的比例（0–1） */
  ratio: number;
  ratio_text: string;
  /** 该机器下各类失败的条数（按条数从多到少） */
  categories: AnomalyCategoryStat[];
}

/** 两维聚合的结论 */
export interface AnomalyAggregation {
  /** 异常总条数 */
  total: number;
  /** 按机器的分布（条数从多到少） */
  analyzers: AnomalyAnalyzerStat[];
  /** 按失败类别的分布（条数从多到少） */
  categories: AnomalyCategoryStat[];
}

/** 占比文案：整数百分比；分母为 0 时是占位符，不写 0% */
export function ratioText(count: number, total: number): string {
  if (total <= 0) return UNKNOWN_TEXT;
  return `${Math.round((count / total) * 100)}%`;
}

/**
 * 按仪器 × 失败类别两维聚合。
 *
 * 占比有两处，分母各不相同：
 * - `analyzers[].categories[].ratio`：**该机器自己的**条数当分母
 *   （「这台机器上通信中断占六成」）；
 * - `categories[].ratio`：全部异常条数当分母（「通信中断占全部异常的 38%」）。
 *
 * 两处的 `ratio_base` 分别标明，**不混**。
 */
export function aggregateAnomaly(rows: AnomalyRow[]): AnomalyAggregation {
  const total = rows.length;

  const byAnalyzer = new Map<string, AnomalyRow[]>();
  const byCategory = new Map<string, { label: string; count: number }>();

  for (const row of rows) {
    const list = byAnalyzer.get(row.analyzer_id) ?? [];
    list.push(row);
    byAnalyzer.set(row.analyzer_id, list);

    const entry = byCategory.get(row.category_key) ?? { label: row.category_label, count: 0 };
    entry.count += 1;
    byCategory.set(row.category_key, entry);
  }

  const categories: AnomalyCategoryStat[] = [...byCategory.entries()]
    .map(([key, entry]) => ({
      key,
      label: entry.label,
      count: entry.count,
      ratio: total > 0 ? entry.count / total : 0,
      ratio_text: ratioText(entry.count, total),
      ratio_base: 'total' as const,
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  const analyzers: AnomalyAnalyzerStat[] = [...byAnalyzer.entries()]
    .map(([analyzerId, list]) => {
      const analyzerTotal = list.length;
      const analyzerCategories = new Map<string, { label: string; count: number }>();
      for (const row of list) {
        const entry = analyzerCategories.get(row.category_key) ?? {
          label: row.category_label,
          count: 0,
        };
        entry.count += 1;
        analyzerCategories.set(row.category_key, entry);
      }
      return {
        analyzer_id: analyzerId,
        count: analyzerTotal,
        ratio: total > 0 ? analyzerTotal / total : 0,
        ratio_text: ratioText(analyzerTotal, total),
        categories: [...analyzerCategories.entries()]
          .map(([key, entry]) => ({
            key,
            label: entry.label,
            count: entry.count,
            ratio: analyzerTotal > 0 ? entry.count / analyzerTotal : 0,
            ratio_text: ratioText(entry.count, analyzerTotal),
            ratio_base: 'analyzer' as const,
          }))
          .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key)),
      };
    })
    .sort((a, b) => b.count - a.count || a.analyzer_id.localeCompare(b.analyzer_id));

  return { total, analyzers, categories };
}

/** 可筛项（供界面渲染下拉） */
export interface AnomalyFacets {
  /** 出现过的仪器号（升序） */
  analyzers: string[];
  /** 出现过的失败类别（按条数从多到少） */
  categories: AnomalyCategoryStat[];
}

/** 统计可筛项 */
export function anomalyFacets(rows: AnomalyRow[]): AnomalyFacets {
  const aggregation = aggregateAnomaly(rows);
  return {
    analyzers: aggregation.analyzers.map((item) => item.analyzer_id).sort(),
    categories: aggregation.categories,
  };
}

/** 导出元信息：生成时刻 + 当时的筛选条件 */
export interface AnomalyExportMeta {
  /** 生成时刻 */
  generated_at: string;
  /** 筛选条件的人话描述（例：全部 / 仪器 AU6800-02 · 通信中断） */
  filter_text: string;
}

/** 导出载荷：界面交给导出模块的东西（任务 44 的导出模块吃这个） */
export interface AnomalyExportPayload {
  /** 当前筛选结果 */
  rows: AnomalyRow[];
  /** 元信息 */
  meta: AnomalyExportMeta;
  /** CSV 文本（界面兜底下载用；正式导出由任务 44 的模块出 CSV / XLSX） */
  csv: string;
}

/** CSV 列名（院内中文说法，不用英文列名） */
export const ANOMALY_CSV_HEADERS = [
  '标本号',
  '仪器号',
  '项目名',
  '失败步骤',
  '失败类别',
  '失败类别置信度',
  '失败证据句',
  '重试次数',
  '等待时长',
  '来源文件',
  '来源行号',
  '错误码',
] as const;

/** CSV 单元格转义：含逗号 / 引号 / 换行的字段加引号并把引号翻倍 */
function csvCell(value: string): string {
  if (/[",\n\r]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** 置信度文案：没有归因过就写占位符，不写 0 冒充 */
function confidenceText(confidence: number | null): string {
  if (confidence === null || !Number.isFinite(confidence)) return UNKNOWN_TEXT;
  return confidence.toFixed(2);
}

/**
 * 当前筛选结果 → CSV 文本。
 *
 * 字段**只走白名单**：标本号 / 仪器号 / 项目名 / 失败步骤 / 失败类别 /
 * 置信度 / 证据句 / 重试次数 / 等待时长 / 来源文件 / 来源行号 / 错误码 ——
 * 姓名、住院号、身份证、patient_ref 一律不出现。
 *
 * 开头三行是元信息（生成时刻 + 筛选条件），便于事后追查这份清单怎么筛出来的。
 */
export function toAnomalyCsv(rows: AnomalyRow[], meta: AnomalyExportMeta): string {
  const lines: string[] = [];

  lines.push('# 《标本流转异常清单》');
  lines.push(`# 生成时刻：${meta.generated_at}`);
  lines.push(`# 筛选条件：${meta.filter_text}`);
  lines.push(ANOMALY_CSV_HEADERS.join(','));

  for (const row of rows) {
    const cells = [
      row.specimen_no,
      row.analyzer_id,
      row.test_name,
      row.step_name ?? UNKNOWN_TEXT,
      row.category_label,
      confidenceText(row.confidence),
      row.evidence_span ?? UNKNOWN_TEXT,
      String(row.attempts),
      row.waiting_text,
      row.source_ref || UNKNOWN_TEXT,
      String(row.source_line_ref || UNKNOWN_TEXT),
      row.error_code ?? UNKNOWN_TEXT,
    ];
    lines.push(cells.map(csvCell).join(','));
  }

  return `${lines.join('\n')}\n`;
}

/** 筛选条件的人话描述 */
export function filterTextOf(filter: AnomalyFilter, rows: AnomalyRow[]): string {
  const parts: string[] = [];
  if (filter.analyzer_id) parts.push(`仪器 ${filter.analyzer_id}`);
  if (filter.category_key) {
    const label = rows.find((row) => row.category_key === filter.category_key)?.category_label;
    parts.push(`失败类别 ${label ?? filter.category_key}`);
  }
  return parts.length > 0 ? parts.join(' · ') : '全部';
}
