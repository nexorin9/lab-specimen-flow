/**
 * 规则注册表。
 *
 * 每条规则带着「依据（文件 + 文号 + 条款）」与判定算子走，
 * 事后被问到「这条为什么判成这样」时能点回原文。
 * 没有院内官方依据的项显式标「经验推断」，并进待确认清单 —— 不混进硬规则。
 *
 * **依据的两种来源要分得清**：
 * - `官方文件` —— 院内执行的正式文件（国卫医发〔2018〕8 号），引文是原文逐字摘录；
 * - `外部标准` —— 外部技术标准（HL7 v2.5.1），字段语义可靠，但**院内没有对应文件**，
 *   所以仍标 `inferred`（需院方确认本院执行口径），进待确认清单；
 * - `经验推断` —— 本院无任何官方文件，只能由经验推定，必须进待确认清单。
 *
 * 待确认清单在 `src/adjudicate/pending.ts`（单向依赖：pending → rules，
 * 免得两份口径互相引用成环）。
 */

/** 依据来源类型：界面「规则依据」视图据此给每条依据打标 */
export type BasisSourceType = '官方文件' | '外部标准' | '经验推断';

/** 规则依据 */
export interface RuleBasis {
  /** 依据文件路径（domain 资产或外部标准名） */
  file: string;
  /** 文号 */
  doc_no: string;
  /** 条款 */
  clause: string;
  /** 原文摘录（1–3 句） */
  quote: string;
  /** 依据来源类型 */
  source_type: BasisSourceType;
}

/** 可判定性：能不能靠确定性算子判出来 */
export type RuleDecidability = '可判定' | '需模型辅助' | '待确认';

/** 规则所属关卡（界面分组用，也是清单聚合的第一层维度） */
export type RuleCategory = '身份查对与绑定' | '危急值' | '审核态' | '失败归因';

export interface Rule {
  rule_id: string;
  /** 规则陈述 */
  statement: string;
  basis: RuleBasis;
  /** 判定算子 */
  operator: string;
  /** 可判定性 */
  decidability: RuleDecidability;
  /** 经验推断项：无院内官方依据，需院方确认 */
  inferred?: boolean;
  /** 规则所属关卡 */
  category: RuleCategory;
  /** 什么时候会用到这条（界面提示用，一句话） */
  applies_when: string;
}

/** 国卫医发〔2018〕8 号 医疗质量安全核心制度要点（domain 资产） */
const CORE_SYSTEMS_FILE = 'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html';
const CORE_SYSTEMS_DOC_NO = '国卫医发〔2018〕8 号';

/** 全部规则号（注册表必须恰好覆盖这些号） */
export const RULE_IDS = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8'] as const;
export type RuleId = (typeof RULE_IDS)[number];

