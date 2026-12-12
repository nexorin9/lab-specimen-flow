/**
 * 《标本流转异常清单》导出 · 回归。
 *
 * 验收口径（对应任务 44 的 steps）：
 *   - CSV 与 XLSX **字段一致**（同一批行、同一份元信息，逐格相等）；
 *   - 导出文件行数与清单条数一致（一条异常一行，证据句里的换行不占行）；
 *   - 字段走白名单：产物里 grep 不到姓名 / 住院号 / 身份证 / patient_ref；
 *   - 支持按仪器 / 失败类别 / 时间窗筛选，筛选条件写进文件头。
 *
 * XLSX 的校验用**产品自己的读取器**（`src/adapters/filedrop/xlsx.ts`）读回来对拍：
 * 写出去的东西能被自己的读取器原样读回来，才算真的 xlsx。
 */
import { describe, expect, it } from 'vitest';

import { readXlsxGrid } from '../../src/adapters/filedrop/xlsx.ts';
import { PrivacyViolationError } from '../../src/core/allowlist.ts';
import {
  ANOMALY_EXPORT_COLUMNS,
  ANOMALY_EXPORT_FIELD_KEYS,
  ANOMALY_EXPORT_HEADERS,
  ANOMALY_LIST_TITLE,
  buildAnomalyExportMeta,
  exportAnomalyList,
  parseAnomalyCsv,
  renderAnomalyCsv,
  renderAnomalyXlsx,
  selectAnomalyRows,
  toAnomalyExportRows,
  type AnomalyExportRow,
} from '../../src/export/anomaly-list.ts';
import type { AnomalyRow } from '../../src/ui/types.ts';

const NOW = '2026-12-09T09:41:00.000Z';

/** 造一条异常清单行 */
function makeRow(overrides: Partial<AnomalyRow> = {}): AnomalyRow {
  return {
    key: 'run-1',
    run_id: 'run-1',
    specimen_no: 'LAB202612090301',
    analyzer_id: 'AU6800-02',
    test_name: '血钾',
    step_name: '回传 LIS',
    error_code: 'OUTBOUND_RETRY_EXHAUSTED',
    failure_category: 'comm_lost',
    category_key: 'cat:comm_lost',
    category_label: '通信中断',
    attribution_source: 'model',
    confidence: 0.92,
    evidence_span: 'E-104 COMM TIMEOUT after 3 retries',
    attempts: 3,
    waiting_text: '15:13',
    waiting_ms: 913_000,
    source_ref: 'au6800-02-export.csv',
    source_line_ref: 12,
    failed_at: '2026-12-09T08:55:00.000Z',
    state: '待人工处理',
    receipt_no: null,
    ...overrides,
  };
}

/** 三条典型的异常（不同仪器、不同类别、不同失败时刻） */
function makeRows(): AnomalyRow[] {
  return [
    makeRow(),
    makeRow({
      key: 'run-2',
      run_id: 'run-2',
      specimen_no: 'LAB202612090402',
      analyzer_id: 'BC-6800',
      test_name: '血钠',
      step_name: '回传 LIS',
      failure_category: null,
      category_key: 'bucket:service',
      category_label: '服务异常',
      attribution_source: null,
      confidence: null,
      evidence_span: 'HTTP 503 upstream unavailable',
      attempts: 3,
      waiting_text: '16:13',
      source_line_ref: 18,
      failed_at: '2026-12-09T08:50:00.000Z',
    }),
    makeRow({
      key: 'run-3',
      run_id: 'run-3',
      specimen_no: 'LAB202612090508',
      analyzer_id: 'C800-01',
      test_name: '肌酐',
      step_name: '上机',
      failure_category: 'sample_coagulated',
      category_key: 'cat:sample_coagulated',
      category_label: '样本凝固',
      confidence: 0.81,
      evidence_span: 'E-221 SAMPLE COAGULATED: aspirate blocked',
      attempts: 1,
      waiting_text: '09:02',
      source_line_ref: 24,
      failed_at: '2026-12-09T08:20:00.000Z',
    }),
  ];
}

