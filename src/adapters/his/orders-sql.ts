import {
  HIS_SQL_ERROR_CODES,
  HIS_SQL_ERROR_CODE_META,
  missingSqlColumnsReason,
  type HisSqlErrorClass,
  type HisSqlErrorCode,
} from '../../core/codes.ts';
import { matchHisOrderRows, type HisMismatchedRow, type HisOrderRow, type HisSkippedRow } from './orders-rows.ts';
import {
  assertReadOnlySql,
  classifySqlError,
  DRIVER_MISSING_HINT,
  truncateSqlEvidence,
  type SqlBind,
  type SqlExecutor,
  type SqlQuery,
  type SqlResultSet,
} from './sql-executor.ts';

/**
 * HIS / LIS 只读数据库视图查询（取数适配层 · 形态 C2）。
 *
 * 为什么要有这一路：**不少院内 HIS 只给信息科一个只读账号 + 一个视图，不开 HTTP 接口**。
 * 只做 HTTP 协议，这条接缝在真实院内就是断的 —— 标本绑不上，
 * 而界面只显示「绑定不上」，没人知道其实是协议没打通。
 *
 * 所以形态 C 与形态 C2 是**同一条查询的两套协议**：
 * - C：HTTP 只读查询（院内有接口时优先，好接）；
 * - C2：只读数据库视图（只有账号 + 视图时走这里）。
 *
 * 两者产出**同一份申请单行结构**（`orders-rows.ts` 一份实现），
 * 于是三元绑定层、状态机门禁、异常清单**完全复用**，不因换了协议就换一套判法。
 *
 * 这一路的五条纪律：
 *
 * 1. **参数绑定传参，绝不拼串** —— 标本号是条码，里面出现引号是迟早的事；
 *    拼串等于把只读账号之外的东西一起交出去。
 * 2. **恒为 SELECT，只读纪律在代码层** —— 非查询语句一律拒绝（`sql-executor.ts` 的闸门）。
 * 3. **列名按 `LAB_SQL_COLUMNS` 映射，缺列报差集** —— 视图列名随 HIS 版本改名，
 *    「猜一个列名」会把 NULL 当成真值，比报错更危险。
 * 4. **失败必须分类** —— 账号被收权、视图改名、字符集错位、连不上，
 *    四种错误的处置人不同（信息科 / 信息科 / 信息科 / 信息科，but 优先级与时限不同），
 *    混成一句「查询失败」，现场就只能靠猜。
 * 5. **歧义即拒判** —— 查回多张申请单，绝不自动取第一条（由绑定层裁决）。
 */

/** 默认视图名（`LAB_SQL_VIEW` 未配时用这个） */
export const DEFAULT_SQL_VIEW = 'V_LAB_ORDER';

/** 内部标准列（视图列最终要落到这几个标准列上） */
export const STANDARD_COLUMNS = ['specimen_no', 'order_no', 'patient_ref', 'test_codes'] as const;
export type StandardColumn = (typeof STANDARD_COLUMNS)[number];

/**
 * 默认视图列名映射。
 *
 * 这是**院内 `V_LAB_ORDER` 视图的公开列名**（见 `docs/his-sql-interface.md`
 * 与 `.env.example` 的 `LAB_SQL_COLUMNS` 示例），不是「猜」：
 * 视图的列名是视图定义的一部分，改名时信息科会同步改 `LAB_SQL_COLUMNS`，
 * 而不是让程序去试探。
 *
 * 默认只承诺三列（标本号 / 申请单号 / 患者标识）——
 * 少一列都不该（患者标识是身份查对的第二种方式）；
 * **申请单上的项目列（`ITEM_CODES`）按需在 `LAB_SQL_COLUMNS` 里加**，
 * 没加就拿不到项目清单（与 HTTP 路径「HIS 没回项目清单」同一口径）。
 */
export const DEFAULT_VIEW_COLUMN_MAP: Record<string, StandardColumn> = {
  SPECIMEN_NO: 'specimen_no',
  ORDER_NO: 'order_no',
  PATIENT_REF: 'patient_ref',
};

