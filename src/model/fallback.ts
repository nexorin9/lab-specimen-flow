import { MODEL_ERROR_CODES, type ModelErrorCode } from '../core/codes.ts';
import {
  DEGRADE_TEXT_CONFIG,
  DEGRADE_TEXT_PRIVACY,
  DEGRADE_TEXT_SCHEMA,
  DEGRADE_TEXT_UNREACHABLE,
  type AttributionResult,
} from './gateway.ts';
import { FAILURE_CATEGORY_META, type FailureCategory } from './schema.ts';

/**
 * 失败归因的兜底与统一裁决。
 *
 * 模型这一腿是「加分项」，不是「流水线的前提」——所以本模块只回答两件事：
 *
 * 1. **模型没给出可用结论时，怎么给一个诚实的结论**；
 * 2. **这个结论是谁给的、要不要转人工**。
 *
 * 四条纪律（每一条都对应一次真实翻车）：
 *
 * 1. **不编类别**：模型不可达、模型不自信、模型压根没配 —— 一律给 `unknown`，
 *    并在展示串里写清原因（「未归因（模型不可达）」/「未归因（置信度不足 0.30）」）。
 *    异常清单一列是要**按类别聚合**的，混进编出来的类别，
 *    周质控会上「本周通信中断 37 条」这句话就不作数了；
 * 2. **关键词兜底只覆盖三类高置信类别**（通信中断 / 条码不匹配 / 试剂耗尽），
 *    杯位配置错与标本凝血**刻意不覆盖** —— 这两类的告警措辞歧义太大
 *    （"cup"、"clot"、"凝固" 经常出现在别的告警里），宁可归 `unknown` 让人看；
 * 3. **关键词兜底不顶替主类别**：它只进 `keyword_hint` 与 `human_hint`，
 *    让技术组长知道「告警原文里其实写着『communication timeout』」，
 *    但清单的「失败类别」列仍如实写「未归因（模型不可达）」——
 *    那一列回答的是「模型说了什么」，不是「我们猜了什么」；
 * 4. **不推进业务状态**：本模块产出的东西全是**元信息**，
 *    `business_conclusion` 恒为 `null`；回传步骤照常按规则重试，
 *    危急值待确认也只能由双人签字回执解除 —— 归因归因不了放不放行。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：
 * 源产品只判定 retryable / non-retryable，**不给业务归因**，
 * 本模块（连同 `src/model/gateway.ts`）为必须新建能力。
 */

/** 关键词兜底覆盖的三类高置信类别 */
export const KEYWORD_FALLBACK_CATEGORIES = ['comm_lost', 'barcode_mismatch', 'reagent_exhausted'] as const;

export type KeywordFallbackCategory = (typeof KEYWORD_FALLBACK_CATEGORIES)[number];

/** 关键词命中即视为高置信（词表要求字面明确，不靠猜） */
export const KEYWORD_FALLBACK_CONFIDENCE = 0.8;

/** 默认置信度阈值：低于此值一律归 unknown 并转人工 */
export const DEFAULT_MIN_CONFIDENCE = 0.6;

/** 兜底词表：一类一条，词条刻意挑「字面就说明问题」的写法 */
export interface KeywordRule {
  /** 归到的受控类别 */
  category: KeywordFallbackCategory;
  /** 词条（小写比对；中文不受大小写影响） */
  phrases: readonly string[];
}

/**
 * 关键词词表。
 *
 * 只收**不含糊**的词条：像 "timeout" 这种单独出现的词不收
 * （可能是别的超时），只收 "communication timeout"、"comm timeout" 这类
 * 明确指向通信的写法；条码同理，只收 "barcode mismatch"、"条码不匹配"，
 * 不收裸的 "barcode"（仪器打 "barcode ok" 也会命中）。
 */
export const KEYWORD_RULES: readonly KeywordRule[] = [
  {
    category: 'comm_lost',
    phrases: [
      '通信中断',
      '通信失败',
      '通讯中断',
      '连接中断',
      '连接失败',
      '连接超时',
      '连接被重置',
      '读取超时',
      '响应超时',
      '心跳丢失',
      '设备离线',
      '仪器离线',
      'communication timeout',
      'communication error',
      'communication lost',
      'comm timeout',
      'comm lost',
      'comm error',
      'connection timeout',
      'connection reset',
      'connection refused',
      'connection lost',
      'no response from instrument',
      'link down',
      'socket closed',
      'timed out',
    ],
  },
  {
    category: 'barcode_mismatch',
    phrases: [
      '条码不匹配',
      '条码不符',
      '条码错误',
      '条码无法识别',
      '条码读取失败',
      '条码扫描失败',
      '扫码失败',
      '标签不符',
      '样本号不符',
      '编号不符',
      'barcode mismatch',
      'barcode error',
      'invalid barcode',
      'barcode not found',
      'barcode read failed',
      'scan failure',
      'scan error',
      'sample id mismatch',
      'unknown sample id',
      'label mismatch',
    ],
  },
  {
    category: 'reagent_exhausted',
    phrases: [
      '试剂耗尽',
      '试剂不足',
      '试剂余量不足',
      '试剂用完',
      '试剂已用完',
      '耗材用完',
      '试纸用完',
      '试纸不足',
      'reagent exhausted',
      'reagent empty',
      'reagent low',
      'no reagent',
      'insufficient reagent',
      'out of reagent',
      'test strip exhausted',
      'consumable exhausted',
    ],
  },
];

