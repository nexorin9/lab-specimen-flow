import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  decodeBytes,
  isPureAscii,
  scanGbFamily,
} from '../../src/adapters/filedrop/encoding.ts';
import {
  COLUMN_ALIASES,
  normalizeHeader,
  resolveColumns,
} from '../../src/adapters/filedrop/columns.ts';
import { normalizeFileTimestamp } from '../../src/adapters/filedrop/time.ts';
import { parseDelimitedWithLines } from '../../src/adapters/filedrop/csv.ts';
import {
  FileDropError,
  normalizeResultStatus,
  readFileDrop,
} from '../../src/adapters/filedrop/reader.ts';
import { buildXlsx } from '../helpers/xlsx-writer.ts';
import { parseOrUR01 } from '../../src/adapters/hl7/parser.ts';
import { toSpecimenRun } from '../../src/adapters/normalize.ts';
import { SOURCE_MARKER_FIELDS } from '../../src/adapters/types.ts';
import { ERROR_CODES, FILEDROP_ERROR_CODES } from '../../src/core/codes.ts';

/**
 * 仪器导出文件投递读取（取数适配层 · 形态 B，任务 11）。
 *
 * 覆盖现场真实会遇到的九类情况：
 *   编码错（GB18030 四字节 / GBK 双字节 / UTF-8 BOM / 纯 ASCII / 有损）、
 *   半截包（导出中断的残包）、列名各家不同、缺列、多表头、合并单元格、
 *   脏行、重复行、文件被占用；
 * 外加与 HL7 路径的逐字段对拍（任务 27 一致性测试的前演）。
 */

/** 十六进制字符串 → Buffer */
function hex(text: string): Buffer {
  const bytes = text.replace(/\s+/g, '').match(/.{2}/g) ?? [];
  return Buffer.from(bytes.map((byte) => parseInt(byte, 16)));
}

/** 项目根目录（CLI 自检要按真实路径起进程） */
const projectRoot = fileURLToPath(new URL('../..', import.meta.url));

/** GB18030 四字节序列（U+20000）夹在 GBK 正文里 */
const GB18030_BYTES = hex(
  'ca d0 b5 da d2 bb c8 cb c3 f1 d2 bd d4 ba bc ec d1 e9 bf c6 bd e1 b9 fb 95 32 82 36 b5 bc b3 f6 b1 ed',
);
/** GBK 正文 + GB18030 双字节扩展字（U+4DAE） */
const GBK_BYTES = hex(
  'ca d0 b5 da d2 bb c8 cb c3 f1 d2 bd d4 ba bc ec d1 e9 bf c6 bd e1 b9 fb fe 9f b5 bc b3 f6 b1 ed',
);
/** 纯 GBK 正文 */
const PURE_GBK_BYTES = hex(
  'ca d0 b5 da d2 bb c8 cb c3 f1 d2 bd d4 ba bc ec d1 e9 bf c6 bd e1 b9 fb',
);

const HEADER_LINE =
  '标本号,申请单号,项目代码,结果值,单位,结果状态,仪器号,采样时间';
const DATA_LINE =
  'LAB202612091234,ORD20261209001,K,5.4,mmol/L,已审核,AU6000,20261209085500';

