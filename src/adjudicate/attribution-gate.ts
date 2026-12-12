/**
 * 失败归因闸门（R8）—— 任务 53「判定内核第二版」新增。
 *
 * ## 为什么有这一关
 *
 * 仪器报了告警，意味着**这次运行没产出可用结果**。这时候问「这条标本跟哪张申请单
 * 对得上」「结果审核了没有」都是问早了 —— 先要回答的是「仪器到底出了什么事」。
 *
 * 判得出，就往下走（归因类别只是元信息，不改变任何业务结论）；
 * **判不出，就不许由机器自动把它推给 LIS** —— 挂起，等检验科的人看一眼。
 *
 * 这条口径不是本轮发明的，是**标注手册早就写死、判定内核一直没实现**的：
 *
 * - `tests/gold/ANNOTATION.md` §4.7 错误码优先级表**第 1 条**：
 *   「报文有仪器告警且失败类别判不出 → `ATTRIBUTION_UNRESOLVED` /
 *   `ATTRIBUTION_ANALYZER_CONTEXT_MISSING`，规则号 R8。仪器报了告警 → 这次运行
 *   没产出可用结果，绑定与审核态还没轮到判；不把没走到的关卡算进规则号」；
 * - 同上 §8 第 9 条：型号专属告警码 + 未登记仪器型号 → 型号上下文缺失；
 *   其余语义不明的告警 → 归因未解决；
 * - 同上 §11.4 第 3 条：「**闸门次序也是口径**。仪器告警意味着这次运行没产出
 *   可用结果，归因闸门排在绑定之前」；
 * - 同上 §4.5：判不出时归未知，**不得编一个类别充数**。
 *
 * 任务 30 跑出的 v1 矩阵里，7 例归因样例全部「期望 hold / 实得 accept」——
 * 根因就是这一关在产品里**没有实现**（不是标注错了）。本文件就是补上它。
 *
 * ## 三条不能破的纪律
 *
 * 1. **判不出 ≠ 猜一个**。命中 0 个受控类别、或同时指向 ≥2 个（证据不足），
 *    一律归 `unknown` 并转人工，绝不「择一充数」；
 * 2. **模型不参与这一关**。闸门只用**确定性**词表判定 —— 模型不可达时
 *    流水线照样跑（任务 35 的硬要求），模型也永远无权决定一条结果要不要进 LIS；
 * 3. **归因结论不推进业务状态**。闸门拦的只是「自动回传」这一个动作，
 *    归因出来的类别只是元信息（`business_conclusion` 恒为 null，见
 *    `src/model/fallback.ts`）。
 *
 * ## 词表口径（与模型层共用一份）
 *
 * 受控类别与关键词词表取自 `src/model/fallback.ts` 的 `KEYWORD_RULES`
 * （任务 33 落的那份三类高置信词表：通信中断 / 条码不匹配 / 试剂耗尽）。
 * **杯位配置错与标本凝血刻意不在词表里** —— 这两类的告警措辞歧义太大
 * （"cup"、"clot"、"凝固" 经常出现在别的告警里），宁可归 `unknown` 让人看。
 * 词表只有一份：模型层拿它做兜底提示，判定内核拿它做闸门判定，两边不会各说各话。
 */
import { ATTRIBUTION_ERROR_CODES, type AttributionErrorCode } from '../core/codes.ts';
import { KEYWORD_RULES } from '../model/fallback.ts';
import { FAILURE_CATEGORY_META, type FailureCategory } from '../model/schema.ts';

/** 仪器告警（由仪器告警通道或步骤失败上下文带入） */
export interface AttributionAlarm {
  /** 告警原文 */
  text: string;
  /** 告警码 */
  code: string;
  /** 告警时刻 */
  at: string;
}

/** 失败归因闸门的输入上下文 */
export interface AttributionContext {
  /** 本次运行的仪器告警；null = 没有告警，这一关不参与 */
  alarm: AttributionAlarm | null;
  /**
   * 本次运行的仪器型号。
   *
   * 型号专属告警码（如 `A-402` / `AU-9A2` / `MODULE-7`）的含义依型号而定，
   * 没有型号上下文就判不出类别（`ANNOTATION.md` §8 第 9 条）。
   */
  analyzer_model: string | null;
}

/** 归因闸门的结论 */
export interface AttributionAdjudication {
  /** 本次运行是否带仪器告警（false = 这一关不参与） */
  applicable: boolean;
  /** 失败类别是否判得出 */
  resolved: boolean;
  /** 判得出的受控类别；判不出为 null */
  failure_category: FailureCategory | null;
  /** 是否挂起等人 */
  hold: boolean;
  /** 挂起时的错误码 */
  error_code: AttributionErrorCode | null;
  /** 阻断本次回传的规则号（放行时为空） */
  rule_id: 'R8' | '';
  /** 中文结论（直接进异常清单） */
  reason: string;
  /** 证据句（告警原文摘录） */
  evidence_span: string;
  /** 原文锚点字段位：`ALARM-CODE` / `ALARM-TEXT` */
  anchor_field: string;
  /** 原文锚点取值 */
  anchor_value: string;
  /** 命中的受控类别（判不出时为空；≥2 个 = 证据不足） */
  matched_categories: FailureCategory[];
}