export const RULE_REGISTRY: Record<string, Rule> = {
  R1: {
    rule_id: 'R1',
    statement:
      '标本须与申请单绑定：标本号与申请单号齐全且互不矛盾，条码格式与号段合规，同一标本只对应一张申请单，回报项目属于这张申请单，同一项目不得出现两条已审核结果；绑定不成立即拒判、不回写。',
    basis: {
      file: CORE_SYSTEMS_FILE,
      doc_no: CORE_SYSTEMS_DOC_NO,
      clause: '第十条 查对制度（二）3',
      quote: '医疗器械、设施、药品、标本等查对要求按照国家有关规定和标准执行。',
      source_type: '官方文件',
    },
    operator:
      '条码格式合规 ∧ 长度不超限 ∧ 试管标签与申请单同号段（号段口径属经验推断）∧ OBR-3=ORC-3 ∧ OBR-2=ORC-2 ∧ HIS 侧唯一命中 ∧ HIS 侧标本号/申请单号/患者标识逐项相符（**字符串域**比对，绝不按数值）∧ 回报项目在申请单项目上 ∧ 同一项目不存在两条已审核结果（结果唯一）；任一不成立 → 拒判',
    decidability: '可判定',
    category: '身份查对与绑定',
    applies_when: '每条结果观测进回传队列之前，先判它跟哪张申请单对得上。',
  },
  R2: {
    rule_id: 'R2',
    statement: '每项医疗行为须至少两种身份查对方式（标本号 ∧ 申请单号），严禁以床号作标识。',
    basis: {
      file: CORE_SYSTEMS_FILE,
      doc_no: CORE_SYSTEMS_DOC_NO,
      clause: '第十条 查对制度（二）2',
      quote: '应当至少使用两种身份查对方式，严禁将床号作为身份查对的标识。',
      source_type: '官方文件',
    },
    operator: '身份标识（标本号 ∧ 申请单号）去重后 ≥ 2 ∧ 床号不作唯一标识；否则 → 拒判',
    decidability: '可判定',
    category: '身份查对与绑定',
    applies_when: '标本身份标识不全时（含只剩床号的情况）先判这一条。',
  },
  R7: {
    rule_id: 'R7',
    statement: '回传前结果必须为已审核态：OBX-11 ∈ {F, C}，且与 OBR-25 一致；结果值不得为空。',
    basis: {
      file: 'HL7 v2.5.1 ORU^R01',
      doc_no: 'HL7 v2.5.1',
      clause: 'OBR-25 结果状态 / OBX-11 结果状态',
      quote: 'OBX-11 结果状态取值 P（初步）/ F（最终）/ C（更正）/ X（无法获得）/ D（作废）。',
      source_type: '外部标准',
    },
    operator:
      'OBX-11 ∈ {F, C} ∧（OBR-25 非空时）OBX-11 = OBR-25 ∧ OBX-5 结果值非空；否则 → 不进回传队列',
    decidability: '可判定',
    inferred: true,
    category: '审核态',
    applies_when: '绑定成立后，判这条结果是不是已经审核完、能不能进回传队列。',
  },
  R3: {
    rule_id: 'R3',
    statement: '危急值报出前须双人核对并签字确认（夜间或紧急情况下可单人双次核对）。',
    basis: {
      file: CORE_SYSTEMS_FILE,
      doc_no: CORE_SYSTEMS_DOC_NO,
      clause: '第十四条 危急值报告制度（二）3',
      quote:
        '出现危急值时，出具检查、检验结果报告的部门报出前，应当双人核对并签字确认，夜间或紧急情况下可单人双次核对。',
      source_type: '官方文件',
    },
    operator:
      '核对记录 ≥ 2 条 ∧（确认人 ≥ 2 位 ∨ 同一确认人两轮核对记录）∧ 每条记录有签字时刻 ∧ 签字时刻 ≤ 报出时刻（OBR-22）；否则 → 挂起等人工签字，不回传',
    decidability: '可判定',
    category: '危急值',
    applies_when: '命中院内危急值清单、准备报出之前。',
  },
  R4: {
    rule_id: 'R4',
    statement: '危急值信息传递各环节无缝衔接且可追溯：判出 / 通知 / 渠道 / 接报时刻 / 接报人 / 最终状态六环节齐全。',
    basis: {
      file: CORE_SYSTEMS_FILE,
      doc_no: CORE_SYSTEMS_DOC_NO,
      clause: '第十四条 危急值报告制度（二）1',
      quote: '确保危急值信息准确，传递及时，信息传递各环节无缝衔接且可追溯。',
      source_type: '官方文件',
    },
    operator:
      '六环节（判出时刻 / 通知时刻 / 通知渠道 / 接报时刻 / 接报人 / 最终状态）全部非空；任一缺失 → 标「不完整」进《标本流转异常清单》',
    decidability: '可判定',
    category: '危急值',
    applies_when: '危急值已报出之后，核传递链有没有断。',
  },
  R5: {
    rule_id: 'R5',
    statement: '外送的检验标本或检查项目存在危急值项目的，须建立可追溯的危急值报告流程（须有接报记录）。',
    basis: {
      file: CORE_SYSTEMS_FILE,
      doc_no: CORE_SYSTEMS_DOC_NO,
      clause: '第十四条 危急值报告制度（二）4',
      quote:
        '外送的检验标本或检查项目存在危急值项目的，医院应当和相关机构协商危急值的通知方式，并建立可追溯的危急值报告流程，确保临床科室或患方能够及时接收危急值。',
      source_type: '官方文件',
    },
    operator: '外送标记 ∧ 危急值命中 → 必须有接报记录（接报时刻 + 接报人）；否则 → 挂起不推进',
    decidability: '可判定',
    category: '危急值',
    applies_when: '标本标记为外送且命中危急值清单。',
  },
  R6: {
    rule_id: 'R6',
    statement:
      '危急值阈值以本院清单为准：清单须版本化并定期调整；清单不可用时不出危急值判定，也不按经验阈值猜。',
    basis: {
      file: CORE_SYSTEMS_FILE,
      doc_no: CORE_SYSTEMS_DOC_NO,
      clause: '第十四条 危急值报告制度（二）2',
      quote: '医疗机构应当制定可能危及患者生命的各项检查、检验结果危急值清单并定期调整。',
      source_type: '官方文件',
    },
    operator:
      '命中判定用院内清单文件 + 版本号；清单版本写入每条危急值记录；清单缺失 / 解析失败 / 未覆盖该项目 → 判「阈值来源缺失」，不出判定、不猜阈值',
    decidability: '可判定',
    category: '危急值',
    applies_when: '每一条结果都要判是不是危急值的时候。',
  },
  R8: {
    rule_id: 'R8',
    statement:
      '失败归因（通信中断 / 条码不匹配 / 样本杯配置错 / 试剂耗尽 / 标本凝血 / 未知）：' +
      '仪器报了告警且失败类别判不出时，挂起转人工处置，**不由机器自动回传**；' +
      '判不出就不许编一个类别充数。',
    basis: {
      file: '经验推断（各厂商告警文本格式不同，本院无官方文件）；口径成文于 tests/gold/ANNOTATION.md §4.5 / §4.7 / §8 第 9 条',
      doc_no: '经验推断',
      clause: '待院方确认',
      quote:
        '各厂商告警文本格式不同，本院无对应的官方文件；本条为经验推断项，列入待确认清单。' +
        '闸门口径依据 ANNOTATION.md §4.7 优先级表第 1 条（告警且类别判不出 → ATTRIBUTION_UNRESOLVED / ATTRIBUTION_ANALYZER_CONTEXT_MISSING，规则号 R8）与 §8 第 9 条（型号专属告警码的判据）。',
      source_type: '经验推断',
    },
    operator:
      '【闸门 · 确定性，不依赖模型】仪器告警在场时：告警码呈型号专属形态（字母前缀 + 数字/字母后缀）' +
      '且本次运行未登记仪器型号 → ATTRIBUTION_ANALYZER_CONTEXT_MISSING（挂起）；否则按受控类别词表判定：' +
      '命中唯一受控类别 → 判得出（继续按绑定与审核态判定）；命中 0 个或 ≥2 个（证据不足）→ ATTRIBUTION_UNRESOLVED（挂起）。' +
      '两种判不出的情形一律挂起等人工处置，不自动回传。【归因类别 · 模型 + 词表兜底】' +
      '模型分类 + 关键词规则兜底；置信度低于阈值 → 归「未知」并转人工；模型不可达 → 显示「未归因（模型不可达）」',
    decidability: '需模型辅助',
    inferred: true,
    category: '失败归因',
    applies_when:
      '一条标本卡住、要把失败原因归到类别上时；也管仪器告警在场时「要不要由机器自动回传」这一下。',
  },
};

