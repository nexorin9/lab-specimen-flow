import { describe, expect, it } from 'vitest';

import {
  advanceState,
  canAdvance,
  checkTransition,
  findTransition,
  isTerminalState,
  STATE_ERROR_CODES,
  STATE_ERROR_CODE_META,
  STATE_TRANSITIONS,
  StateTransitionError,
  stateChangePayload,
  transitionsFrom,
  transitionsTo,
  type AdvanceContext,
  type StateActor,
  type StateTransition,
  type TransitionGuard,
} from '../../src/engine/state-machine.ts';
import { RUN_STATE_ORDER, STATE_VIEW } from '../../src/engine/states.ts';
import { EVENT_PAYLOAD_FIELDS } from '../../src/engine/store.ts';
import type { RunState, SpecimenRun } from '../../src/core/types.ts';

/** 造一条最小运行记录；状态机只关心 state，其余字段填占位值即可 */
function makeRun(state: RunState): SpecimenRun {
  return {
    run_id: 'run-test-0001',
    specimen_no: 'LAB20261209001',
    order_no: 'ORD20261209001',
    patient_ref: 'TESTP0001',
    analyzer_id: 'BC-6800',
    test_code: 'K',
    result_value: '5.4',
    unit: 'mmol/L',
    ref_range: '3.9-6.1',
    abnormal_flag: 'H',
    result_status: 'F',
    sampled_at: '2026-12-09T08:55:00Z',
    reported_at: '2026-12-09T09:41:00Z',
    result_version: 'v1',
    state,
    attempts: 0,
    timestamps: { queued_at: '2026-12-09T08:55:00Z', started_at: null, ended_at: null },
    steps: [],
    source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
  };
}

/** 一份「凭据齐全」的推进上下文：门禁要什么就给什么 */
function fullContext(actor: StateActor): AdvanceContext {
  return {
    actor,
    result_status: 'F',
    binding: 'confirmed',
    receipt_no: 'RCPT-LAB20261209001',
    confirmed_by: ['检验师甲', '检验师乙'],
    signed_at: '2026-12-09T09:43:00Z',
    error_code: 'REVIEW_STATE_MISMATCH',
    evidence_span: 'OBX|1|NM|K^血钾||5.4|mmol/L|3.9-6.1|H|||F',
    threshold_source: '危急值清单 v3 · 第 12 行',
  };
}

describe('状态机 · 迁移表显式化', () => {
  it('每条迁移都写明「从哪态到哪态 / 触发条件 / 推进者 / 前置门禁」', () => {
    expect(STATE_TRANSITIONS.length).toBeGreaterThanOrEqual(15);

    const actors: StateActor[] = ['program', 'human'];
    const guards: TransitionGuard[] = [
      'none',
      'reviewed',
      'receipt',
      'dual_signature',
      'error_evidence',
      'threshold_source',
    ];

    for (const t of STATE_TRANSITIONS) {
      expect(RUN_STATE_ORDER).toContain(t.from);
      expect(RUN_STATE_ORDER).toContain(t.to);
      expect(t.from).not.toBe(t.to);
      expect(actors).toContain(t.actor);
      expect(guards).toContain(t.guard);
      expect(t.trigger.trim().length).toBeGreaterThan(0);
    }
  });

  it('迁移表覆盖全部 10 个状态，每个状态都从「已登记」可达', () => {
    const mentioned = new Set<RunState>();
    for (const t of STATE_TRANSITIONS) {
      mentioned.add(t.from);
      mentioned.add(t.to);
    }
    for (const state of RUN_STATE_ORDER) {
      expect(mentioned.has(state)).toBe(true);
    }
    expect(RUN_STATE_ORDER).toHaveLength(10);

    // BFS：从「已登记」能走到每个状态
    const reached = new Set<RunState>(['已登记']);
    const queue: RunState[] = ['已登记'];
    while (queue.length > 0) {
      const current = queue.shift() as RunState;
      for (const t of transitionsFrom(current)) {
        if (!reached.has(t.to)) {
          reached.add(t.to);
          queue.push(t.to);
        }
      }
    }
    for (const state of RUN_STATE_ORDER) {
      expect(reached.has(state)).toBe(true);
    }
  });

  it('终态只有一个：「已归档」；终态与状态展示映射表一致', () => {
    const terminals = RUN_STATE_ORDER.filter((s) => isTerminalState(s));
    expect(terminals).toEqual(['已归档']);
    for (const state of RUN_STATE_ORDER) {
      expect(STATE_VIEW[state].terminal).toBe(isTerminalState(state));
    }
  });

  it('需要人签字的迁移只挂「危急值已通知」，程序不得单独推进', () => {
    const dual = STATE_TRANSITIONS.filter((t) => t.guard === 'dual_signature');
    expect(dual).toHaveLength(1);
    expect(dual[0].from).toBe('危急值待确认');
    expect(dual[0].to).toBe('危急值已通知');
    expect(dual[0].actor).toBe('human');
  });
});