/** 一条视图列映射（视图列名 → 内部标准列） */
export interface ViewColumnMapping {
  /** 视图列名（查询里带双引号，原样） */
  view_column: string;
  /** 内部标准列 */
  standard_column: StandardColumn;
}

/** 映射校验结果 */
export type ColumnMappingCheck =
  | { ok: true; mappings: ViewColumnMapping[]; source: 'config' | 'default' }
  | { ok: false; reason: string; offending: string[] };

/**
 * 校验 `LAB_SQL_COLUMNS` 映射。
 *
 * 方向是**「视图列名 → 内部标准列」**（与 `.env.example` 的写法一致）：
 * `{"SPECIMEN_NO":"specimen_no","APPLY_NO":"order_no"}`。
 *
 * 校验三件事，任一不满足就报明确错误（不猜、不静默置空）：
 * 1. 值必须是已知标准列；
 * 2. 同一个标准列不能映射两次（否则一条数据有两个来源，说不清听谁的）；
 * 3. 必须有 `specimen_no`（没有它就没法按标本号查）。
 */
export function checkColumnMapping(columns: Record<string, string> | undefined): ColumnMappingCheck {
  const entries = Object.entries(columns ?? {});
  const source: 'config' | 'default' = entries.length > 0 ? 'config' : 'default';
  const raw = entries.length > 0 ? entries : Object.entries(DEFAULT_VIEW_COLUMN_MAP);

  const mappings: ViewColumnMapping[] = [];
  const offending: string[] = [];
  const used = new Map<StandardColumn, string>();

  for (const [viewColumn, standardColumn] of raw) {
    const view = viewColumn.trim();
    const standard = String(standardColumn).trim();
    if (view === '') {
      offending.push('（空列名）');
      continue;
    }
    if (!(STANDARD_COLUMNS as readonly string[]).includes(standard)) {
      offending.push(`${view}→${standard}（未知标准列，须为 ${STANDARD_COLUMNS.join(' / ')} 之一）`);
      continue;
    }
    const previous = used.get(standard as StandardColumn);
    if (previous !== undefined) {
      offending.push(`${view}→${standard}（标准列 ${standard} 已被 ${previous} 占用，一列只能有一个来源）`);
      continue;
    }
    used.set(standard as StandardColumn, view);
    mappings.push({ view_column: view, standard_column: standard as StandardColumn });
  }

  if (offending.length > 0) {
    return {
      ok: false,
      reason: `LAB_SQL_COLUMNS 映射不合法：${offending.join('；')}。须写成「视图列名→内部标准列」，例如 {"SPECIMEN_NO":"specimen_no"}`,
      offending,
    };
  }

  if (!used.has('specimen_no')) {
    return {
      ok: false,
      reason: 'LAB_SQL_COLUMNS 映射里没有 specimen_no，无法按标本号查申请单',
      offending: ['specimen_no'],
    };
  }

  return { ok: true, mappings, source };
}

/**
 * 拼出只读视图查询。
 *
 * SQL 模板里**只有占位符**，没有标本号字面量 —— 这是参数绑定的硬证据。
 */
export function buildViewQuery(
  view: string,
  mappings: readonly ViewColumnMapping[],
  specimenNo: string,
): SqlQuery {
  const columns = mappings.map((mapping) => `"${mapping.view_column}"`).join(', ');
  const filter = mappings.find((mapping) => mapping.standard_column === 'specimen_no');
  const filterColumn = filter?.view_column ?? mappings[0].view_column;

  const sql = [
    `SELECT ${columns}`,
    `FROM "${view}"`,
    `WHERE "${filterColumn}" = :specimen_no`,
    `ORDER BY "${filterColumn}"`,
  ].join('\n');

  const binds: SqlBind[] = [{ name: 'specimen_no', value: specimenNo }];
  return { sql, binds, purpose: '按标本号查申请单' };
}

