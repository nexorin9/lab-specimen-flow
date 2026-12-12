/**
 * 配置层回归（任务 16）。
 *
 * 验收口径：
 *   - 缺环境变量时回落默认值，并把「缺了哪条能力」说清楚；
 *   - 关键项缺失不静默（写回 LIS 不可用必须显式报出）；
 *   - 凭据脱敏：解析结果对外（publicConfig / toSafeJson / 摘要）不出现明文；
 *   - 日志与错误信息里不出现明文密钥；
 *   - URL 派生正确，能力不可用时地址留空而不是拼出半截地址；
 *   - `.env.example` 覆盖全部变量位（现场照着填不会漏）。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  ENV_SPECS,
  SECRET_ENV_KEYS,
  maskSecret,
  parseDotEnv,
  publicConfig,
  resolveEnv,
  scrubSecrets,
  toSafeJson,
  type ResolvedEnv,
} from '../../src/config/env.ts';
import {
  hisOrdersUrlFor,
  runtimeSummary,
  toRuntimeConfig,
} from '../../src/config/runtime.ts';
import { CONFIG_ERROR_CODES } from '../../src/core/codes.ts';

/** 一份配齐的环境变量（凭据为测试用假值，不含任何真实密钥） */
const FULL_ENV: Record<string, string> = {
  LAB_LIS_BASE_URL: 'https://lis.internal.example/api',
  LAB_LIS_API_KEY: 'lis-secret-9f3ac1d7e2b4',
  LAB_HIS_BASE_URL: 'https://his.internal.example',
  LAB_HIS_API_KEY: 'his-secret-5a1c9d3e7f0b',
  LAB_SQL_CONNECT_STRING: '10.20.30.40:1521/ORCL',
  LAB_SQL_USER: 'lab_ro',
  LAB_SQL_PASSWORD: 'ro-secret-2b8d4f6a1c3e',
  LAB_SQL_VIEW: 'V_LAB_ORDER_2026',
  LAB_SQL_COLUMNS: '{"SPECIMEN_NO":"specimen_no","ORDER_NO":"order_no"}',
  MLLP_BIND_HOST: '127.0.0.1',
  MLLP_BIND_PORT: '5157',
  LAB_DROP_DIR: '//labpc/share/drop',
  LAB_CRITICAL_LIST: '/etc/lab/critical-list.csv',
  MODEL_BASE_URL: 'https://llm-gw.internal.example/v1',
  MODEL_API_KEY: 'model-secret-7d1e5b3a9c8f',
  MODEL_NAME: 'lab-attrib-1',
  MODEL_TIMEOUT_MS: '45000',
};

