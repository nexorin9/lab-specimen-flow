import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RunStore } from '../../src/engine/store.ts';
import {
  canNotifyCritical,
  CRITICAL_NOTIFY_STEP,
  expirePause,
  isOverdue,
  PAUSE_ERROR_CODES,
  PAUSE_STATUS_LABEL,
  PauseError,
  pauseRun,
  pauseView,
  pendingPauses,
  resumeRun,
} from '../../src/engine/pause.ts';
import { checkTransition } from '../../src/engine/state-machine.ts';

const tempDirs: string[] = [];

function newStore(): RunStore {
  const dir = mkdtempSync(join(tmpdir(), 'lab-pause-'));
  tempDirs.push(dir);
  let tick = 0;
  return new RunStore({
    rootDir: dir,
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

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
      result_value: '5.4',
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

/**
 * 出站层替身：计数 `/critical-values` 的真实调用次数。
 *
 * 关键点是**先问闸门再发** —— 没有签字回执就一次都不该发出去，
 * 不是「发了被拒」。
 */
interface FakeOutbound {
  criticalCalls: number;
  resultsCalls: number;
  notifyCritical(store: RunStore, runId: string): boolean;
}

function fakeOutbound(): FakeOutbound {
  const outbound: FakeOutbound = {
    criticalCalls: 0,
    resultsCalls: 0,
    notifyCritical(store, runId) {
      const record = store.get(runId);
      if (!record) return false;
      const gate = canNotifyCritical(record);
      if (!gate.ok) return false;
      outbound.criticalCalls += 1;
      return true;
    },
  };
  return outbound;
}

const THRESHOLD_SOURCE = '院内危急值清单 v2026.03 第 12 行：血钾 > 6.5 mmol/L';

describe('挂起等待人工回执 · 危急值报出前挂起', () => {
  it('无签字回执时标本停在危急值待确认，出站 /critical-values 调用计数为 0', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p1', 'LAB20261200001');
    const outbound = fakeOutbound();

    const pause = pauseRun(store, 'run-p1', {
      wait_key: 'LAB20261200001:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
      paused_at: '2026-12-09T09:30:00Z',
    });

    expect(pause.status).toBe('waiting');
    expect(store.get('run-p1')?.state).toBe('危急值待确认');

    // 出站闸门问不过 → 一次都不发
    const gate = canNotifyCritical(store.get('run-p1')!);
    expect(gate.ok).toBe(false);
    expect(gate.error_code).toBe('SIGNATURE_PENDING');
    expect(outbound.notifyCritical(store, 'run-p1')).toBe(false);
    expect(outbound.criticalCalls).toBe(0);

    // 挂起落进事件流，且带一条等签字段的步骤
    const events = store.eventsOf('run-p1');
    expect(events.some((e) => e.type === 'run.paused')).toBe(true);
    const waitStep = store.get('run-p1')?.steps.find((s) => s.name === CRITICAL_NOTIFY_STEP);
    expect(waitStep?.type).toBe('step.waitForEvent');
    expect(waitStep?.status).toBe('running');
  });

  it('程序不得推进危急值待确认 → 危急值已通知', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p2', 'LAB20261200002');
    pauseRun(store, 'run-p2', {
      wait_key: 'LAB20261200002:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
    });

    const check = checkTransition(
      '危急值待确认',
      '危急值已通知',
      { actor: 'program', confirmed_by: ['TECH-01', 'TECH-02'], signed_at: '2026-12-09T09:40:00Z' },
    );
    expect(check.ok).toBe(false);
    expect(check.ok === false && check.error_code).toBe('ACTOR_NOT_ALLOWED');
    expect(store.get('run-p2')?.state).toBe('危急值待确认');
  });
});

describe('挂起等待人工回执 · 双人核对签字回执', () => {
  it('签字回执到达后才放行：推进到危急值已通知，出站才发一次', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p3', 'LAB20261200003');
    const outbound = fakeOutbound();

    pauseRun(store, 'run-p3', {
      wait_key: 'LAB20261200003:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
    });
    expect(outbound.notifyCritical(store, 'run-p3')).toBe(false);
    expect(outbound.criticalCalls).toBe(0);

    const pause = resumeRun(store, 'run-p3', {
      wait_key: 'LAB20261200003:v1',
      confirmed_by: ['TECH-017', 'TECH-042'],
      signed_at: '2026-12-09T09:41:00Z',
      threshold_source: THRESHOLD_SOURCE,
      conclusion: '一致',
    });

    expect(pause.status).toBe('resumed');
    expect(pause.confirmed_by).toEqual(['TECH-017', 'TECH-042']);
    expect(pause.signed_at).toBe('2026-12-09T09:41:00Z');
    expect(store.get('run-p3')?.state).toBe('危急值已通知');

    expect(canNotifyCritical(store.get('run-p3')!).ok).toBe(true);
    expect(outbound.notifyCritical(store, 'run-p3')).toBe(true);
    expect(outbound.criticalCalls).toBe(1);

    // 等签字段这一步收尾
    const waitStep = store.get('run-p3')?.steps.find((s) => s.name === CRITICAL_NOTIFY_STEP);
    expect(waitStep?.status).toBe('done');
    expect(waitStep?.timestamps.ended_at).toBe('2026-12-09T09:41:00Z');
  });

  it('确认人不足 2 人：拒绝恢复，状态不变，出站调用计数仍为 0', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p4', 'LAB20261200004');
    const outbound = fakeOutbound();
    pauseRun(store, 'run-p4', {
      wait_key: 'LAB20261200004:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
    });

    expect(() =>
      resumeRun(store, 'run-p4', {
        wait_key: 'LAB20261200004:v1',
        confirmed_by: ['TECH-017'],
        signed_at: '2026-12-09T09:41:00Z',
        threshold_source: THRESHOLD_SOURCE,
        conclusion: '一致',
      }),
    ).toThrow(PauseError);

    expect(store.get('run-p4')?.state).toBe('危急值待确认');
    expect(store.get('run-p4')?.pause?.status).toBe('waiting');
    expect(outbound.notifyCritical(store, 'run-p4')).toBe(false);
    expect(outbound.criticalCalls).toBe(0);
  });

  it('签字回执与挂起对不上（等待键不一致）：拒绝恢复', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p5', 'LAB20261200005');
    pauseRun(store, 'run-p5', {
      wait_key: 'LAB20261200005:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
    });

    try {
      resumeRun(store, 'run-p5', {
        wait_key: 'LAB20261200009:v1',
        confirmed_by: ['TECH-017', 'TECH-042'],
        signed_at: '2026-12-09T09:41:00Z',
        threshold_source: THRESHOLD_SOURCE,
        conclusion: '一致',
      });
      expect.unreachable('等待键不一致时必须拒绝恢复');
    } catch (err) {
      expect(err).toBeInstanceOf(PauseError);
      expect((err as PauseError).error_code).toBe(PAUSE_ERROR_CODES.WAIT_KEY_MISMATCH);
    }
    expect(store.get('run-p5')?.state).toBe('危急值待确认');
  });

  it('签字回执缺清单版本行：拒绝恢复', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p6', 'LAB20261200006');
    pauseRun(store, 'run-p6', {
      wait_key: 'LAB20261200006:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
    });

    try {
      resumeRun(store, 'run-p6', {
        wait_key: 'LAB20261200006:v1',
        confirmed_by: ['TECH-017', 'TECH-042'],
        signed_at: '2026-12-09T09:41:00Z',
        threshold_source: '',
        conclusion: '一致',
      });
      expect.unreachable('缺清单版本行时必须拒绝恢复');
    } catch (err) {
      expect((err as PauseError).error_code).toBe(PAUSE_ERROR_CODES.THRESHOLD_SOURCE_MISSING);
    }
  });

  it('挂起缺清单版本行：连挂起都不成立', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p7', 'LAB20261200007');
    try {
      pauseRun(store, 'run-p7', {
        wait_key: 'LAB20261200007:v1',
        threshold_source: '',
        deadline_at: '2026-12-09T10:00:00Z',
      });
      expect.unreachable('缺清单版本行时不得挂起');
    } catch (err) {
      expect((err as PauseError).error_code).toBe(PAUSE_ERROR_CODES.THRESHOLD_SOURCE_MISSING);
    }
    expect(store.get('run-p7')?.state).toBe('结果已产出');
  });
});