/** 一次视图查询的留痕 */
export interface HisSqlAttempt {
  /** 第几次尝试（1 基） */
  attempt: number;
  /** 这次尝试的时刻（ISO 8601） */
  at: string;
  /** 错误码；成功为 null */
  error_code: HisSqlErrorCode | null;
  /** 失败归类；成功为 null */
  error_class: HisSqlErrorClass | null;
  /** 失败证据句；成功为 null */
  evidence_span: string | null;
  /** 本次尝试耗时（毫秒） */
  waited_ms: number;
  /** 视图名（证据句里点明查的是哪张视图） */
  view: string;
}

/** 失败留痕条目（结构与运行日志字段对齐） */
export interface HisSqlFailureLogEntry {
  level: 'warn' | 'error';
  event: string;
  at: string;
  specimen_no: string;
  error_code: string;
  error_class: string;
  evidence_span: string;
  message: string;
}

/** 一次视图查询的结果 */
export interface HisSqlOrdersResult {
  /** 是否拿到可用结果集（查询本身成功即为 true） */
  ok: boolean;
  /** 协议标识（与 HTTP 路径区分开） */
  protocol: 'sql';
  /** 本次查询用的标本号（字符串域原样） */
  queried_specimen_no: string;
  /** 视图名 */
  view: string;
  /** 列映射来源：config（按 LAB_SQL_COLUMNS）/ default（按视图公开列名） */
  columns_source: 'config' | 'default';
  /** 实际生效的列映射（视图列名 → 内部标准列） */
  columns_used: Record<string, string>;
  /** 匹配上的申请单行 */
  rows: HisOrderRow[];
  /** 候选行数 */
  candidate_count: number;
  /** 是否歧义（命中多条不同申请单） */
  ambiguous: boolean;
  /** 命中的不同申请单号个数 */
  distinct_order_count: number;
  /** 字符串域不匹配的行 */
  mismatched_rows: HisMismatchedRow[];
  /** 跳过的行 */
  skipped_rows: HisSkippedRow[];
  /** 按幂等键合并掉的完全重复行数 */
  merged_duplicates: number;
  /** 最终错误码；成功为 null */
  error_code: HisSqlErrorCode | null;
  /** 最终失败归类；成功为 null */
  error_class: HisSqlErrorClass | null;
  /** 中文理由，直接进《标本流转异常清单》 */
  reason: string;
  /** 失败证据句（已脱敏截断）；成功为 null */
  evidence_span: string | null;
  /** 每次尝试的留痕 */
  attempts: HisSqlAttempt[];
  /** 告警（不构成失败） */
  warnings: string[];
  /** 实际执行的 SQL 模板（不含参数值，可贴给信息科看） */
  sql_template: string | null;
}

/** 客户端构造参数 */
export interface HisSqlOrdersClientOptions {
  /** 只读执行器（测试替身只用在这一层） */
  executor: SqlExecutor;
  /** 视图名；缺省 `V_LAB_ORDER` */
  view?: string;
  /** 列名映射（视图列名 → 内部标准列）；缺省按视图公开列名 */
  columns?: Record<string, string>;
  /** 可注入时钟 */
  clock?: () => string;
  /** 失败留痕回调（接到运行日志上） */
  onFailure?: (entry: HisSqlFailureLogEntry) => void;
}

/**
 * 只读视图申请单查询客户端。
 *
 * **不抛异常**：取数失败也是一条要人看的结果，抛出去会把整批标本打断。
 */
export class HisSqlOrdersClient {
  readonly view: string;

  private readonly executor: SqlExecutor;
  private readonly columns: Record<string, string> | undefined;
  private readonly clock: () => string;
  private readonly onFailure: ((entry: HisSqlFailureLogEntry) => void) | undefined;

  constructor(options: HisSqlOrdersClientOptions) {
    this.executor = options.executor;
    this.view = (options.view ?? DEFAULT_SQL_VIEW).trim() || DEFAULT_SQL_VIEW;
    this.columns = options.columns;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.onFailure = options.onFailure;
  }

