/**
 * 产物隐私回归 —— 任务 54。
 *
 * 产物会进早交班与周质控会，一旦混进姓名或住院号就是事故。
 * 隐私不能只靠文档承诺（「本产品不落患者明细」写在 README 上不算数），
 * 要靠**可跑的回归**守住。
 *
 * 本文件守四类产物：
 *
 * 1. 《标本流转异常清单》CSV / XLSX（质控岗、厂商工程师、微信群）；
 * 2. 交接班摘要草稿（早交班念、科室群贴）；
 * 3. 结构化运行日志（异常清单证据句的出处，粘进工单）；
 * 4. 模型调用审计记录（事后对账凭据）。
 *
 * 三层断言，从「产物长什么样」一路查到「闸门是不是真的」：
 *
 * - **产物层**：四类产物里 grep 不到姓名 / 住院号 / 身份证 / patient_ref，
 *   连样例里的真实患者标识值（TESTP0001 这类）也 grep 不到；
 * - **键集合层**：按允许键集合逐字比对导出对象的键集合 ——
 *   多一列少一列都失败（悄悄丢掉就没人知道清单少了一列）；
 * - **闸门层**：故意往产物里塞患者标识，断言产品**拒绝写出去**而不是写出去；
 *   再断言实现层的「落盘前统一剥离」确实在剥（不是只在导出层过滤）。
 *
 * 数据来源是**真实形态的脱敏样例**（`tests/fixtures/oru-sample.hl7` 与
 * `tests/fixtures/export-sample.csv`），两份都带患者标识列 / PID 段 ——
 * 所以这里验的是「材料里明明有患者明细，产物里有没有」，而不是「材料里本来就没有，
 * 产物当然也没有」。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { readXlsxGrid } from '../../src/adapters/filedrop/xlsx.ts';
import { PrivacyViolationError } from '../../src/core/allowlist.ts';
import {
  isPatientIdentifierKey,
  persistableRecord,
  stripPatientIdentifiers,
} from '../../src/core/privacy.ts';
import { RunLogger, RUN_LOG_KEYS } from '../../src/engine/logger.ts';
import { seedFromFileDrop, seedFromHl7 } from '../../src/engine/ingest.ts';
import { RunStore, sanitizeEventPayload } from '../../src/engine/store.ts';
import {
  ANOMALY_EXPORT_FIELD_KEYS,
  exportAnomalyList,
} from '../../src/export/anomaly-list.ts';
import {
  exportHandover,
  HANDOVER_ITEM_KEYS,
  HANDOVER_SECTION_KEYS,
  HANDOVER_SUMMARY_KEYS,
  WITHHELD_TEXT,
} from '../../src/export/handover.ts';
import { AUDIT_RECORD_KEYS, ModelAuditLogger, buildAuditRecord, type ModelAuditMeta } from '../../src/model/audit.ts';
import { toAnomalyRows } from '../../src/ui/anomaly-list.ts';

const NOW = '2026-12-09T09:41:00.000Z';
const PROJECT_ROOT = join(import.meta.dirname, '..', '..');
const FIXTURES = join(PROJECT_ROOT, 'tests', 'fixtures');

/**
 * 患者可识别标识的**字段名**。
 *
 * 与 `src/core/allowlist.ts` 的禁止词同源：产物里出现这些词，
 * 说明有一列（或一句话）在讲「这是谁」，那列就不该进产物。
 */
const FORBIDDEN_TOKENS: readonly string[] = [
  '姓名',
  '住院号',
  '身份证',
  'patient_ref',
  'patient_name',
  '病历号',
];

/**
 * 样例里真实出现的**患者标识值**。
 *
 * 字段名能拦住「键叫 patient_ref」，拦不住「值是 TESTP0001 混在一句人话里」，
 * 所以值也要单独查一遍。
 */
const PATIENT_VALUE_PATTERN = /TESTP\d{4}/;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lab-privacy-'));
  tempDirs.push(dir);
  return dir;
}

/** 新建一个带固定时钟的仓储（产物可复现） */
function newStore(root: string): RunStore {
  let tick = 0;
  // 本机处理时刻取 08:30，早于 NOW（09:41）——
  // 时钟要是跑到 NOW 之后，等待时长会算成负数（未知时长），断言就落空了
  return new RunStore({
    rootDir: root,
    clock: () => new Date(Date.UTC(2026, 11, 9, 8, 30, 0, tick++)).toISOString(),
  });
}

