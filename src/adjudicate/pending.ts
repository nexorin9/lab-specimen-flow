/**
 * 待确认口径清单（open items）。
 *
 * **这份清单存在的理由**：判定内核里有几条规则没有院内官方文件可依 ——
 * 危急值阈值以院内清单为准（清单本身还没定版）、审核态字段语义来自外部标准、
 * 失败归因分类纯属经验推断。这些项如果悄悄混进硬规则，事后没人说得清
 * 「这条为什么判成这样」。所以：
 *
 * 1. 经验推断项（`Rule.inferred`）**必须**在本清单里；
 * 2. 需要院方定夺的口径（条码号段、项目字典、前导零条码…）也进本清单；
 * 3. 每项写清「现状 / 待谁定 / 出处」，能直接拿去科务会上问一句；
 * 4. `blocks_release` 标出哪些口径**没定之前不得据此放行** ——
 *    这是清单与放行之间的那一道闸，不是装饰。
 *
 * 出处主要在 `tests/gold/ANNOTATION.md` §8（标注时逐条记下的争议点）
 * 与 `spec.md` §5（规则表里标「经验推断」的项）。
 */

import { RULE_IDS, inferredRules, ruleOf, type Rule } from './rules.ts';

/** 待确认事项的分类（清单按类分组看） */
export type PendingCategory = '依据待补' | '口径待定' | '字典待回校' | '清单待确认';

export interface PendingItem {
  /** 事项号（P-01…），异常清单元信息里引它 */
  item_id: string;
  /** 事项（一句话） */
  title: string;
  /** 现状：现在按什么口径判的 */
  current_state: string;
  /** 待谁定 */
  needs_who: string;
  /** 关联规则号 */
  related_rule_ids: string[];
  /** 分类 */
  category: PendingCategory;
  /** 出处（spec / ANNOTATION 的哪一节） */
  source: string;
  /**
   * 是否阻断放行：true = 该口径没定之前，依赖它的判定**不得据此放行**
   * （要拒判就拒判、要挂起就挂起）；false = 只影响标签或样例口径，不影响放行。
   */
  blocks_release: boolean;
}