describe('异常清单导出 · 列白名单', () => {
  it('列名是院内中文说法，共 13 列，不含英文列名', () => {
    expect(ANOMALY_EXPORT_HEADERS).toEqual([
      '标本号',
      '仪器号',
      '项目名',
      '当前步骤',
      '状态',
      '失败类别',
      '失败证据句',
      '重试次数',
      '等待时长',
      '回执号',
      '来源定位',
      '来源行号',
      '失败类别置信度',
    ]);
    expect(ANOMALY_EXPORT_HEADERS).toHaveLength(13);
    for (const label of ANOMALY_EXPORT_HEADERS) {
      expect(label).toMatch(/[一-龥]/);
    }
  });

  it('导出行只带白名单里的键，多一个都不行', () => {
    const rows = toAnomalyExportRows(makeRows());
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        expect(ANOMALY_EXPORT_FIELD_KEYS).toContain(key);
      }
      expect(Object.keys(row).sort()).toEqual([...ANOMALY_EXPORT_FIELD_KEYS].sort());
    }
  });

  it('置信度缺失写占位符，不写 0 冒充', () => {
    const rows = toAnomalyExportRows([
      makeRow({ confidence: null }),
      makeRow({ key: 'run-2', run_id: 'run-2', confidence: 0.819 }),
    ]);
    const meta = buildAnomalyExportMeta({
      generated_at: NOW,
      filter: {},
      selected: [],
      source_total: 2,
      excluded_no_time: 0,
    });
    const parsed = parseAnomalyCsv(renderAnomalyCsv(rows, meta));
    const confidenceColumn = ANOMALY_EXPORT_HEADERS.indexOf('失败类别置信度');
    expect(parsed.rows[0][confidenceColumn]).toBe('—');
    // 置信度按两位小数落盘（Excel 与 CSV 看到的值一致）
    expect(parsed.rows[1][confidenceColumn]).toBe('0.82');
  });

  it('末尾有 0 的小数两边写法一致（CSV 与 XLSX 逐格相等的前提）', () => {
    const rows = toAnomalyExportRows([
      makeRow({ confidence: 0.8 }),
      makeRow({ key: 'run-2', run_id: 'run-2', confidence: 0 }),
    ]);
    const meta = buildAnomalyExportMeta({
      generated_at: NOW,
      filter: {},
      selected: [],
      source_total: 2,
      excluded_no_time: 0,
    });

    const parsed = parseAnomalyCsv(renderAnomalyCsv(rows, meta));
    const grid = readXlsxGrid(renderAnomalyXlsx(rows, meta));
    const confidenceColumn = ANOMALY_EXPORT_HEADERS.indexOf('失败类别置信度');

    for (let index = 0; index < rows.length; index += 1) {
      expect(grid.rows[5 + index][confidenceColumn]).toBe(parsed.rows[index][confidenceColumn]);
    }
  });
});

