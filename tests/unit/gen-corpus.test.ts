/**
 * 合成语料生成器的验收测试。
 *
 * 这一组测试守三件事：
 *
 * 1. **可复现** —— 同 seed 两次运行产物逐字节一致（不靠「看起来一样」）；
 * 2. **断网可降级** —— 拉不到公开数据集时给提示、继续生成、退出码仍是 0；
 * 3. **原料真的能被产品吃下** —— 生成的报文能解析、导出表能读出观测、
 *    GB 系文件能判对编码、缺列表能报差集、歧义与前导零能被行归一化认出来。
 *
 * 第 3 条最要紧：**造出来的数据如果产品读不了，这份语料就是废的**。
 */
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import { generateCorpus } from '../../scripts/corpus/generate.ts';
import { parseArgs, runGenCorpus } from '../../scripts/gen-corpus.ts';
import { parseOrUR01 } from '../../src/adapters/hl7/parser.ts';
import { readFileDrop, FileDropError } from '../../src/adapters/filedrop/reader.ts';
import { decodeBytes } from '../../src/adapters/filedrop/encoding.ts';
import { readXlsxGrid } from '../../src/adapters/filedrop/xlsx.ts';
import { matchHisOrderRows } from '../../src/adapters/his/orders-rows.ts';
import type { SourceRef } from '../../src/core/types.ts';

/** 生成到临时目录 */
function makeOutDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `lab-corpus-${label}-`));
}

/** 递归列出目录下的文件（相对路径 → 内容） */
function readTree(dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else files.set(relative(dir, full), readFileSync(full));
    }
  };
  walk(dir);
  return files;
}

/** 报文来源标记 */
const SOURCE: SourceRef = { source_kind: 'hl7', source_ref: 'corpus', source_line_ref: 1 };

describe('合成语料生成器 · 参数', () => {
  it('默认值：2000 条、seed 42、输出到 data/corpus', () => {
    const { options, error } = parseArgs([]);
    expect(error).toBeNull();
    expect(options.count).toBe(2000);
    expect(options.seed).toBe(42);
    expect(options.out).toBe('data/corpus');
    expect(options.fetchPublic).toBe(false);
  });

  it('长参数与等号写法都认', () => {
    const { options } = parseArgs([
      '--count', '500',
      '--seed=7',
      '--out', 'data/x',
      '--base-date', '20260101',
      '--now', '2026-12-09T09:00:00.000Z',
      '--fetch-public',
      '--public-url', 'https://example.invalid/a.csv',
    ]);
    expect(options.count).toBe(500);
    expect(options.seed).toBe(7);
    expect(options.out).toBe('data/x');
    expect(options.baseDate).toBe('20260101');
    expect(options.now).toBe('2026-12-09T09:00:00.000Z');
    expect(options.fetchPublic).toBe(true);
    expect(options.publicUrl).toBe('https://example.invalid/a.csv');
  });

  it('非法取值直接报错，不默默改默认值', () => {
    expect(parseArgs(['--count', 'abc']).error).toContain('--count');
    expect(parseArgs(['--count', '-1']).error).toContain('--count');
    expect(parseArgs(['--base-date', '2026']).error).toContain('--base-date');
  });
});

describe('合成语料生成器 · 可复现', () => {
  it('同 seed 两次运行：产物逐字节一致（含 manifest）', async () => {
    const first = makeOutDir('a');
    const second = makeOutDir('b');
    const args = ['--count', '120', '--seed', '42', '--now', '2026-12-09T09:00:00.000Z'];

    expect(await runGenCorpus([...args, '--out', first], () => {})).toBe(0);
    expect(await runGenCorpus([...args, '--out', second], () => {})).toBe(0);

    const left = readTree(first);
    const right = readTree(second);
    expect([...left.keys()].sort()).toEqual([...right.keys()].sort());
    expect(left.size).toBeGreaterThan(8);
    for (const [path, data] of left) {
      expect(right.get(path)?.equals(data), `产物 ${path} 两次运行不一致`).toBe(true);
    }
  });

  it('换 seed 产物就换（content_hash 不同）', () => {
    const left = generateCorpus({ count: 60, seed: 1, generatedAt: 'x', baseDate: '20261209' });
    const right = generateCorpus({ count: 60, seed: 2, generatedAt: 'x', baseDate: '20261209' });
    expect(left.manifest.content_hash).not.toBe(right.manifest.content_hash);
  });
});