/** 关键词兜底结果 */
export interface KeywordFallbackResult {
  /** 是否命中三类高置信类别之一 */
  matched: boolean;
  /** 命中的受控类别；未命中为 `unknown` */
  failure_category: FailureCategory;
  /** 置信度：命中为 0.8，未命中为 0 */
  confidence: number;
  /** 命中的词条（按原文大小写摘录）；未命中为 null */
  matched_phrase: string | null;
  /** 原文证据句（逐字摘录，带上下文） */
  evidence_span: string;
  /** 给检验科的一句提示 */
  human_hint: string;
}

/** 归因来源：这个结论是谁给的 */
export type AttributionSource =
  /** 模型给了合规且够自信的结论 */
  | 'model'
  /** 模型给了但置信度不足 */
  | 'low_confidence'
  /** 模型端点不可达（连接失败 / 超时 / 5xx） */
  | 'unreachable'
  /** 模型输出未通过结构校验 */
  | 'schema'
  /** 未配置模型端点 */
  | 'config'
  /** 材料含患者标识，拒发 */
  | 'privacy';

/** 统一裁决后的归因结论（进异常清单的「失败类别」列） */
export interface ResolvedAttribution {
  /** 受控失败类别；主类别只有一个来源，不混 */
  failure_category: FailureCategory;
  /** 展示串：直接进清单「失败类别」列 */
  display: string;
  /** 结论来源 */
  source: AttributionSource;
  /** 置信度；兜底路径为 0 */
  confidence: number;
  /** 是否需要人工判断 */
  needs_manual: boolean;
  /** 转人工的原因（needs_manual 为 false 时为 null） */
  manual_reason: string | null;
  /** 证据句：原文摘录，可直接粘给厂商工程师 */
  evidence_span: string;
  /** 给检验科同事的一句处理提示 */
  human_hint: string;
  /**
   * 业务结论：**恒为 null**。
   *
   * 归因只是元信息 —— 它不推进任何状态、不写回任何业务结论。
   * 写死成 `null` 类型，是为了让「归因顺手推进了业务」这件事在编译期就写不出来。
   */
  business_conclusion: null;
  /** 关键词兜底结果（只作提示，不顶替主类别） */
  keyword_hint: KeywordFallbackResult | null;
  /** 模型侧错误码；模型给了结论时为 null */
  error_code: ModelErrorCode | null;
  /** 模型侧降级文案；未降级为 null */
  degrade_reason: string | null;
}

/** 异常清单的一行归因（导出层直接用这个形状） */
export interface AttributionRow {
  /** 受控类别（机器可聚合） */
  failure_category: FailureCategory;
  /** 展示串（人可读，如「未归因（模型不可达）」） */
  failure_category_label: string;
  /** 结论来源 */
  attribution_source: AttributionSource;
  /** 置信度 */
  confidence: number;
  /** 是否待人工判断 */
  needs_manual: boolean;
  /** 证据句 */
  evidence_span: string;
  /** 处理提示 */
  human_hint: string;
  /** 关键词提示（命中才有） */
  keyword_hint: string | null;
}

/** 关键词兜底可选参数 */
export interface KeywordFallbackOptions {
  /** 置信度阈值；高于 KEYWORD_FALLBACK_CONFIDENCE 时命中也不算数 */
  minConfidence?: number;
}

