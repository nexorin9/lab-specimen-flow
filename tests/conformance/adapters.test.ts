import { describe, expect, it } from 'vitest';

import {
  diffCanonical,
  formatConformanceReport,
  type CanonicalSpecimen,
} from '../../src/adapters/contract.ts';
import {
  canonicalize,
  ingestBinding,
  ingestResults,
  mergeBinding,
} from '../../src/adapters/pipeline.ts';
import { parseDelimitedWithLines } from '../../src/adapters/filedrop/csv.ts';
import { HisOrdersClient, type HisFetch } from '../../src/adapters/his/orders.ts';
import { HisSqlOrdersClient } from '../../src/adapters/his/orders-sql.ts';
import type { SqlExecutor, SqlQuery, SqlResultSet } from '../../src/adapters/his/sql-executor.ts';
import {
  EXPORT_CSV,
  HIS_HTTP_BODY,
  HIS_SQL_COLUMNS,
  HIS_SQL_ROWS,
  HL7_MESSAGE,
  SPECIMEN,
} from '../fixtures/conformance-specimen.ts';

/**
 * 取数适配层一致性测试（任务 27）。
 *
 * 一句话：**同一份脱敏样例走 A/B/C/C2 四条路，产出的内部结构逐字段相等**，
 * 差异只允许出现在「来源标记」字段（哪份材料、哪一行）。
 *
 * 这条断言是「取数不是四套各写各的」的硬证据 —— 没有它，
 * 「同一张单，走 HTTP 绑得上、走视图绑不上」这种事在现场根本查不出是哪边错了。
 *
 * 四条路的角色（口径见 `src/adapters/contract.ts`）：
 *   A · HL7 报文   → 结果半边 + 绑定半边（材料自带标识）
 *   B · 导出文件   → 结果半边 + 绑定半边（材料自带标识）
 *   C · HIS HTTP  → 绑定半边（院内接口只回申请单，不回结果）
 *   C2 · 只读视图  → 绑定半边（同一查询的备用协议）
 *
 * 替身只在**测试数据层**：HTTP 用一个按脚本回包的本地函数、视图用一个记录 SQL 的
 * 只读执行器替身。真实院内端点本轮未实连。
 */

/** HTTP 替身：回固定 JSON，记录调用（断言查询确实发出去了） */
function stubHttp(body: string): { impl: HisFetch; calls: string[] } {
  const calls: string[] = [];
  const impl: HisFetch = (url: string) => {
    calls.push(url);
    return Promise.resolve({
      status: 200,
      text: () => Promise.resolve(body),
    });
  };
  return { impl, calls };
}

/** 视图替身：回固定结果集，记录 SQL 与绑定参数 */
function stubExecutor(result: SqlResultSet): { executor: SqlExecutor; calls: SqlQuery[] } {
  const calls: SqlQuery[] = [];
  const executor: SqlExecutor = {
    dialect: 'fake',
    async execute(query: SqlQuery): Promise<SqlResultSet> {
      calls.push(query);
      return result;
    },
    async close(): Promise<void> {
      /* 测试替身没有真实连接 */
    },
  };
  return { executor, calls };
}

/** 把 A 路（报文）与 B 路（表格）的结果半边跑进管道 */
function ingestResultHalves(): {
  hl7: ReturnType<typeof ingestResults>;
  filedrop: ReturnType<typeof ingestResults>;
} {
  const hl7 = ingestResults({ kind: 'hl7', raw: HL7_MESSAGE, source_ref: 'conf-oru.hl7' });
  const grid = parseDelimitedWithLines(EXPORT_CSV);
  const filedrop = ingestResults({
    kind: 'filedrop',
    grid: { rows: grid.rows, lineNumbers: grid.lineNumbers },
    file: 'BC-6800-20261209-0941.csv',
  });
  return { hl7, filedrop };
}