describe('合成语料生成器 · 规模与清单', () => {
  it('--count 2000：manifest 记录 2000 条标本与结果行数', () => {
    const corpus = generateCorpus({
      count: 2000,
      seed: 42,
      generatedAt: '2026-12-09T09:00:00.000Z',
      baseDate: '20261209',
    });
    expect(corpus.manifest.count).toBe(2000);
    expect(corpus.specimens.length).toBe(2000);
    expect(corpus.manifest.observation_count).toBeGreaterThan(2000);
    expect(corpus.manifest.seed).toBe(42);
    expect(corpus.manifest.generated_at).toBe('2026-12-09T09:00:00.000Z');
    expect(corpus.manifest.base_date).toBe('20261209');
  });

  it('manifest 带齐：字段清单、脏数据条数、seed、生成时刻、产物哈希', () => {
    const corpus = generateCorpus({ count: 300, seed: 42, generatedAt: 'now', baseDate: '20261209' });
    const manifest = corpus.manifest;

    expect(Object.keys(manifest.fields)).toEqual(['hl7', 'filedrop', 'his_http', 'his_sql']);
    expect(manifest.fields.filedrop).toContain('标本号');
    expect(manifest.fields.his_http).toContain('specimen_no');
    expect(manifest.fields.his_sql).toContain('SPECIMEN_NO');
    expect(manifest.fields.hl7).toContain('OBX-11');

    // 脏数据每一类都要有数（不能是空对象）
    expect(Object.keys(manifest.dirty_data).length).toBeGreaterThan(8);
    for (const [key, count] of Object.entries(manifest.dirty_data)) {
      expect(count, `脏数据 ${key} 的条数`).toBeGreaterThan(0);
    }

    // 产物清单逐件带哈希
    expect(manifest.artifacts.length).toBeGreaterThan(8);
    for (const entry of manifest.artifacts) {
      expect(entry.path).toMatch(/^[a-z0-9\-/]+\.(csv|xlsx|json|jsonl|hl7)$/);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.bytes).toBeGreaterThan(0);
    }
    expect(manifest.content_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('四形态产物齐活：报文集、导出表 csv+xlsx、脏表、缺列表、GB 系、HIS 两种形态', async () => {
    const out = makeOutDir('files');
    expect(await runGenCorpus(['--count', '80', '--out', out], () => {})).toBe(0);
    const files = readTree(out);
    const paths = [...files.keys()].sort();
    expect(paths).toEqual([
      'filedrop/export-dirty.csv',
      'filedrop/export-gb18030.csv',
      'filedrop/export-gbk.csv',
      'filedrop/export-main.csv',
      'filedrop/export-main.xlsx',
      'filedrop/export-missing-column.csv',
      'his/http-orders.json',
      'his/sql-view-rows.json',
      'hl7/oru-messages.hl7',
      'hl7/oru-messages.jsonl',
      'manifest.json',
      'specimens.jsonl',
    ]);
  });
});

describe('合成语料生成器 · 断网可降级', () => {
  it('拉不到公开数据集：给提示、继续生成、退出码 0', async () => {
    const out = makeOutDir('offline');
    const lines: string[] = [];
    const code = await runGenCorpus(
      [
        '--count', '40',
        '--out', out,
        '--fetch-public',
        '--public-url', 'http://127.0.0.1:1/public-lab.csv',
      ],
      (line) => lines.push(line),
    );
    expect(code).toBe(0);

    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as {
      public_dataset: { status: string; note: string };
      count: number;
    };
    expect(manifest.public_dataset.status).toBe('failed');
    expect(manifest.public_dataset.note).toContain('不中断');
    // 语料照旧生成完整
    expect(manifest.count).toBe(40);
    expect(readTree(out).size).toBeGreaterThan(8);
    expect(lines.join('\n')).toContain('公开数据集');
  });

  it('没给地址：跳过拉取，继续用本地合成语料', async () => {
    const out = makeOutDir('nopublic');
    const code = await runGenCorpus(['--count', '20', '--out', out, '--fetch-public'], () => {});
    expect(code).toBe(0);
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as {
      public_dataset: { status: string };
    };
    expect(manifest.public_dataset.status).toBe('skipped');
  });

  it('默认路径零网络依赖：产物里不落任何公网下载地址', () => {
    const corpus = generateCorpus({ count: 30, seed: 42, generatedAt: 'x', baseDate: '20261209' });
    for (const artifact of corpus.artifacts) {
      const text = artifact.data.toString('utf8');
      const urls = text.match(/https?:\/\/[^\s"',)]+/g) ?? [];
      for (const url of urls) {
        // 只允许出现「院内端点示例」这类占位地址（internal.example 是保留域）
        expect(url).toContain('.internal.example');
      }
    }
  });
});

describe('合成语料 · 原料真的能被产品吃下', () => {
  const corpus = generateCorpus({
    count: 200,
    seed: 42,
    generatedAt: '2026-12-09T09:00:00.000Z',
    baseDate: '20261209',
  });

  const artifact = (path: string): Buffer => {
    const found = corpus.artifacts.find((item) => item.path === path);
    if (!found) throw new Error(`产物不存在：${path}`);
    return found.data;
  };

  it('形态 A：报文能被 HL7 解析器读出观测', () => {
    const lines = artifact('hl7/oru-messages.jsonl').toString('utf8').trim().split('\n');
    expect(lines.length).toBe(corpus.specimens.length);

    const parsed = JSON.parse(lines[0] as string) as { message: string };
    const observations = parseOrUR01(parsed.message, SOURCE);
    expect(observations.length).toBeGreaterThan(0);
    const first = observations[0];
    expect(first?.specimen_no).toBe(corpus.specimens[0]?.specimen_no);
    expect(first?.result_status).toBe('F');
    expect(first?.unit).not.toBe('');
  });

  it('形态 A：未审核的结果被标成拒判（OBX-11 = P / X 不进回传队列）', () => {
    const preliminary = corpus.specimens.find((specimen) => specimen.review_mode === 'preliminary');
    expect(preliminary).toBeTruthy();
    const lines = artifact('hl7/oru-messages.jsonl')
      .toString('utf8')
      .trim()
      .split('\n');
    const raw = (JSON.parse(lines[preliminary!.index] as string) as { message: string }).message;
    expect(raw).toContain('|P|');

    const observations = parseOrUR01(raw, SOURCE);
    expect(observations.length).toBeGreaterThan(0);
    for (const observation of observations) {
      expect(observation.rejection?.code).toBe('RESULT_NOT_FINAL');
    }
  });

  it('形态 A：申请单级与结果级状态矛盾被判出来（OBR-25 与 OBX-11 不一致）', () => {
    const conflict = corpus.specimens.find((specimen) => specimen.review_mode === 'conflict');
    expect(conflict).toBeTruthy();
    const lines = artifact('hl7/oru-messages.jsonl')
      .toString('utf8')
      .trim()
      .split('\n');
    const raw = (JSON.parse(lines[conflict!.index] as string) as { message: string }).message;
    const observations = parseOrUR01(raw, SOURCE);
    expect(observations.length).toBeGreaterThan(0);
    expect(observations[0]?.rejection?.code).toBe('RESULT_STATUS_CONFLICT');
  });

  it('形态 B：导出表能被读成观测，且与报文逐字段相等', () => {
    const out = makeOutDir('read');
    const csvPath = join(out, 'export-main.csv');
    writeFileSync(csvPath, artifact('filedrop/export-main.csv'));

    const ingested = readFileDrop(csvPath);
    expect(ingested.meta.format).toBe('csv');
    expect(ingested.meta.decoded_with).toBe('utf-8');
    expect(ingested.meta.missing_columns).toEqual([]);
    expect(ingested.observations.length).toBe(corpus.manifest.observation_count);

    // 同一份标本：报文侧与导出表侧的观测逐字段相等
    const clean = corpus.specimens.find(
      (specimen) => specimen.review_mode === 'final' && specimen.results.length > 0,
    );
    expect(clean).toBeTruthy();
    const fromFile = ingested.observations.filter(
      (observation) => observation.specimen_no === clean!.specimen_no,
    );
    expect(fromFile.length).toBe(clean!.results.length);

    const lines = artifact('hl7/oru-messages.jsonl')
      .toString('utf8')
      .trim()
      .split('\n');
    const raw = (JSON.parse(lines[clean!.index] as string) as { message: string }).message;
    const fromHl7 = parseOrUR01(raw, SOURCE);
    for (const fileObservation of fromFile) {
      const hl7Observation = fromHl7.find(
        (observation) => observation.test_code === fileObservation.test_code,
      );
      expect(hl7Observation).toBeTruthy();
      expect(hl7Observation?.specimen_no).toBe(fileObservation.specimen_no);
      expect(hl7Observation?.order_no).toBe(fileObservation.order_no);
      expect(hl7Observation?.result_value).toBe(fileObservation.result_value);
      expect(hl7Observation?.unit).toBe(fileObservation.unit);
      expect(hl7Observation?.ref_range).toBe(fileObservation.ref_range);
      expect(hl7Observation?.result_status).toBe(fileObservation.result_status);
      expect(hl7Observation?.analyzer_id).toBe(fileObservation.analyzer_id);
    }
  });

  it('形态 B：xlsx 能读，合并单元格被展开（标本号不空）', () => {
    const grid = readXlsxGrid(artifact('filedrop/export-main.xlsx'));
    expect(grid.merges.length).toBeGreaterThan(1);
    expect(grid.rows.length).toBe(corpus.manifest.observation_count + 2);

    // 第 3 行起是数据；合并区的标本号要能读出来
    const dataRows = grid.rows.slice(2);
    const emptySpecimen = dataRows.filter((row) => (row[0] ?? '').trim() === '').length;
    expect(emptySpecimen).toBe(0);
  });

  it('形态 B：缺列的导出表报列名差集（不猜列）', () => {
    const out = makeOutDir('missing');
    const csvPath = join(out, 'export-missing-column.csv');
    writeFileSync(csvPath, artifact('filedrop/export-missing-column.csv'));

    let error: FileDropError | null = null;
    try {
      readFileDrop(csvPath);
    } catch (caught) {
      error = caught as FileDropError;
    }
    expect(error).toBeTruthy();
    expect(error?.code).toBe('FILEDROP_MISSING_COLUMNS');
    expect(error?.missing).toContain('result_value');
  });

  it('形态 B：脏表读出空值 / 脏行 / 重复行（元信息可查）', () => {
    const out = makeOutDir('dirty');
    const csvPath = join(out, 'export-dirty.csv');
    writeFileSync(csvPath, artifact('filedrop/export-dirty.csv'));

    const ingested = readFileDrop(csvPath);
    expect(ingested.meta.skipped_rows.length).toBeGreaterThan(0);
    expect(ingested.meta.merged_duplicates).toBeGreaterThan(0);
  });

  it('形态 B：GB 系文件按对的编码读出来，生僻字解对', () => {
    const gbk = decodeBytes(artifact('filedrop/export-gbk.csv'));
    expect(gbk.decoded_with).toBe('gbk');
    expect(gbk.lossy).toBe(false);
    expect(gbk.text).toContain('峰县人民医院');

    const gb18030 = decodeBytes(artifact('filedrop/export-gb18030.csv'));
    expect(gb18030.decoded_with).toBe('gb18030');
    expect(gb18030.lossy).toBe(false);
    expect(gb18030.text).toContain('川县人民医院');
    // 生僻字真的在里面（四字节区的补充平面字）
    expect(/[\u{20000}-\u{2a6df}]/u.test(gb18030.text)).toBe(true);
  });

  it('形态 C：HIS HTTP 响应能归一化；歧义标本判歧义、前导零标本判不匹配', () => {
    const payload = JSON.parse(artifact('his/http-orders.json').toString('utf8')) as {
      responses: Record<string, Array<Record<string, unknown>>>;
    };

    const ambiguous = corpus.specimens.find((specimen) => specimen.sibling_order_no !== '');
    expect(ambiguous).toBeTruthy();
    const ambiguousMatch = matchHisOrderRows(ambiguous!.specimen_no, payload.responses[ambiguous!.specimen_no] ?? []);
    expect(ambiguousMatch.ambiguous).toBe(true);
    expect(ambiguousMatch.distinct_order_count).toBe(2);

    const leadingZero = corpus.specimens.find((specimen) =>
      specimen.dirty.includes('his_leading_zero_mismatch'),
    );
    expect(leadingZero).toBeTruthy();
    const zeroMatch = matchHisOrderRows(leadingZero!.specimen_no, payload.responses[leadingZero!.specimen_no] ?? []);
    expect(zeroMatch.rows.length).toBe(0);
    expect(zeroMatch.mismatched_rows.length).toBeGreaterThan(0);
    expect(zeroMatch.mismatched_rows[0]?.reason).toContain('字符串域');

    // 正常标本：一行命中，不歧义
    const normal = corpus.specimens.find(
      (specimen) =>
        specimen.sibling_order_no === '' &&
        !specimen.dirty.includes('his_leading_zero_mismatch'),
    );
    expect(normal).toBeTruthy();
    const normalMatch = matchHisOrderRows(normal!.specimen_no, payload.responses[normal!.specimen_no] ?? []);
    expect(normalMatch.ambiguous).toBe(false);
    expect(normalMatch.rows.length).toBe(1);
    expect(normalMatch.rows[0]?.order_no).toBe(normal!.order_no);
  });

  it('形态 C2：视图行与 HTTP 形态内容一致（同一份标本两条路查回同样的申请单）', () => {
    const http = JSON.parse(artifact('his/http-orders.json').toString('utf8')) as {
      responses: Record<string, Array<Record<string, unknown>>>;
    };
    const sql = JSON.parse(artifact('his/sql-view-rows.json').toString('utf8')) as {
      view: string;
      column_map: Record<string, string>;
      responses: Record<string, Array<Record<string, unknown>>>;
    };
    expect(sql.view).toBe('V_LAB_ORDER');
    expect(sql.column_map.SPECIMEN_NO).toBe('specimen_no');

    const specimen = corpus.specimens[0];
    expect(specimen).toBeTruthy();
    const httpRows = http.responses[specimen!.specimen_no] ?? [];
    const sqlRows = sql.responses[specimen!.specimen_no] ?? [];
    expect(sqlRows.length).toBe(httpRows.length);
    expect(sqlRows[0]?.ORDER_NO).toBe(httpRows[0]?.order_no);
    expect(sqlRows[0]?.SPECIMEN_NO).toBe(httpRows[0]?.specimen_no);
  });

  it('危急值：既有命中也有不命中（阈值口径来自院内清单）', () => {
    const hits = corpus.specimens.filter((specimen) =>
      specimen.results.some((result) => result.critical),
    );
    expect(hits.length).toBeGreaterThan(0);
    expect(corpus.manifest.dirty_data.critical_hit).toBe(hits.length);
    expect(corpus.manifest.dirty_data.critical_miss).toBe(corpus.specimens.length - hits.length);
    for (const specimen of hits) {
      const critical = specimen.results.find((result) => result.critical);
      // 阈值口径来自院内清单：血钾上限 6.2、白细胞上限 30
      if (critical?.test_code === 'K') expect(Number(critical.result_value)).toBeGreaterThan(6.2);
      else if (critical?.test_code === 'WBC') expect(Number(critical.result_value)).toBeGreaterThan(30);
      else expect(critical?.test_code).toBeFalsy();
    }
    expect(corpus.manifest.critical_thresholds.K).toContain('6.2');
    expect(corpus.manifest.critical_thresholds.WBC).toContain('30');
  });
});
