/**
 * 连接配置页 · 回归。
 *
 * 验收口径（对应任务 41 的 steps）：
 *   - 显示的是**现在真正生效的参数**（不是字段说明）：超时、监听端口、
 *     投递目录、危急值清单路径、模型端点主机名；
 *   - 缺项分级：关键项标「不可用」并写明影响哪条能力，
 *     非关键项显示默认值并注明「使用默认值」；
 *   - 凭据脱敏：只给末 4 位，页面与模型里都没有明文；
 *   - 「自检」复用 CLI `doctor` 的同一套逻辑（`src/config/doctor.ts`）。
 *
 * 渲染用 react-dom/server（Node 环境即可跑，不需要浏览器）。
 * 本文件是 .ts（vitest 只收 tests 下的 .test.ts），因此用 createElement 而非 JSX。
 */
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  runDoctor,
  UNKNOWN_PROBE,
  type DoctorProbe,
  type ProbeResult,
} from '../../src/config/doctor.ts';
import { resolveEnv } from '../../src/config/env.ts';
import { toRuntimeConfig } from '../../src/config/runtime.ts';
import { buildConfigView } from '../../src/ui/config-view.ts';
import {
  buildConfigBundle,
  createLocalConfigSource,
} from '../../src/ui/config-source.ts';
import { ConfigView } from '../../src/ui/views/ConfigView.tsx';

const NOW = '2026-12-09T09:41:00.000Z';

/** 一份「现场配齐」的环境变量 */
const FULL_ENV: Record<string, string> = {
  LAB_LIS_BASE_URL: 'https://lis.internal.example',
  LAB_LIS_API_KEY: 'super-secret-key-9876',
  LAB_HIS_BASE_URL: 'https://his.internal.example',
  LAB_HIS_API_KEY: 'his-secret-4321',
  LAB_SQL_CONNECT_STRING: 'lisro@labdb.internal.example:1521/LAB',
  LAB_SQL_USER: 'lab_ro',
  LAB_SQL_PASSWORD: 'sql-secret-7777',
  LAB_SQL_VIEW: 'V_LAB_ORDER',
  LAB_SQL_COLUMNS: '{"SPECIMEN_NO":"specimen_no","ORDER_NO":"order_no"}',
  MLLP_BIND_HOST: '127.0.0.1',
  MLLP_BIND_PORT: '6000',
  LAB_DROP_DIR: '/srv/lab/drop',
  LAB_CRITICAL_LIST: '/srv/lab/critical-list.csv',
  MODEL_BASE_URL: 'https://llm-gw.internal.example/v1',
  MODEL_API_KEY: 'model-secret-5555',
  MODEL_NAME: 'qwen2.5-instruct',
  MODEL_TIMEOUT_MS: '45000',
  LAB_OUTBOUND_TIMEOUT_MS: '45000',
  LAB_MAX_ATTEMPTS: '4',
  LAB_OUTBOUND_RETRY_BASE_MS: '800',
  LAB_CONCURRENCY_PER_ANALYZER: '3',
};

/** 假探测器：按路径回答存在 / 不存在 / 读得出内容 */
function fakeProbe(options: {
  dirs?: string[];
  files?: Record<string, string>;
}): DoctorProbe {
  const dirs = new Set(options.dirs ?? []);
  const files = options.files ?? {};
  return {
    exists(path: string): ProbeResult<boolean> {
      if (dirs.has(path)) return { state: 'known', value: true };
      if (path in files) return { state: 'known', value: true };
      return { state: 'known', value: false };
    },
    isDirectory(path: string): ProbeResult<boolean> {
      return { state: 'known', value: dirs.has(path) };
    },
    readText(path: string): ProbeResult<string | null> {
      if (path in files) return { state: 'known', value: files[path] as string };
      return { state: 'known', value: null };
    },
  };
}

/** 造一份视图模型 */
function modelOf(env: Record<string, string | undefined> = FULL_ENV) {
  const resolved = resolveEnv(env);
  const runtime = toRuntimeConfig(resolved);
  return { resolved, runtime, model: buildConfigView(resolved, runtime) };
}

/** 找某个参数行 */
function paramOf(model: ReturnType<typeof buildConfigView>, key: string) {
  const row = model.params.find((item) => item.key === key);
  expect(row, `参数 ${key} 应当在视图模型里`).toBeTruthy();
  return row as NonNullable<typeof row>;
}