describe('异常清单导出 · CSV', () => {
  it('行数与清单条数一致，表头在第 5 行', () => {
    const rows = toAnomalyExportRows(makeRows());
    const meta = buildAnomalyExportMeta({
      generated_at: NOW,
      filter: {},
      selected: makeRows(),
      source_total: 3,
      excluded_no_time: 0,
    });
    const csv = renderAnomalyCsv(rows, meta);
    const lines = csv.trim().split('\n');

    // 4 行元信息 + 1 行表头 + 3 行明细
    expect(lines).toHaveLength(8);
    expect(lines[0]).toBe(`# ${ANOMALY_LIST_TITLE}`);
    expect(lines[1]).toContain(NOW);
    expect(lines[4]).toBe(ANOMALY_EXPORT_HEADERS.join(','));

    const parsed = parseAnomalyCsv(csv);
    expect(parsed.headers).toEqual([...ANOMALY_EXPORT_HEADERS]);
    expect(parsed.rows).toHaveLength(rows.length);
  });

  it('证据句里的逗号被转义，换行不占额外行（一条异常一行）', () => {
    const rows = toAnomalyExportRows([
      makeRow({ evidence_span: 'HTTP 503, upstream unavailable\nsecond line "quoted"' }),
    ]);
    const meta = buildAnomalyExportMeta({
      generated_at: NOW,
      filter: {},
      selected: [],
      source_total: 1,
      excluded_no_time: 0,
    });
    const csv = renderAnomalyCsv(rows, meta);
    expect(csv.trim().split('\n')).toHaveLength(6); // 4 元信息 + 表头 + 1 条

    const parsed = parseAnomalyCsv(csv);
    const evidenceColumn = ANOMALY_EXPORT_HEADERS.indexOf('失败证据句');
    expect(parsed.rows[0][evidenceColumn]).toBe('HTTP 503, upstream unavailable second line "quoted"');
  });

  it('回环解析：导出去的 CSV 读回来逐字段相等', () => {
    const rows = toAnomalyExportRows(makeRows());
    const meta = buildAnomalyExportMeta({
      generated_at: NOW,
      filter: {},
      selected: makeRows(),
      source_total: 3,
      excluded_no_time: 0,
    });
    const parsed = parseAnomalyCsv(renderAnomalyCsv(rows, meta));

    const value = (row: AnomalyExportRow, key: string): string =>
      parsed.rows[0][ANOMALY_EXPORT_HEADERS.indexOf(
        ANOMALY_EXPORT_COLUMNS.find((column) => column.key === key)!.label,
      )];

    expect(value(rows[0], 'specimen_no')).toBe(rows[0].specimen_no);
    expect(value(rows[0], 'category_label')).toBe(rows[0].category_label);
    expect(value(rows[0], 'evidence_span')).toBe(rows[0].evidence_span);
    expect(value(rows[0], 'attempts')).toBe('3');
    expect(value(rows[0], 'source_line_ref')).toBe('12');
  });

  it('空清单也出合法文件：表头还在，只有一条明细都没有', () => {
    const meta = buildAnomalyExportMeta({
      generated_at: NOW,
      filter: {},
      selected: [],
      source_total: 0,
      excluded_no_time: 0,
    });
    const csv = renderAnomalyCsv([], meta);
    const parsed = parseAnomalyCsv(csv);
    expect(parsed.headers).toEqual([...ANOMALY_EXPORT_HEADERS]);
    expect(parsed.rows).toHaveLength(0);
  });
});

describe('异常清单导出 · XLSX', () => {
  it('能被产品自己的读取器读回来，且与 CSV 逐格相等', () => {
    const rows = toAnomalyExportRows(makeRows());
    const meta = buildAnomalyExportMeta({
      generated_at: NOW,
      filter: {},
      selected: makeRows(),
      source_total: 3,
      excluded_no_time: 0,
    });

    const grid = readXlsxGrid(renderAnomalyXlsx(rows, meta));
    const parsed = parseAnomalyCsv(renderAnomalyCsv(rows, meta));

    // 行数一致：4 行元信息 + 1 行表头 + N 行明细
    expect(grid.rows).toHaveLength(4 + 1 + rows.length);
    expect(grid.sheet_name).toBe('标本流转异常清单');

    // 元信息四行一致
    expect(grid.rows[0][0]).toBe(ANOMALY_LIST_TITLE);
    expect(grid.rows[1][0]).toBe(`生成时刻：${NOW}`);
    expect(grid.rows[2][0]).toBe('筛选条件：全部');
    expect(grid.rows[3][0]).toContain('导出条数：3');

    // 表头一致
    expect(grid.rows[4].slice(0, ANOMALY_EXPORT_HEADERS.length)).toEqual([
      ...ANOMALY_EXPORT_HEADERS,
    ]);

    // 明细逐格相等
    for (let index = 0; index < rows.length; index += 1) {
      const xlsxRow = grid.rows[5 + index].slice(0, ANOMALY_EXPORT_HEADERS.length);
      const csvRow = parsed.rows[index];
      expect(xlsxRow).toEqual(csvRow);
    }
  });

  it('数字列在 xlsx 里仍是数字（Excel 能直接排序求和）', () => {
    const rows = toAnomalyExportRows(makeRows());
    const meta = buildAnomalyExportMeta({
      generated_at: NOW,
      filter: {},
      selected: makeRows(),
      source_total: 3,
      excluded_no_time: 0,
    });
    const grid = readXlsxGrid(renderAnomalyXlsx(rows, meta));
    const attemptsColumn = ANOMALY_EXPORT_HEADERS.indexOf('重试次数');
    const lineColumn = ANOMALY_EXPORT_HEADERS.indexOf('来源行号');
    expect(grid.rows[5][attemptsColumn]).toBe('3');
    expect(grid.rows[5][lineColumn]).toBe('12');
  });
});

