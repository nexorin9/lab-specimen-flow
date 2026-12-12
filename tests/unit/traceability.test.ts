/**
 * 来源可回溯性 · 回归（任务 55）。
 *
 * 守住的四件事：
 *
 * 1. **每条异常都点得回原始材料的那一行** —— fixtures 的 HL7 报文与导出表逐条对拍；
 * 2. **金标准与合成语料逐条可回溯** —— 81 条人工标注 + 一批合成语料，
 *    每条都定位到原始文件里对应的那一行（不是「差不多」，是逐字相等）；
 * 3. **点不回去就说点不回去** —— 材料被移走 / 没配目录 / 本来就没有本地原文行，
 *    一律显式标出来并写清原因，**不静默给空**；
 * 4. **界面与导出清单都展示来源定位** —— 文件 + 行号，能直接粘给厂商工程师。
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseOrUR01 } from '../../src/adapters/hl7/parser.ts';
import { readFileDrop } from '../../src/adapters/filedrop/reader.ts';
import { generateCorpus } from '../../scripts/corpus/generate.ts';
import { sourcePasteText, sourcePointerText } from '../../src/core/source-text.ts';
import {
  NO_LOCAL_LINE_TEXT,
  NO_SOURCE_TEXT,
  SOURCE_UNTRACEABLE_TEXT,
  SOURCE_UNVERIFIED_TEXT,
  attachSourceTraces,
  buildTraceability,
  isSafeMaterialName,
  resolveTraceability,
  traceabilityPasteText,
  type TraceabilityEntry,
} from '../../src/export/traceability.ts';
import {
  ANOMALY_EXPORT_HEADERS,
  exportAnomalyList,
  parseAnomalyCsv,
} from '../../src/export/anomaly-list.ts';
import { toAnomalyRows } from '../../src/ui/anomaly-list.ts';
import type { AnomalyRow } from '../../src/ui/types.ts';
import type { RunRecord, SourceRef } from '../../src/core/types.ts';

const FIXTURES_DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));
const GOLD_FILE = fileURLToPath(new URL('../gold/cases.jsonl', import.meta.url));

/** 建一个临时目录（测试结束会删） */
function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'lab-trace-'));
}

/** 金标准里的一条标注 */
interface GoldCase {
  case_id: string;
  is_negative: boolean;
  negative_kind: string | null;
  input: {
    hl7: string;
    parse_probe: { observation_count: number; test_code: string; specimen_no: string };
  };
  expected_verdict: 'accept' | 'reject' | 'hold';
  expected_error_code: string | null;
}

const goldCases: GoldCase[] = readFileSync(GOLD_FILE, 'utf8')
  .split('\n')
  .filter((line) => line.trim().length > 0)
  .map((line) => JSON.parse(line) as GoldCase);

/** 造一条来源标记 */
function ref(overrides: Partial<SourceRef> = {}): SourceRef {
  return {
    source_kind: 'hl7',
    source_ref: 'oru-sample.hl7',
    source_line_ref: 7,
    ...overrides,
  };
}

/** 造一条异常清单行 */
function makeAnomalyRow(overrides: Partial<AnomalyRow> = {}): AnomalyRow {
  return {
    key: 'run-1',
    run_id: 'run-1',
    specimen_no: 'LAB202612091234',
    analyzer_id: 'AU6000',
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
    source_ref: 'oru-sample.hl7',
    source_line_ref: 7,
    source_kind: 'hl7',
    failed_at: '2026-12-09T08:55:00.000Z',
    state: '待人工处理',
    receipt_no: null,
    ...overrides,
  };
}