function writeTempFile(name: string, content: Buffer | string): string {
  const dir = mkdtempSync(join(tmpdir(), 'lab-filedrop-'));
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

describe('导出表 · 编码探测', () => {
  it('GB18030 四字节序列：判成 gb18030，生僻字解对', () => {
    const outcome = decodeBytes(GB18030_BYTES);
    expect(outcome.decoded_with).toBe('gb18030');
    expect(outcome.decoder).toBe('gb18030');
    expect(outcome.lossy).toBe(false);
    expect(outcome.text).toContain('𠀀');
    expect(outcome.text).toContain('市第一人民医院检验科');
    expect(outcome.text).not.toContain('�');
  });

  it('GBK 正文 + GB18030 双字节扩展字：按 gbk 解读，字解对、无替换字符', () => {
    const outcome = decodeBytes(GBK_BYTES);
    expect(outcome.decoded_with).toBe('gbk');
    expect(outcome.lossy).toBe(false);
    expect(outcome.text).toContain('䶮');
    expect(outcome.text).not.toContain('�');
    expect(outcome.candidates).toContain('utf-8');
    expect(outcome.candidates).toContain('gb18030');
  });

  it('UTF-8 带 BOM：剥掉 BOM 后按 utf-8 读', () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('标本号,结果值', 'utf8')]);
    const outcome = decodeBytes(bytes);
    expect(outcome.decoded_with).toBe('utf-8');
    expect(outcome.bom).toBe(true);
    expect(outcome.text.startsWith('﻿')).toBe(false);
    expect(outcome.text.startsWith('标本号')).toBe(true);
  });

  it('纯 ASCII：走 ascii 兜底，不当乱码处理', () => {
    const outcome = decodeBytes(Buffer.from('SPECIMEN_NO,RESULT\nA1,5.4', 'ascii'));
    expect(outcome.decoded_with).toBe('ascii');
    expect(isPureAscii(Buffer.from('A1,5.4', 'ascii'))).toBe(true);
    expect(outcome.text).toContain('SPECIMEN_NO');
  });

  it('既不是 UTF-8 也不是 GB：标有损并给告警，不装作读对了', () => {
    const outcome = decodeBytes(Buffer.from([0x81, 0x20, 0x41]));
    expect(outcome.lossy).toBe(true);
    expect(outcome.decoded_with).toBe('gb18030-lossy');
    expect(outcome.warnings.length).toBeGreaterThan(0);
  });

  it('半截包（导出中断，末字缺一半）：标有损并告警，不静默当正常文件', () => {
    const truncated = GB18030_BYTES.subarray(0, GB18030_BYTES.length - 1);
    const outcome = decodeBytes(truncated);
    expect(outcome.lossy).toBe(true);
    expect(outcome.warnings.length).toBeGreaterThan(0);
    const scan = scanGbFamily(truncated);
    expect(scan.truncated).toBe(true);
  });
});

describe('导出表 · 列名别名', () => {
  it('精确匹配优先：「结果状态」不会被「结果」抢走', () => {
    const resolution = resolveColumns(['标本号', '结果', '结果状态']);
    expect(resolution.mapping.result_status).toBe(2);
    expect(resolution.mapping.result_value).toBe(1);
    expect(resolution.mapping.specimen_no).toBe(0);
  });

  it('各家列名写法都能落到同一标准列', () => {
    const resolution = resolveColumns(['样本编号', 'ORDERNO', '检验结果', '检测时间', '审核状态']);
    expect(resolution.mapping.specimen_no).toBe(0);
    expect(resolution.mapping.order_no).toBe(1);
    expect(resolution.mapping.result_value).toBe(2);
    expect(resolution.mapping.observed_at).toBe(3);
    expect(resolution.mapping.result_status).toBe(4);
  });

  it('同一标准列被两个表头命中：取第一个，另一个记为重复表头', () => {
    const resolution = resolveColumns(['样本编号', 'SampleID']);
    expect(resolution.mapping.specimen_no).toBe(0);
    expect(resolution.duplicate_headers).toEqual(['SampleID']);
  });

  it('缺列报差集，不猜列', () => {
    const resolution = resolveColumns(['标本号', '项目代码', '结果值']);
    expect(resolution.missing).toEqual(['result_status']);
    expect(resolution.mapping.result_status).toBeUndefined();
  });

  it('表头归一化：去空白、去冒号、去括号注释', () => {
    expect(normalizeHeader(' 标本号： ')).toBe('标本号');
    expect(normalizeHeader('标本号（条码）')).toBe('标本号');
    expect(normalizeHeader('Specimen No')).toBe('specimenno');
  });

  it('每个标准列都有别名，且别名不跨列重复登记', () => {
    const seen = new Map<string, string>();
    for (const [column, aliases] of Object.entries(COLUMN_ALIASES)) {
      expect(aliases.length).toBeGreaterThan(0);
      for (const alias of aliases) {
        const key = normalizeHeader(alias);
        const owner = seen.get(key);
        expect(owner === undefined || owner === column).toBe(true);
        seen.set(key, column);
      }
    }
  });
});