describe('状态机 · 全部合法迁移逐条跑通', () => {
  it('每条迁移在凭据齐全时都能推进成功，且状态如实改变', () => {
    for (const t of STATE_TRANSITIONS) {
      const run = makeRun(t.from);
      const applied = advanceState(run, t.to, fullContext(t.actor));
      expect(applied).toEqual(t);
      expect(run.state).toBe(t.to);
    }
  });

  it('迁移的出边与入边查得到，未登记的迁移查不到', () => {
    expect(findTransition('已登记', '已收样')?.guard).toBe('none');
    expect(findTransition('已登记', '已回传')).toBeUndefined();
    expect(transitionsFrom('回传中').map((t) => t.to)).toContain('已回传');
    expect(transitionsTo('待人工处理').length).toBeGreaterThanOrEqual(4);
  });
});

describe('状态机 · 非法迁移被拒并返回错误码', () => {
  it('跳步（已登记 → 已回传 / 已上机）被拒，状态不变', () => {
    for (const target of ['已上机', '结果已产出', '回传中', '已回传', '已归档'] as const) {
      const run = makeRun('已登记');
      let thrown: unknown;
      try {
        advanceState(run, target, fullContext('program'));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(StateTransitionError);
      expect((thrown as StateTransitionError).error_code).toBe(STATE_ERROR_CODES.ILLEGAL_TRANSITION);
      expect(run.state).toBe('已登记');
    }
  });

  it('终态「已归档」之后不能再迁移', () => {
    const run = makeRun('已归档');
    expect(() => advanceState(run, '已回传', fullContext('program'))).toThrow(StateTransitionError);
    expect(run.state).toBe('已归档');
  });

  it('回退（已归档前的主链状态倒着走）同样被拒', () => {
    const run = makeRun('结果已产出');
    expect(() => advanceState(run, '已收样', fullContext('program'))).toThrow(/非法状态跃迁/);
    expect(run.state).toBe('结果已产出');
  });
});

describe('状态机 · 危急值分支迁移可达', () => {
  it('产出 → 危急值待确认 → 危急值已通知 → 回传中 → 已回传 → 已归档 全链路走得通', () => {
    const run = makeRun('结果已产出');

    advanceState(run, '危急值待确认', fullContext('program'));
    expect(run.state).toBe('危急值待确认');

    advanceState(run, '危急值已通知', fullContext('human'));
    expect(run.state).toBe('危急值已通知');

    advanceState(run, '回传中', fullContext('program'));
    expect(run.state).toBe('回传中');

    advanceState(run, '已回传', fullContext('program'));
    expect(run.state).toBe('已回传');

    advanceState(run, '已归档', fullContext('program'));
    expect(run.state).toBe('已归档');
  });

  it('无院内危急值清单时不出危急值判定（阈值来源缺失）', () => {
    const run = makeRun('结果已产出');
    const ctx = fullContext('program');
    delete ctx.threshold_source;

    let thrown: unknown;
    try {
      advanceState(run, '危急值待确认', ctx);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as StateTransitionError).error_code).toBe(
      STATE_ERROR_CODES.THRESHOLD_SOURCE_MISSING,
    );
    expect(run.state).toBe('结果已产出');
  });
});