describe('来源可回溯 · fixtures 逐条点回原始行', () => {
  it('HL7 报文：每条观测都定位到报文里对应的那一段', () => {
    const file = join(FIXTURES_DIR, 'oru-sample.hl7');
    const raw = readFileSync(file, 'utf8');
    const observations = parseOrUR01(raw, ref());

    expect(observations.length).toBeGreaterThan(0);

    const lines = raw.split(/\r\n|\r|\n/);
    for (const observation of observations) {
      const entry = resolveTraceability('run-x', observation.source, {
        material_roots: [FIXTURES_DIR],
      });

      expect(entry.status).toBe('resolved');
      expect(entry.location_text).toBe(
        `oru-sample.hl7 第 ${observation.source.source_line_ref} 行`,
      );
      // 定位到的那一行与文件里那一行逐字相等
      const expected = (lines[observation.source.source_line_ref - 1] ?? '').trim();
      expect(entry.line_text).toBe(expected);
      // 且确实是 OBX 段（这条观测就来自 OBX）
      expect(entry.line_text?.startsWith('OBX|')).toBe(true);
    }
  });

  it('仪器导出表：每条观测都定位到表里对应的那一行', () => {
    const file = join(FIXTURES_DIR, 'export-sample.csv');
    const result = readFileDrop(file);

    expect(result.observations.length).toBeGreaterThan(0);

    for (const observation of result.observations) {
      const entry = resolveTraceability('run-y', observation.source, {
        material_roots: [FIXTURES_DIR],
      });

      expect(entry.status).toBe('resolved');
      expect(entry.location_text).toBe(
        `export-sample.csv 第 ${observation.source.source_line_ref} 行`,
      );
      // 定位到的那一行就是该标本号所在的那一行
      expect(entry.line_text).toContain(observation.specimen_no);
      expect(entry.line_text).toContain(observation.test_code);
    }
  });

  it('危急值导出表同样能定位回原始行', () => {
    const file = join(FIXTURES_DIR, 'export-critical-sample.csv');
    const result = readFileDrop(file);
    const entries = buildTraceability(
      result.observations.map((observation) => ({
        key: observation.specimen_no,
        source_kind: observation.source.source_kind,
        source_ref: observation.source.source_ref,
        source_line_ref: observation.source.source_line_ref,
      })),
      { material_roots: [FIXTURES_DIR] },
    );

    expect(entries.size).toBe(result.observations.length);
    for (const [key, entry] of entries) {
      expect(entry.status).toBe('resolved');
      expect(entry.line_text).toContain(key);
    }
  });
});