/** 待确认清单（真源；改动须同步 `spec.md` §5 与 `tests/gold/ANNOTATION.md` §8） */
export const PENDING_ITEMS: readonly PendingItem[] = [
  {
    item_id: 'P-01',
    title: '条码号段规则（试管标签与申请单条码须同一号段）',
    current_state:
      '按「号段 = 条码开头的连续字母」判定：号段不同判 BIND_SPECIMEN_FORMAT_INVALID，号段相同但流水号不同判 BIND_SPECIMEN_CONFLICT（串管）。号段口径属经验推断。',
    needs_who: '检验科 + 信息科：给出正式条码规则（号段划分与本院号段清单）',
    related_rule_ids: ['R1'],
    category: '依据待补',
    source: 'tests/gold/ANNOTATION.md §8 第 7 项；spec.md §5 R1',
    blocks_release: true,
  },
  {
    item_id: 'P-02',
    title: '标本号格式与长度上限',
    current_state: '按「字母数字 + 连字符、不超 20 位」判定，违规判 BIND_SPECIMEN_FORMAT_INVALID / BIND_SPECIMEN_LENGTH_EXCEEDED。属经验推断。',
    needs_who: '检验科：给出正式条码规则（字符集与长度上限）',
    related_rule_ids: ['R1'],
    category: '依据待补',
    source: 'tests/gold/ANNOTATION.md §8 第 3 项；spec.md §5 R1',
    blocks_release: true,
  },
  {
    item_id: 'P-03',
    title: '前导零条码的处理（SP-0012 与 SP-12 是否同一条）',
    current_state:
      '按「字符串域比对、数值化丢位即判不匹配」判定，前导零丢失判 BIND_SPECIMEN_CONFLICT。绝不按数值比较。',
    needs_who: '信息科 + HIS 厂商：确认是 HIS 接口整改，还是院内约定「只认补零后的号」',
    related_rule_ids: ['R1'],
    category: '口径待定',
    source: 'tests/gold/ANNOTATION.md §8 第 5 项；spec.md §2.1',
    blocks_release: true,
  },
  {
    item_id: 'P-04',
    title: '院内项目代码字典',
    current_state:
      '本轮用占位字典 src/binding/test-codes.ts（K / NA / GLU / WBC …）；代码不在字典内判 BIND_TEST_CODE_UNKNOWN，代码有效但这张单没开判 BIND_TEST_NOT_ON_ORDER。空字典表示不做该项判定（不把「字典没有」误判成「代码非法」）。',
    needs_who: '检验科：提供院内项目字典；信息科：按 HIS 视图真实列值回校',
    related_rule_ids: ['R1'],
    category: '字典待回校',
    source: 'tests/gold/ANNOTATION.md §8 第 4 项；spec.md §5 R1',
    blocks_release: true,
  },
  {
    item_id: 'P-05',
    title: '回报项目与申请项目的对账口径',
    current_state: '「回报项目与申请项目对不上」也归 R1：代码有效但这张单没开 / 同名不同码 → BIND_TEST_NOT_ON_ORDER；代码不在院内字典内 → BIND_TEST_CODE_UNKNOWN。',
    needs_who: '检验科：确认对账口径（同名不同码算不算同一项目）',
    related_rule_ids: ['R1'],
    category: '口径待定',
    source: 'tests/gold/ANNOTATION.md §8 第 8 项；spec.md §5 R1',
    blocks_release: true,
  },
  {
    item_id: 'P-06',
    title: '危急值阈值与清单版本',
    current_state:
      '阈值一律以 LAB_CRITICAL_LIST 指向的院内清单文件为准；本轮样例用的是合成占位值（危急值清单 v2026-03），不代表任何医院。清单读不到 / 解析不了 / 未覆盖该项目时不出危急值判定，仪器又标了危急（HH / LL）则挂起转人工。',
    needs_who: '检验科：提供院内危急值清单文件（含版本号与生效日期）',
    related_rule_ids: ['R6'],
    category: '清单待确认',
    source: 'tests/gold/ANNOTATION.md §8 第 6 项；spec.md §5 R6',
    blocks_release: true,
  },
  {
    item_id: 'P-07',
    title: 'PV1-3 床号的组件位次',
    current_state:
      '本项目取 PV1-3 的第 4 组件（索引 3）作床号；HL7 v2.5.1 规范中 Bed 是第 3 组件（索引 2）。口径已在本轮固定，等前置机实测落位复核。',
    needs_who: '信息科：按前置机实测落位确认并同步改样例与既有测试',
    related_rule_ids: ['R2'],
    category: '口径待定',
    source: 'tests/gold/ANNOTATION.md §8 第 1 项；spec.md §2.1',
    blocks_release: false,
  },
  {
    item_id: 'P-08',
    title: '旧样例的就诊号位次（PV1-19 / PV1-20）',
    current_state: 'tests/fixtures/oru-sample.hl7 的就诊号实际落在 PV1-20（多了一个分隔符），与本轮口径（PV1-19）不一致；本轮口径以 HL7 规范为准。',
    needs_who: '信息科：校正旧样例，避免两版口径混用',
    related_rule_ids: ['R2'],
    category: '口径待定',
    source: 'tests/gold/ANNOTATION.md §8 第 2 项',
    blocks_release: false,
  },
  {
    item_id: 'P-09',
    title: '审核态字段的院内执行口径（OBX-11 / OBR-25）',
    current_state:
      '依据来自 HL7 v2.5.1 外部标准（OBX-11 ∈ {F, C} 且与 OBR-25 一致、OBX-5 非空），院内无对应正式文件，故标「经验推断」。',
    needs_who: '检验科：确认本院「已审核态」的定义与哪张单据为准（OBR-25 还是 OBX-11）',
    related_rule_ids: ['R7'],
    category: '依据待补',
    source: 'spec.md §5 R7（外部标准，字段细节标经验推断）',
    blocks_release: true,
  },
  {
    item_id: 'P-10',
    title: '失败归因分类（通信中断 / 条码不匹配 / 样本杯配置错 / 试剂耗尽 / 标本凝血 / 未知）与归因闸门',
    current_state:
      '本院无官方文件。**闸门**（确定性，不依赖模型）：仪器告警在场且失败类别判不出 → 挂起转人工处置，' +
      '不由机器自动回传；告警码呈型号专属形态且未登记仪器型号 → ATTRIBUTION_ANALYZER_CONTEXT_MISSING，' +
      '其余语义不明 → ATTRIBUTION_UNRESOLVED。**归因类别**（模型 + 词表兜底）：置信度低于阈值归「未知」并转人工，' +
      '模型不可达显示「未归因（模型不可达）」。属经验推断，不得对外写成规范要求。',
    needs_who:
      '检验科 + 信息科：确认分类口径、各厂商告警码与告警文本的对应关系（尤其型号专属告警码的判据），' +
      '并确认「告警判不出就不自动回传」这条院内处置口径',
    related_rule_ids: ['R8'],
    category: '依据待补',
    source: 'spec.md §5 R8（经验推断）；tests/gold/ANNOTATION.md §4.5 / §4.7 / §8 第 9 条',
    blocks_release: false,
  },
];