/** 证据句截断（与网关、出站客户端同一口径） */
function truncateEvidence(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

interface KeywordMatch {
  category: KeywordFallbackCategory;
  /** 命中的词条（小写） */
  phrase: string;
  /** 在小写文本中的起点 */
  index: number;
}

/**
 * 关键词兜底。
 *
 * 命中三类高置信类别之一 → 给出该类别与逐字摘录的证据句；
 * 其余一律 `unknown`（**包括**杯位配置错与标本凝血 —— 刻意不覆盖）。
 *
 * 命中多条时取**词条最长**的那条：词条越长语义越具体
 * （"communication timeout" 比 "timed out" 具体），
 * 长度相同时按词表顺序取第一条，保证结果确定、可复现。
 */
export function keywordFallback(
  text: string,
  options: KeywordFallbackOptions = {},
): KeywordFallbackResult {
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const source = text ?? '';
  const haystack = source.toLowerCase();

  let best: KeywordMatch | null = null;
  for (const rule of KEYWORD_RULES) {
    for (const phrase of rule.phrases) {
      const needle = phrase.toLowerCase();
      const index = haystack.indexOf(needle);
      if (index === -1) continue;
      if (!best || needle.length > best.phrase.length) {
        best = { category: rule.category, phrase: needle, index };
      }
    }
  }

  if (!best) {
    return {
      matched: false,
      failure_category: 'unknown',
      confidence: 0,
      matched_phrase: null,
      evidence_span: truncateEvidence(source),
      human_hint: '关键词兜底未命中，请人工判断失败类别',
    };
  }

  // 阈值比关键词自带置信度还高时，命中也不算数 —— 一律归 unknown。
  if (KEYWORD_FALLBACK_CONFIDENCE < minConfidence) {
    return {
      matched: false,
      failure_category: 'unknown',
      confidence: 0,
      matched_phrase: null,
      evidence_span: truncateEvidence(source),
      human_hint: `关键词兜底命中「${best.phrase}」但置信度 ${KEYWORD_FALLBACK_CONFIDENCE} 低于阈值 ${minConfidence}，请人工判断`,
    };
  }

  const original = source.slice(best.index, best.index + best.phrase.length);
  const label = FAILURE_CATEGORY_META[best.category].label;
  return {
    matched: true,
    failure_category: best.category,
    confidence: KEYWORD_FALLBACK_CONFIDENCE,
    matched_phrase: original,
    evidence_span: truncateEvidence(
      source.slice(Math.max(0, best.index - 30), best.index + best.phrase.length + 30),
    ),
    human_hint: `关键词兜底命中「${original}」，更像${label}，请人工核对`,
  };
}

/** 裁决可选参数 */
export interface ResolveAttributionOptions {
  /** 置信度阈值；低于此值一律归 unknown 并转人工（默认 0.6） */
  minConfidence?: number;
  /** 告警原文（关键词兜底用）；缺省用模型给的那段证据句 */
  alarm_text?: string;
}

/** 降级路径的中文展示串 */
const DEGRADE_DISPLAY: Record<Exclude<AttributionSource, 'model' | 'low_confidence'>, string> = {
  unreachable: DEGRADE_TEXT_UNREACHABLE,
  schema: DEGRADE_TEXT_SCHEMA,
  config: DEGRADE_TEXT_CONFIG,
  privacy: DEGRADE_TEXT_PRIVACY,
};

/** 判断归因结论属于哪条降级路径 */
function degradationKind(result: AttributionResult): Exclude<AttributionSource, 'model' | 'low_confidence'> {
  if (result.degrade_reason === DEGRADE_TEXT_CONFIG) return 'config';
  if (result.degrade_reason === DEGRADE_TEXT_PRIVACY) return 'privacy';
  if (result.degrade_reason === DEGRADE_TEXT_SCHEMA) return 'schema';
  if (result.degrade_reason === DEGRADE_TEXT_UNREACHABLE) return 'unreachable';

  switch (result.error_code) {
    case MODEL_ERROR_CODES.CONFIG_MISSING:
      return 'config';
    case MODEL_ERROR_CODES.PRIVACY_VIOLATION:
      return 'privacy';
    case MODEL_ERROR_CODES.RESPONSE_INVALID:
    case MODEL_ERROR_CODES.SCHEMA_INVALID:
      return 'schema';
    default:
      return 'unreachable';
  }
}

/**
 * 统一裁决：把网关的归因结果收敛成一个**诚实**的结论。
 *
 * 三条分支，泾渭分明：
 *
 * - **模型给了合规且够自信的结论** → 采信，来源 `model`；
 * - **模型给了但置信度不足** → 一律归 `unknown` 并转人工，来源 `low_confidence`；
 * - **模型没给出可用结论** → 归 `unknown`，展示串写清原因
 *   （「未归因（模型不可达）」等），关键词兜底只进提示不进类别。
 *
 * 无论走哪条分支，`business_conclusion` 恒为 `null`：
 * 归因不推进任何业务状态，回传步骤照常按规则重试。
 */
export function resolveAttribution(
  result: AttributionResult,
  options: ResolveAttributionOptions = {},
): ResolvedAttribution {
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const alarmText = options.alarm_text ?? result.attribution?.evidence_span ?? '';
  const keyword = keywordFallback(alarmText, { minConfidence });

  // 分支一：模型给了合规输出
  if (!result.degraded) {
    const confidence = result.attribution.confidence;
    const category = result.attribution.failure_category;

    // 分支一之甲：置信度不足 —— 一律归 unknown 并转人工
    if (confidence < minConfidence) {
      return {
        failure_category: 'unknown',
        display: `未归因（置信度不足 ${confidence.toFixed(2)}）`,
        source: 'low_confidence',
        confidence,
        needs_manual: true,
        manual_reason: `模型置信度 ${confidence.toFixed(2)} 低于阈值 ${minConfidence}，需人工判断`,
        evidence_span: truncateEvidence(result.attribution.evidence_span),
        human_hint: keyword.matched
          ? `模型置信度不足，请人工判断；关键词兜底提示「${keyword.matched_phrase}」更像${
              FAILURE_CATEGORY_META[keyword.failure_category].label
            }`
          : `模型置信度不足，请人工判断：${result.attribution.human_hint}`,
        business_conclusion: null,
        keyword_hint: keyword,
        error_code: null,
        degrade_reason: null,
      };
    }

    // 分支一之乙：模型自己说「未归因」（证据不足）—— 与「模型不可达」区分开
    if (category === 'unknown') {
      return {
        failure_category: 'unknown',
        display: FAILURE_CATEGORY_META.unknown.label,
        source: 'model',
        confidence,
        needs_manual: true,
        manual_reason: '模型未能给出失败类别（证据不足），需人工判断',
        evidence_span: truncateEvidence(result.attribution.evidence_span),
        human_hint: result.attribution.human_hint,
        business_conclusion: null,
        keyword_hint: keyword.matched ? keyword : null,
        error_code: null,
        degrade_reason: null,
      };
    }

    // 分支一之丙：采信模型结论
    return {
      failure_category: category,
      display: FAILURE_CATEGORY_META[category].label,
      source: 'model',
      confidence,
      needs_manual: false,
      manual_reason: null,
      evidence_span: truncateEvidence(result.attribution.evidence_span),
      human_hint: result.attribution.human_hint,
      business_conclusion: null,
      keyword_hint: null,
      error_code: null,
      degrade_reason: null,
    };
  }

  // 分支二：模型没给出可用结论 —— 诚实降级，关键词兜底只进提示
  const kind = degradationKind(result);
  const display = DEGRADE_DISPLAY[kind];
  return {
    failure_category: 'unknown',
    display,
    source: kind,
    confidence: 0,
    needs_manual: true,
    manual_reason: `${display}，未取得归因结论，需人工判断`,
    evidence_span: keyword.matched ? keyword.evidence_span : truncateEvidence(result.attribution?.evidence_span ?? ''),
    human_hint: keyword.matched
      ? keyword.human_hint
      : `${display}，关键词兜底未命中，请人工判断失败类别`,
    business_conclusion: null,
    keyword_hint: keyword,
    error_code: result.error_code ?? null,
    degrade_reason: result.degrade_reason ?? null,
  };
}

/**
 * 把归因结论挂到失败步骤上 —— **只挂元信息**。
 *
 * 返回**新对象**，原步骤一个字段都不改：状态、错误分类、已试次数、
 * 所在运行态全部原样。回传步骤因此照常按 `shouldRetryStep` 的规则重试，
 * 归因既不推进流程也不阻塞流程。
 */
export function annotateFailure<T extends object>(
  step: T,
  attribution: ResolvedAttribution,
): T & { attribution: ResolvedAttribution } {
  return { ...step, attribution };
}

/** 转成异常清单的一行 */
export function toAttributionRow(resolved: ResolvedAttribution): AttributionRow {
  return {
    failure_category: resolved.failure_category,
    failure_category_label: resolved.display,
    attribution_source: resolved.source,
    confidence: resolved.confidence,
    needs_manual: resolved.needs_manual,
    evidence_span: resolved.evidence_span,
    human_hint: resolved.human_hint,
    keyword_hint: resolved.keyword_hint?.matched
      ? `疑似${FAILURE_CATEGORY_META[resolved.keyword_hint.failure_category].label}（命中「${
          resolved.keyword_hint.matched_phrase
        }」）`
      : null,
  };
}

/** 挑出待人工判断的归因行（技术组长在界面上按这一列筛） */
export function selectNeedsManual(rows: readonly AttributionRow[]): AttributionRow[] {
  return rows.filter((row) => row.needs_manual);
}