/** 断言一段文本里没有患者可识别明细 */
function assertNoPatientDetail(text: string, label: string): void {
  for (const token of FORBIDDEN_TOKENS) {
    expect(text.includes(token), `${label} 里出现了患者可识别字段名「${token}」`).toBe(false);
  }
  expect(
    PATIENT_VALUE_PATTERN.test(text),
    `${label} 里出现了患者标识值（TESTPxxxx）`,
  ).toBe(false);
}

/** 读一个目录下的全部文本（拼接） */
function readAllText(dir: string, filter: (name: string) => boolean = () => true): string {
  if (!existsSync(dir)) return '';
  return readdirSync(dir)
    .filter(filter)
    .map((name) => readFileSync(join(dir, name), 'utf8'))
    .join('\n');
}

/** 键集合逐字比对：多一列少一列都失败 */
function expectKeysWithin(actual: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(actual)) {
    expect(allowed.includes(key), `${label} 出现白名单外字段：${key}`).toBe(true);
  }
}

/**
 * 造一份**材料里带患者明细**的现场数据：仪器导出表带「患者标识」列，
 * HL7 报文带 PID 段。
 */
function seedRealForm(root: string): RunStore {
  const store = newStore(root);
  seedFromFileDrop(store, join(FIXTURES, 'export-sample.csv'), null);
  seedFromHl7(
    store,
    join(FIXTURES, 'oru-sample.hl7'),
    readFileSync(join(FIXTURES, 'oru-sample.hl7'), 'utf8'),
    null,
  );
  return store;
}

/** 一条合规的模型调用审计元数据 */
function auditMeta(): ModelAuditMeta {
  return {
    model: 'hospital-llm',
    endpoint_host: 'llm-gw.internal.example',
    request_seq: 1,
    input_digest: 'a1b2c3d4e5f60718',
    elapsed_ms: 812,
    http_status: 200,
    parsed: true,
    attempts: 1,
    prompt_tokens: 120,
    completion_tokens: 30,
    total_tokens: 150,
  };
}