describe('连接配置页 · 生效参数', () => {
  it('显示解析后的实际值，而不是字段说明', () => {
    const { model } = modelOf();

    expect(paramOf(model, 'LAB_OUTBOUND_TIMEOUT_MS').value).toBe('45000');
    expect(paramOf(model, 'LAB_MAX_ATTEMPTS').value).toBe('4');
    expect(paramOf(model, 'LAB_CONCURRENCY_PER_ANALYZER').value).toBe('3');
    expect(paramOf(model, 'MLLP_BIND_PORT').value).toBe('6000');
    expect(paramOf(model, 'LAB_DROP_DIR').value).toBe('/srv/lab/drop');
    expect(paramOf(model, 'LAB_CRITICAL_LIST').value).toBe('/srv/lab/critical-list.csv');
  });

  it('连接地址是派生后的实际地址', () => {
    const { model } = modelOf();

    const results = model.endpoints.find((row) => row.name === 'LIS 结果写回');
    expect(results?.url).toBe('https://lis.internal.example/api/v1/lab/results');
    expect(results?.available).toBe(true);

    const critical = model.endpoints.find((row) => row.name === 'LIS 危急值通知');
    expect(critical?.url).toBe('https://lis.internal.example/api/v1/lab/critical-values');

    const orders = model.endpoints.find((row) => row.name === 'HIS 申请单查询');
    expect(orders?.url).toBe('https://his.internal.example/api/v1/lab/orders');
  });

  it('模型端点只给主机名，不给完整地址', () => {
    const { model } = modelOf();

    const modelEndpoint = model.endpoints.find((row) => row.name === '模型归因端点');
    expect(modelEndpoint?.url).toBe('llm-gw.internal.example');
    expect(modelEndpoint?.url).not.toContain('/v1');
    expect(modelEndpoint?.available).toBe(true);
  });

  it('21 个变量位全部出现在参数表里', () => {
    const { model } = modelOf();
    expect(model.params.length).toBe(21);
  });
});

describe('连接配置页 · 缺项分级', () => {
  it('关键项缺失标「不可用」并写明影响哪条能力', () => {
    const { model } = modelOf({});

    expect(model.criticalIssues.map((issue) => issue.key)).toEqual(
      expect.arrayContaining(['LAB_LIS_BASE_URL', 'LAB_LIS_API_KEY']),
    );
    const outbound = model.criticalIssues.find((issue) => issue.key === 'LAB_LIS_BASE_URL');
    expect(outbound?.message).toContain('结果与危急值写不回 LIS');

    const lis = model.capabilities.find((row) => row.capability === 'outbound_lis');
    expect(lis?.available).toBe(false);
    expect(lis?.impact).toContain('写不回 LIS');
  });

  it('非关键项缺失显示默认值并注明「使用默认值」', () => {
    const { model } = modelOf({});

    const port = paramOf(model, 'MLLP_BIND_PORT');
    expect(port.present).toBe(false);
    expect(port.defaulted).toBe(true);
    expect(port.value).toContain('5157');
    expect(port.note).toBeTruthy();

    const attempts = paramOf(model, 'LAB_MAX_ATTEMPTS');
    expect(attempts.defaulted).toBe(true);
    expect(attempts.value).toContain('3');
  });

  it('缺了哪条能力在能力块上写清楚', () => {
    const { model } = modelOf({ LAB_LIS_BASE_URL: 'https://lis.internal.example' });

    const critical = model.capabilities.find((row) => row.capability === 'critical_list');
    expect(critical?.available).toBe(false);
    expect(critical?.impact).toContain('危急值判定');
    expect(critical?.missing).toContain('LAB_CRITICAL_LIST');
  });

  it('能力不可用时地址留空，不拼半截地址', () => {
    const { model } = modelOf({ LAB_LIS_BASE_URL: 'https://lis.internal.example' });

    const results = model.endpoints.find((row) => row.name === 'LIS 结果写回');
    expect(results?.available).toBe(false);
    expect(results?.url).toBe('');
  });
});

describe('连接配置页 · 凭据脱敏', () => {
  it('凭据只给末 4 位', () => {
    const { model } = modelOf();

    const key = model.credentials.find((row) => row.key === 'LAB_LIS_API_KEY');
    expect(key?.display).toBe('已配置（末 4 位：9876）');
    expect(key?.present).toBe(true);
  });

  it('视图模型序列化后没有明文密钥', () => {
    const { model } = modelOf();
    const dumped = JSON.stringify(model);

    expect(dumped).not.toContain('super-secret-key-9876');
    expect(dumped).not.toContain('his-secret-4321');
    expect(dumped).not.toContain('sql-secret-7777');
    expect(dumped).not.toContain('model-secret-5555');
  });

  it('四把凭据位都在凭据表里', () => {
    const { model } = modelOf();
    expect(model.credentials.map((row) => row.key)).toEqual([
      'LAB_LIS_API_KEY',
      'LAB_HIS_API_KEY',
      'LAB_SQL_PASSWORD',
      'MODEL_API_KEY',
    ]);
  });
});