describe('状态机 · 程序不得直接跳到「已回传」', () => {
  it('从非「回传中」直跳「已回传」被拒', () => {
    const run = makeRun('结果已产出');
    let thrown: unknown;
    try {
      advanceState(run, '已回传', fullContext('program'));
    } catch (error) {
      thrown = error;
    }
    expect((thrown as StateTransitionError).error_code).toBe(STATE_ERROR_CODES.ILLEGAL_TRANSITION);
    expect(run.state).toBe('结果已产出');
  });

  it('「回传中 → 已回传」缺回执号不算成功，本地不标「已回传」', () => {
    const run = makeRun('回传中');
    const ctx = fullContext('program');
    delete ctx.receipt_no;

    let thrown: unknown;
    try {
      advanceState(run, '已回传', ctx);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as StateTransitionError).error_code).toBe(STATE_ERROR_CODES.RECEIPT_MISSING);
    expect(run.state).toBe('回传中');
  });

  it('拿得到回执号才推进为「已回传」', () => {
    const run = makeRun('回传中');
    advanceState(run, '已回传', fullContext('program'));
    expect(run.state).toBe('已回传');
  });
});

describe('状态机 · 程序不得推进需人工确认的状态', () => {
  it('程序推进「危急值待确认 → 危急值已通知」被拒（推进者不符）', () => {
    const run = makeRun('危急值待确认');
    let thrown: unknown;
    try {
      advanceState(run, '危急值已通知', fullContext('program'));
    } catch (error) {
      thrown = error;
    }
    expect((thrown as StateTransitionError).error_code).toBe(STATE_ERROR_CODES.ACTOR_NOT_ALLOWED);
    expect(run.state).toBe('危急值待确认');
  });

  it('确认人不足 2 人时提交被拒', () => {
    const run = makeRun('危急值待确认');
    const ctx = { ...fullContext('human'), confirmed_by: ['检验师甲'] };
    let thrown: unknown;
    try {
      advanceState(run, '危急值已通知', ctx);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as StateTransitionError).error_code).toBe(
      STATE_ERROR_CODES.CONFIRMATION_MISSING,
    );
    expect(run.state).toBe('危急值待确认');
  });

  it('缺签字时刻时提交被拒', () => {
    const run = makeRun('危急值待确认');
    const ctx = { ...fullContext('human'), signed_at: null };
    expect(() => advanceState(run, '危急值已通知', ctx)).toThrow(/缺双人核对签字/);
    expect(run.state).toBe('危急值待确认');
  });
});

describe('状态机 · 门禁逐条生效', () => {
  it('结果不是已审核态时不得进入回传队列', () => {
    const run = makeRun('结果已产出');
    const ctx = { ...fullContext('program'), result_status: 'P' };
    let thrown: unknown;
    try {
      advanceState(run, '回传中', ctx);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as StateTransitionError).error_code).toBe(
      STATE_ERROR_CODES.REVIEW_STATE_MISMATCH,
    );
    expect(run.state).toBe('结果已产出');
  });

  it('绑定歧义时不得进入回传队列', () => {
    const run = makeRun('结果已产出');
    const ctx = { ...fullContext('program'), binding: 'ambiguous' as const };
    let thrown: unknown;
    try {
      advanceState(run, '回传中', ctx);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as StateTransitionError).error_code).toBe(
      STATE_ERROR_CODES.BINDING_AMBIGUOUS,
    );
    expect(run.state).toBe('结果已产出');
  });

  it('转待人工处理必须带失败错误码（缺必填字段）', () => {
    const run = makeRun('回传中');
    const ctx = { ...fullContext('program'), error_code: '' };
    let thrown: unknown;
    try {
      advanceState(run, '待人工处理', ctx);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as StateTransitionError).error_code).toBe(
      STATE_ERROR_CODES.MISSING_REQUIRED_FIELD,
    );
    expect(run.state).toBe('回传中');
  });

  it('待人工处理 → 已归档（人工判定作废）留痕，不静默丢', () => {
    const run = makeRun('待人工处理');
    advanceState(run, '已归档', { actor: 'human', reason: '标本溶血作废，不回传' });
    expect(run.state).toBe('已归档');
  });
});

