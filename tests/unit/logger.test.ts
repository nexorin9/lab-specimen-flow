import { describe, expect, it, afterEach } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PrivacyViolationError } from '../../src/core/allowlist.ts';
import {
  EVIDENCE_SUMMARY_MAX,
  RunLogger,
  entryFromRunEvent,
  summarizeEvidence,
} from '../../src/engine/logger.ts';
import { RunStore } from '../../src/engine/store.ts';

const tempDirs: string[] = [];

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lab-logger-'));
  tempDirs.push(dir);
  return dir;
}

function newLogger(dir?: string): RunLogger {
  let tick = 0;
  return new RunLogger({
    rootDir: dir ?? newDir(),
    clock: () => new Date(Date.UTC(2026, 11, 9, 9, 0, 0, tick++)).toISOString(),
  });
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('结构化运行日志', () => {
  it('一行一条 JSON，十个字段齐全，每行都能被 JSON.parse', () => {
    const logger = newLogger();
    logger.info({
      event: 'run.created',
      run_id: 'RUN-0001',
      specimen_no: 'SP-20261209-0007',
      message: '标本已登记',
    });
    logger.warn({
      event: 'step.finished',
      run_id: 'RUN-0001',
      specimen_no: 'SP-20261209-0007',
      step_name: '回传',
      error_code: 'OUTBOUND_SERVER_ERROR',
      error_class: 'server',
      evidence_span: 'HTTP 503 upstream unavailable',
      message: '回传失败',
    });

    const raw = readFileSync(logger.filePath, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim());
    expect(lines).toHaveLength(2);

    const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const entry of entries) {
      expect(Object.keys(entry).sort()).toEqual(
        [
          'at',
          'error_class',
          'error_code',
          'evidence_span',
          'event',
          'level',
          'message',
          'run_id',
          'specimen_no',
          'step_name',
        ].sort(),
      );
      expect(typeof entry.at).toBe('string');
      expect(entry.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }

    expect(entries[1].level).toBe('warn');
    expect(entries[1].error_code).toBe('OUTBOUND_SERVER_ERROR');
    expect(entries[1].evidence_span).toBe('HTTP 503 upstream unavailable');
  });

  it('三个级别各自落一行，级别不串', () => {
    const logger = newLogger();
    logger.info({ event: 'a' });
    logger.warn({ event: 'b' });
    logger.error({ event: 'c' });
    const { entries, skipped_lines } = logger.read();
    expect(skipped_lines).toBe(0);
    expect(entries.map((e) => e.level)).toEqual(['info', 'warn', 'error']);
  });

  it('证据句摘要在 200 字符内截断并标注', () => {
    const long = 'E'.repeat(500);
    const summary = summarizeEvidence(long);
    expect(summary.length).toBeLessThanOrEqual(EVIDENCE_SUMMARY_MAX + 8);
    expect(summary).toContain('已截断');

    const logger = newLogger();
    const entry = logger.error({ event: 'step.finished', evidence_span: long });
    expect(entry.evidence_span.length).toBeLessThanOrEqual(EVIDENCE_SUMMARY_MAX + 8);
  });

  it('证据句里的换行压成一行，日志不会横跨几行', () => {
    const logger = newLogger();
    logger.error({ event: 'step.finished', evidence_span: '第一行\n第二行\r\n第三行' });
    const raw = readFileSync(logger.filePath, 'utf8');
    expect(raw.trim().split('\n')).toHaveLength(1);
    expect(logger.read().entries[0].evidence_span).toBe('第一行 第二行 第三行');
  });

  it('白名单之外的键不落盘（患者标识混不进来）', () => {
    const logger = newLogger();
    const input = {
      event: 'run.created',
      run_id: 'RUN-0002',
      specimen_no: 'SP-20261209-0008',
      // 白名单外的键：即便调用方硬塞进来也不落盘
      patient_ref: 'P0001',
      住院号: 'ZY-7788',
    };
    const entry = logger.info(input);

    expect(Object.keys(entry)).not.toContain('patient_ref');
    expect(Object.keys(entry)).not.toContain('住院号');
    const raw = readFileSync(logger.filePath, 'utf8');
    expect(raw).not.toContain('P0001');
    expect(raw).not.toContain('ZY-7788');
  });

  it('日志里混进患者标识直接抛错，不落盘', () => {
    const logger = newLogger();
    expect(() =>
      logger.info({ event: 'run.created', message: '住院号 ZY-7788 的标本' }),
    ).toThrow(PrivacyViolationError);
    // 抛错即不写：文件里不能留下半条
    expect(() => readFileSync(logger.filePath, 'utf8')).toThrow();
  });

  it('读回时把读不出来的行数报出来，不静默吞掉', () => {
    const logger = newLogger();
    logger.info({ event: 'run.created' });
    appendFileSync(logger.filePath, '{这不是 JSON\n', 'utf8');
    const { entries, skipped_lines } = logger.read();
    expect(entries).toHaveLength(1);
    expect(skipped_lines).toBe(1);
  });

  it('日志落在 events/run.log.jsonl，且仓储重建索引时整份跳过', () => {
    const dir = newDir();
    const store = new RunStore({ rootDir: dir });
    store.append({
      run_id: 'RUN-0003',
      type: 'run.created',
      payload: {
        specimen_no: 'SP-20261209-0009',
        order_no: 'ORD000009',
        analyzer_id: 'BC-6800',
        test_code: 'K',
        result_status: 'F',
        state: '已登记',
        source: { source_kind: 'hl7', source_ref: 'oru-sample.hl7', source_line_ref: 7 },
      },
    });

    const logger = new RunLogger({ rootDir: dir });
    logger.info({ event: 'run.created', run_id: 'RUN-0003', specimen_no: 'SP-20261209-0009' });
    expect(logger.filePath.endsWith(join('events', 'run.log.jsonl'))).toBe(true);

    // 日志行不是运行事件：不能被计成「读不出来的运行事件」
    const diagnostics = store.restoreWithDiagnostics();
    expect(diagnostics.skipped_lines).toBe(0);
    expect(diagnostics.torn_lines).toBe(0);
    expect(diagnostics.restored).toBe(1);
  });

  it('由运行事件生成日志条目：级别、步骤、错误码都带得出', () => {
    const logger = newLogger();
    const entry = logger.error(
      entryFromRunEvent(
        {
          seq: 3,
          at: '2026-12-09T09:00:03.000Z',
          run_id: 'RUN-0004',
          type: 'step.finished',
          payload: {
            step_name: '回传',
            step_status: 'failed',
            error_code: 'OUTBOUND_RETRY_EXHAUSTED',
            error_class: 'server',
            evidence_span: 'HTTP 503 upstream unavailable',
          },
        },
        'error',
        { specimen_no: 'SP-20261209-0010', message: '回传重试超次' },
      ),
    );

    expect(entry.event).toBe('step.finished');
    expect(entry.step_name).toBe('回传');
    expect(entry.error_code).toBe('OUTBOUND_RETRY_EXHAUSTED');
    expect(entry.error_class).toBe('server');
    expect(entry.specimen_no).toBe('SP-20261209-0010');
    expect(entry.message).toBe('回传重试超次');
    expect(entry.at).toBe('2026-12-09T09:00:03.000Z');
  });
});