  /**
   * 查一张标本的申请单。
   */
  async fetchOrders(specimenNo: string): Promise<HisSqlOrdersResult> {
    const queried = (specimenNo ?? '').trim();
    const attempts: HisSqlAttempt[] = [];
    const base = {
      protocol: 'sql' as const,
      queried_specimen_no: queried,
      view: this.view,
      columns_source: 'config' as 'config' | 'default',
      columns_used: {} as Record<string, string>,
      rows: [] as HisOrderRow[],
      candidate_count: 0,
      ambiguous: false,
      distinct_order_count: 0,
      mismatched_rows: [] as HisMismatchedRow[],
      skipped_rows: [] as HisSkippedRow[],
      merged_duplicates: 0,
      attempts,
      warnings: [] as string[],
      sql_template: null as string | null,
    };

    if (queried === '') {
      return this.failure(base, {
        code: HIS_SQL_ERROR_CODES.PARAM_INVALID,
        evidenceSpan: '标本号为空，无法按标本号查只读视图',
        reason: '标本号为空，无法查询只读视图（查询条件不合法）',
      });
    }

    const mapping = checkColumnMapping(this.columns);
    if (!mapping.ok) {
      return this.failure(base, {
        code: HIS_SQL_ERROR_CODES.CONFIG_MISSING,
        evidenceSpan: mapping.reason,
        reason: `${mapping.reason}；这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单`,
      });
    }

    base.columns_source = mapping.source;
    base.columns_used = Object.fromEntries(
      mapping.mappings.map((item) => [item.view_column, item.standard_column]),
    );

    const query = buildViewQuery(this.view, mapping.mappings, queried);
    base.sql_template = query.sql;

    // 只读纪律闸门在执行前再过一次：即便上层传错，代码层也不给写语句出口
    assertReadOnlySql(query.sql);

    const startedAt = Date.now();
    let resultSet: SqlResultSet;
    try {
      resultSet = await this.executor.execute(query);
    } catch (error) {
      const classified = classifySqlError(error);
      const waitedMs = Date.now() - startedAt;
      const at = this.clock();
      attempts.push({
        attempt: 1,
        at,
        error_code: classified.code,
        error_class: classified.error_class,
        evidence_span: classified.evidence_span,
        waited_ms: waitedMs,
        view: this.view,
      });
      this.reportFailure({
        level: 'error',
        event: 'his.sql.failed',
        at,
        specimen_no: queried,
        error_code: classified.code,
        error_class: classified.error_class,
        evidence_span: classified.evidence_span,
        message: `只读视图查询失败：${classified.evidence_span}`,
      });
      return this.failure(base, {
        code: classified.code,
        evidenceSpan: classified.evidence_span,
        reason: this.reasonFor(classified.code, classified.evidence_span),
      });
    }

    attempts.push({
      attempt: 1,
      at: this.clock(),
      error_code: null,
      error_class: null,
      evidence_span: null,
      waited_ms: Date.now() - startedAt,
      view: this.view,
    });

    // 结果集里没有映射要求的列 → 报差集，不静默置空
    const resultColumns = new Set(resultSet.columns.map((column) => column.toUpperCase()));
    const missing = mapping.mappings
      .filter((item) => !resultColumns.has(item.view_column.toUpperCase()))
      .map((item) => item.view_column);
    if (missing.length > 0) {
      const reason = missingSqlColumnsReason(missing);
      this.reportFailure({
        level: 'error',
        event: 'his.sql.failed',
        at: this.clock(),
        specimen_no: queried,
        error_code: HIS_SQL_ERROR_CODES.COLUMN_MISSING,
        error_class: 'schema',
        evidence_span: reason,
        message: `只读视图查询失败：${reason}`,
      });
      return this.failure(base, {
        code: HIS_SQL_ERROR_CODES.COLUMN_MISSING,
        evidenceSpan: reason,
        reason: `${reason}；这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单`,
      });
    }

    // 视图行 → 内部标准列行（视图列名 → 标准列名）
    const standardRows = resultSet.rows.map((row) => {
      const standard: Record<string, unknown> = {};
      for (const item of mapping.mappings) {
        const value = row[item.view_column] ?? row[item.view_column.toUpperCase()];
        standard[item.standard_column] = normalizeCell(value);
      }
      return standard;
    });

    // 行归一化与形态 C（HTTP）共用一份实现
    const match = matchHisOrderRows(queried, standardRows);
    base.mismatched_rows.push(...match.mismatched_rows);
    base.skipped_rows.push(...match.skipped_rows);
    base.warnings.push(...match.warnings);

    const ambiguous = match.ambiguous;
    return {
      ...base,
      ok: true,
      rows: match.rows,
      candidate_count: match.rows.length,
      ambiguous,
      distinct_order_count: match.distinct_order_count,
      merged_duplicates: match.merged_duplicates,
      error_code: ambiguous ? HIS_SQL_ERROR_CODES.ROWS_AMBIGUOUS : null,
      error_class: ambiguous ? 'data' : null,
      reason:
        match.rows.length === 0
          ? `只读视图 ${this.view} 按标本号 ${queried} 查无申请单`
          : `只读视图 ${this.view} 按标本号 ${queried} 查回 ${match.rows.length} 行申请单${
              ambiguous ? '（命中多条不同申请单，判歧义，拒判不回写）' : ''
            }`,
      evidence_span: ambiguous
        ? truncateSqlEvidence(
            `视图 ${this.view} 命中 ${match.distinct_order_count} 张不同申请单，判歧义，绝不自动取第一条`,
          )
        : null,
    };
  }