/** 按规则号取待确认事项 */
export function pendingByRule(ruleId: string): PendingItem[] {
  return PENDING_ITEMS.filter((item) => item.related_rule_ids.includes(ruleId));
}

/** 按一组规则号取待确认事项（去重，按事项号排序） */
export function pendingForRules(ruleIds: readonly string[]): PendingItem[] {
  const seen = new Set<string>();
  const out: PendingItem[] = [];
  for (const item of PENDING_ITEMS) {
    if (!item.related_rule_ids.some((ruleId) => ruleIds.includes(ruleId))) continue;
    if (seen.has(item.item_id)) continue;
    seen.add(item.item_id);
    out.push(item);
  }
  return out.sort((a, b) => a.item_id.localeCompare(b.item_id));
}

/** 待确认清单汇总（异常清单元信息与界面提示用） */
export interface PendingSummary {
  /** 事项总数 */
  total: number;
  /** 其中阻断放行的事项数 */
  blocking: number;
  /** 按分类计数 */
  by_category: Record<PendingCategory, number>;
  /** 关联到这些事项的规则号（去重排序） */
  rule_ids: string[];
}

export function pendingSummary(): PendingSummary {
  const by_category = {
    依据待补: 0,
    口径待定: 0,
    字典待回校: 0,
    清单待确认: 0,
  } as Record<PendingCategory, number>;
  const ruleIds = new Set<string>();
  for (const item of PENDING_ITEMS) {
    by_category[item.category] += 1;
    item.related_rule_ids.forEach((ruleId) => ruleIds.add(ruleId));
  }
  return {
    total: PENDING_ITEMS.length,
    blocking: PENDING_ITEMS.filter((item) => item.blocks_release).length,
    by_category,
    rule_ids: [...ruleIds].sort(),
  };
}

/**
 * 待确认元信息（进《标本流转异常清单》行内）。
 *
 * 两个键都在 `src/core/allowlist.ts` 的落盘白名单里 —— 白名单不放开，
 * 免得待确认说明混进自由文本把患者标识带出去。
 */
export interface PendingMetadata {
  /** 逗号分隔的事项号，如 `P-01,P-03` */
  pending_item_ids: string;
  /** 一句话说明（人可读，不含患者标识） */
  pending_note: string;
}

/**
 * 取一组规则号对应的待确认元信息。
 *
 * 没关联待确认事项时两个键都是空串 —— 不是 null、不是「无」，
 * 免得清单按列聚合时把空值和缺列混成一类。
 */
export function pendingMetadata(ruleIds: readonly string[]): PendingMetadata {
  const items = pendingForRules(ruleIds);
  if (items.length === 0) {
    return { pending_item_ids: '', pending_note: '' };
  }
  return {
    pending_item_ids: items.map((item) => item.item_id).join(','),
    pending_note: items.map((item) => item.title).join('；'),
  };
}