describe('导出表 · 时间归一化', () => {
  it('各家时间写法统一成 ISO 8601（与 HL7 路径同一口径）', () => {
    expect(normalizeFileTimestamp('20261209085500')).toBe('2026-12-09T08:55:00Z');
    expect(normalizeFileTimestamp('2026-12-09 09:41:00')).toBe('2026-12-09T09:41:00Z');
    expect(normalizeFileTimestamp('2026/12/09 09:41')).toBe('2026-12-09T09:41:00Z');
    expect(normalizeFileTimestamp('2026年12月9日 09:41')).toBe('2026-12-09T09:41:00Z');
    expect(normalizeFileTimestamp('20261209')).toBe('2026-12-09T00:00:00Z');
  });

  it('认不出来就返回 null，不补默认时间', () => {
    expect(normalizeFileTimestamp('昨天上午')).toBeNull();
    expect(normalizeFileTimestamp('')).toBeNull();
  });
});

describe('导出表 · CSV 读取', () => {
  it('多表头：标题行 + 表头行，表头行号如实报出', () => {
    const path = writeTempFile(
      'multi-header.csv',
      `市第一人民医院检验科检测报告\n${HEADER_LINE}\n${DATA_LINE}\n`,
    );
    const result = readFileDrop(path);
    expect(result.meta.header_row).toBe(2);
    expect(result.meta.format).toBe('csv');
    expect(result.observations).toHaveLength(1);
    expect(result.observations[0].specimen_no).toBe('LAB202612091234');
    expect(result.observations[0].test_code).toBe('K');
    expect(result.observations[0].result_value).toBe('5.4');
    expect(result.observations[0].unit).toBe('mmol/L');
    expect(result.observations[0].result_status).toBe('F');
    expect(result.observations[0].analyzer_id).toBe('AU6000');
    expect(result.observations[0].sampled_at).toBe('2026-12-09T08:55:00Z');
    expect(result.observations[0].source.source_kind).toBe('filedrop');
    expect(result.observations[0].source.source_line_ref).toBe(3);
  });

  it('缺列报差集并抛错，不猜列也不静默跳过', () => {
    const path = writeTempFile('missing-column.csv', `标本号,项目代码,结果值\nA1,K,5.4\n`);
    let caught: FileDropError | null = null;
    try {
      readFileDrop(path);
    } catch (error) {
      caught = error as FileDropError;
    }
    expect(caught).toBeInstanceOf(FileDropError);
    expect(caught!.code).toBe(FILEDROP_ERROR_CODES.MISSING_COLUMNS);
    expect(caught!.missing).toEqual(['result_status']);
    expect(caught!.message).toContain('结果状态');
  });

  it('脏行跳过但留痕：缺标本号的行进 skipped_rows，不进观测', () => {
    const path = writeTempFile(
      'dirty-rows.csv',
      [
        HEADER_LINE,
        ',ORD002,K,5.2,mmol/L,已审核,AU6000,20261209085500',
        'LAB003,ORD003,,5.1,mmol/L,已审核,AU6000,20261209085500',
        '',
        'LAB004,ORD004,Na,,mmol/L,已审核,AU6000,20261209085500',
        DATA_LINE,
      ].join('\n'),
    );
    const result = readFileDrop(path);
    expect(result.observations).toHaveLength(1);
    expect(result.meta.skipped_rows).toHaveLength(3);
    expect(result.meta.skipped_rows.map((row) => row.reason)).toEqual([
      'missing_specimen_no',
      'missing_test_code',
      'missing_result_value',
    ]);
    expect(result.meta.skipped_rows[0].row).toBe(2);
    expect(result.meta.blank_rows).toBe(1);
  });

  it('同批次重复行按幂等键合并，只处理一次', () => {
    const path = writeTempFile(
      'duplicate-rows.csv',
      [HEADER_LINE, DATA_LINE, DATA_LINE, DATA_LINE].join('\n'),
    );
    const result = readFileDrop(path);
    expect(result.observations).toHaveLength(1);
    expect(result.meta.merged_duplicates).toBe(2);
    expect(result.meta.merged_rows).toEqual([3, 4]);
    expect(result.meta.warnings.join(' ')).toContain('按幂等键合并');
  });

  it('结果状态不是已审核态：照收但标拒判，不进回传队列', () => {
    const path = writeTempFile(
      'preliminary.csv',
      [HEADER_LINE, 'LAB005,ORD005,K,5.2,mmol/L,待审核,AU6000,20261209085500'].join('\n'),
    );
    const result = readFileDrop(path);
    expect(result.observations).toHaveLength(1);
    expect(result.observations[0].rejection?.code).toBe(ERROR_CODES.RESULT_NOT_FINAL);
    expect(result.observations[0].rejection?.rule_id).toBe('R7');
    expect(result.observations[0].rejection?.line).toBe(2);
    expect(result.observations[0].result_status).toBe('P');
  });

  it('时间认不出来：记告警并按空处理，不补假时间', () => {
    const path = writeTempFile(
      'bad-time.csv',
      [HEADER_LINE, 'LAB006,ORD006,K,5.4,mmol/L,已审核,AU6000,昨天下午'].join('\n'),
    );
    const result = readFileDrop(path);
    expect(result.observations[0].sampled_at).toBeNull();
    expect(result.meta.warnings.join(' ')).toContain('无法解析为时间');
  });

  it('文件被占用：报明确错误码，不静默失败', () => {
    const busy = (): Buffer => {
      const error: NodeJS.ErrnoException = new Error('resource busy or locked');
      error.code = 'EBUSY';
      throw error;
    };
    let caught: FileDropError | null = null;
    try {
      readFileDrop('/tmp/lab-not-here.csv', { readBytes: busy });
    } catch (error) {
      caught = error as FileDropError;
    }
    expect(caught).toBeInstanceOf(FileDropError);
    expect(caught!.code).toBe(FILEDROP_ERROR_CODES.FILE_BUSY);
    expect(caught!.message).toContain('被占用');
  });

  it('带引号的字段（参考区间含逗号、备注含换行）能正确拆开', () => {
    const parsed = parseDelimitedWithLines(
      '标本号,参考区间,备注\nA1,"3.9,6.1","第一行\n第二行"\n',
    );
    expect(parsed.rows[1][1]).toBe('3.9,6.1');
    expect(parsed.rows[1][2]).toBe('第一行\n第二行');
    expect(parsed.lineNumbers[1]).toBe(2);
  });
});