  /** 失败结果：带错误码、归类、证据句与中文理由 */
  private failure(
    base: Omit<
      HisSqlOrdersResult,
      'ok' | 'error_code' | 'error_class' | 'reason' | 'evidence_span'
    >,
    detail: { code: HisSqlErrorCode; evidenceSpan: string; reason: string },
  ): HisSqlOrdersResult {
    const meta = HIS_SQL_ERROR_CODE_META[detail.code];
    return {
      ...base,
      ok: false,
      error_code: detail.code,
      error_class: meta.error_class,
      reason: detail.reason,
      evidence_span: detail.evidenceSpan,
    };
  }

  /** 失败原因的中文说法（按码归类，各码处置口径不同） */
  private reasonFor(code: HisSqlErrorCode, evidence: string): string {
    switch (code) {
      case HIS_SQL_ERROR_CODES.DRIVER_MISSING:
        return `只读视图协议不可用（${evidence}）：${DRIVER_MISSING_HINT}；这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单`;
      case HIS_SQL_ERROR_CODES.PERMISSION_DENIED:
        return `只读账号权限不足或口令不对（${evidence}）；这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单`;
      case HIS_SQL_ERROR_CODES.VIEW_NOT_FOUND:
        return `视图 ${this.view} 不存在或已改名（${evidence}）；这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单`;
      case HIS_SQL_ERROR_CODES.COLUMN_MISSING:
        return `视图列与映射对不上（${evidence}）；这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单`;
      case HIS_SQL_ERROR_CODES.CHARSET_MISMATCH:
        return `库字符集与客户端不一致（${evidence}）；这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单`;
      case HIS_SQL_ERROR_CODES.NETWORK_ERROR:
        return `连不上数据库（${evidence}）；这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单`;
      case HIS_SQL_ERROR_CODES.TIMEOUT:
        return `只读视图查询超时（${evidence}）；这条标本的绑定**未走通 HIS 侧核对**，不等于查无此单`;
      case HIS_SQL_ERROR_CODES.WRITE_NOT_ALLOWED:
        return `代码层拒绝了非只读语句（${evidence}）：只读账号下不允许写操作`;
      default:
        return `只读视图查询失败（${code}）：${evidence}`;
    }
  }

  /** 失败留痕回调 */
  private reportFailure(entry: HisSqlFailureLogEntry): void {
    this.onFailure?.(entry);
  }
}

/**
 * 单元格取值归一：库里是 NUMBER 的，出来就是数值。
 *
 * **不做数值化比较** —— 标本号 `SP-0012` 在 NUMBER 列里出来是 `12`，
 * 转成字符串后与查询值在字符串域上不同，判不匹配（与 HTTP 路径同一口径）。
 */
function normalizeCell(value: unknown): unknown {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return String(value);
}