/** 取规则；未知 rule_id 抛错，避免静默通过 */
export function ruleOf(ruleId: string): Rule {
  const rule = RULE_REGISTRY[ruleId];
  if (!rule) {
    throw new Error(`未登记的规则号：${ruleId}`);
  }
  return rule;
}

/** 经验推断项清单（进待确认清单，供人工核对） */
export function inferredRules(): Rule[] {
  return Object.values(RULE_REGISTRY).filter((rule) => rule.inferred === true);
}

/**
 * 拆规则号串。
 *
 * 裁决结论里的 `rule_id` 有三种形态：单条（`R3`）、多条（`R1,R2,R7`）、空串
 * （理论上不会出现，但空串不该让界面崩）。这里统一拆成数组，**不猜、不补全**。
 */
export function parseRuleIds(ruleId: string): string[] {
  return ruleId
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** 依据的短标签（界面「规则依据」视图的标题行） */
export function basisLabel(rule: Rule): string {
  return `${rule.basis.doc_no} · ${rule.basis.clause}`;
}

/**
 * 规则的界面视图模型。
 *
 * 界面「规则依据」视图直接消费它：每条判定都能点回它的依据行
 * （文件 + 文号 + 条款 + 原文摘录），不必自己去注册表里翻。
 */
export interface RuleExplanation {
  rule_id: string;
  statement: string;
  category: RuleCategory;
  operator: string;
  decidability: RuleDecidability;
  /** 依据短标签：「国卫医发〔2018〕8 号 · 第十条 查对制度（二）3」 */
  basis_label: string;
  basis: RuleBasis;
  /** 是不是经验推断（界面要显式标出来，不许悄悄混进硬规则） */
  inferred: boolean;
  applies_when: string;
}

/**
 * 取一组规则的界面视图模型。
 *
 * 未知规则号抛错 —— 界面宁可报错，也不显示一条点不回依据的规则。
 */
export function explainRules(ruleIds: readonly string[]): RuleExplanation[] {
  return ruleIds.map((ruleId) => {
    const rule = ruleOf(ruleId);
    return {
      rule_id: rule.rule_id,
      statement: rule.statement,
      category: rule.category,
      operator: rule.operator,
      decidability: rule.decidability,
      basis_label: basisLabel(rule),
      basis: rule.basis,
      inferred: rule.inferred === true,
      applies_when: rule.applies_when,
    };
  });
}

/**
 * 规则依据表（Markdown）。
 *
 * 供 `docs/rule-basis.md` 与院方人工核对用：一条规则一行，
 * 依据列必须能让人自己翻到那份文件的对应条款去核对。
 */
export function formatRuleTable(): string {
  const header = '| 规则号 | 规则陈述 | 依据（文件 + 文号 + 条款） | 原文摘录 | 判定算子 | 可判定性 |';
  const divider = '|---|---|---|---|---|---|';
  const rows = RULE_IDS.map((ruleId) => {
    const rule = ruleOf(ruleId);
    const basis = `${rule.basis.file}（${rule.basis.doc_no}）**${rule.basis.clause}**`;
    const quote = rule.basis.source_type === '官方文件' ? `「${rule.basis.quote}」` : `_${rule.basis.quote}_`;
    const decidability = rule.inferred ? `${rule.decidability}（经验推断）` : rule.decidability;
    return `| ${rule.rule_id} | ${rule.statement} | ${basis} | ${quote} | ${rule.operator} | ${decidability} |`;
  });
  return [header, divider, ...rows].join('\n');
}