describe('挂起等待人工回执 · 超时只标记不动作', () => {
  it('挂起超时标「待确认超时」：不自动升级、不自动发送、不推进到回传队列', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p8', 'LAB20261200008');
    const outbound = fakeOutbound();
    pauseRun(store, 'run-p8', {
      wait_key: 'LAB20261200008:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
      paused_at: '2026-12-09T09:30:00Z',
    });

    const pause = expirePause(store, 'run-p8', { now: '2026-12-09T10:30:00Z' });

    expect(pause.status).toBe('timed_out');
    expect(PAUSE_STATUS_LABEL[pause.status]).toBe('待确认超时');
    expect(pause.expired_at).toBe('2026-12-09T10:30:00Z');

    // 状态**不变**：仍在危急值待确认，没有推进到回传队列
    expect(store.get('run-p8')?.state).toBe('危急值待确认');
    const stateChanges = store
      .eventsOf('run-p8')
      .filter((e) => e.type === 'run.state_changed')
      .map((e) => e.payload.to);
    expect(stateChanges).not.toContain('危急值已通知');
    expect(stateChanges).not.toContain('回传中');

    // 不自动发送
    expect(outbound.notifyCritical(store, 'run-p8')).toBe(false);
    expect(outbound.criticalCalls).toBe(0);
    const gate = canNotifyCritical(store.get('run-p8')!);
    expect(gate.ok).toBe(false);
    expect(gate.error_code).toBe('SIGNATURE_EXPIRED');
  });

  it('超时事件带等待时长，且超时后不得凭过期挂起恢复', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p9', 'LAB20261200009');
    pauseRun(store, 'run-p9', {
      wait_key: 'LAB20261200009:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
      paused_at: '2026-12-09T09:30:00Z',
    });
    expirePause(store, 'run-p9', { now: '2026-12-09T10:30:00Z' });

    const expired = store.eventsOf('run-p9').find((e) => e.type === 'run.pause_expired');
    expect(expired).toBeDefined();
    expect(expired?.payload.waited_ms).toBe(3_600_000);

    try {
      resumeRun(store, 'run-p9', {
        wait_key: 'LAB20261200009:v1',
        confirmed_by: ['TECH-017', 'TECH-042'],
        signed_at: '2026-12-09T10:40:00Z',
        threshold_source: THRESHOLD_SOURCE,
        conclusion: '一致',
      });
      expect.unreachable('超时挂起不得恢复');
    } catch (err) {
      expect((err as PauseError).error_code).toBe(PAUSE_ERROR_CODES.PAUSE_EXPIRED);
    }
    expect(store.get('run-p9')?.state).toBe('危急值待确认');
  });

  it('超时后仍可由人转「待人工处理」（人工迁移，不由程序自动做）', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p10', 'LAB20261200010');
    pauseRun(store, 'run-p10', {
      wait_key: 'LAB20261200010:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
    });
    expirePause(store, 'run-p10', { now: '2026-12-09T10:30:00Z' });

    // 迁移表里「危急值待确认 → 待人工处理」是人工迁移，须带失败错误码
    const check = checkTransition('危急值待确认', '待人工处理', {
      actor: 'human',
      error_code: 'SIGNATURE_EXPIRED',
      reason: '双人核对超时未签，转人工处理',
    });
    expect(check.ok).toBe(true);
  });
});

