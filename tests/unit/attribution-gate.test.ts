import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  MODEL_SPECIFIC_CODE_PATTERN,
  adjudicateAttribution,
  matchedAttributionCategories,
} from '../../src/adjudicate/attribution-gate.ts';
import { ATTRIBUTION_ERROR_CODES } from '../../src/core/codes.ts';

/**
 * 失败归因闸门（R8）自检（任务 53）。
 *
 * 守住的硬约束：
 *   ① 判不出就挂起转人工，**不由机器自动回传**；
 *   ② 型号专属告警码 + 未登记型号 → 型号上下文缺失；纯十六进制码不算型号专属形态；
 *   ③ 词表命中唯一类别才算判得出；命中 0 个或 ≥2 个都算判不出（不得择一充数）；
 *   ④ **模型不参与这一关**（模型不可达不阻塞流水线，模型也无权决定要不要回传）。
 */

const alarm = (text: string, code: string) => ({ text, code, at: '2026-12-12T11:31:20Z' });

describe('失败归因闸门 · 无告警时不参与', () => {
  it('没有告警 → 这一关不参与，也不挂起', () => {
    const result = adjudicateAttribution({ alarm: null, analyzer_model: 'AU680' });
    expect(result.applicable).toBe(false);
    expect(result.hold).toBe(false);
    expect(result.error_code).toBeNull();
    expect(result.rule_id).toBe('');
  });
});

describe('失败归因闸门 · 型号上下文缺失', () => {
  it('型号专属告警码 + 未登记仪器型号 → ATTRIBUTION_ANALYZER_CONTEXT_MISSING 并挂起', () => {
    const result = adjudicateAttribution({
      alarm: alarm('A-402 中间件未连接', 'A-402'),
      analyzer_model: null,
    });
    expect(result.hold).toBe(true);
    expect(result.error_code).toBe(ATTRIBUTION_ERROR_CODES.ANALYZER_CONTEXT_MISSING);
    expect(result.rule_id).toBe('R8');
    expect(result.anchor_field).toBe('ALARM-CODE');
    expect(result.reason).toContain('型号上下文缺失');
  });

  it('型号字段是空串也按「未登记」处理（不靠 null 与空串区分）', () => {
    const result = adjudicateAttribution({
      alarm: alarm('MODULE-7 WAIT', 'MODULE-7'),
      analyzer_model: '',
    });
    expect(result.error_code).toBe(ATTRIBUTION_ERROR_CODES.ANALYZER_CONTEXT_MISSING);
  });

  it('手册 §8 第 9 条点名的三个型号专属形态都认（A-402 / AU-9A2 / MODULE-7）', () => {
    for (const code of ['A-402', 'AU-9A2', 'MODULE-7']) {
      expect(MODEL_SPECIFIC_CODE_PATTERN.test(code), code).toBe(true);
    }
  });

  it('纯十六进制错误码 0x81 不算型号专属形态（手册 §8 第 9 条明写）', () => {
    expect(MODEL_SPECIFIC_CODE_PATTERN.test('0x81')).toBe(false);
    const result = adjudicateAttribution({
      alarm: alarm('SYS-ERR 0x81', '0x81'),
      analyzer_model: null,
    });
    // 型号在、码不是型号专属形态 → 走词表 → 判不出 → UNRESOLVED
    expect(result.error_code).toBe(ATTRIBUTION_ERROR_CODES.UNRESOLVED);
  });

  it('型号登记了就不报「型号上下文缺失」（按词表继续判）', () => {
    const result = adjudicateAttribution({
      alarm: alarm('A-402 中间件未连接', 'A-402'),
      analyzer_model: 'AU680',
    });
    expect(result.error_code).toBe(ATTRIBUTION_ERROR_CODES.UNRESOLVED);
    expect(result.hold).toBe(true);
  });
});

describe('失败归因闸门 · 受控类别判定', () => {
  it('命中唯一受控类别 → 判得出，不挂起', () => {
    const result = adjudicateAttribution({
      alarm: alarm('通信中断 communication timeout', 'E-12'),
      analyzer_model: 'AU680',
    });
    expect(result.resolved).toBe(true);
    expect(result.hold).toBe(false);
    expect(result.failure_category).toBe('comm_lost');
    expect(result.matched_categories).toEqual(['comm_lost']);
  });

  it('命中 0 个受控类别 → 判不出（UNRESOLVED），不编一个类别充数', () => {
    const result = adjudicateAttribution({
      alarm: alarm('E-1130 通道 3 状态异常，请联系工程师', 'E-1130'),
      analyzer_model: 'AU680',
    });
    expect(result.resolved).toBe(false);
    expect(result.hold).toBe(true);
    expect(result.error_code).toBe(ATTRIBUTION_ERROR_CODES.UNRESOLVED);
    expect(result.failure_category).toBeNull();
    expect(result.reason).toContain('不得编一个类别充数');
  });

  it('同时指向 ≥2 个受控类别 → 证据不足，同样判不出', () => {
    const result = adjudicateAttribution({
      alarm: alarm('通信中断且条码不匹配', 'E-13'),
      analyzer_model: 'AU680',
    });
    expect(result.matched_categories.length).toBeGreaterThanOrEqual(2);
    expect(result.hold).toBe(true);
    expect(result.error_code).toBe(ATTRIBUTION_ERROR_CODES.UNRESOLVED);
    expect(result.reason).toContain('证据不足');
  });

  it('杯位配置错与标本凝血不在关键词词表里 → 宁可判不出让人看', () => {
    expect(matchedAttributionCategories('样本杯未配置')).toEqual([]);
    expect(matchedAttributionCategories('标本凝血')).toEqual([]);
    const result = adjudicateAttribution({
      alarm: alarm('样本杯未配置', 'E-14'),
      analyzer_model: 'AU680',
    });
    expect(result.hold).toBe(true);
    expect(result.error_code).toBe(ATTRIBUTION_ERROR_CODES.UNRESOLVED);
  });

  it('命中类别按词条字面判定，不做同义改写（"reagent" 单独出现不算试剂耗尽）', () => {
    expect(matchedAttributionCategories('reagent? comm? 说不清')).toEqual([]);
  });
});

describe('失败归因闸门 · 模型不参与这一关', () => {
  it('闸门模块不碰传输层（源码里没有 fetch / ModelGateway）', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../src/adjudicate/attribution-gate.ts', import.meta.url)),
      'utf8',
    );
    expect(source).not.toMatch(/fetch\s*\(/);
    expect(source).not.toContain('ModelGateway');
    expect(source).not.toContain('gateway.ts');
  });

  it('闸门只从词表模块取词表，不引模型网关', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../src/adjudicate/attribution-gate.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toContain("from '../model/fallback.ts'");
    expect(source).not.toContain("from '../model/gateway.ts'");
  });
});