describe('导出表 · xlsx 读取', () => {
  it('真实 xlsx：合并标题行 + 合并标本号单元格，展开后逐行读得出', () => {
    const xlsx = buildXlsx({
      sheetName: '结果导出',
      rows: [
        ['市第一人民医院检验科检测报告', '', '', '', '', '', '', ''],
        ['标本号', '申请单号', '项目代码', '结果值', '单位', '结果状态', '仪器号', '采样时间'],
        ['LAB001', 'ORD001', 'K', '5.4', 'mmol/L', '已审核', 'AU6000', '20261209085500'],
        ['LAB002', 'ORD002', 'Na', '140', 'mmol/L', '已审核', 'AU6000', '20261209085500'],
        ['', 'ORD003', 'Cl', '103', 'mmol/L', '已审核', 'AU6000', '20261209085500'],
      ],
      merges: ['A1:H1', 'A4:A5'],
    });
    const path = writeTempFile('export.xlsx', xlsx);
    const result = readFileDrop(path);

    expect(result.meta.format).toBe('xlsx');
    expect(result.meta.header_row).toBe(2);
    expect(result.meta.sheet_name).toBe('结果导出');
    expect(result.observations).toHaveLength(3);
    // 合并单元格 A4:A5 展开后，第 4、5 行共用同一个标本号
    expect(result.observations.map((row) => row.specimen_no)).toEqual([
      'LAB001',
      'LAB002',
      'LAB002',
    ]);
    expect(result.observations.map((row) => row.test_code)).toEqual(['K', 'Na', 'Cl']);
    expect(result.observations.map((row) => row.source.source_line_ref)).toEqual([3, 4, 5]);
  });

  it('xlsx 用共享字符串表（真实 Excel 默认）与内联字符串都能读', () => {
    const rows = [
      ['标本号', '项目代码', '结果值', '结果状态'],
      ['LAB010', 'K', '5.4', '已审核'],
    ];
    const shared = writeTempFile('shared.xlsx', buildXlsx({ rows, useSharedStrings: true }));
    const inline = writeTempFile('inline.xlsx', buildXlsx({ rows, useSharedStrings: false }));
    expect(readFileDrop(shared).observations[0].specimen_no).toBe('LAB010');
    expect(readFileDrop(inline).observations[0].specimen_no).toBe('LAB010');
  });

  it('不是 xlsx 的文件（扩展名对、内容错）：报明确错误码', () => {
    const path = writeTempFile('fake.xlsx', Buffer.from('这不是 xlsx', 'utf8'));
    let caught: FileDropError | null = null;
    try {
      readFileDrop(path);
    } catch (error) {
      caught = error as FileDropError;
    }
    expect(caught).toBeInstanceOf(FileDropError);
    expect(caught!.code).toBe(FILEDROP_ERROR_CODES.CORRUPT);
  });
});

