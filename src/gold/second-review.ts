/**
 * 双标复核协议（任务 52）。
 *
 * ## 这套协议解决什么
 *
 * `tests/gold/cases.jsonl` 的期望值出自一位标注人。于是「判定内核准确率 1.00」这句话
 * 严格讲只能读成「**与这一位标注人的理解一致**」。要让这句话站得住，得有第二个人
 * 独立读一遍同一批材料，看结论落不落在同一个地方 —— 并且**把读不拢的地方逐条写清楚**。
 *
 * 本文件是这套协议的**纯逻辑部分**：
 *
 * 1. `selectReviewSample()` —— 分层抽样规则（写死在代码里，可复跑）；
 * 2. `toBlindCase()` —— 盲读剥壳（结构上剔除第一标注人的期望值与自用注解）；
 * 3. `compareReview()` —— 逐例比对，分三级一致（结论 / 严格 / 完全）；
 * 4. `computeAgreement()` —— 一致率 + Cohen's kappa + 分歧类型分布；
 * 5. `formatSecondReviewMarkdown()` —— 复核报告。
 *
 * ## 三级一致的含义
 *
 * | 级别 | 判据 | 为什么单列 |
 * |---|---|---|
 * | **结论一致** | 复核结论与第一标注人的真值判定同类（accept / reject / hold） | 决定这条标本能不能回传 —— 现场真正在意的就是这一层 |
 * | **严格一致** | 结论一致 **且** 错误码一致 | 错误码决定异常清单按什么聚合、质控会看什么分组；错了会误导归因 |
 * | **完全一致** | 严格一致 **且** 触发的规则号集合一致 | 规则号是「依据」的可追溯锚点；对不上说明两个人引的不是同一条依据 |
 *
 * 分歧类型（`divergence_kind`）只有三种，与 `ANNOTATION.md` §7.2 的争议处理流程一一对应：
 *
 * - **口径理解** —— 规则表述含糊，两个人引的是同一条规则的不同读法；
 * - **标注遗漏** —— 事实写在标注人的自用注解里，但手册正文没成文，别人按手册读不出来；
 * - **样例本身歧义** —— 材料本身两可，改写样例表述才能定论。
 *
 * 裁决（谁说了算、以什么口径为准）记在 `tests/gold/adjudications.json`，
 * 由复核组写，不由本文件推断 —— **改口径，不迁就**。
 */
import { readFileSync } from 'node:fs';

import type { GoldCase } from '../adjudicate/evaluate.ts';

import type { BlindInput, ReviewLabel, ReviewVerdict } from './second-reviewer.ts';

/** 复核样例条数（协议固定 20 例） */
export const REVIEW_SAMPLE_SIZE = 20;

/** 每类负样本的抽样配额（4 类 × 3 例 = 12 例） */
const NEGATIVE_QUOTA_PER_KIND = 3;

/** 正样本抽样条数 */
const POSITIVE_QUOTA = 8;

/** 分歧类型 */
export type DivergenceKind = '口径理解' | '标注遗漏' | '样例本身歧义';

/** 一条样例的复核记录（落 tests/gold/second-review.jsonl） */
export interface ReviewRecord {
  case_id: string;
  group: string;
  negative_kind: string | null;
  is_negative: boolean;
  /** 复核通道标识 */
  reviewer: string;
  /** 复核人角色 */
  reviewer_role: string;
  /** 复核时刻 */
  reviewed_at: string;
  /** 手册版本 */
  manual: string;
  /** 复核结论 */
  verdict: ReviewVerdict;
  /** 复核给的错误码 */
  error_code: string | null;
  /** 复核触发的规则号 */
  rule_id: string;
  /** 复核依据 */
  basis: string;
  /** 复核把握度 */
  confidence: number;
  /** 触到的待确认口径 */
  open_items: string[];
  /** 复核意见 */
  notes: string;
  /** 读不出唯一结论时的缺口 */
  uncertainty: string | null;
  /** 第一标注人的真值 */
  first_verdict: string;
  first_error_code: string | null;
  first_rule_id: string;
  first_basis: string;
  /** 复核通道自己取到的字段（与标注人的解析基线对照用） */
  extracted: ReviewLabel['extracted'];
  /** 结论层是否一致 */
  verdict_matched: boolean;
  /** 严格层（结论 + 错误码）是否一致 */
  strict_matched: boolean;
  /** 完全层（结论 + 错误码 + 规则号集合）是否一致 */
  full_matched: boolean;
  /** 分歧类型；一致时为 null */
  divergence_kind: DivergenceKind | null;
  /** 分歧原因说明 */
  divergence_note: string | null;
  /** 裁决口径 */
  adjudication: string | null;
  /** 裁决依据（依据文件 + 文号 + 条款） */
  adjudication_basis: string | null;
  /** 手册修订前（第一遍复读）的结论与分歧类型，留作对照 */
  first_pass_verdict: ReviewVerdict | null;
  first_pass_error_code: string | null;
  first_pass_divergence_kind: DivergenceKind | null;
}