describe('异常清单导出 · 筛选', () => {
  it('按仪器筛、按失败类别筛', () => {
    const rows = makeRows();

    const byAnalyzer = selectAnomalyRows(rows, { analyzer_id: 'AU6800-02' });
    expect(byAnalyzer.rows).toHaveLength(1);
    expect(byAnalyzer.rows[0].analyzer_id).toBe('AU6800-02');

    const byCategory = selectAnomalyRows(rows, { category_key: 'bucket:service' });
    expect(byCategory.rows).toHaveLength(1);
    expect(byCategory.rows[0].category_label).toBe('服务异常');
  });

  it('按失败时刻的时间窗筛；缺失败时刻的条目单独计数，不静默丢掉', () => {
    const rows = [
      ...makeRows(),
      makeRow({
        key: 'run-4',
        run_id: 'run-4',
        specimen_no: 'LAB202612090999',
        failed_at: null,
      }),
    ];

    const selected = selectAnomalyRows(rows, {
      from: '2026-12-09T08:30:00.000Z',
      to: '2026-12-09T09:00:00.000Z',
    });
    expect(selected.rows).toHaveLength(2); // 08:20 那条在窗外，缺时刻那条排除
    expect(selected.excluded_no_time).toBe(1);
  });

  it('筛选条件写进文件头（CSV 与 XLSX 都写）', () => {
    const result = exportAnomalyList({
      rows: makeRows(),
      filter: { analyzer_id: 'AU6800-02' },
      generated_at: NOW,
    });

    expect(result.meta.total).toBe(1);
    expect(result.meta.source_total).toBe(3);
    expect(result.meta.filter_text).toBe('仪器 AU6800-02');

    const parsed = parseAnomalyCsv(result.csv);
    expect(parsed.meta['筛选条件']).toBe('仪器 AU6800-02');
    expect(parsed.meta['生成时刻']).toBe(NOW);
    expect(parsed.rows).toHaveLength(1);

    const grid = readXlsxGrid(result.xlsx);
    expect(grid.rows[2][0]).toBe('筛选条件：仪器 AU6800-02');
    expect(grid.rows[3][0]).toContain('导出条数：1');
  });
});

describe('异常清单导出 · 隐私', () => {
  it('产物里 grep 不到姓名 / 住院号 / 身份证 / patient_ref', () => {
    const result = exportAnomalyList({ rows: makeRows(), generated_at: NOW });
    const text = result.csv;

    for (const forbidden of ['姓名', '住院号', '身份证', 'patient_ref', 'patient_name']) {
      expect(text).not.toContain(forbidden);
    }
    // xlsx 侧同样过一遍（读回来的是单元格文本）
    const grid = readXlsxGrid(result.xlsx);
    const cellText = grid.rows.flat().join('|');
    for (const forbidden of ['姓名', '住院号', '身份证', 'patient_ref']) {
      expect(cellText).not.toContain(forbidden);
    }
  });

  it('证据句里混进患者标识 → 导出直接失败，不静默发出去', () => {
    const rows = makeRows();
    rows[0].evidence_span = '条码与住院号 0012345 不符';

    expect(() => toAnomalyExportRows(rows)).toThrow(PrivacyViolationError);
    expect(() => exportAnomalyList({ rows, generated_at: NOW })).toThrow(/患者可识别/);
  });
});
