import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  RULE_IDS,
  RULE_REGISTRY,
  basisLabel,
  explainRules,
  formatRuleTable,
  inferredRules,
  parseRuleIds,
  ruleOf,
} from '../../src/adjudicate/rules.ts';
import {
  PENDING_ITEMS,
  assertInferredCovered,
  auditRuleRegistry,
  formatPendingReport,
  pendingByRule,
  pendingForRules,
  pendingMetadata,
  pendingSummary,
  ruleBasisViews,
} from '../../src/adjudicate/pending.ts';
import { isAllowedField, stripToAllowlist } from '../../src/core/allowlist.ts';

/**
 * 规则注册表与待确认清单（任务 28）的验收。
 *
 * 这层的价值在**事后说得清**：
 * - 每条规则都要有依据（文件 + 文号 + 条款 + 原文摘录），一条都不能空；
 * - 官方依据的引文必须**逐字**出现在 domain 语料里（不许自己编一句像模像样的）；
 * - 没有院内官方依据的项必须显式标「经验推断」并进待确认清单，
 *   不许悄悄混进硬规则。
 */

const HERE = dirname(fileURLToPath(import.meta.url));

/** 国卫医发〔2018〕8 号 全文（用于逐字核对引文） */
const CORE_SYSTEMS_TXT = resolve(
  HERE,
  '../../../domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.txt',
);
const CORE_SYSTEMS_HTML = 'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html';

