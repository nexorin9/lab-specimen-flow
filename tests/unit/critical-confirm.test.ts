/**
 * 危急值确认抽屉 · 回归。
 *
 * 验收口径（对应任务 39 的 steps）：
 *   - 抽屉能录两位确认人、签字时刻、核对结论、清单版本行；
 *   - 提交前置校验：确认人少于 2 人**不允许提交**并说明原因（夜班单人双次要填两栏）；
 *   - 提交成功后写入确认记录并解除挂起 → 标本从「危急值待确认」推进，
 *     记录含确认人 / 签字时刻 / 清单版本；
 *   - 提交失败保留已填内容；
 *   - 抽屉内展示结果值、单位与阈值行（来自院内清单），不做诊断或治疗判断。
 *
 * 渲染用 react-dom/server（Node 环境即可跑）；引擎侧用**真实事件流仓储**，
 * 走的是产品自己的落盘路径 —— 挂起、签字、推进都在真事件流上发生。
 */
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { RunStore } from '../../src/engine/store.ts';
import { canNotifyCritical, pauseRun } from '../../src/engine/pause.ts';
import { submitSignoff } from '../../src/engine/signoff.ts';
import type { RunRecord, SignoffOutcome, SignoffReceipt } from '../../src/core/types.ts';
import {
  buildSignoffReceipt,
  emptyCriticalConfirmForm,
  resultValueText,
  signedAtToIso,
  submitCriticalConfirm,
  thresholdSideText,
  thresholdText,
  toCriticalConfirmView,
  validateCriticalConfirm,
  type CriticalConfirmForm,
  type CriticalConfirmView,
} from '../../src/ui/critical-confirm.ts';
import { CriticalConfirmDrawer } from '../../src/ui/views/CriticalConfirmDrawer.tsx';

const tempDirs: string[] = [];
const THRESHOLD_SOURCE = '危急值清单 v2026-03（检验科）';
const NOW = '2026-12-09T09:41:00.000Z';

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