describe('状态机 · 错误码分层', () => {
  it('五类错误各有独立错误码，互不重复', () => {
    const codes = Object.values(STATE_ERROR_CODES);
    expect(new Set(codes).size).toBe(codes.length);

    // 任务点名的五类
    expect(STATE_ERROR_CODES.ILLEGAL_TRANSITION).toBe('ILLEGAL_TRANSITION');
    expect(STATE_ERROR_CODES.MISSING_REQUIRED_FIELD).toBe('MISSING_REQUIRED_FIELD');
    expect(STATE_ERROR_CODES.REVIEW_STATE_MISMATCH).toBe('REVIEW_STATE_MISMATCH');
    expect(STATE_ERROR_CODES.BINDING_AMBIGUOUS).toBe('BINDING_AMBIGUOUS');
    expect(STATE_ERROR_CODES.THRESHOLD_SOURCE_MISSING).toBe('THRESHOLD_SOURCE_MISSING');

    // 与判定层已有码不重名，清单可跨层按码聚合
    expect(codes).not.toContain('RESULT_NOT_FINAL');
    expect(codes).not.toContain('BIND_ORDER_MISSING');
  });

  it('每个错误码都有中文说明与归类，清单可按归类聚合', () => {
    for (const code of Object.values(STATE_ERROR_CODES)) {
      const meta = STATE_ERROR_CODE_META[code];
      expect(meta).toBeDefined();
      expect(meta.label.trim().length).toBeGreaterThan(0);
      expect(meta.category.trim().length).toBeGreaterThan(0);
    }
    const categories = new Set(
      Object.values(STATE_ERROR_CODE_META).map((m) => m.category),
    );
    expect(categories.size).toBeGreaterThanOrEqual(6);
  });
});

describe('状态机 · 与事件流仓储对齐', () => {
  it('状态变更载荷的键全部在事件流白名单内', () => {
    const payload = stateChangePayload('结果已产出', '回传中', {
      actor: 'program',
      reason: '裁决通过，进入回传队列',
    });
    const allowed = EVENT_PAYLOAD_FIELDS['run.state_changed'];
    for (const key of Object.keys(payload)) {
      expect(allowed).toContain(key);
    }
    expect(payload.from).toBe('结果已产出');
    expect(payload.to).toBe('回传中');
    expect(payload.actor).toBe('program');
  });

  it('没给 reason 时用迁移表里的触发条件兜底', () => {
    const payload = stateChangePayload('已登记', '已收样', { actor: 'program' });
    expect(payload.reason).toBe('标本收样登记完成');
    expect(payload.error_code).toBe('');
  });
});

describe('状态机 · 界面预检（不抛异常）', () => {
  it('canAdvance 给出可否推进与原因，供按钮置灰用', () => {
    const ok = canAdvance('危急值待确认', '危急值已通知', fullContext('human'));
    expect(ok.ok).toBe(true);
    expect(ok.error_code).toBeNull();

    const bad = canAdvance('危急值待确认', '危急值已通知', {
      actor: 'human',
      confirmed_by: ['检验师甲'],
    });
    expect(bad.ok).toBe(false);
    expect(bad.error_code).toBe(STATE_ERROR_CODES.CONFIRMATION_MISSING);
    expect(bad.message).toContain('确认人');
  });

  it('checkTransition 与 advanceState 的判定一致', () => {
    const ctx = fullContext('program');
    const check = checkTransition('结果已产出', '回传中', ctx);
    expect(check.ok).toBe(true);

    const run = makeRun('结果已产出');
    expect(() => advanceState(run, '回传中', ctx)).not.toThrow();
    expect(run.state).toBe('回传中');
  });
});

describe('状态机 · 迁移表自身的一致性', () => {
  it('不存在重复的「从 → 到」条目', () => {
    const keys = STATE_TRANSITIONS.map((t: StateTransition) => `${t.from}→${t.to}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('主链顺序不被迁移表打乱：收样早于上机、上机早于产出', () => {
    const chain: RunState[] = ['已登记', '已收样', '已上机', '结果已产出', '回传中', '已回传', '已归档'];
    for (let i = 0; i < chain.length - 1; i += 1) {
      expect(findTransition(chain[i], chain[i + 1])).toBeDefined();
    }
  });
});