describe('取数适配层 · 四形态一致性', () => {
  it('同一份脱敏样例走 A/B/C/C2 四条路，产出逐字段相等的内部结构（差异只在来源标记）', async () => {
    // ---- 准备四条路的原始材料 ----------------------------------------------
    const { hl7, filedrop } = ingestResultHalves();

    const http = stubHttp(HIS_HTTP_BODY);
    const httpClient = new HisOrdersClient({
      baseUrl: 'https://his.internal.example',
      apiKey: 'test-key',
      fetchImpl: http.impl,
    });
    const httpResult = await httpClient.fetchOrders(SPECIMEN.specimen_no);

    const view = stubExecutor({ columns: HIS_SQL_COLUMNS, rows: HIS_SQL_ROWS });
    const sqlClient = new HisSqlOrdersClient({
      executor: view.executor,
      view: 'V_LAB_ORDER',
      columns: {
        SPECIMEN_NO: 'specimen_no',
        ORDER_NO: 'order_no',
        PATIENT_REF: 'patient_ref',
        ITEM_CODES: 'test_codes',
      },
    });
    const sqlResult = await sqlClient.fetchOrders(SPECIMEN.specimen_no);

    // ---- 四条路各自走同一条管道 --------------------------------------------
    const httpBinding = ingestBinding({
      kind: 'his_http',
      rows: httpResult.rows,
      source_ref: 'https://his.internal.example/api/v1/lab/orders',
      candidate_count: httpResult.candidate_count,
      distinct_order_count: httpResult.rows.length,
      ok: httpResult.ok,
      error_code: httpResult.error_code,
    });

    const sqlBinding = ingestBinding({
      kind: 'his_sql',
      rows: sqlResult.rows,
      source_ref: 'V_LAB_ORDER',
      candidate_count: sqlResult.candidate_count,
      distinct_order_count: sqlResult.distinct_order_count,
      ok: sqlResult.ok,
      error_code: sqlResult.error_code,
    });

    // A 路：结果半边来自报文，绑定半边来自报文自带标识
    const routeA: CanonicalSpecimen = canonicalize({ results: hl7.observations });
    // B 路：结果半边来自导出表，绑定半边来自表格自带标识
    const routeB: CanonicalSpecimen = canonicalize({ results: filedrop.observations });
    // C 路：结果半边沿用 B 路，绑定半边来自 HIS 只读 HTTP
    const routeC: CanonicalSpecimen = canonicalize({
      results: filedrop.observations,
      binding: httpBinding.binding,
      binding_source: httpBinding.source,
    });
    // C2 路：结果半边沿用 B 路，绑定半边来自只读数据库视图
    const routeC2: CanonicalSpecimen = canonicalize({
      results: filedrop.observations,
      binding: sqlBinding.binding,
      binding_source: sqlBinding.source,
    });

    // ---- 前提：四条路都真的取到东西了 --------------------------------------
    expect(http.calls.length).toBe(1);
    expect(http.calls[0]).toContain(`specimen_no=${encodeURIComponent(SPECIMEN.specimen_no)}`);
    expect(view.calls.length).toBe(1);
    expect(view.calls[0].binds[0]).toEqual({ name: 'specimen_no', value: SPECIMEN.specimen_no });
    expect(httpBinding.bound).toBe(true);
    expect(sqlBinding.bound).toBe(true);
    expect(hl7.observations.length).toBe(1);
    expect(filedrop.observations.length).toBe(1);

    // ---- 逐字段对拍 --------------------------------------------------------
    const pairs: Array<[string, CanonicalSpecimen, CanonicalSpecimen]> = [
      ['A vs B', routeA, routeB],
      ['A vs C', routeA, routeC],
      ['A vs C2', routeA, routeC2],
      ['B vs C', routeB, routeC],
      ['C vs C2', routeC, routeC2],
    ];

    for (const [label, left, right] of pairs) {
      const report = diffCanonical(left, right);
      expect(report.diffs, `${label} 出现业务字段差异：\n${formatConformanceReport(report)}`).toEqual([]);
      expect(report.equal, `${label} 不一致：\n${formatConformanceReport(report)}`).toBe(true);
    }

    // 差异只允许出现在来源标记字段上：报告里把它们单独列出来
    const markerReport = diffCanonical(routeA, routeC);
    expect(markerReport.diffs).toHaveLength(0);
    expect(markerReport.marker_diffs.length).toBeGreaterThan(0);
    for (const diff of markerReport.marker_diffs) {
      expect(diff.path).toMatch(/source\.(source_kind|source_ref|source_line_ref)$/);
    }

    // 四条路的来源标记确实各不相同（否则「差异只在来源标记」是空话）
    expect(routeA.binding_source.source_kind).toBe('hl7');
    expect(routeB.binding_source.source_kind).toBe('filedrop');
    expect(routeC.binding_source.source_kind).toBe('his_http');
    expect(routeC2.binding_source.source_kind).toBe('his_sql');
    expect(routeA.results[0].source.source_kind).toBe('hl7');
    expect(routeB.results[0].source.source_kind).toBe('filedrop');

    // ---- 规范档案里的字段确实是样例真值 ------------------------------------
    expect(routeA.binding).toEqual({
      specimen_no: SPECIMEN.specimen_no,
      order_no: SPECIMEN.order_no,
      patient_ref: SPECIMEN.patient_ref,
      test_codes: [SPECIMEN.test_code],
    });
    for (const route of [routeA, routeB, routeC, routeC2]) {
      const observation = route.results[0];
      expect(observation.result_value).toBe(SPECIMEN.result_value);
      expect(observation.unit).toBe(SPECIMEN.unit);
      expect(observation.ref_range).toBe(SPECIMEN.ref_range);
      expect(observation.abnormal_flag).toBe(SPECIMEN.abnormal_flag);
      expect(observation.result_status).toBe(SPECIMEN.result_status);
      expect(observation.sampled_at).toBe(SPECIMEN.sampled_at);
      expect(observation.received_at).toBe(SPECIMEN.received_at);
      expect(observation.reported_at).toBe(SPECIMEN.reported_at);
      expect(observation.observed_at).toBe(SPECIMEN.observed_at);
      expect(observation.analyzer_id).toBe(SPECIMEN.analyzer_id);
      expect(observation.test_name).toBe(SPECIMEN.test_name);
      expect(observation.patient_class).toBe(SPECIMEN.patient_class);
      expect(observation.bed_no).toBe(SPECIMEN.bed_no);
      expect(observation.visit_no).toBe(SPECIMEN.visit_no);
      expect(observation.ordering_provider).toBe(SPECIMEN.ordering_provider);
      expect(observation.rejection).toBeNull();
    }

    // ---- 一致性失败时能给出逐字段差异清单 ----------------------------------
    const broken = canonicalize({
      results: filedrop.observations.map((observation) => ({
        ...observation,
        result_value: '5.2',
        unit: 'mmol/L',
      })),
    });
    const brokenReport = diffCanonical(routeA, broken);
    expect(brokenReport.equal).toBe(false);
    expect(brokenReport.differing_paths).toContain('results[0].result_value');
    const text = formatConformanceReport(brokenReport);
    expect(text).toContain('results[0].result_value');
    expect(text).toContain('5.4');
    expect(text).toContain('5.2');

    // 绑定冲突不静默改数：材料写着的申请单号与 HIS 侧不一致时，原值保留并留冲突
    const merged = mergeBinding(
      filedrop.observations,
      {
        specimen_no: SPECIMEN.specimen_no,
        order_no: 'ORD-OTHER-0001',
        patient_ref: SPECIMEN.patient_ref,
        test_codes: [SPECIMEN.test_code],
      },
    );
    expect(merged.conflicts.length).toBeGreaterThan(0);
    expect(merged.results[0].order_no).toBe(SPECIMEN.order_no);
  });
});