describe('配置层 · 缺项分级与默认值兜底', () => {
  it('环境变量全空时按默认值兜底', () => {
    const resolved = resolveEnv({});

    expect(resolved.outboundTimeoutMs).toBe(60_000);
    expect(resolved.maxAttempts).toBe(3);
    expect(resolved.outboundRetryBaseMs).toBe(500);
    expect(resolved.concurrencyPerAnalyzer).toBe(2);
    expect(resolved.modelTimeoutMs).toBe(60_000);
    expect(resolved.mllpBindHost).toBe('127.0.0.1');
    expect(resolved.mllpBindPort).toBe(5157);
    expect(resolved.sqlView).toBe('V_LAB_ORDER');
  });

  it('关键项缺失被显式列出（写回 LIS 不可用不静默）', () => {
    const resolved = resolveEnv({});

    expect(resolved.missingRequired).toEqual(
      expect.arrayContaining(['LAB_LIS_BASE_URL', 'LAB_LIS_API_KEY']),
    );
    expect(resolved.capabilities.outbound_lis.available).toBe(false);
    expect(resolved.capabilities.outbound_lis.missing).toEqual(
      expect.arrayContaining(['LAB_LIS_BASE_URL', 'LAB_LIS_API_KEY']),
    );

    const issue = resolved.issues.find((i) => i.key === 'LAB_LIS_BASE_URL');
    expect(issue?.severity).toBe('critical');
    expect(issue?.error_code).toBe(CONFIG_ERROR_CODES.REQUIRED_MISSING);
    expect(issue?.message).toContain('LAB_LIS_BASE_URL');
    expect(issue?.message).toContain('出站写回 LIS');
  });

  it('非关键能力块缺失只让该块不可用，其余照常', () => {
    const resolved = resolveEnv({});

    // HIS 只有 HTTP 与视图两条路，都没配 → 这一块不可用
    expect(resolved.capabilities.inbound_his_http.available).toBe(false);
    expect(resolved.capabilities.inbound_his_sql.available).toBe(false);
    // MLLP 有默认值 → 不配也能起
    expect(resolved.capabilities.inbound_mllp.available).toBe(true);
    // 危急值清单没配 → 不出危急值判定（该块不可用）
    expect(resolved.capabilities.critical_list.available).toBe(false);
    // 缺项分级：非关键项不报 critical
    expect(
      resolved.issues.filter((i) => i.severity === 'critical').map((i) => i.key),
    ).toEqual(['LAB_LIS_BASE_URL', 'LAB_LIS_API_KEY']);
  });

  it('配置齐全时全部能力块可用', () => {
    const resolved = resolveEnv(FULL_ENV);

    for (const status of Object.values(resolved.capabilities)) {
      expect(status.available).toBe(true);
      expect(status.missing).toEqual([]);
    }
    expect(resolved.missingRequired).toEqual([]);
  });

  it('取值非法时按默认值兜底并留下提示', () => {
    const resolved = resolveEnv({
      ...FULL_ENV,
      LAB_OUTBOUND_TIMEOUT_MS: 'abc',
      MLLP_BIND_PORT: '70000',
    });

    expect(resolved.outboundTimeoutMs).toBe(60_000);
    expect(resolved.mllpBindPort).toBe(5157);

    const timeoutIssue = resolved.issues.find((i) => i.key === 'LAB_OUTBOUND_TIMEOUT_MS');
    expect(timeoutIssue?.error_code).toBe(CONFIG_ERROR_CODES.VALUE_INVALID);
    expect(timeoutIssue?.severity).toBe('invalid');
    expect(timeoutIssue?.message).toContain('LAB_OUTBOUND_TIMEOUT_MS');

    const portIssue = resolved.issues.find((i) => i.key === 'MLLP_BIND_PORT');
    expect(portIssue?.error_code).toBe(CONFIG_ERROR_CODES.VALUE_INVALID);
  });

  it('MLLP 绑非本机地址被拒绝并回落 127.0.0.1', () => {
    const resolved = resolveEnv({ ...FULL_ENV, MLLP_BIND_HOST: '0.0.0.0' });

    expect(resolved.mllpBindHost).toBe('127.0.0.1');
    const issue = resolved.issues.find((i) => i.key === 'MLLP_BIND_HOST');
    expect(issue?.error_code).toBe(CONFIG_ERROR_CODES.VALUE_INVALID);
    expect(issue?.message).toContain('只允许本机地址');
  });

  it('视图列名映射解析不了时按空映射处理（不猜列）', () => {
    const resolved = resolveEnv({ ...FULL_ENV, LAB_SQL_COLUMNS: '{不是 JSON' });

    expect(resolved.sqlColumns).toEqual({});
    const issue = resolved.issues.find((i) => i.key === 'LAB_SQL_COLUMNS');
    expect(issue?.error_code).toBe(CONFIG_ERROR_CODES.PARSE_FAILED);
    expect(issue?.message).toContain('不猜列');
  });

  it('视图列名映射里非字符串的目标列名被跳过并提示', () => {
    const resolved = resolveEnv({
      ...FULL_ENV,
      LAB_SQL_COLUMNS: '{"SPECIMEN_NO":"specimen_no","ORDER_NO":7}',
    });

    expect(resolved.sqlColumns).toEqual({ SPECIMEN_NO: 'specimen_no' });
    expect(resolved.issues.some((i) => i.key === 'LAB_SQL_COLUMNS')).toBe(true);
  });
});