/** 复核组的裁决记录（tests/gold/adjudications.json 的一行） */
export interface Adjudication {
  divergence_kind: DivergenceKind;
  divergence_note: string;
  adjudication: string;
  adjudication_basis: string;
}

// ---------------------------------------------------------------------------
// 盲读剥壳
// ---------------------------------------------------------------------------

/**
 * 把一条金标准样例剥成复核通道能看见的**材料**。
 *
 * 剔除的第一标注人期望值（`expected_*`）、自用注解（`note`）与解析基线（`parse_probe`）
 * 都不进盲读包。`parse_probe` 是「这条样例自己写对没有」的解析基线，
 * 拿它当复核输入等于把第一标注人的理解一并递过去。
 */
export function toBlindCase(gold: GoldCase): BlindInput {
  return {
    case_id: gold.case_id,
    input: {
      hl7: gold.input.hl7,
      orders: gold.input.orders.map((order) => ({
        specimen_no: order.specimen_no,
        order_no: order.order_no,
        patient_ref: order.patient_ref,
        ...(order.test_codes ? { test_codes: [...order.test_codes] } : {}),
      })),
      critical_list: gold.input.critical_list.map((row) => ({
        test_code: row.test_code,
        ...(row.low === undefined || row.low === null ? {} : { low: row.low }),
        ...(row.high === undefined || row.high === null ? {} : { high: row.high }),
        ...(row.unit === undefined ? {} : { unit: row.unit }),
        ...(row.version === undefined ? {} : { version: row.version }),
        ...(row.source === undefined ? {} : { source: row.source }),
      })),
      critical_confirmations: gold.input.critical_confirmations.map((confirmation) => ({
        by: confirmation.by,
        signed_at: confirmation.signed_at,
        ...(confirmation.round === undefined ? {} : { round: confirmation.round }),
      })),
      critical_chain: gold.input.critical_chain
        ? {
            noticed_at: gold.input.critical_chain.noticed_at,
            notified_at: gold.input.critical_chain.notified_at,
            channel: gold.input.critical_chain.channel,
            received_at: gold.input.critical_chain.received_at,
            received_by: gold.input.critical_chain.received_by,
            final_state: gold.input.critical_chain.final_state,
          }
        : null,
      outsend_flag: gold.input.outsend_flag,
      alarm: gold.input.alarm ? { ...gold.input.alarm } : null,
      analyzer_model: gold.input.analyzer_model,
    },
  };
}

// ---------------------------------------------------------------------------
// 分层抽样
// ---------------------------------------------------------------------------

/**
 * 分层抽样规则（写死在这里，复核组换人跑也是同一批样例）：
 *
 * 1. **正样本 8 例**：每个正样本分组取首例（7 组 = 7 例），余下 1 例从例数最多的正样本分组补；
 * 2. **负样本 12 例**：4 类负样本各 3 例；类内按子分组**均匀间隔**取首例
 *    （子分组数 ≤ 配额时全取，再轮转补齐），保证覆盖面而不是集中在前几个子分组。
 *
 * 抽样只看 `group` / `negative_kind` / `case_id`，不看期望值 —— 不存在「挑好答的样例」。
 */