/** 建一个真实事件流仓储（固定时钟，产物可复现） */
function newStore(): RunStore {
  const dir = mkdtempSync(join(tmpdir(), 'lab-signoff-'));
  tempDirs.push(dir);
  let tick = 0;
  return new RunStore({
    rootDir: dir,
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

/** 造一条已到「结果已产出」的运行（危急值挂起的前置状态） */
function seedProducedRun(store: RunStore, runId: string, specimenNo: string): void {
  store.append({
    run_id: runId,
    type: 'run.created',
    payload: {
      specimen_no: specimenNo,
      order_no: `ORD${specimenNo.slice(-6)}`,
      analyzer_id: 'BC-6800',
      test_code: 'K',
      test_name: '血钾',
      result_value: '6.8',
      unit: 'mmol/L',
      ref_range: '3.9-6.1',
      abnormal_flag: 'H',
      result_status: 'F',
      result_version: 'v1',
      state: '已登记',
      source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
      timestamps: { queued_at: '2026-12-09T08:55:00Z', started_at: '2026-12-09T09:02:00Z', ended_at: null },
    },
  });
  let from = '已登记';
  for (const to of ['已收样', '已上机', '结果已产出'] as const) {
    store.append({
      run_id: runId,
      type: 'run.state_changed',
      payload: { from, to, actor: 'program', reason: '', error_code: '' },
    });
    from = to;
  }
}

/** 挂起一条危急值标本（挂着等人双人核对签字） */
function seedCriticalPause(store: RunStore, runId: string, specimenNo: string): RunRecord {
  seedProducedRun(store, runId, specimenNo);
  store.append({
    run_id: runId,
    type: 'run.adjudicated',
    payload: {
      verdict: 'hold',
      rule_id: 'R3',
      reason: '命中院内危急值清单，挂起等双人核对签字',
      error_code: 'CRITICAL_SIGNOFF_PENDING',
      binding_status: 'bound',
      binding_bound: true,
      candidate_count: 1,
      threshold_source: THRESHOLD_SOURCE,
      critical_threshold: 6.2,
      critical_side: 'high',
      evidence: { field: 'OBX-5', value: '6.8', segment: 'OBX|1|NM|K^血钾||6.8', line: 7 },
    },
  });
  pauseRun(store, runId, {
    wait_key: `${runId}:critical-signoff`,
    threshold_source: THRESHOLD_SOURCE,
    paused_at: '2026-12-09T09:30:00Z',
    deadline_at: '2026-12-09T10:30:00Z',
  });
  const record = store.get(runId);
  if (!record) throw new Error('运行没建出来');
  return record;
}

/** 填齐的表单 */
function filledForm(overrides: Partial<CriticalConfirmForm> = {}): CriticalConfirmForm {
  return {
    ...emptyCriticalConfirmForm(THRESHOLD_SOURCE),
    confirmer_1: '检验师甲',
    confirmer_2: '检验师乙',
    signed_at: '2026-12-09T09:41',
    conclusion: '一致',
    ...overrides,
  };
}

describe('危急值确认 · 前置校验', () => {
  it('确认人少于 2 人时不允许提交，并说明夜班口径', () => {
    const one = validateCriticalConfirm(filledForm({ confirmer_2: '' }));
    expect(one.ok).toBe(false);
    expect(one.message).toContain('第二位确认人');
    expect(one.message).toContain('两次核对记录');

    const none = validateCriticalConfirm(filledForm({ confirmer_1: '', confirmer_2: '' }));
    expect(none.ok).toBe(false);
    expect(none.issues.length).toBeGreaterThanOrEqual(2);
    expect(none.issues[0].field).toBe('confirmer_1');
  });

  it('夜班单人双次：两栏填同一个人也算两次核对记录，可以通过校验', () => {
    const form = filledForm({ confirmer_1: '检验师甲', confirmer_2: '检验师甲' });
    expect(validateCriticalConfirm(form).ok).toBe(true);

    const receipt = buildSignoffReceipt(form, 'wait-1');
    // 记两条核对记录，不去重
    expect(receipt.confirmed_by).toEqual(['检验师甲', '检验师甲']);
  });

  it('缺签字时刻 / 时刻格式不对 / 缺清单版本行，都不许提交', () => {
    const noTime = validateCriticalConfirm(filledForm({ signed_at: '' }));
    expect(noTime.ok).toBe(false);
    expect(noTime.message).toContain('签字时刻');

    const badTime = validateCriticalConfirm(filledForm({ signed_at: '2026/12/09 09:41' }));
    expect(badTime.ok).toBe(false);
    expect(badTime.message).toContain('格式');

    const noSource = validateCriticalConfirm(filledForm({ threshold_source: '  ' }));
    expect(noSource.ok).toBe(false);
    expect(noSource.message).toContain('清单版本行');
  });

  it('全部填齐才通过；签字时刻按本地时间转 ISO', () => {
    const form = filledForm();
    expect(validateCriticalConfirm(form).ok).toBe(true);

    const receipt = buildSignoffReceipt(form, 'wait-1');
    expect(receipt.wait_key).toBe('wait-1');
    expect(receipt.confirmed_by).toEqual(['检验师甲', '检验师乙']);
    expect(receipt.threshold_source).toBe(THRESHOLD_SOURCE);
    expect(receipt.conclusion).toBe('一致');
    expect(receipt.signed_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    expect(signedAtToIso('2026-12-09T09:41')).not.toBeNull();
    expect(signedAtToIso('不是时刻')).toBeNull();
    expect(signedAtToIso('')).toBeNull();
  });
});

describe('危急值确认 · 提交闸门', () => {
  it('前置校验不过时，一次都不发出去', async () => {
    let calls = 0;
    const result = await submitCriticalConfirm(filledForm({ confirmer_2: '' }), {
      wait_key: 'wait-1',
      submit: async () => {
        calls += 1;
        throw new Error('不该被调用');
      },
    });

    expect(calls).toBe(0);
    expect(result.ok).toBe(false);
    expect(result.outcome).toBeNull();
    expect(result.message).toContain('第二位确认人');
  });

  it('校验通过时提交一次，回执带两位确认人 / 签字时刻 / 清单版本行', async () => {
    const receipts: SignoffReceipt[] = [];
    const result = await submitCriticalConfirm(filledForm(), {
      wait_key: 'wait-1',
      submit: async (receipt) => {
        receipts.push(receipt);
        return {
          ok: true,
          error_code: null,
          message: '双人核对签字完成，已解除挂起',
          state: '危急值已通知',
          confirmed_by: receipt.confirmed_by,
          signed_at: receipt.signed_at,
          threshold_source: receipt.threshold_source,
        };
      },
    });

    expect(receipts).toHaveLength(1);
    expect(receipts[0].confirmed_by).toEqual(['检验师甲', '检验师乙']);
    expect(receipts[0].signed_at).not.toBe('');
    expect(receipts[0].threshold_source).toBe(THRESHOLD_SOURCE);
    expect(result.ok).toBe(true);
  });

  it('主进程提交失败时把原因带回来（界面据此保留已填内容）', async () => {
    const result = await submitCriticalConfirm(filledForm(), {
      wait_key: 'wait-1',
      submit: async () => {
        throw new Error('事件流写入失败');
      },
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('事件流写入失败');
    expect(result.message).toContain('保留');
  });
});

describe('危急值确认 · 写路径（真实事件流）', () => {
  it('提交成功后写入确认记录并解除挂起，标本从「危急值待确认」推进', () => {
    const store = newStore();
    seedCriticalPause(store, 'run-sign', 'LAB20261209001');
    expect(store.get('run-sign')?.state).toBe('危急值待确认');

    const outcome = submitSignoff(store, 'run-sign', {
      wait_key: 'run-sign:critical-signoff',
      confirmed_by: ['检验师甲', '检验师乙'],
      signed_at: '2026-12-09T09:41:00.000Z',
      threshold_source: THRESHOLD_SOURCE,
      conclusion: '一致',
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.error_code).toBeNull();
    expect(outcome.state).toBe('危急值已通知');
    expect(outcome.confirmed_by).toEqual(['检验师甲', '检验师乙']);
    expect(outcome.signed_at).toBe('2026-12-09T09:41:00.000Z');
    expect(outcome.threshold_source).toBe(THRESHOLD_SOURCE);

    // 记录落在事件流里：确认人 / 签字时刻 / 清单版本行都查得到
    const resumed = store.eventsOf('run-sign').find((event) => event.type === 'run.resumed');
    expect(resumed).toBeDefined();
    expect(resumed?.payload.confirmed_by).toEqual(['检验师甲', '检验师乙']);
    expect(resumed?.payload.signed_at).toBe('2026-12-09T09:41:00.000Z');
    expect(resumed?.payload.threshold_source).toBe(THRESHOLD_SOURCE);

    const pause = store.get('run-sign')?.pause;
    expect(pause?.status).toBe('resumed');
    expect(pause?.confirmed_by).toEqual(['检验师甲', '检验师乙']);

    // 出站闸门随之打开：这才轮得到发危急值通知
    const gate = canNotifyCritical(store.get('run-sign') as RunRecord);
    expect(gate.ok).toBe(true);
  });

  it('确认人不足 2 人时引擎层也拒绝，状态与挂起都不变', () => {
    const store = newStore();
    seedCriticalPause(store, 'run-one', 'LAB20261209002');

    const outcome = submitSignoff(store, 'run-one', {
      wait_key: 'run-one:critical-signoff',
      confirmed_by: ['检验师甲'],
      signed_at: '2026-12-09T09:41:00.000Z',
      threshold_source: THRESHOLD_SOURCE,
      conclusion: '一致',
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.error_code).toBe('SIGNATURE_INVALID');
    expect(outcome.state).toBe('危急值待确认');
    expect(store.get('run-one')?.state).toBe('危急值待确认');
    expect(store.get('run-one')?.pause?.status).toBe('waiting');
    expect(store.eventsOf('run-one').some((event) => event.type === 'run.resumed')).toBe(false);

    // 出站闸门仍然关着
    expect(canNotifyCritical(store.get('run-one') as RunRecord).ok).toBe(false);
  });

  it('等待键对不上时拒绝，状态不变', () => {
    const store = newStore();
    seedCriticalPause(store, 'run-key', 'LAB20261209003');

    const outcome = submitSignoff(store, 'run-key', {
      wait_key: '别的标本的等待键',
      confirmed_by: ['检验师甲', '检验师乙'],
      signed_at: '2026-12-09T09:41:00.000Z',
      threshold_source: THRESHOLD_SOURCE,
      conclusion: '一致',
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.error_code).toBe('WAIT_KEY_MISMATCH');
    expect(store.get('run-key')?.state).toBe('危急值待确认');
  });

  it('重复提交不再放行第二次', () => {
    const store = newStore();
    seedCriticalPause(store, 'run-twice', 'LAB20261209004');
    const receipt: SignoffReceipt = {
      wait_key: 'run-twice:critical-signoff',
      confirmed_by: ['检验师甲', '检验师乙'],
      signed_at: '2026-12-09T09:41:00.000Z',
      threshold_source: THRESHOLD_SOURCE,
      conclusion: '一致',
    };

    expect(submitSignoff(store, 'run-twice', receipt).ok).toBe(true);
    const again = submitSignoff(store, 'run-twice', receipt);
    expect(again.ok).toBe(false);
    expect(again.error_code).toBe('PAUSE_ALREADY_RESUMED');
    expect(store.get('run-twice')?.state).toBe('危急值已通知');
  });
});

describe('危急值确认 · 抽屉视图与渲染', () => {
  it('只有挂着等人签字的标本才给抽屉', () => {
    const store = newStore();
    seedCriticalPause(store, 'run-view', 'LAB20261209005');
    const view = toCriticalConfirmView(store.get('run-view') as RunRecord);

    expect(view).not.toBeNull();
    expect(view?.specimen_no).toBe('LAB20261209005');
    expect(view?.result_value).toBe('6.8');
    expect(view?.unit).toBe('mmol/L');
    expect(view?.threshold).toBe(6.2);
    expect(view?.threshold_side).toBe('high');
    expect(view?.threshold_source).toBe(THRESHOLD_SOURCE);
    expect(view?.wait_key).toBe('run-view:critical-signoff');

    // 没挂起的标本没有抽屉可开
    const plain = newStore();
    seedProducedRun(plain, 'run-plain', 'LAB20261209006');
    expect(toCriticalConfirmView(plain.get('run-plain') as RunRecord)).toBeNull();
  });

  it('阈值行与结果值的说法：不编数，缺就写未记录', () => {
    const store = newStore();
    seedCriticalPause(store, 'run-text', 'LAB20261209007');
    const view = toCriticalConfirmView(store.get('run-text') as RunRecord);
    if (!view) throw new Error('视图没算出来');
    expect(thresholdText(view)).toBe('高于上限 6.2 mmol/L');
    expect(thresholdSideText(view.threshold_side)).toBe('高于危急值上限');
    expect(resultValueText(view)).toBe('6.8 mmol/L');

    const noThreshold: CriticalConfirmView = { ...view, threshold: null, threshold_side: null };
    expect(thresholdText(noThreshold)).toBe('未记录');
    expect(thresholdSideText(null)).toBe('方向未记录');
  });

  it('抽屉渲染出结果值、单位、阈值行、清单版本行与四个录入项', () => {
    const store = newStore();
    seedCriticalPause(store, 'run-render', 'LAB20261209008');
    const view = toCriticalConfirmView(store.get('run-render') as RunRecord);

    const html = renderToStaticMarkup(
      h(CriticalConfirmDrawer, { open: true, view, onClose: () => undefined }),
    );

    expect(html).toContain('危急值双人核对签字');
    expect(html).toContain('LAB20261209008');
    // 结果值 + 单位
    expect(html).toContain('6.8 mmol/L');
    // 阈值行（来自院内清单）
    expect(html).toContain('高于上限 6.2 mmol/L');
    // 清单版本行
    expect(html).toContain(THRESHOLD_SOURCE);
    // 四个录入项
    expect(html).toContain('第一位确认人');
    expect(html).toContain('第二位确认人');
    expect(html).toContain('签字时刻');
    expect(html).toContain('核对结论');
    // 不给诊断或治疗建议
    expect(html).toContain('不给诊断或治疗建议');
  });

  it('表单没填齐时提交按钮禁用，并给出「还差哪几项」的中性提示', () => {
    const store = newStore();
    seedCriticalPause(store, 'run-guard', 'LAB20261209009');
    const view = toCriticalConfirmView(store.get('run-guard') as RunRecord);

    const html = renderToStaticMarkup(
      h(CriticalConfirmDrawer, { open: true, view, onClose: () => undefined }),
    );

    // 缺项说明摆在中性提示里（不是一打开就一片红）
    expect(html).toContain('请填第一位确认人');
    expect(html).toContain('还差 3 项');
    expect(html).toContain('第一位确认人、第二位确认人、签字时刻');
    expect(html).not.toContain('field--error');
    expect(html).not.toContain('field__error');
    // 提交按钮禁用 —— 缺项时点不动
    expect(html).toContain('disabled');
    expect(html).toContain('双人核对签字');
  });

  it('页面里没有 emoji 图标', () => {
    const store = newStore();
    seedCriticalPause(store, 'run-emoji', 'LAB20261209010');
    const view = toCriticalConfirmView(store.get('run-emoji') as RunRecord);

    const html = renderToStaticMarkup(
      h(CriticalConfirmDrawer, { open: true, view, onClose: () => undefined }),
    );

    const emojiPattern =
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/u;
    expect(emojiPattern.test(html)).toBe(false);
  });
});

describe('危急值确认 · 预览环境不假装提交成功', () => {
  it('没有主进程桥时，如实报失败而不是谎报成功', async () => {
    const outcome: SignoffOutcome = {
      ok: false,
      error_code: 'SIGNOFF_BRIDGE_MISSING',
      message: '当前未连接主进程，签字无法提交（已填内容保留，可连接后重试）',
      state: null,
      confirmed_by: [],
      signed_at: null,
      threshold_source: null,
    };

    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain('保留');
  });
});