/**
 * 型号专属告警码的形态（`ANNOTATION.md` §8 第 9 条，属经验推断）。
 *
 * 形如 `A-402` / `AU-9A2` / `MODULE-7`：一段字母前缀 + 一段数字或字母后缀。
 * **纯十六进制错误码（`0x81`）与纯数字不属于此形态** —— 那是厂商内部码，
 * 不带型号含义，缺型号上下文时按「语义不明」处理。
 *
 * 后缀长度取 **1–6**（不是 2–6）：手册 §8 第 9 条把 `MODULE-7` 明确列为
 * 本形态的例子，后缀只有一位数字 —— 判据必须认它，否则手册与实现对不上。
 * 任务 53 的 v2 首跑就是在这条上翻的车（`G-D2-02`），已按手册修正。
 */
export const MODEL_SPECIFIC_CODE_PATTERN = /^[A-Za-z]{1,6}-[0-9A-Za-z]{1,6}$/;

/** 证据句截断（与模型层、出站客户端同一口径） */
function truncate(text: string, max = 200): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * 告警文本命中的受控类别集合。
 *
 * 命中**唯一**类别才算判得出；命中 0 个 = 语义不明，命中 ≥2 个 = 证据不足
 * （`ANNOTATION.md` §4.5：不得编一个类别充数）。
 */
export function matchedAttributionCategories(text: string): FailureCategory[] {
  const haystack = (text ?? '').toLowerCase();
  const hits = new Set<FailureCategory>();
  for (const rule of KEYWORD_RULES) {
    for (const phrase of rule.phrases) {
      if (haystack.includes(phrase.toLowerCase())) {
        hits.add(rule.category);
        break;
      }
    }
  }
  return [...hits];
}

/**
 * 失败归因闸门。
 *
 * 返回的结论只有三种形态：
 *
 * - **不参与**（无告警）：`applicable=false`，放行不受影响；
 * - **判得出**（命中唯一受控类别）：`resolved=true`，类别只作元信息带出去；
 * - **判不出**：挂起等人工处置，错误码按「型号上下文缺失 / 语义不明」分流。
 */
export function adjudicateAttribution(context: AttributionContext): AttributionAdjudication {
  const alarm = context.alarm;
  const base = {
    applicable: false,
    resolved: false,
    failure_category: null as FailureCategory | null,
    hold: false,
    error_code: null as AttributionErrorCode | null,
    rule_id: '' as 'R8' | '',
    reason: '',
    evidence_span: '',
    anchor_field: '',
    anchor_value: '',
    matched_categories: [] as FailureCategory[],
  };

  if (!alarm) {
    return { ...base, reason: '本次运行没有仪器告警，失败归因闸门不参与' };
  }

  const model = (context.analyzer_model ?? '').trim();
  const code = (alarm.code ?? '').trim();
  const text = alarm.text ?? '';
  const evidence = truncate(text.length > 0 ? text : code);

  // ---- 分支一：型号专属告警码 + 未登记仪器型号 → 型号上下文缺失 -------------
  // 依据：`ANNOTATION.md` §8 第 9 条（经验推断，进待确认清单 P-10）
  if (model.length === 0 && MODEL_SPECIFIC_CODE_PATTERN.test(code)) {
    return {
      ...base,
      applicable: true,
      hold: true,
      error_code: ATTRIBUTION_ERROR_CODES.ANALYZER_CONTEXT_MISSING,
      rule_id: 'R8',
      evidence_span: evidence,
      anchor_field: 'ALARM-CODE',
      anchor_value: code,
      reason:
        `仪器告警码「${code}」呈型号专属形态，而本次运行未登记仪器型号，` +
        `无法判定它对应哪个受控失败类别 → 型号上下文缺失，失败类别判不出，` +
        `挂起转人工处置，不得猜一个类别充数，也不由机器自动回传`,
    };
  }

  // ---- 分支二：按受控类别词表判定 ------------------------------------------
  const matched = matchedAttributionCategories(text);

  // 命中 0 个：语义不明
  if (matched.length === 0) {
    return {
      ...base,
      applicable: true,
      hold: true,
      error_code: ATTRIBUTION_ERROR_CODES.UNRESOLVED,
      rule_id: 'R8',
      evidence_span: evidence,
      anchor_field: text.length > 0 ? 'ALARM-TEXT' : 'ALARM-CODE',
      anchor_value: text.length > 0 ? truncate(text, 120) : code,
      reason:
        `仪器告警「${evidence}」（码 ${code}）未命中任何受控失败类别 → 失败类别判不出，` +
        `归未知并挂起转人工处置，不得编一个类别充数，也不由机器自动回传`,
    };
  }

  // 命中 ≥2 个：证据不足，同样判不出
  if (matched.length > 1) {
    const labels = matched.map((item) => FAILURE_CATEGORY_META[item].label);
    return {
      ...base,
      applicable: true,
      hold: true,
      error_code: ATTRIBUTION_ERROR_CODES.UNRESOLVED,
      rule_id: 'R8',
      evidence_span: evidence,
      anchor_field: 'ALARM-TEXT',
      anchor_value: truncate(text, 120),
      matched_categories: matched,
      reason:
        `仪器告警「${evidence}」同时指向 ${labels.join(' / ')} → 证据不足，失败类别判不出，` +
        `归未知并挂起转人工处置，不得择一充数，也不由机器自动回传`,
    };
  }

  // ---- 分支三：命中唯一受控类别 → 判得出，继续往下走 ------------------------
  const category = matched[0];
  return {
    ...base,
    applicable: true,
    resolved: true,
    failure_category: category,
    evidence_span: evidence,
    anchor_field: 'ALARM-TEXT',
    anchor_value: truncate(text, 120),
    matched_categories: matched,
    reason:
      `仪器告警「${evidence}」可归因到受控类别「${FAILURE_CATEGORY_META[category].label}」，` +
      `失败类别判得出，继续按绑定与审核态判定`,
  };
}