describe('配置层 · 凭据不进日志', () => {
  it('对外视图里凭据只剩末 4 位', () => {
    const resolved = resolveEnv(FULL_ENV);
    const view = publicConfig(resolved);

    const item = view.items.find((i) => i.key === 'LAB_LIS_API_KEY');
    expect(item?.secret).toBe(true);
    expect(item?.display).toBe('已配置（末 4 位：e2b4）');
    expect(item?.display).not.toContain('lis-secret');
  });

  it('序列化解析结果也不会漏出明文密钥', () => {
    const resolved = resolveEnv(FULL_ENV);

    const serialized = toSafeJson(resolved);
    expect(serialized).not.toContain('lis-secret-9f3ac1d7e2b4');
    expect(serialized).not.toContain('model-secret-7d1e5b3a9c8f');
    expect(serialized).not.toContain('ro-secret-2b8d4f6a1c3e');
    expect(serialized).not.toContain('his-secret-5a1c9d3e7f0b');
  });

  it('运行期摘要里凭据只有掩码，地址不带凭据', () => {
    const resolved = resolveEnv(FULL_ENV);
    const runtime = toRuntimeConfig(resolved);
    const summary = runtimeSummary(runtime, resolved);

    const dump = JSON.stringify(summary);
    expect(dump).not.toContain('lis-secret');
    expect(dump).not.toContain('model-secret');
    for (const cred of summary.credentials) {
      expect(cred.display.startsWith('已配置') || cred.display === '未配置').toBe(true);
    }
  });

  it('日志文本里的明文密钥被抹掉', () => {
    const resolved = resolveEnv(FULL_ENV);
    const text = '写回失败：Authorization: Bearer lis-secret-9f3ac1d7e2b4 返回 500';

    const scrubbed = scrubSecrets(text, resolved);
    expect(scrubbed).not.toContain('lis-secret-9f3ac1d7e2b4');
    expect(scrubbed).toContain('***');
  });

  it('掩码口径统一：短密钥不泄露长度内的字符', () => {
    expect(maskSecret('abcd')).toBe('已配置（末 4 位：****）');
    expect(maskSecret('abcdefgh')).toBe('已配置（末 4 位：efgh）');
    expect(maskSecret(undefined)).toBe('未配置');
  });

  it('凭据位清单覆盖全部三个密钥变量', () => {
    expect([...SECRET_ENV_KEYS].sort()).toEqual([
      'LAB_HIS_API_KEY',
      'LAB_LIS_API_KEY',
      'LAB_SQL_PASSWORD',
      'MODEL_API_KEY',
    ]);
  });
});

describe('配置层 · URL 派生', () => {
  it('端点地址由 base URL 与固定路径派生', () => {
    const resolved = resolveEnv(FULL_ENV);
    const runtime = toRuntimeConfig(resolved);

    expect(runtime.outbound.resultsUrl).toBe('https://lis.internal.example/api/api/v1/lab/results');
    expect(runtime.outbound.criticalValuesUrl).toBe(
      'https://lis.internal.example/api/api/v1/lab/critical-values',
    );
    expect(runtime.hisHttp.ordersUrl).toBe('https://his.internal.example/api/v1/lab/orders');
    expect(runtime.model.chatUrl).toBe('https://llm-gw.internal.example/v1/chat/completions');
  });

  it('尾斜杠不会拼出双斜杠', () => {
    const resolved = resolveEnv({ ...FULL_ENV, LAB_LIS_BASE_URL: 'https://lis.internal.example/' });
    const runtime = toRuntimeConfig(resolved);

    expect(runtime.outbound.resultsUrl).toBe('https://lis.internal.example/api/v1/lab/results');
    expect(runtime.outbound.resultsUrl).not.toContain('//api');
  });

  it('按标本号拼查询串时做转义', () => {
    const resolved = resolveEnv(FULL_ENV);
    const runtime = toRuntimeConfig(resolved);

    expect(hisOrdersUrlFor(runtime, 'SP-20261209-0007')).toBe(
      'https://his.internal.example/api/v1/lab/orders?specimen_no=SP-20261209-0007',
    );
    expect(hisOrdersUrlFor(runtime, 'A&B=1')).toContain('specimen_no=A%26B%3D1');
  });

  it('能力不可用时地址留空，不拼半截地址', () => {
    const resolved = resolveEnv({});
    const runtime = toRuntimeConfig(resolved);

    expect(runtime.outbound.resultsUrl).toBe('');
    expect(runtime.outbound.criticalValuesUrl).toBe('');
    expect(runtime.hisHttp.ordersUrl).toBe('');
    expect(runtime.model.chatUrl).toBe('');
    expect(hisOrdersUrlFor(runtime, 'SP-1')).toBe('');
    expect(runtime.outbound.available).toBe(false);
  });

  it('运行期参数沿用配置口径（超时 / 重试 / 并发）', () => {
    const resolved = resolveEnv({
      ...FULL_ENV,
      LAB_OUTBOUND_TIMEOUT_MS: '45000',
      LAB_MAX_ATTEMPTS: '5',
      LAB_CONCURRENCY_PER_ANALYZER: '4',
    });
    const runtime = toRuntimeConfig(resolved);

    expect(runtime.outbound.timeoutMs).toBe(45_000);
    expect(runtime.outbound.maxAttempts).toBe(5);
    expect(runtime.hisHttp.timeoutMs).toBe(45_000);
    expect(runtime.runtime.maxAttempts).toBe(5);
    expect(runtime.runtime.concurrencyPerAnalyzer).toBe(4);
    expect(runtime.model.timeoutMs).toBe(45_000);
    expect(runtime.hisSql.view).toBe('V_LAB_ORDER_2026');
    expect(runtime.hisSql.columns).toEqual({
      SPECIMEN_NO: 'specimen_no',
      ORDER_NO: 'order_no',
    });
  });
});