describe('导出表 · 与 HL7 路径对拍', () => {
  it('同一份标本：导出表与 HL7 报文两条路产出逐字段相等的内部结构', () => {
    const csv = [
      '标本号,申请单号,仪器号,项目代码,项目名称,结果值,单位,参考区间,异常标志,结果状态,采样时间,收样时间,检测时间,报告时间,患者标识,患者类别,床号,就诊号,开单人',
      'LAB202612091234,ORD20261209001,AU6000,K,血钾,5.2,mmol/L,3.9-6.1,H,待审核,20261209085500,20261209090200,20261209093600,20261209094700,TESTP0001,O,,V0002026,TECH01^检验科',
      'LAB202612091234,ORD20261209001,AU6000,K,血钾,5.4,mmol/L,3.9-6.1,H,已审核,20261209085500,20261209090200,20261209094100,20261209094700,TESTP0001,O,,V0002026,TECH01^检验科',
    ].join('\n');
    const csvPath = writeTempFile('same-specimen.csv', csv);
    const fileResult = readFileDrop(csvPath);

    const hl7 = parseOrUR01(
      [
        'MSH|^~\\&|AU6000^1.0.0|AULAB^A|CHLAB^LAB|ANL^HIS|20261209094715||ORU^R01|MSG00001|P|2.5.1',
        'PID|||TESTP0001^^^HOSP^A||示例^脱敏||19900101|F|||^^^HOSP^A',
        'PV1|1|O|住院^普通病房||||||||||||||||V0002026',
        'ORC|RE|ORD20261209001|LAB202612091234',
        'OBR|1|ORD20261209001|LAB202612091234|K^血钾^L|||20261209085500|||||||20261209090200||TECH01^检验科||||||20261209094700|||F',
        'OBX|1|NM|K^血钾||5.2|mmol/L|3.9-6.1|H|||P|||20261209093600',
        'OBX|1|NM|K^血钾||5.4|mmol/L|3.9-6.1|H|||F|||20261209094100',
      ].join('\r'),
      { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 0 },
    );

    expect(fileResult.observations).toHaveLength(1);
    expect(hl7).toHaveLength(1);

    const fromFile = fileResult.observations[0];
    const fromHl7 = hl7[0];

    const diffs: string[] = [];
    const keys = Object.keys(fromHl7) as (keyof typeof fromHl7)[];
    for (const key of keys) {
      // 来源标记字段允许不同（这正是「差异只允许出现在来源标记」的口径）
      if (key === 'source' || (SOURCE_MARKER_FIELDS as readonly string[]).includes(key)) continue;
      if (JSON.stringify(fromHl7[key]) !== JSON.stringify(fromFile[key])) {
        diffs.push(`${key}: HL7=${JSON.stringify(fromHl7[key])} vs 文件=${JSON.stringify(fromFile[key])}`);
      }
    }
    expect(diffs).toEqual([]);

    // 来源标记本身确实不同，且各自指回自己的原始材料
    expect(fromHl7.source.source_kind).toBe('hl7');
    expect(fromFile.source.source_kind).toBe('filedrop');
    expect(fromFile.source.source_ref).toBe('same-specimen.csv');
    expect(fromFile.source.source_line_ref).toBe(3);

    // 规范化管道之后的内部结构同样逐字段相等
    const runHl7 = toSpecimenRun(fromHl7);
    const runFile = toSpecimenRun(fromFile);
    const runDiffs: string[] = [];
    for (const key of Object.keys(runHl7) as (keyof typeof runHl7)[]) {
      if (key === 'source') continue;
      if (JSON.stringify(runHl7[key]) !== JSON.stringify(runFile[key])) {
        runDiffs.push(`${key}: HL7=${JSON.stringify(runHl7[key])} vs 文件=${JSON.stringify(runFile[key])}`);
      }
    }
    expect(runDiffs).toEqual([]);
  });
});