describe('连接配置页 · 自检（与 CLI doctor 同一套逻辑）', () => {
  it('配齐且文件都在时逐项通过', () => {
    const { resolved, runtime } = modelOf();
    const report = runDoctor(
      resolved,
      runtime,
      fakeProbe({
        dirs: ['/srv/lab/drop'],
        files: {
          '/srv/lab/critical-list.csv':
            '项目代码,项目名称,危急值下限,危急值上限,单位\nK,血钾,,6.2,mmol/L\n',
        },
      }),
      NOW,
    );

    expect(report.failed).toBe(0);
    expect(report.passed).toBe(report.checks.length);
    expect(report.checks.map((check) => check.id)).toContain('critical.list');
  });

  it('清单缺失时判不通过，并写明少了哪条能力', () => {
    const { resolved, runtime } = modelOf();
    const report = runDoctor(resolved, runtime, fakeProbe({ dirs: ['/srv/lab/drop'] }), NOW);

    const check = report.checks.find((item) => item.id === 'critical.list');
    expect(check?.status).toBe('fail');
    expect(check?.detail).toContain('危急值判定');
    expect(report.failed).toBeGreaterThan(0);
  });

  it('投递目录不存在时判不通过', () => {
    const { resolved, runtime } = modelOf();
    const report = runDoctor(
      resolved,
      runtime,
      fakeProbe({
        files: {
          '/srv/lab/critical-list.csv': '项目代码,项目名称,危急值上限\nK,血钾,6.2\n',
        },
      }),
      NOW,
    );

    const check = report.checks.find((item) => item.id === 'filedrop.dir');
    expect(check?.status).toBe('fail');
    expect(check?.detail).toContain('/srv/lab/drop');
  });

  it('探测不到文件系统时说「未核对」，不假装通过', () => {
    const { resolved, runtime } = modelOf();
    const report = runDoctor(resolved, runtime, UNKNOWN_PROBE, NOW);

    const dir = report.checks.find((item) => item.id === 'filedrop.dir');
    expect(dir?.status).toBe('warn');
    expect(dir?.detail).toContain('未能核对');

    const list = report.checks.find((item) => item.id === 'critical.list');
    expect(list?.status).toBe('warn');
  });

  it('数据源的「自检」动作跑的就是同一套检查项', async () => {
    const probe = fakeProbe({
      dirs: ['/srv/lab/drop'],
      files: {
        '/srv/lab/critical-list.csv': '项目代码,项目名称,危急值上限\nK,血钾,6.2\n',
      },
    });
    const source = createLocalConfigSource(FULL_ENV, probe, () => NOW);

    const report = await source.selfCheck();
    const bundle = buildConfigBundle(FULL_ENV, probe, NOW);

    expect(report.checks.map((check) => check.id)).toEqual(
      bundle.doctor.checks.map((check) => check.id),
    );
    expect(report.passed).toBe(bundle.doctor.passed);
    expect(report.failed).toBe(0);
  });
});

describe('连接配置页 · 渲染', () => {
  it('页面上有生效值、缺项提示与「使用默认值」', () => {
    const { resolved, runtime } = modelOf({ LAB_LIS_BASE_URL: 'https://lis.internal.example' });
    const model = buildConfigView(resolved, runtime);
    const doctor = runDoctor(resolved, runtime, UNKNOWN_PROBE, NOW);

    const html = renderToStaticMarkup(
      h(ConfigView, { model, doctor, onSelfCheck: () => {}, onReload: () => {} }),
    );

    expect(html).toContain('连接地址');
    expect(html).toContain('使用默认值');
    expect(html).toContain('不可用');
    expect(html).toContain('LAB_LIS_API_KEY');
    expect(html).toContain('跑一次自检');
    expect(html).toContain('未核对');
  });

  it('页面里 grep 不到明文密钥', () => {
    const { resolved, runtime } = modelOf();
    const model = buildConfigView(resolved, runtime);
    const doctor = runDoctor(resolved, runtime, UNKNOWN_PROBE, NOW);

    const html = renderToStaticMarkup(h(ConfigView, { model, doctor }));

    expect(html).not.toContain('super-secret-key-9876');
    expect(html).not.toContain('his-secret-4321');
    expect(html).not.toContain('sql-secret-7777');
    expect(html).not.toContain('model-secret-5555');
    expect(html).toContain('已配置（末 4 位：9876）');
  });

  it('凭据位没有明文回显入口', () => {
    const { resolved, runtime } = modelOf();
    const model = buildConfigView(resolved, runtime);
    const doctor = runDoctor(resolved, runtime, UNKNOWN_PROBE, NOW);

    const html = renderToStaticMarkup(h(ConfigView, { model, doctor }));

    // 页面里不允许出现 <input type="password"> 之外的明文输入框，
    // 也不允许出现任何 value= 明文密钥的属性。
    expect(html).not.toMatch(/value="[^"]*secret/);
    expect(html).not.toContain('type="text"');
  });
});