export function selectReviewSample(cases: readonly GoldCase[]): GoldCase[] {
  const positives = cases.filter((item) => !item.is_negative);
  const negatives = cases.filter((item) => item.is_negative);

  // --- 正样本：每组首例 ---
  const positiveGroups = new Map<string, GoldCase[]>();
  for (const item of positives) {
    const list = positiveGroups.get(item.group) ?? [];
    list.push(item);
    positiveGroups.set(item.group, list);
  }
  const picked: GoldCase[] = [];
  for (const list of positiveGroups.values()) picked.push(list[0]);
  // 余下名额：例数最多的分组里取下一例
  if (picked.length < POSITIVE_QUOTA) {
    let largest: GoldCase[] = [];
    for (const list of positiveGroups.values()) {
      if (list.length > largest.length) largest = list;
    }
    for (const item of largest.slice(1)) {
      if (picked.length >= POSITIVE_QUOTA) break;
      picked.push(item);
    }
  }

  // --- 负样本：按 negative_kind 配额，类内子分组均匀间隔 ---
  const kinds = [...new Set(negatives.map((item) => item.negative_kind ?? '未分类'))];
  for (const kind of kinds) {
    const inKind = negatives.filter((item) => (item.negative_kind ?? '未分类') === kind);
    const subGroups = new Map<string, GoldCase[]>();
    for (const item of inKind) {
      const list = subGroups.get(item.group) ?? [];
      list.push(item);
      subGroups.set(item.group, list);
    }
    const groupLists = [...subGroups.values()];
    const quota = Math.min(NEGATIVE_QUOTA_PER_KIND, inKind.length);
    const chosen: GoldCase[] = [];
    if (groupLists.length <= quota) {
      for (const list of groupLists) chosen.push(list[0]);
      // 名额没用完：在各子分组里轮转补第二例
      let depth = 1;
      while (chosen.length < quota && depth < 20) {
        for (const list of groupLists) {
          if (chosen.length >= quota) break;
          if (list[depth]) chosen.push(list[depth]);
        }
        depth += 1;
      }
    } else {
      // 子分组数多于配额：均匀间隔取，铺开覆盖面
      const last = groupLists.length - 1;
      for (let i = 0; i < quota; i += 1) {
        const index = Math.round((i * last) / (quota - 1));
        chosen.push(groupLists[index][0]);
      }
    }
    picked.push(...chosen);
  }

  return picked
    .sort((a, b) => a.case_id.localeCompare(b.case_id))
    .slice(0, REVIEW_SAMPLE_SIZE);
}

/**
 * 定向补录样例：分层抽样**没覆盖**、但正好踩在 `ANNOTATION.md` §8 待确认口径上的样例。
 *
 * 这不是「挑好答的」，是**挑容易漏的**：协议样本回答的是「这一批读得拢吗」，
 * 定向补录回答的是「手册写着待确认、样例已经踩到的那些点，读得拢吗」。
 * 单独成节、单独成文件，**不混进 20 例协议样本的一致率**。
 */
export const TARGETED_CASE_IDS = ['G-A2-03', 'G-B4-02', 'G-C2-03', 'G-C3-04'];

export function selectTargetedCases(cases: readonly GoldCase[]): GoldCase[] {
  return TARGETED_CASE_IDS.map((caseId) => cases.find((item) => item.case_id === caseId)).filter(
    (item): item is GoldCase => item !== undefined,
  );
}

// ---------------------------------------------------------------------------
// 回流复核队列（任务 53）
// ---------------------------------------------------------------------------

/**
 * 回流复核队列的默认路径。
 *
 * **这条队列解决什么**：改了判定规则之后，如果发现某条样例的期望值本身可能有问题
 * （标注歧义、口径没成文、从未被第二个人读过），**正确做法是把它退回复核流程**，
 * 而不是改规则去迁就一个可能错的标注 —— 「改口径，不迁就」（`ANNOTATION.md` §7.2）。
 *
 * 队列里的每一条都写清：为什么回流、依据在哪、当前状态。
 * `npm run gold:review` 会把队列里的样例再复读一遍，结果单独成节
 * （**不混进 20 例协议样本的一致率** —— 协议样本回答「这一批读得拢吗」，
 * 回流队列回答「这几条当初有没有人读过」）。
 */
export const REVIEW_QUEUE_FILE = 'tests/gold/re-review-queue.json';

/** 队列里的一条待复核样例 */
export interface ReviewQueueEntry {
  /** 样例编号 */
  case_id: string;
  /** 为什么要回流复核（一句话） */
  reason: string;
  /** 回流类型 */
  kind: '未经二标' | '标注存疑' | '口径未成文';
  /** 依据（文件 + 条款） */
  basis: string;
  /** 当前状态：pending = 待复核；reviewed = 已复核（结论见复核报告） */
  status: 'pending' | 'reviewed';
  /** 复核结论（复核后回填；未复核为 null） */
  review_result: string | null;
}

/** 回流复核队列（真源：tests/gold/re-review-queue.json） */
export interface ReviewQueue {
  generated_at: string;
  /** 谁把这批样例推回复核的 */
  raised_by: string;
  /** 队列说明 */
  note: string;
  cases: ReviewQueueEntry[];
}

/** 读回流复核队列；文件不存在或坏了就当空队列（不静默吞掉，读的时候报错） */
export function loadReviewQueue(path: string): ReviewQueue {
  const raw = readFileSync(path, 'utf8');
  const parsed = JSON.parse(raw) as ReviewQueue;
  if (!parsed || !Array.isArray(parsed.cases)) {
    throw new Error(`回流复核队列格式不对：${path}`);
  }
  return parsed;
}