describe('规则注册表（任务 28）', () => {
  it('注册表恰好覆盖 R1–R8，每条都登记了 rule_id / 陈述 / 算子 / 可判定性', () => {
    expect([...RULE_IDS]).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8']);
    expect(Object.keys(RULE_REGISTRY).sort()).toEqual([...RULE_IDS].sort());

    for (const ruleId of RULE_IDS) {
      const rule = ruleOf(ruleId);
      expect(rule.rule_id).toBe(ruleId);
      expect(rule.statement.trim().length).toBeGreaterThan(0);
      expect(rule.operator.trim().length).toBeGreaterThan(0);
      expect(['可判定', '需模型辅助', '待确认']).toContain(rule.decidability);
      expect(rule.category.trim().length).toBeGreaterThan(0);
      expect(rule.applies_when.trim().length).toBeGreaterThan(0);
    }
  });

  it('每条规则都有依据：文件 + 文号 + 条款 + 原文摘录，无空依据条目', () => {
    for (const ruleId of RULE_IDS) {
      const basis = ruleOf(ruleId).basis;
      expect(basis.file.trim(), `${ruleId} 缺依据文件`).not.toBe('');
      expect(basis.doc_no.trim(), `${ruleId} 缺文号`).not.toBe('');
      expect(basis.clause.trim(), `${ruleId} 缺条款`).not.toBe('');
      expect(basis.quote.trim(), `${ruleId} 缺原文摘录`).not.toBe('');
      expect(['官方文件', '外部标准', '经验推断']).toContain(basis.source_type);
    }
    // 空依据会直接让自检函数报出来
    expect(auditRuleRegistry()).toEqual([]);
  });

  it('官方依据的引文逐字出现在 domain 语料里（不许自己编一句像模像样的）', () => {
    const corpus = readFileSync(CORE_SYSTEMS_TXT, 'utf8');
    const official = RULE_IDS.filter((id) => ruleOf(id).basis.source_type === '官方文件');

    // R1–R6 都引国卫医发〔2018〕8 号
    expect(official).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
    for (const ruleId of official) {
      const rule = ruleOf(ruleId);
      expect(rule.basis.file).toBe(CORE_SYSTEMS_HTML);
      expect(rule.basis.doc_no).toBe('国卫医发〔2018〕8 号');
      expect(rule.basis.clause).toMatch(/第(十|十四)条/);
      expect(corpus.includes(rule.basis.quote), `${ruleId} 引文不在语料原文中`).toBe(true);
    }
  });

  it('R7 / R8 标「经验推断」，且都进了待确认清单', () => {
    const inferred = inferredRules().map((rule) => rule.rule_id).sort();
    expect(inferred).toEqual(['R7', 'R8']);
    expect(ruleOf('R7').basis.source_type).toBe('外部标准');
    expect(ruleOf('R8').basis.source_type).toBe('经验推断');

    for (const ruleId of inferred) {
      expect(pendingByRule(ruleId).length, `${ruleId} 没进待确认清单`).toBeGreaterThan(0);
    }
    expect(assertInferredCovered()).toEqual([]);
  });

  it('待确认清单每项都写清现状 / 待谁定 / 关联规则 / 出处', () => {
    expect(PENDING_ITEMS.length).toBeGreaterThanOrEqual(10);
    const ids = PENDING_ITEMS.map((item) => item.item_id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const item of PENDING_ITEMS) {
      expect(item.title.trim()).not.toBe('');
      expect(item.current_state.trim()).not.toBe('');
      expect(item.needs_who.trim()).not.toBe('');
      expect(item.source.trim()).not.toBe('');
      expect(item.related_rule_ids.length).toBeGreaterThan(0);
      for (const ruleId of item.related_rule_ids) {
        expect(ruleOf(ruleId), `${item.item_id} 关联了未登记的规则号`).toBeTruthy();
      }
      expect(['依据待补', '口径待定', '字典待回校', '清单待确认']).toContain(item.category);
      expect(typeof item.blocks_release).toBe('boolean');
    }
  });

  it('待确认清单覆盖标注时记下的全部争议点（含条码号段、前导零、项目字典）', () => {
    const titles = PENDING_ITEMS.map((item) => item.title).join(' | ');
    for (const keyword of ['号段', '前导零', '项目代码字典', '危急值阈值', '审核态', '失败归因']) {
      expect(titles, `待确认清单缺「${keyword}」这一项`).toContain(keyword);
    }
    // 阻断放行的口径必须点名（这几项没定就不能放行）
    const blocking = PENDING_ITEMS.filter((item) => item.blocks_release).map((item) => item.item_id);
    expect(blocking).toContain('P-01');
    expect(blocking).toContain('P-03');
    expect(blocking).toContain('P-06');
    expect(blocking).toContain('P-09');
  });

  it('待确认元信息可落盘：两个键都在产物白名单里', () => {
    expect(isAllowedField('pending_item_ids')).toBe(true);
    expect(isAllowedField('pending_note')).toBe(true);

    const metadata = pendingMetadata(['R1', 'R2', 'R6']);
    expect(metadata.pending_item_ids).toContain('P-01');
    expect(metadata.pending_item_ids).toContain('P-06');
    expect(metadata.pending_note).toContain('条码号段');

    // 白名单外的键在落盘前被剥掉；两个待确认键原样留下
    const stripped = stripToAllowlist({
      ...metadata,
      patient_ref: 'PID-9999',
      rule_id: 'R1',
    });
    expect(stripped.pending_item_ids).toBe(metadata.pending_item_ids);
    expect(stripped.pending_note).toBe(metadata.pending_note);
    expect(stripped).not.toHaveProperty('patient_ref');

    // 无关联事项时两个键都是空串（不是 null、不是「无」）
    const none = pendingMetadata(['R4']);
    expect(none.pending_item_ids).toBe('');
    expect(none.pending_note).toBe('');
  });

  it('界面「规则依据」视图：每条判定都能点回它的依据行', () => {
    const views = explainRules(parseRuleIds('R1,R2,R7'));
    expect(views.map((view) => view.rule_id)).toEqual(['R1', 'R2', 'R7']);
    for (const view of views) {
      expect(view.basis_label).toContain(ruleOf(view.rule_id).basis.doc_no);
      expect(view.basis.quote.trim()).not.toBe('');
      expect(view.inferred).toBe(ruleOf(view.rule_id).inferred === true);
    }

    // 未登记的规则号直接抛错 —— 界面宁可报错，也不显示点不回依据的规则
    expect(() => explainRules(['R99'])).toThrow();

    // 规则 + 待确认事项的合并视图
    const merged = ruleBasisViews(['R8', 'R1']);
    expect(merged[0].pending.map((item) => item.item_id)).toContain('P-10');
    expect(merged[1].pending.map((item) => item.item_id)).toContain('P-01');
  });

  it('规则号串拆解：单条、多条、空串都不出错', () => {
    expect(parseRuleIds('R3')).toEqual(['R3']);
    expect(parseRuleIds('R1,R2,R7')).toEqual(['R1', 'R2', 'R7']);
    expect(parseRuleIds('R1, R2 ,R7')).toEqual(['R1', 'R2', 'R7']);
    expect(parseRuleIds('')).toEqual([]);
  });

  it('导出文档：规则表与待确认清单都成表，且统计对得上', () => {
    const table = formatRuleTable();
    expect(table.split('\n')[0]).toContain('| 规则号 | 规则陈述 | 依据（文件 + 文号 + 条款） |');
    for (const ruleId of RULE_IDS) {
      expect(table).toContain(`| ${ruleId} |`);
    }
    // 依据列要写到文件 + 文号 + 条款
    expect(table).toContain(CORE_SYSTEMS_HTML);
    expect(table).toContain('国卫医发〔2018〕8 号');
    expect(table).toContain('第十条 查对制度（二）3');
    expect(table).toContain('第十四条 危急值报告制度（二）4');

    const report = formatPendingReport();
    expect(report.split('\n')[0]).toContain('| 事项号 | 事项 |');
    for (const item of PENDING_ITEMS) {
      expect(report).toContain(item.item_id);
      expect(report).toContain(item.needs_who);
    }

    const summary = pendingSummary();
    expect(summary.total).toBe(PENDING_ITEMS.length);
    expect(summary.blocking).toBe(PENDING_ITEMS.filter((item) => item.blocks_release).length);
    expect(summary.rule_ids).toEqual([...new Set(PENDING_ITEMS.flatMap((item) => item.related_rule_ids))].sort());
  });

  it('按规则号取待确认事项：去重且按事项号排序', () => {
    const items = pendingForRules(['R1', 'R2']);
    const ids = items.map((item) => item.item_id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(ids);
    expect(ids).toContain('P-01');
    expect(ids).toContain('P-07');
    expect(ids).not.toContain('P-10');
  });

  it('依据短标签拼得出「文号 · 条款」', () => {
    expect(basisLabel(ruleOf('R1'))).toBe('国卫医发〔2018〕8 号 · 第十条 查对制度（二）3');
    expect(basisLabel(ruleOf('R8'))).toBe('经验推断 · 待院方确认');
  });
});