describe('来源可回溯 · 金标准逐条点回原始行', () => {
  it('81 条人工标注：每条都定位到报文里对应的那一段 OBX', () => {
    const dir = tempDir();
    try {
      for (const item of goldCases) {
        const file = join(dir, `${item.case_id}.hl7`);
        writeFileSync(file, item.input.hl7, 'utf8');

        const observations = parseOrUR01(item.input.hl7, {
          source_kind: 'hl7',
          source_ref: `${item.case_id}.hl7`,
          source_line_ref: 0,
        });

        expect(observations.length).toBe(item.input.parse_probe.observation_count);

        const resolvedCodes: string[] = [];
        for (const observation of observations) {
          const entry = resolveTraceability(item.case_id, observation.source, {
            material_roots: [dir],
          });

          expect(entry.status).toBe('resolved');
          // 定位到的就是 OBX 段，且 OBX-3 的项目代码与这条观测一致
          expect(entry.line_text?.startsWith('OBX|')).toBe(true);
          // OBX 段：第 0 段是段名，OBX-3（项目代码）是第 4 段
          const obx3 = (entry.line_text ?? '').split('|')[3] ?? '';
          expect(obx3.split('^')[0]).toBe(observation.test_code);
          resolvedCodes.push(obx3.split('^')[0] ?? '');
          expect(entry.location_text).toBe(
            `${item.case_id}.hl7 第 ${observation.source.source_line_ref} 行`,
          );
        }

        // 人工标注里的项目代码一定能在这条报文里定位到
        expect(resolvedCodes).toContain(item.input.parse_probe.test_code);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('金标准里的负样本（拒判 / 挂起）同样点得回原始行 —— 清单上的每条异常都能核对', () => {
    const dir = tempDir();
    try {
      const anomalies = goldCases.filter(
        (item) => item.expected_verdict === 'reject' || item.expected_verdict === 'hold',
      );
      expect(anomalies.length).toBeGreaterThan(0);

      for (const item of anomalies) {
        const file = join(dir, `${item.case_id}.hl7`);
        writeFileSync(file, item.input.hl7, 'utf8');

        const observations = parseOrUR01(item.input.hl7, {
          source_kind: 'hl7',
          source_ref: `${item.case_id}.hl7`,
          source_line_ref: 0,
        });

        for (const observation of observations) {
          const entry = resolveTraceability(item.case_id, observation.source, {
            material_roots: [dir],
          });
          expect(entry.status).toBe('resolved');
          expect(entry.line_text).toBeTruthy();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('来源可回溯 · 合成语料逐条点回原始行', () => {
  it('生成的语料产物：每条观测都定位得到，且定位到的那一行不是空的', () => {
    const dir = tempDir();
    try {
      const corpus = generateCorpus({
        count: 60,
        seed: 7,
        generatedAt: '2026-12-09T09:00:00.000Z',
        baseDate: '20261209',
      });

      for (const artifact of corpus.artifacts) {
        const path = join(dir, artifact.path);
        mkdirSync(resolve(path, '..'), { recursive: true });
        writeFileSync(path, artifact.data);
      }

      // HL7 批文件：一行一条报文（jsonl），逐条落成独立文件后解析
      const hl7Artifact = corpus.artifacts.find((item) => item.path.endsWith('.jsonl'));
      expect(hl7Artifact).toBeTruthy();

      const messages = readFileSync(join(dir, hl7Artifact!.path), 'utf8')
        .split(/\r\n|\r|\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => (JSON.parse(line) as { message: string }).message);
      expect(messages.length).toBeGreaterThan(0);

      for (const [index, message] of messages.entries()) {
        const name = `corpus-${index}.hl7`;
        writeFileSync(join(dir, name), message, 'utf8');

        const observations = parseOrUR01(message, {
          source_kind: 'hl7',
          source_ref: name,
          source_line_ref: 0,
        });

        for (const observation of observations) {
          const entry = resolveTraceability(`corpus-${index}`, observation.source, {
            material_roots: [dir],
          });
          expect(entry.status).toBe('resolved');
          expect(entry.line_text).toBeTruthy();
          expect(entry.line_text?.startsWith('OBX|')).toBe(true);
        }
      }

      // 仪器导出表：整份表逐条定位
      const csvArtifact = corpus.artifacts.find((item) => item.path === 'filedrop/export-main.csv');
      expect(csvArtifact).toBeTruthy();

      const csvResult = readFileDrop(join(dir, csvArtifact!.path));
      expect(csvResult.observations.length).toBeGreaterThan(0);

      for (const observation of csvResult.observations) {
        const entry = resolveTraceability('corpus-csv', observation.source, {
          material_roots: [join(dir, 'filedrop')],
        });
        expect(entry.status).toBe('resolved');
        expect(entry.line_text).toContain(observation.specimen_no);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('来源可回溯 · 点不回去时显式说清', () => {
  it('材料已被移走：标「来源不可回溯」并写明原因，不静默给空', () => {
    const dir = tempDir();
    try {
      const entry = resolveTraceability('run-gone', ref({ source_ref: '不存在的表.csv' }), {
        material_roots: [dir],
      });

      expect(entry.status).toBe('not_available');
      expect(entry.location_text).toContain(SOURCE_UNTRACEABLE_TEXT);
      expect(entry.reason).toContain('已不在原处');
      expect(entry.line_text).toBeNull();
      expect(entry.material_path).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('没配来源目录：明写「未核对原文」，不假装核过', () => {
    const entry = resolveTraceability('run-noconf', ref(), { material_roots: [] });

    expect(entry.status).toBe('not_configured');
    expect(entry.location_text).toContain(SOURCE_UNVERIFIED_TEXT);
    expect(entry.reason).toContain('未配置来源材料目录');
    expect(entry.line_text).toBeNull();
  });

  it('没有本地原文行（HIS 接口 / MLLP 报文）：说清是哪种情况', () => {
    const his = resolveTraceability(
      'run-his',
      ref({ source_kind: 'his_http', source_ref: 'his://lab/orders', source_line_ref: 0 }),
      {},
    );
    expect(his.status).toBe('no_locator');
    expect(his.location_text).toBe(NO_LOCAL_LINE_TEXT);
    expect(his.reason).toContain('HIS');

    const mllp = resolveTraceability(
      'run-mllp',
      ref({ source_ref: 'mllp://127.0.0.1:5157', source_line_ref: 7 }),
      {},
    );
    expect(mllp.status).toBe('no_locator');
    expect(mllp.location_text).toContain('第 7 行');
    expect(mllp.location_text).toContain('报文原文未留存');
  });

  it('没记录来源文件 / 没记录行号：都不编一个假的出来', () => {
    const noFile = resolveTraceability('run-nofile', ref({ source_ref: '', source_line_ref: 3 }), {});
    expect(noFile.status).toBe('no_locator');
    expect(noFile.location_text).toBe(NO_SOURCE_TEXT);

    const noLine = resolveTraceability('run-noline', ref({ source_line_ref: 0 }), {});
    expect(noLine.status).toBe('no_locator');
    expect(noLine.location_text).toContain('未记录行号');
    expect(noLine.location_text).not.toContain('第 0 行');
  });

  it('行号超出材料范围：明说越界，不返回空行', () => {
    const entry = resolveTraceability('run-oob', ref({ source_line_ref: 999 }), {
      material_roots: [FIXTURES_DIR],
    });

    expect(entry.status).toBe('line_out_of_range');
    expect(entry.location_text).toContain('超出材料范围');
    expect(entry.reason).toContain('999');
    expect(entry.line_text).toBeNull();
  });

  it('来源引用不是本机文件名：不落到磁盘上找', () => {
    expect(isSafeMaterialName('oru-sample.hl7')).toBe(true);
    expect(isSafeMaterialName('../etc/passwd')).toBe(false);
    expect(isSafeMaterialName('sub/dir/a.csv')).toBe(false);
    expect(isSafeMaterialName('C:\\temp\\a.csv')).toBe(false);
    expect(isSafeMaterialName('..')).toBe(false);

    const entry = resolveTraceability(
      'run-esc',
      ref({ source_ref: '../../etc/passwd', source_line_ref: 1 }),
      { material_roots: ['/etc'] },
    );
    expect(entry.status).toBe('no_locator');
    expect(entry.line_text).toBeNull();
  });

  it('定位到的是空行：说清「空行没有内容可核对」，不拿空行当原文', () => {
    const dir = tempDir();
    try {
      const file = join(dir, 'blank.hl7');
      writeFileSync(file, 'MSH|^~\\&|A|B|C|D|20261209093000||ORU^R01|MSG1|P|2.5.1\r\n\r\n', 'utf8');

      const entry = resolveTraceability(
        'run-blank',
        { source_kind: 'hl7', source_ref: 'blank.hl7', source_line_ref: 2 },
        { material_roots: [dir] },
      );

      expect(entry.status).toBe('resolved');
      expect(entry.line_text).toBe('');
      expect(entry.reason).toContain('空行');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('同一份材料只读一次（几百条异常不把同一个文件读几百遍）', () => {
    let reads = 0;
    const sources = Array.from({ length: 20 }, (_, index) => ({
      key: `run-${index}`,
      source_kind: 'hl7' as const,
      source_ref: 'oru-sample.hl7',
      source_line_ref: 7,
    }));

    buildTraceability(sources, {
      read_material: () => {
        reads += 1;
        return { text: readFileSync(join(FIXTURES_DIR, 'oru-sample.hl7'), 'utf8') };
      },
    });

    expect(reads).toBe(1);
  });

  it('原文里带患者标识：定位到了也要先隐去', () => {    const dir = tempDir();
    try {
      const file = join(dir, 'with-patient.hl7');
      writeFileSync(file, 'MSH|^~\\&|A|B|C|D|20261209093000||ORU^R01|MSG1|P|2.5.1\r\nPID|||PT-0105^^^HOSP^A||张某某||19900101|F\r\n', 'utf8');

      const entry = resolveTraceability(
        'run-pid',
        { source_kind: 'hl7', source_ref: 'with-patient.hl7', source_line_ref: 2 },
        { material_roots: [dir], patient_values: ['PT-0105', '张某某'] },
      );

      expect(entry.status).toBe('resolved');
      expect(entry.line_text).not.toContain('PT-0105');
      expect(entry.line_text).not.toContain('张某某');
      expect(entry.line_text).toContain('患者标识已隐去');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('来源可回溯 · 界面与导出清单都展示来源定位', () => {
  it('导出清单：来源定位列写清「文件 + 行号」，CSV 与 XLSX 一致', () => {
    const rows = [makeAnomalyRow()];
    const result = exportAnomalyList({
      rows,
      generated_at: '2026-12-09T09:41:00.000Z',
      material_roots: [FIXTURES_DIR],
    });

    expect(ANOMALY_EXPORT_HEADERS).toContain('来源定位');
    expect(result.rows[0]?.source_location).toBe('oru-sample.hl7 第 7 行');

    const parsed = parseAnomalyCsv(result.csv);
    const index = parsed.headers.indexOf('来源定位');
    expect(index).toBeGreaterThan(-1);
    expect(parsed.rows[0]?.[index]).toBe('oru-sample.hl7 第 7 行');
  });

  it('导出清单：材料不在原处时写「来源不可回溯」，不是空单元格', () => {
    const rows = [makeAnomalyRow({ source_ref: '不存在的表.csv' })];
    const result = exportAnomalyList({
      rows,
      generated_at: '2026-12-09T09:41:00.000Z',
      material_roots: [FIXTURES_DIR],
    });

    expect(result.rows[0]?.source_location).toContain(SOURCE_UNTRACEABLE_TEXT);

    const parsed = parseAnomalyCsv(result.csv);
    const index = parsed.headers.indexOf('来源定位');
    expect(parsed.rows[0]?.[index]).toContain(SOURCE_UNTRACEABLE_TEXT);
  });

  it('导出清单：来源定位列不含患者可识别明细', () => {
    const rows = [makeAnomalyRow()];
    const result = exportAnomalyList({
      rows,
      generated_at: '2026-12-09T09:41:00.000Z',
      material_roots: [FIXTURES_DIR],
    });

    expect(result.csv).not.toContain('TESTP0001');
    expect(result.csv).not.toContain('patient_ref');
    expect(result.csv).not.toContain('示例^脱敏');
  });

  it('界面行：来源定位来自主进程核对过的结论', () => {
    const run = {
      run_id: 'run-1',
      specimen_no: 'LAB202612091234',
      order_no: 'ORD20261209001',
      analyzer_id: 'AU6000',
      test_code: 'K',
      test_name: '血钾',
      result_value: '5.4',
      unit: 'mmol/L',
      ref_range: '3.9-6.1',
      abnormal_flag: 'H',
      result_status: 'F',
      result_version: 'v1',
      state: '待人工处理',
      attempts: 3,
      steps: [],
      receipt: null,
      pending_writeback: {
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'comm_lost',
        attempts: 3,
        failed_at: '2026-12-09T08:55:00.000Z',
        evidence_span: 'E-104 COMM TIMEOUT after 3 retries',
        raw_body: null,
        replayable: true,
      },
      critical_notice: null,
      source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
      event_count: 5,
      first_event_at: '2026-12-09T08:50:00.000Z',
      last_event_at: '2026-12-09T08:55:00.000Z',
      archived: false,
      duration_ms: null,
      last_error: null,
      pause: null,
      completed_steps: [],
      idempotency_key: 'LAB202612091234:v1',
      duplicate_count: 0,
      duplicate_sources: [],
      adjudication: null,
    } as unknown as RunRecord;

    const [row] = toAnomalyRows([run], '2026-12-09T09:41:00.000Z');
    expect(row?.source_location).toBe('oru-sample.hl7 第 7 行');
    expect(row?.source_kind).toBe('hl7');

    // 主进程核对过「材料已不在原处」→ 界面显式标出来
    const goneRun = {
      ...run,
      source: { source_kind: 'hl7', source_ref: '已移走的表.hl7', source_line_ref: 7 },
    } as unknown as RunRecord;
    const traced = attachSourceTraces([goneRun], { material_roots: [FIXTURES_DIR] });
    const [tracedRow] = toAnomalyRows(traced, '2026-12-09T09:41:00.000Z');
    expect(tracedRow?.source_location).toContain(SOURCE_UNTRACEABLE_TEXT);
    expect(tracedRow?.source_trace_reason).toBeTruthy();

    // 没配来源目录 → 明写「未核对原文」，不断言能不能点回去
    const unverified = attachSourceTraces([run], { material_roots: [] });
    const [unverifiedRow] = toAnomalyRows(unverified, '2026-12-09T09:41:00.000Z');
    expect(unverifiedRow?.source_location).toContain(SOURCE_UNVERIFIED_TEXT);
    expect(unverifiedRow?.source_trace_reason).toBeTruthy();
  });

  it('粘给厂商工程师的那段话：来源 + 原文，点不回去时说清原因', () => {
    const dir = tempDir();
    try {
      const entry = resolveTraceability('run-paste', ref(), { material_roots: [FIXTURES_DIR] });
      const text = traceabilityPasteText(entry, {
        specimen_no: 'LAB202612091234',
        analyzer_id: 'AU6000',
        category_label: '通信中断',
      });

      expect(text).toContain('标本号 LAB202612091234');
      expect(text).toContain('来源：oru-sample.hl7 第 7 行');
      expect(text).toContain('原文：OBX|1|NM|K^血钾');
      expect(text).not.toContain('说明：');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const gone = resolveTraceability('run-paste-gone', ref({ source_ref: '没了.csv' }), {
      material_roots: [dir],
    });
    const goneText = traceabilityPasteText(gone, { specimen_no: 'LAB202612091234' });
    expect(goneText).toContain(SOURCE_UNTRACEABLE_TEXT);
    expect(goneText).toContain('说明：');
    expect(goneText).not.toContain('原文：');
  });

  it('定位串的拼法只有一处定义（界面 / 导出 / 粘贴三处同形）', () => {
    expect(sourcePointerText('a.csv', 3)).toBe('a.csv 第 3 行');
    expect(sourcePointerText('a.csv', 0)).toBe('a.csv（未记录行号）');
    expect(sourcePointerText('', 3)).toBe(NO_SOURCE_TEXT);

    const entry: TraceabilityEntry = {
      key: 'k',
      status: 'resolved',
      source_kind: 'hl7',
      source_ref: 'a.csv',
      source_line_ref: 3,
      location_text: 'a.csv 第 3 行',
      line_text: 'x',
      reason: null,
      material_path: null,
    };
    expect(sourcePasteText({
      location_text: entry.location_text,
      line_text: entry.line_text,
      reason: entry.reason,
    })).toBe('来源：a.csv 第 3 行\n原文：x');
  });
});