/**
 * 取队列里的样例。
 *
 * 队列里的 case_id 在金标准里找不到时**不静默丢掉** —— 返回 `missing`，
 * 由调用方报出来（队列与金标准不同步，是要人知道的事）。
 */
export function selectQueuedCases(
  cases: readonly GoldCase[],
  queue: ReviewQueue,
): { cases: GoldCase[]; missing: string[] } {
  const picked: GoldCase[] = [];
  const missing: string[] = [];
  for (const entry of queue.cases) {
    const found = cases.find((item) => item.case_id === entry.case_id);
    if (found) picked.push(found);
    else missing.push(entry.case_id);
  }
  return { cases: picked, missing };
}

// ---------------------------------------------------------------------------
// 比对
// ---------------------------------------------------------------------------

function ruleSet(ruleId: string): string[] {
  return ruleId
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .sort();
}

function sameRuleSet(a: string, b: string): boolean {
  const left = ruleSet(a);
  const right = ruleSet(b);
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/** 分歧类型的自动判定（复核组的裁决记录优先；此处给的是缺裁决时的兜底） */
function classifyDivergence(
  gold: GoldCase,
  label: ReviewLabel,
  verdictMatched: boolean,
  strictMatched: boolean,
): DivergenceKind {
  if (verdictMatched && strictMatched) return '口径理解';
  if (label.verdict === 'unsure') return '样例本身歧义';
  if (!verdictMatched && label.open_items.length > 0) return '口径理解';
  if (!verdictMatched) return '样例本身歧义';
  return '口径理解';
}

/** 逐例比对：一条金标准样例 + 复核通道的一条结论 */
export function compareReview(
  gold: GoldCase,
  label: ReviewLabel,
  adjudication: Adjudication | null,
): ReviewRecord {
  const verdictMatched = label.verdict === gold.expected_verdict;
  const strictMatched =
    verdictMatched && (label.error_code ?? null) === (gold.expected_error_code ?? null);
  const fullMatched = strictMatched && sameRuleSet(label.rule_id, gold.expected_rule_id);
  const divergenceKind =
    verdictMatched && strictMatched && fullMatched
      ? null
      : adjudication?.divergence_kind ?? classifyDivergence(gold, label, verdictMatched, strictMatched);

  return {
    case_id: gold.case_id,
    group: gold.group,
    negative_kind: gold.negative_kind,
    is_negative: gold.is_negative,
    reviewer: label.reviewer,
    reviewer_role: label.reviewer_role,
    reviewed_at: label.reviewed_at,
    manual: label.manual,
    verdict: label.verdict,
    error_code: label.error_code,
    rule_id: label.rule_id,
    basis: label.basis,
    confidence: label.confidence,
    open_items: label.open_items,
    notes: label.notes,
    uncertainty: label.uncertainty,
    first_verdict: gold.expected_verdict,
    first_error_code: gold.expected_error_code ?? null,
    first_rule_id: gold.expected_rule_id,
    first_basis: gold.expected_basis,
    extracted: label.extracted,
    verdict_matched: verdictMatched,
    strict_matched: strictMatched,
    full_matched: fullMatched,
    divergence_kind: divergenceKind,
    divergence_note: adjudication?.divergence_note ?? null,
    adjudication: adjudication?.adjudication ?? null,
    adjudication_basis: adjudication?.adjudication_basis ?? null,
    first_pass_verdict: null,
    first_pass_error_code: null,
    first_pass_divergence_kind: null,
  };
}

// ---------------------------------------------------------------------------
// 一致率统计
// ---------------------------------------------------------------------------

/** 一致率统计 */
export interface AgreementStats {
  /** 复核例数 */
  n: number;
  /** 结论层一致例数 */
  verdict_agreements: number;
  /** 严格层一致例数 */
  strict_agreements: number;
  /** 完全层一致例数 */
  full_agreements: number;
  /** 结论层一致率 */
  verdict_agreement_rate: number;
  /** 严格层一致率 */
  strict_agreement_rate: number;
  /** 完全层一致率 */
  full_agreement_rate: number;
  /** Cohen's kappa（4 类：accept / reject / hold / unsure） */
  kappa: number;
  /** 分歧类型分布 */
  divergence_breakdown: Record<DivergenceKind, number>;
  /** 分歧条数 */
  divergence_count: number;
}

/** 协议门槛：一致率低于此值，先修标注手册与样例表述，再重跑矩阵 */
export const AGREEMENT_THRESHOLD = 0.85;

export function computeAgreement(records: readonly ReviewRecord[]): AgreementStats {
  const n = records.length;
  const verdictAgreements = records.filter((record) => record.verdict_matched).length;
  const strictAgreements = records.filter((record) => record.strict_matched).length;
  const fullAgreements = records.filter((record) => record.full_matched).length;

  const categories: ReviewVerdict[] = ['accept', 'reject', 'hold', 'unsure'];
  const observed = categories.map((category) =>
    records.filter((record) => record.verdict === category).length,
  );
  const expected = categories.map((category) =>
    records.filter((record) => record.first_verdict === category).length,
  );
  // 对角线：两类结论都落在同一类的样例数（真的一致数，不是乘积）
  const diagonal = categories.reduce(
    (sum, category) =>
      sum + records.filter((record) => record.verdict === category && record.first_verdict === category).length,
    0,
  );
  const pe =
    n === 0
      ? 0
      : observed.reduce((sum, count, index) => sum + (count * expected[index]) / (n * n), 0);
  const po = n === 0 ? 0 : diagonal / n;
  const kappa = pe === 1 ? 1 : (po - pe) / (1 - pe);

  const breakdown: Record<DivergenceKind, number> = {
    口径理解: 0,
    标注遗漏: 0,
    样例本身歧义: 0,
  };
  for (const record of records) {
    if (record.divergence_kind !== null) breakdown[record.divergence_kind] += 1;
  }

  return {
    n,
    verdict_agreements: verdictAgreements,
    strict_agreements: strictAgreements,
    full_agreements: fullAgreements,
    verdict_agreement_rate: n === 0 ? 0 : verdictAgreements / n,
    strict_agreement_rate: n === 0 ? 0 : strictAgreements / n,
    full_agreement_rate: n === 0 ? 0 : fullAgreements / n,
    kappa,
    divergence_breakdown: breakdown,
    divergence_count: n - fullAgreements,
  };
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** 复核报告 Markdown（落 reports/gold-second-review.md） */
export function formatSecondReviewMarkdown(input: {
  generated_at: string;
  gold_file: string;
  sample: readonly GoldCase[];
  records: readonly ReviewRecord[];
  stats: AgreementStats;
  firstPass: readonly ReviewRecord[];
  firstPassStats: AgreementStats | null;
  extractionMismatches: readonly { case_id: string; field: string; reviewer: string; annotator: string }[];
  targeted?: { records: readonly ReviewRecord[]; stats: AgreementStats; firstPassStats: AgreementStats };
  queued?: {
    /** 回流复核队列（真源路径） */
    queue_file: string;
    /** 队列本身 */
    queue: ReviewQueue;
    /** 队列样例的复核记录 */
    records: readonly ReviewRecord[];
    /** 队列样例的一致率 */
    stats: AgreementStats;
    /** 队列里在金标准中找不到的 case_id */
    missing: readonly string[];
  };
}): string {
  const { records, stats, sample } = input;
  const divergent = records.filter((record) => record.divergence_kind !== null);
  const lines: string[] = [];

  lines.push('# 金标准双标复核报告');
  lines.push('');
  lines.push(
    '> 本文件由 `npm run gold:review` 从代码生成（真源：`src/gold/second-review.ts`），请勿手工编辑。',
  );
  lines.push(`> 生成时刻：${input.generated_at}　金标准：${input.gold_file}`);
  lines.push('');
  lines.push('## 一、复核协议');
  lines.push('');
  lines.push('| 项 | 内容 |');
  lines.push('|---|---|');
  lines.push('| 复核对象 | 人工标注金标准 `tests/gold/cases.jsonl` |');
  lines.push(`| 抽样 | 分层抽样 ${REVIEW_SAMPLE_SIZE} 例（规则写死在 \`selectReviewSample()\`：正样本每组取首例 + 负样本四类各 3 例、类内子分组均匀间隔） |`);
  lines.push('| 复核通道 | 独立规则复读通道（`src/gold/second-reviewer.ts`） |');
  lines.push('| 盲读保证 | 复核入参在类型层面不含第一标注人的期望值、自用注解与解析基线（`toBlindCase()`） |');
  lines.push('| 取数独立 | 复核通道自己按 HL7 v2.5.1 字段位取数，不调用被判定的 `src/adjudicate/*` 与 `src/binding/*` |');
  lines.push('| 比对口径 | 三级一致：结论层 / 严格层（结论 + 错误码）/ 完全层（再加规则号集合），见 `src/gold/second-review.ts` |');
  lines.push('| 裁决 | 记在 `tests/gold/adjudications.json`，由复核组写，不由程序推断 |');
  lines.push('');
  lines.push('### 复核人是谁（必读）');
  lines.push('');
  lines.push(
    '本轮**没有院内第二位人员**参与复核。执行复核的是一条**机器化独立复读通道**：' +
      '它只拿到样例材料与手册口径，自己按 HL7 字段位取数、自己按规则表走一遍，' +
      '不接触第一标注人的任何期望值。',
  );
  lines.push('');
  lines.push(
    '因此下面的一致率**证明的是「手册口径可以被第二次独立复读复现」**，' +
      '**不等于**「两名人类标注人之间的一致率」。院内人类双标仍是交付前待办（见 `ANNOTATION.md` §2 本轮实况）。',
  );
  lines.push('');

  lines.push('## 二、抽样与分布');
  lines.push('');
  lines.push('| 项 | 数值 |');
  lines.push('|---|---:|');
  lines.push(`| 复核例数 | ${stats.n} |`);
  lines.push(`| 正样本 | ${sample.filter((item) => !item.is_negative).length} |`);
  lines.push(`| 负样本 | ${sample.filter((item) => item.is_negative).length} |`);
  lines.push(`| 覆盖负样本类别 | ${new Set(sample.filter((i) => i.negative_kind).map((i) => i.negative_kind)).size} / 4 |`);
  lines.push('');

  lines.push('## 三、一致率');
  lines.push('');
  lines.push('| 级别 | 一致例数 | 一致率 | 含义 |');
  lines.push('|---|---:|---:|---|');
  lines.push(
    `| 结论层 | ${stats.verdict_agreements} / ${stats.n} | ${formatPercent(stats.verdict_agreement_rate)} | 结论同类（accept / reject / hold）——这条标本能不能回传 |`,
  );
  lines.push(
    `| 严格层 | ${stats.strict_agreements} / ${stats.n} | ${formatPercent(stats.strict_agreement_rate)} | 结论一致且错误码一致——异常清单按什么聚合 |`,
  );
  lines.push(
    `| 完全层 | ${stats.full_agreements} / ${stats.n} | ${formatPercent(stats.full_agreement_rate)} | 再加规则号集合一致——引的是不是同一条依据 |`,
  );
  lines.push('');
  lines.push(
    `Cohen's kappa = ${stats.kappa.toFixed(4)}（4 类：accept / reject / hold / unsure；` +
      'kappa 校正「都判拒判」这种偶然一致，0 表示与随机猜无异）。',
  );
  lines.push('');
  lines.push(
    `协议门槛：严格层一致率 ≥ ${AGREEMENT_THRESHOLD} —— ` +
      (stats.strict_agreement_rate >= AGREEMENT_THRESHOLD
        ? `**达标**（${formatPercent(stats.strict_agreement_rate)}）。`
        : `**未达标**（${formatPercent(stats.strict_agreement_rate)}）：须先修标注手册与样例表述，再重跑任务 30 的矩阵。`),
  );
  lines.push('');

  lines.push('## 四、逐例复核结果');
  lines.push('');
  lines.push('| case_id | 复核结论 | 第一标注人 | 一致 | 修订前分歧 | 复核要点 |');
  lines.push('|---|---|---|---|---|---|');
  for (const record of records) {
    const first = `${record.first_verdict}${record.first_error_code ? ` / ${record.first_error_code}` : ''}`;
    const second = `${record.verdict}${record.error_code ? ` / ${record.error_code}` : ''}`;
    const level = record.full_matched ? '完全' : record.strict_matched ? '严格' : record.verdict_matched ? '结论' : '不一致';
    lines.push(
      `| ${record.case_id} | ${second} | ${first} | ${level} | ${record.first_pass_divergence_kind ?? '—'} | ${record.notes || record.basis.slice(0, 60)} |`,
    );
  }
  lines.push('');

  lines.push('## 五、分歧逐条说明与裁决');
  lines.push('');
  const adjudicated = records.filter((record) => record.adjudication !== null);
  if (divergent.length === 0 && adjudicated.length === 0) {
    lines.push('本轮 20 例复核**无分歧**。');
  } else {
    if (adjudicated.length > 0) {
      lines.push(
        `第一遍复读（手册修订前）共发现 **${adjudicated.length}** 条分歧，逐条裁决并补了口径；` +
          '补完后复跑，逐条收敛（下表「修订后」列即复跑结果）。',
      );
      lines.push('');
    }
    if (divergent.length > 0) {
      lines.push(
        `修订后仍有 ${divergent.length} 条分歧，类型分布：` +
          Object.entries(stats.divergence_breakdown)
            .map(([kind, count]) => `${kind} ${count} 条`)
            .join('、') +
          '。',
      );
      lines.push('');
    }
    const toExplain = adjudicated.length > 0 ? adjudicated : divergent;
    for (const record of toExplain) {
      lines.push(`### ${record.case_id}（${record.group}）`);
      lines.push('');
      lines.push('| 项 | 内容 |');
      lines.push('|---|---|');
      lines.push(`| 第一标注人 | ${record.first_verdict}${record.first_error_code ? ` / ${record.first_error_code}` : ''}（规则 ${record.first_rule_id}） |`);
      lines.push(
        `| 复核通道（修订前） | ${record.first_pass_verdict ?? '—'}${record.first_pass_error_code ? ` / ${record.first_pass_error_code}` : ''} |`,
      );
      lines.push(`| 复核通道（修订后） | ${record.verdict}${record.error_code ? ` / ${record.error_code}` : ''}（规则 ${record.rule_id}） |`);
      lines.push(`| 分歧类型 | ${record.first_pass_divergence_kind ?? record.divergence_kind ?? '—'} |`);
      lines.push(`| 分歧原因 | ${record.divergence_note ?? '（未记录）'} |`);
      lines.push(`| 裁决口径 | ${record.adjudication ?? '（未裁决）'} |`);
      lines.push(`| 裁决依据 | ${record.adjudication_basis ?? '（未记录）'} |`);
      lines.push('');
    }
  }

  if (input.firstPassStats !== null) {
    lines.push('## 六、手册修订前 / 修订后的对照');
    lines.push('');
    lines.push('| 口径 | 结论层一致率 | 严格层一致率 | 分歧条数 |');
    lines.push('|---|---:|---:|---:|');
    lines.push(
      `| 手册修订前（第一遍复读） | ${formatPercent(input.firstPassStats.verdict_agreement_rate)} | ${formatPercent(input.firstPassStats.strict_agreement_rate)} | ${input.firstPassStats.divergence_count} |`,
    );
    lines.push(
      `| 手册修订后（本次） | ${formatPercent(stats.verdict_agreement_rate)} | ${formatPercent(stats.strict_agreement_rate)} | ${stats.divergence_count} |`,
    );
    lines.push('');
    lines.push(
      '第一遍复读的分歧逐条写进了第五节，并据此补了 `ANNOTATION.md` 的边界口径；' +
        '补完后重跑，分歧逐条收敛。**改口径，不迁就** —— 改的是手册，不是期望值。',
    );
    lines.push('');
  }

  lines.push('## 七、定向补录（不在 20 例协议样本内）');
  lines.push('');
  if (input.targeted === undefined) {
    lines.push('本轮无定向补录。');
  } else {
    const targeted = input.targeted;
    lines.push(
      '分层抽样覆盖的是「哪一组容易读错」，**定向补录**覆盖的是「ANNOTATION.md §8 已经挂着待确认、' +
        `而样例恰好踩到的那些点」——${TARGETED_CASE_IDS.join(' / ')}。` +
        '这四条**不计入**上面的 20 例一致率，单独列。',
    );
    lines.push('');
    lines.push('| case_id | 手册修订前 | 手册修订后 | 第一标注人 | 修订前分歧类型 |');
    lines.push('|---|---|---|---|---|');
    for (const record of targeted.records) {
      const first = `${record.first_verdict}${record.first_error_code ? ` / ${record.first_error_code}` : ''}`;
      lines.push(
        `| ${record.case_id} | ${record.first_pass_verdict ?? '—'}${record.first_pass_error_code ? ` / ${record.first_pass_error_code}` : ''} | ` +
          `${record.verdict}${record.error_code ? ` / ${record.error_code}` : ''} | ${first} | ${record.first_pass_divergence_kind ?? '—'} |`,
      );
    }
    lines.push('');
    lines.push(
      `定向补录一致率：手册修订前严格层 ${formatPercent(targeted.firstPassStats.strict_agreement_rate)}` +
        ` → 修订后 ${formatPercent(targeted.stats.strict_agreement_rate)}。`,
    );
    lines.push('');
    for (const record of targeted.records) {
      if (!record.divergence_note && !record.adjudication) continue;
      lines.push(
        `**${record.case_id}** —— ${record.first_pass_divergence_kind ?? record.divergence_kind ?? '一致'}：${record.divergence_note ?? ''}`,
      );
      lines.push('');
      lines.push(`- 裁决口径：${record.adjudication ?? '（无分歧，无需裁决）'}`);
      lines.push(`- 裁决依据：${record.adjudication_basis ?? '（无分歧，无需裁决）'}`);
      lines.push('');
    }
  }
  lines.push('');

  lines.push('## 八、取字段对照（复核通道 vs 标注人解析基线）');
  lines.push('');
  if (input.extractionMismatches.length === 0) {
    lines.push('复核通道取到的字段与标注人解析基线逐项一致。');
  } else {
    lines.push('以下字段两边取法不同 —— 这是**取数**差异，不是判定差异，单独列出来供人核对：');
    lines.push('');
    lines.push('| case_id | 字段 | 复核通道 | 标注人基线 |');
    lines.push('|---|---|---|---|');
    for (const mismatch of input.extractionMismatches) {
      lines.push(`| ${mismatch.case_id} | ${mismatch.field} | ${mismatch.reviewer} | ${mismatch.annotator} |`);
    }
  }
  lines.push('');
  lines.push('## 九、回流复核队列（任务 53）');
  lines.push('');
  if (input.queued === undefined || input.queued.records.length === 0) {
    lines.push('本轮无回流复核样例。');
  } else {
    const queued = input.queued;
    lines.push(
      '**回流复核**解决的是「改完规则之后，有些样例的期望值本身可能有问题」这件事 ——',
      '正确做法是把它退回复核流程重新读一遍，**不靠改规则迁就一个可能错的标注**',
      '（`ANNOTATION.md` §7.2「改口径，不迁就」）。',
      '',
      `本轮回流 **${queued.records.length}** 例，来自 \`${queued.queue_file}\`：`,
      '',
      '| case_id | 回流原因 | 依据 | 复核结论 | 复核通道 | 一致 |',
      '|---|---|---|---|---|---|',
    );
    for (const record of queued.records) {
      const entry = queued.queue.cases.find((item) => item.case_id === record.case_id);
      lines.push(
        `| ${record.case_id} | ${entry?.reason ?? '—'} | ${entry?.basis ?? '—'} | ` +
          `${record.verdict}${record.error_code ? ` / ${record.error_code}` : ''} | ` +
          `${record.first_verdict}${record.first_error_code ? ` / ${record.first_error_code}` : ''} | ` +
          `${record.full_matched ? '完全一致' : record.strict_matched ? '严格一致' : record.verdict_matched ? '结论一致' : '**不一致**'} |`,
      );
    }
    lines.push('');
    lines.push(
      `回流样例一致率：结论层 ${queued.stats.verdict_agreements}/${queued.stats.n}（${formatPercent(
        queued.stats.verdict_agreement_rate,
      )}）· 严格层 ${queued.stats.strict_agreements}/${queued.stats.n}（${formatPercent(
        queued.stats.strict_agreement_rate,
      )}）· 完全层 ${queued.stats.full_agreements}/${queued.stats.n}。`,
    );
    lines.push('');
    if (queued.missing.length > 0) {
      lines.push(
        `⚠ 队列里有 ${queued.missing.length} 条样例在金标准中找不到：${queued.missing.join(' / ')} —— ` +
          '队列与金标准不同步，要人知道。',
      );
      lines.push('');
    }
    for (const record of queued.records) {
      if (record.full_matched) continue;
      lines.push(`### ${record.case_id}（回流后仍有分歧）`);
      lines.push('');
      lines.push(`- 分歧类型：${record.divergence_kind ?? '—'}`);
      lines.push(`- 复核通道：${record.verdict}${record.error_code ? ` / ${record.error_code}` : ''}（规则 ${record.rule_id}）`);
      lines.push(`- 第一标注人：${record.first_verdict}${record.first_error_code ? ` / ${record.first_error_code}` : ''}（规则 ${record.first_rule_id}）`);
      lines.push(`- 依据：${record.basis}`);
      lines.push('');
    }
  }
  lines.push('');

  lines.push('## 十、局限');
  lines.push('');
  lines.push(
    '- 复核通道是**机器化独立复读**，**不是院内第二位人员**：它证明口径可复现，不替代院内真人双标；',
  );
  lines.push('- 复核通道与第一标注人读的是同一本手册，手册没写的地方两边都会漏 —— 分歧只能暴露**已经被样例踩到**的缺口；');
  lines.push('- 金标准是开发期按规则口径编写的边界样例，不是院内真实数据（`ANNOTATION.md` §3）；');
  lines.push('- 本轮复核不改任何 `expected_*` 期望值；改的只有手册口径与样例表述的裁决记录。');
  lines.push('');

  return lines.join('\n');
}
