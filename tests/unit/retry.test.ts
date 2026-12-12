import { describe, expect, it } from 'vitest';

import { STEP_ERROR_CODES } from '../../src/core/codes.ts';
import {
  DEFAULT_STEP_RETRY_POLICY,
  STEP_FAILURE_KIND_META,
  StepFailure,
  backoffMs,
  classifyStepFailure,
  failureFromOutbound,
  isRetryableKind,
  shouldRetryStep,
  type RetryPolicy,
  type StepFailureKind,
} from '../../src/engine/retry.ts';
import type { OutboundResult } from '../../src/outbound/client.ts';

/** 退避序列可注入：测试据此断言退避时长而不真睡 */
const FIXED_SEQUENCE: RetryPolicy = {
  maxAttempts: 3,
  backoffBaseMs: 500,
  backoffSequence: [500, 1000],
};

describe('步骤级重试判定 · 失败归类', () => {
  it('四类失败不重试：配置错 / 请求被拒 / 协议错 / 业务不通过', () => {
    const notRetryable: StepFailureKind[] = ['config', 'client', 'protocol', 'business'];
    for (const kind of notRetryable) {
      expect(isRetryableKind(kind)).toBe(false);
      expect(shouldRetryStep(kind, 1, DEFAULT_STEP_RETRY_POLICY)).toBe(false);
    }
  });

  it('三类失败可重试：服务异常 / 连接失败 / 请求超时', () => {
    const retryable: StepFailureKind[] = ['server', 'network', 'timeout'];
    for (const kind of retryable) {
      expect(isRetryableKind(kind)).toBe(true);
      expect(shouldRetryStep(kind, 1, DEFAULT_STEP_RETRY_POLICY)).toBe(true);
    }
  });

  it('归不了类的错误不重试也不猜', () => {
    expect(isRetryableKind('unknown')).toBe(false);
    expect(shouldRetryStep('unknown', 1, DEFAULT_STEP_RETRY_POLICY)).toBe(false);
  });

  it('每类失败都有中文说法与处置提示', () => {
    for (const kind of Object.keys(STEP_FAILURE_KIND_META) as StepFailureKind[]) {
      const meta = STEP_FAILURE_KIND_META[kind];
      expect(meta.label.length).toBeGreaterThan(0);
      expect(meta.hint.length).toBeGreaterThan(0);
      expect(typeof meta.retryable).toBe('boolean');
    }
  });
});

describe('步骤级重试判定 · 次数与超次', () => {
  it('次数用完就不再重试（第 3 次失败后不重试）', () => {
    const policy: RetryPolicy = { maxAttempts: 3, backoffBaseMs: 500 };
    expect(shouldRetryStep('server', 1, policy)).toBe(true);
    expect(shouldRetryStep('server', 2, policy)).toBe(true);
    expect(shouldRetryStep('server', 3, policy)).toBe(false);
  });

  it('次数上限为 1 时不重试', () => {
    const policy: RetryPolicy = { maxAttempts: 1, backoffBaseMs: 500 };
    expect(shouldRetryStep('network', 1, policy)).toBe(false);
  });

  it('默认口径：最多 3 次、退避基数 500ms（与院内配置同口径）', () => {
    expect(DEFAULT_STEP_RETRY_POLICY.maxAttempts).toBe(3);
    expect(DEFAULT_STEP_RETRY_POLICY.backoffBaseMs).toBe(500);
  });
});

describe('步骤级重试判定 · 退避序列', () => {
  it('默认按指数退避：第 n 次失败后等 base × 2^(n-1)', () => {
    const policy: RetryPolicy = { maxAttempts: 5, backoffBaseMs: 500 };
    expect(backoffMs(1, policy)).toBe(500);
    expect(backoffMs(2, policy)).toBe(1000);
    expect(backoffMs(3, policy)).toBe(2000);
  });

  it('退避序列可注入：按序取，不真等', () => {
    expect(backoffMs(1, FIXED_SEQUENCE)).toBe(500);
    expect(backoffMs(2, FIXED_SEQUENCE)).toBe(1000);
  });

  it('注入序列用尽后回落指数计算，不报错', () => {
    expect(backoffMs(3, FIXED_SEQUENCE)).toBe(2000);
  });
});

describe('步骤失败对象', () => {
  it('失败必须带归类、错误码与证据句', () => {
    const failure = new StepFailure({
      kind: 'server',
      error_code: 'OUTBOUND_SERVER_ERROR',
      message: 'LIS 服务异常',
      evidence_span: 'HTTP 503 Service Unavailable',
      raw_body: '{\"error\":\"upstream unavailable\"}',
    });
    expect(failure.kind).toBe('server');
    expect(failure.error_code).toBe('OUTBOUND_SERVER_ERROR');
    expect(failure.evidence_span).toBe('HTTP 503 Service Unavailable');
    expect(failure.raw_body).toBe('{"error":"upstream unavailable"}');
    expect(failure).toBeInstanceOf(Error);
  });

  it('出站结果折成步骤失败：映射归类，不重新判定', () => {
    const result: OutboundResult = {
      ok: false,
      status: 503,
      json: null,
      raw_body: 'upstream unavailable',
      attempts: [],
      error_code: 'OUTBOUND_SERVER_ERROR',
      error_class: 'server',
      evidence_span: 'HTTP 503 upstream unavailable',
      retryable: true,
    };
    const failure = failureFromOutbound(result);
    expect(failure.kind).toBe('server');
    expect(failure.error_code).toBe('OUTBOUND_SERVER_ERROR');
    expect(failure.raw_body).toBe('upstream unavailable');
  });

  it('缺回执号折成协议错：不重试，要人去核对 LIS 侧', () => {
    const result: OutboundResult = {
      ok: false,
      status: 200,
      json: null,
      raw_body: '{}',
      attempts: [],
      error_code: 'OUTBOUND_RECEIPT_MISSING',
      error_class: 'receipt',
      evidence_span: '响应不是 JSON：{}',
      retryable: false,
    };
    const failure = failureFromOutbound(result);
    expect(failure.kind).toBe('protocol');
    expect(isRetryableKind(failure.kind)).toBe(false);
  });

  it('未归类的抛出错按「不猜」处理：不可重试，错误码单列', () => {
    const failure = classifyStepFailure(new Error('boom'));
    expect(failure.kind).toBe('unknown');
    expect(failure.error_code).toBe(STEP_ERROR_CODES.UNCLASSIFIED);
    expect(isRetryableKind(failure.kind)).toBe(false);
    expect(failure.evidence_span).toBe('boom');
  });

  it('已经是 StepFailure 的原样保留，不二次包装', () => {
    const original = new StepFailure({ kind: 'client', error_code: 'OUTBOUND_CLIENT_ERROR' });
    expect(classifyStepFailure(original)).toBe(original);
  });
});