describe('导出表 · 结果状态归一化', () => {
  it('各家的状态写法落到同一口径，认不出来的原样保留', () => {
    expect(normalizeResultStatus('已审核')).toBe('F');
    expect(normalizeResultStatus('已完成')).toBe('F');
    expect(normalizeResultStatus('F')).toBe('F');
    expect(normalizeResultStatus('待审核')).toBe('P');
    expect(normalizeResultStatus('已更正')).toBe('C');
    expect(normalizeResultStatus('作废')).toBe('D');
    expect(normalizeResultStatus('厂商自定义状态')).toBe('厂商自定义状态');
  });
});

describe('导出表 · 落盘与脱敏', () => {
  it('证据句（原文行）里不含患者标识列的内容', () => {
    const path = writeTempFile(
      'privacy.csv',
      ['标本号,项目代码,结果值,结果状态,患者标识', 'LAB777,K,5.4,待审核,TESTP0777'].join('\n'),
    );
    const result = readFileDrop(path);
    const segment = result.observations[0].rejection?.segment ?? '';
    expect(segment).not.toContain('TESTP0777');
    expect(segment).toContain('（已脱敏）');
    expect(segment).toContain('LAB777');
  });

  it('命令行自检：读表 → 逐条打印 → 落盘产物，产物里查不到患者标识', () => {
    const outPath = join(mkdtempSync(join(tmpdir(), 'lab-filedrop-cli-')), 'filedrop.jsonl');
    const run = execFileSync(
      process.execPath,
      [
        join(projectRoot, 'src/cli/filedrop.ts'),
        '--input',
        join(projectRoot, 'tests/fixtures/export-sample.csv'),
        '--out',
        outPath,
      ],
      { encoding: 'utf8', cwd: projectRoot },
    );

    expect(run).toContain('export-sample.csv');
    expect(run).toContain('编码');
    expect(run).toContain('标本号');
    expect(run).toContain('RESULT_NOT_FINAL');
    expect(run).toContain('缺标本号，整行跳过');

    const artifact = readFileSync(outPath, 'utf8');
    const lines = artifact.trim().split('\n');
    expect(lines.length).toBe(7);
    expect(artifact).not.toContain('TESTP00');
    for (const line of lines) {
      const record = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(record)).not.toContain('patient_ref');
    }
  });
});