/**
 * 待确认清单自检：经验推断项必须都在清单里。
 *
 * 这条纪律靠人记不住，所以做成可执行的检查 ——
 * 新增一条 `inferred` 规则却没登记待确认事项时，这里立刻报出来。
 */
export function assertInferredCovered(): string[] {
  const missing: string[] = [];
  for (const rule of inferredRules()) {
    if (pendingByRule(rule.rule_id).length === 0) {
      missing.push(rule.rule_id);
    }
  }
  return missing;
}

/** 注册表与待确认清单的一致性自检（返回问题清单，空数组 = 全部一致） */
export function auditRuleRegistry(): string[] {
  const problems: string[] = [];

  // 1. 规则号必须恰好覆盖 R1–R8
  for (const ruleId of RULE_IDS) {
    if (!ruleOf(ruleId)) problems.push(`规则号未登记：${ruleId}`);
  }

  // 2. 每条规则都要有依据（文件 / 文号 / 条款 / 摘录），不许空依据
  for (const ruleId of RULE_IDS) {
    const rule = ruleOf(ruleId);
    const basis = rule.basis;
    if (!basis.file.trim()) problems.push(`${ruleId} 缺依据文件`);
    if (!basis.doc_no.trim()) problems.push(`${ruleId} 缺文号`);
    if (!basis.clause.trim()) problems.push(`${ruleId} 缺条款`);
    if (!basis.quote.trim()) problems.push(`${ruleId} 缺原文摘录`);
    if (!rule.operator.trim()) problems.push(`${ruleId} 缺判定算子`);
    if (!rule.statement.trim()) problems.push(`${ruleId} 缺规则陈述`);
  }

  // 3. 经验推断项必须在待确认清单里
  problems.push(...assertInferredCovered().map((ruleId) => `${ruleId} 是经验推断项但没进待确认清单`));

  // 4. 待确认事项关联的规则号必须已登记
  for (const item of PENDING_ITEMS) {
    if (item.related_rule_ids.length === 0) {
      problems.push(`${item.item_id} 没关联任何规则号`);
      continue;
    }
    for (const ruleId of item.related_rule_ids) {
      try {
        ruleOf(ruleId);
      } catch {
        problems.push(`${item.item_id} 关联了未登记的规则号 ${ruleId}`);
      }
    }
  }

  return problems;
}

/** 规则表 + 待确认清单的汇总视图（界面「规则依据」视图消费） */
export interface RuleBasisView {
  /** 规则视图模型 */
  rule: ReturnType<typeof ruleOf>;
  /** 该规则的待确认事项 */
  pending: PendingItem[];
}

/** 一条规则 + 它的待确认事项（界面「规则依据」视图逐条渲染） */
export function ruleBasisViews(ruleIds: readonly string[]): RuleBasisView[] {
  return ruleIds.map((ruleId) => ({
    rule: ruleOf(ruleId),
    pending: pendingByRule(ruleId),
  }));
}

/**
 * 待确认清单（Markdown 表格）。
 *
 * 供 `docs/rule-basis.md` 与院方人工核对用：每行一件事，
 * 「待谁定」列直接是能拿去问的那句话。
 */
export function formatPendingReport(): string {
  const header = '| 事项号 | 事项 | 现状（现在按什么口径判） | 待谁定 | 关联规则 | 分类 | 阻断放行 | 出处 |';
  const divider = '|---|---|---|---|---|---|---|---|';
  const rows = PENDING_ITEMS.map((item) => {
    const blocking = item.blocks_release ? '是' : '否';
    return `| ${item.item_id} | ${item.title} | ${item.current_state} | ${item.needs_who} | ${item.related_rule_ids.join(' / ')} | ${item.category} | ${blocking} | ${item.source} |`;
  });
  return [header, divider, ...rows].join('\n');
}

/** 规则类型重导出（供外部按 `Rule` 类型消费，不必再引 rules.ts） */
export type { Rule };