describe('挂起等待人工回执 · 挂起态可查与可重建', () => {
  it('挂起清单可查：等待中的挂起能被界面取到', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p11', 'LAB20261200011');
    seedProducedRun(store, 'run-p12', 'LAB20261200012');
    pauseRun(store, 'run-p11', {
      wait_key: 'LAB20261200011:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
    });
    pauseRun(store, 'run-p12', {
      wait_key: 'LAB20261200012:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
    });
    resumeRun(store, 'run-p12', {
      wait_key: 'LAB20261200012:v1',
      confirmed_by: ['TECH-017', 'TECH-042'],
      signed_at: '2026-12-09T09:41:00Z',
      threshold_source: THRESHOLD_SOURCE,
      conclusion: '一致',
    });

    const pending = pendingPauses(store);
    expect(pending.map((p) => p.run_id)).toEqual(['run-p11']);
  });

  it('进程重启后挂起态由事件流重建：仍在等人签字', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p13', 'LAB20261200013');
    pauseRun(store, 'run-p13', {
      wait_key: 'LAB20261200013:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
      paused_at: '2026-12-09T09:30:00Z',
    });

    // 换一个新进程实例指向同一目录，重建索引
    const rootDir = store.eventsDir.replace(/events$/, '');
    const rebuilt = new RunStore({ rootDir });
    expect(rebuilt.restore()).toBe(store.totalEvents());

    const record = rebuilt.get('run-p13');
    expect(record?.state).toBe('危急值待确认');
    expect(record?.pause?.status).toBe('waiting');
    expect(record?.pause?.wait_key).toBe('LAB20261200013:v1');
    expect(record?.pause?.threshold_source).toBe(THRESHOLD_SOURCE);
    expect(pendingPauses(rebuilt).map((p) => p.run_id)).toEqual(['run-p13']);
    // 重启不等于绕过人工确认：闸门仍然问不过
    expect(canNotifyCritical(record!).ok).toBe(false);
  });

  it('挂起视图给出等待时长与是否超时', () => {
    const store = newStore();
    seedProducedRun(store, 'run-p14', 'LAB20261200014');
    pauseRun(store, 'run-p14', {
      wait_key: 'LAB20261200014:v1',
      threshold_source: THRESHOLD_SOURCE,
      deadline_at: '2026-12-09T10:00:00Z',
      paused_at: '2026-12-09T09:30:00Z',
    });

    const view = pauseView(store.get('run-p14')!, '2026-12-09T09:45:00Z');
    expect(view?.status).toBe('waiting');
    expect(view?.label).toBe('等待双人核对签字');
    expect(view?.waited_ms).toBe(15 * 60 * 1000);
    expect(view?.overdue).toBe(false);

    const overdue = pauseView(store.get('run-p14')!, '2026-12-09T10:05:00Z');
    expect(overdue?.overdue).toBe(true);
    expect(isOverdue(store.get('run-p14')!.pause!, '2026-12-09T10:05:00Z')).toBe(true);
  });
});