describe('配置层 · 变量位登记与 .env.example', () => {
  it('spec §2.3 的凭据位全部登记在册', () => {
    const required = [
      'LAB_LIS_BASE_URL',
      'LAB_LIS_API_KEY',
      'LAB_HIS_BASE_URL',
      'LAB_HIS_API_KEY',
      'LAB_SQL_CONNECT_STRING',
      'LAB_SQL_USER',
      'LAB_SQL_PASSWORD',
      'LAB_SQL_VIEW',
      'LAB_SQL_COLUMNS',
      'MLLP_BIND_HOST',
      'MLLP_BIND_PORT',
      'LAB_DROP_DIR',
      'LAB_CRITICAL_LIST',
      'MODEL_BASE_URL',
      'MODEL_API_KEY',
      'MODEL_NAME',
      'MODEL_TIMEOUT_MS',
    ];

    const registered = ENV_SPECS.map((s) => s.key);
    for (const key of required) {
      expect(registered).toContain(key);
    }
  });

  it('每个变量位都写清了用途、必填性与所属能力块', () => {
    for (const spec of ENV_SPECS) {
      expect(spec.label.length).toBeGreaterThan(0);
      expect(spec.purpose.length).toBeGreaterThan(0);
      expect(spec.capability).toBeTruthy();
      expect(typeof spec.required).toBe('boolean');
      expect(typeof spec.capabilityRequired).toBe('boolean');
    }
  });

  it('.env.example 覆盖全部变量位且不含真实密钥', () => {
    const text = readFileSync(join(process.cwd(), '.env.example'), 'utf8');

    for (const spec of ENV_SPECS) {
      expect(text).toContain(`${spec.key}=`);
    }
    // 示例里不得出现像密钥的值（变量名后紧跟非空值）
    for (const line of text.split(/\r?\n/)) {
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (!match) continue;
      expect(match[2].trim()).toBe('');
    }
  });

  it('.env 文本解析：剥引号、跳注释、值里的等号不丢', () => {
    const parsed = parseDotEnv(
      ['# 注释', 'LAB_LIS_BASE_URL="https://lis.example/api"', "LAB_LIS_API_KEY='abc'", 'LAB_SQL_CONNECT_STRING=host:1521/ORCL', ''].join('\n'),
    );

    expect(parsed.LAB_LIS_BASE_URL).toBe('https://lis.example/api');
    expect(parsed.LAB_LIS_API_KEY).toBe('abc');
    expect(parsed.LAB_SQL_CONNECT_STRING).toBe('host:1521/ORCL');
  });
});

describe('配置层 · 解析结果结构自洽', () => {
  it('每条缺项提示都能对上登记的变量位', () => {
    const resolved: ResolvedEnv = resolveEnv({ LAB_LIS_BASE_URL: 'https://lis.example' });
    const registered = new Set(ENV_SPECS.map((s) => s.key));

    for (const issue of resolved.issues) {
      expect(registered.has(issue.key)).toBe(true);
      expect(issue.message.length).toBeGreaterThan(0);
      expect(issue.label.length).toBeGreaterThan(0);
    }
  });

  it('凭据位解析后只进内存，公开视图不含患者字段', () => {
    const resolved = resolveEnv(FULL_ENV);
    expect(resolved.lisApiKey).toBe('lis-secret-9f3ac1d7e2b4');

    const view = publicConfig(resolved);
    const dump = JSON.stringify(view);
    expect(dump).not.toMatch(/patient_ref|姓名|住院号|身份证/);
  });
});