describe('产物隐私回归（任务 54）', () => {
  describe('一、四类产物：不含姓名 / 住院号 / 身份证 / patient_ref', () => {
    it('异常清单 CSV 与 XLSX：材料里有患者标识列，产物里没有', () => {
      const root = newRoot();
      const store = seedRealForm(root);
      const rows = toAnomalyRows(store.list(), NOW);
      expect(rows.length).toBeGreaterThan(0);

      const result = exportAnomalyList({ rows, generated_at: NOW });

      assertNoPatientDetail(result.csv, '《标本流转异常清单》CSV');
      // XLSX 是二进制，用产品自己的读取器读回网格再查（读得出来才说明是正经 xlsx）
      const grid = readXlsxGrid(result.xlsx);
      const gridText = grid.rows.map((row) => row.join(' ')).join('\n');
      assertNoPatientDetail(gridText, '《标本流转异常清单》XLSX');
      // 顺带查一遍原始字节：xlsx 内部是压缩存储，值不会明文留在字节里，
      // 但万一哪天真明文写进去了，这一条会当场抓到
      assertNoPatientDetail(result.xlsx.toString('latin1'), '《标本流转异常清单》XLSX 字节');
    });

    it('交接班摘要：Markdown 与纯文本两版都不含患者明细', () => {
      const root = newRoot();
      const store = seedRealForm(root);
      const result = exportHandover({
        runs: store.list(),
        now: NOW,
        source: '事件流快照（隐私回归）',
      });

      assertNoPatientDetail(result.markdown, '交接班摘要 Markdown');
      assertNoPatientDetail(result.text, '交接班摘要纯文本');
      // 摘要真的写了东西（空摘要不算通过）
      expect(result.markdown).toContain('交接班摘要');
      expect(result.summary.sections.length).toBe(3);
    });

    it('结构化运行日志：每行可解析，且不含患者明细', () => {
      const root = newRoot();
      const logger = new RunLogger({ rootDir: root, clock: () => NOW });
      logger.info({
        event: 'run.created',
        run_id: 'RUN-PRIV-1',
        specimen_no: 'LAB202612091234',
        step_name: '产出与裁决',
        message: '结果已产出',
      });
      logger.error({
        event: 'outbound.failed',
        run_id: 'RUN-PRIV-1',
        specimen_no: 'LAB202612091234',
        step_name: '回传 LIS',
        error_code: 'OUTBOUND_RETRY_EXHAUSTED',
        error_class: 'comm_lost',
        evidence_span: 'E-104 COMM TIMEOUT after 3 retries',
        message: '写回失败，待人工处理',
      });

      const raw = readFileSync(logger.filePath, 'utf8');
      assertNoPatientDetail(raw, '结构化运行日志');

      const { entries, skipped_lines } = logger.read();
      expect(skipped_lines).toBe(0);
      expect(entries.length).toBe(2);
      for (const entry of entries) {
        expectKeysWithin(entry as unknown as Record<string, unknown>, RUN_LOG_KEYS, '运行日志行');
      }
    });

    it('模型调用审计记录：字段齐备且不含患者明细', () => {
      const root = newRoot();
      const audit = new ModelAuditLogger({ rootDir: root, clock: () => NOW });
      audit.write(
        buildAuditRecord({
          at: NOW,
          meta: auditMeta(),
          specimen_no: 'LAB202612091234',
          run_id: 'RUN-PRIV-1',
          failure_category: 'comm_lost',
          error_code: null,
          degrade_reason: null,
        }),
      );

      const raw = readFileSync(audit.filePath, 'utf8');
      assertNoPatientDetail(raw, '模型调用审计记录');

      const { records, skipped_lines } = audit.read();
      expect(skipped_lines).toBe(0);
      expect(records.length).toBe(1);
      expect(Object.keys(records[0]).sort()).toEqual([...AUDIT_RECORD_KEYS].sort());
    });

    it('事件流与归档：主路径落盘的每一份产物都不含患者明细', () => {
      const root = newRoot();
      seedRealForm(root);

      const eventsText = readAllText(join(root, 'events'), (name) => name.endsWith('.jsonl'));
      const archiveText = readAllText(join(root, 'archive'), (name) => name.endsWith('.json'));

      expect(eventsText.length).toBeGreaterThan(0);
      assertNoPatientDetail(eventsText, '运行事件流');
      assertNoPatientDetail(archiveText, '归档记录');
      // 归档目录可能还没建（没有归档动作时为空），事件流必须非空
      expect(eventsText).toContain('run.created');
    });
  });

  describe('二、键集合：按允许键集合逐字比对', () => {
    it('异常清单导出行：不多不少 13 列', () => {
      const root = newRoot();
      const store = seedRealForm(root);
      const rows = toAnomalyRows(store.list(), NOW);
      const result = exportAnomalyList({ rows, generated_at: NOW });

      expect(result.rows.length).toBe(rows.length);
      for (const row of result.rows) {
        expect(Object.keys(row).sort()).toEqual([...ANOMALY_EXPORT_FIELD_KEYS].sort());
      }
    });

    it('交接班摘要：条目 / 段 / 整体三层都在允许键集合内', () => {
      const root = newRoot();
      const store = seedRealForm(root);
      const { summary } = exportHandover({ runs: store.list(), now: NOW });

      expectKeysWithin(
        summary as unknown as Record<string, unknown>,
        HANDOVER_SUMMARY_KEYS,
        '交接班摘要整体',
      );
      for (const section of summary.sections) {
        expectKeysWithin(
          section as unknown as Record<string, unknown>,
          HANDOVER_SECTION_KEYS,
          '交接班摘要段',
        );
        for (const item of section.items) {
          expectKeysWithin(
            item as unknown as Record<string, unknown>,
            HANDOVER_ITEM_KEYS,
            '交接班摘要条目',
          );
        }
      }
    });
  });

  describe('三、闸门：塞了患者标识就得写不出去', () => {
    it('异常清单：证据句里有住院号，导出直接失败（而不是发出去）', () => {
      const root = newRoot();
      const store = seedRealForm(root);
      const rows = toAnomalyRows(store.list(), NOW);
      expect(rows.length).toBeGreaterThan(0);

      const contaminated = rows.map((row, index) =>
        index === 0 ? { ...row, evidence_span: 'E-104 COMM TIMEOUT 住院号 ZY2026120901' } : row,
      );

      expect(() => exportAnomalyList({ rows: contaminated, generated_at: NOW })).toThrow(
        PrivacyViolationError,
      );
    });

    it('事件流仓储：载荷里有患者标识，这条事件写不进去（实现层的闸）', () => {
      const root = newRoot();
      const store = newStore(root);

      expect(() =>
        store.append({
          run_id: 'RUN-PRIV-2',
          type: 'step.finished',
          payload: {
            step_name: '回传 LIS',
            step_status: 'failed',
            ended_at: NOW,
            error_code: 'OUTBOUND_RETRY_EXHAUSTED',
            error_class: 'comm_lost',
            evidence_span: 'E-104 通信中断，姓名 张某某',
          },
        }),
      ).toThrow(PrivacyViolationError);

      // 写失败就是失败：一条都没落盘，不留半行
      expect(existsSync(store.eventFile('RUN-PRIV-2'))).toBe(false);
    });

    it('交接班摘要：证据句里有患者姓名，那句被替换成占位（摘要不崩、不外流）', () => {
      const root = newRoot();
      const store = seedRealForm(root);

      // 内存里的运行记录可能带着厂商告警原文（事件流写不进去，但内存里已经拿到了）——
      // 摘要这一层必须自己兜住：宁可少一句证据，也不能让患者明细进摘要。
      const contaminated = store.list().map((run) => ({
        ...run,
        state: '待人工处理' as const,
        last_error: {
          error_code: 'OUTBOUND_RETRY_EXHAUSTED',
          error_class: 'comm_lost',
          evidence_span: 'E-104 通信中断，姓名 张某某',
        },
      }));

      const { markdown, text, summary } = exportHandover({
        runs: contaminated,
        now: NOW,
        // 卡住超阈的阈值取 0：让这些「刚卡住」的条目也进摘要段，
        // 否则断言会落在空段上，变成一条什么都没验的假通过
        stuckThresholdMs: 0,
      });

      assertNoPatientDetail(markdown, '交接班摘要 Markdown');
      assertNoPatientDetail(text, '交接班摘要纯文本');
      // 证据句不是被删掉了，而是换成了「未留存」占位 —— 交班时要说得出来
      expect(markdown).toContain(WITHHELD_TEXT);
      const stuck = summary.sections.find((section) => section.key === 'stuck');
      expect(stuck?.items[0]?.evidence_span).toBe(WITHHELD_TEXT);
    });

    it('运行日志：证据句里有身份证，这条日志写不进去', () => {
      const root = newRoot();
      const logger = new RunLogger({ rootDir: root, clock: () => NOW });

      expect(() =>
        logger.error({
          event: 'outbound.failed',
          run_id: 'RUN-PRIV-3',
          specimen_no: 'LAB202612091234',
          evidence_span: '网关错误页：身份证 110101199001011234',
          message: '写回失败',
        }),
      ).toThrow(PrivacyViolationError);

      // 一条都没写进去（写失败就是失败，不能留半行）
      const { entries, skipped_lines } = logger.read();
      expect(entries.length).toBe(0);
      expect(skipped_lines).toBe(0);
    });

    it('模型审计记录：多出来的患者标识字段落不下去', () => {
      const root = newRoot();
      const audit = new ModelAuditLogger({ rootDir: root, clock: () => NOW });

      const record = buildAuditRecord({
        at: NOW,
        meta: auditMeta(),
        specimen_no: 'LAB202612091234',
        run_id: 'RUN-PRIV-4',
        failure_category: 'unknown',
        error_code: null,
        degrade_reason: null,
      });
      // 硬塞一个患者标识字段（模拟将来有人误加字段）
      (record as unknown as Record<string, unknown>).patient_ref = 'TESTP0001';

      audit.write(record);

      const { records } = audit.read();
      expect(records.length).toBe(1);
      expect('patient_ref' in (records[0] as unknown as Record<string, unknown>)).toBe(false);
      assertNoPatientDetail(readFileSync(audit.filePath, 'utf8'), '模型调用审计记录');
    });
  });

  describe('四、实现层：落盘前统一剥离（不只在导出层过滤）', () => {
    it('键名判定：患者标识字段认得出，合法字段不误伤', () => {
      expect(isPatientIdentifierKey('patient_ref')).toBe(true);
      expect(isPatientIdentifierKey('patientRef')).toBe(true);
      expect(isPatientIdentifierKey('PATIENT_REF')).toBe(true);
      expect(isPatientIdentifierKey('姓名')).toBe(true);
      expect(isPatientIdentifierKey('住院号')).toBe(true);
      expect(isPatientIdentifierKey('身份证')).toBe(true);
      // 合法字段不能被误伤
      expect(isPatientIdentifierKey('test_name')).toBe(false);
      expect(isPatientIdentifierKey('step_name')).toBe(false);
      expect(isPatientIdentifierKey('specimen_no')).toBe(false);
    });

    it('剥离：患者标识字段直接不落盘，值替换成占位', () => {
      const stripped = stripPatientIdentifiers(
        {
          specimen_no: 'LAB202612091234',
          patient_ref: 'TESTP0001',
          reason: '材料写的是 TESTP0001，HIS 侧是 TESTP0002',
          nested: { patient_name: '张某某', deep: ['TESTP0003'] },
        },
        ['TESTP0001', 'TESTP0002', 'TESTP0003'],
      ) as Record<string, unknown>;

      expect('patient_ref' in stripped).toBe(false);
      expect('patient_name' in (stripped.nested as Record<string, unknown>)).toBe(false);
      expect(String(stripped.reason)).not.toContain('TESTP0001');
      expect(String(stripped.reason)).not.toContain('TESTP0002');
      expect(String(stripped.reason)).toContain('（患者标识已隐去）');
      expect(JSON.stringify(stripped)).not.toContain('TESTP000');
      // 标本号这类业务字段必须原样留着
      expect(stripped.specimen_no).toBe('LAB202612091234');
    });

    it('统一闸：剥完还剩患者标识就抛错（宁可落盘失败）', () => {
      expect(() => persistableRecord({ reason: '住院号 ZY2026120901' })).toThrow(
        PrivacyViolationError,
      );
      expect(() =>
        persistableRecord({ patient_ref: 'TESTP0001' }, ['TESTP0001']),
      ).not.toThrow();
    });

    it('事件流仓储：患者标识字段与值都剥掉后才落盘', () => {
      const root = newRoot();
      const store = newStore(root);

      store.append({
        run_id: 'RUN-PRIV-5',
        type: 'run.adjudicated',
        patient_values: ['TESTP0001'],
        payload: {
          verdict: 'reject',
          rule_id: 'R2',
          reason: '三元绑定中患者标识冲突（材料写的是 TESTP0001，与 HIS 查回不一致）',
          error_code: 'BIND_PATIENT_CONFLICT',
          binding_status: 'not_found',
          binding_bound: false,
          candidate_count: 0,
          threshold_source: '',
          critical_threshold: null,
          critical_side: null,
          evidence: null,
        },
      });

      const raw = readFileSync(store.eventFile('RUN-PRIV-5'), 'utf8');
      assertNoPatientDetail(raw, '运行事件流');
      expect(raw).toContain('（患者标识已隐去）');
      expect(raw).not.toContain('TESTP0001');
    });

    it('事件流仓储：患者标识字段即使被塞进载荷也落不下去', () => {
      const cleaned = sanitizeEventPayload('run.created', {
        specimen_no: 'LAB202612091234',
        patient_ref: 'TESTP0001',
        patient_name: '张某某',
      });
      expect('patient_ref' in cleaned).toBe(false);
      expect('patient_name' in cleaned).toBe(false);
      expect(cleaned.specimen_no).toBe('LAB202612091234');
    });

    it('运行日志：声明了患者标识值就按值隐去（厂商告警里回显的那种）', () => {
      const root = newRoot();
      const logger = new RunLogger({ rootDir: root, clock: () => NOW });

      logger.error({
        event: 'outbound.failed',
        run_id: 'RUN-PRIV-6',
        specimen_no: 'LAB202612091234',
        evidence_span: 'E-104 通信中断，关联 TESTP0001 的标本',
        message: '写回失败',
        patient_values: ['TESTP0001'],
      });

      const raw = readFileSync(logger.filePath, 'utf8');
      expect(raw).not.toContain('TESTP0001');
      expect(raw).toContain('（患者标识已隐去）');
    });
  });

  describe('五、这条回归挂在全量测试套件里', () => {
    it('vitest 的 include 规则覆盖本文件（改了 include 就会当场暴露）', () => {
      const config = readFileSync(join(PROJECT_ROOT, 'vitest.config.ts'), 'utf8');
      const match = config.match(/include:\s*\[([^\]]+)\]/);
      expect(match, 'vitest.config.ts 里找不到 include 规则').not.toBeNull();

      const patterns = (match as RegExpMatchArray)[1]
        .split(',')
        .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
        .filter((item) => item.length > 0);
      expect(patterns.length).toBeGreaterThan(0);

      const target = 'tests/unit/privacy.test.ts';
      const covered = patterns.some((pattern) => globMatches(pattern, target));
      expect(covered, `本文件不在 vitest 的 include 范围里（${patterns.join('、')}）`).toBe(true);
    });
  });
});

/** 极简 glob 匹配：只支持 `**` 与 `*`（够用来核对 vitest 的 include 规则） */
function globMatches(pattern: string, filePath: string): boolean {
  const parts = pattern.split('**').map((part) =>
    part
      .split('*')
      .map((chunk) => chunk.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
      .join('[^/]*'),
  );
  return new RegExp(`^${parts.join('.*')}$`).test(filePath);
}
