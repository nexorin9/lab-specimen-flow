import { describe, expect, it } from 'vitest';

import {
  buildViewQuery,
  checkColumnMapping,
  DEFAULT_SQL_VIEW,
  DEFAULT_VIEW_COLUMN_MAP,
  HisSqlOrdersClient,
} from '../../src/adapters/his/orders-sql.ts';
import {
  assertReadOnlySql,
  classifySqlError,
  DRIVER_MISSING_HINT,
  loadOracleDriver,
  OracleThinExecutor,
  SqlConnectionError,
  SqlDriverMissingError,
  SqlSafetyError,
  type OracleDriverLike,
  type SqlExecutor,
  type SqlQuery,
  type SqlResultSet,
} from '../../src/adapters/his/sql-executor.ts';
import {
  ambiguitySummary,
  bindWithHisOrders,
  isHisUnavailableCode,
} from '../../src/binding/his-bridge.ts';
import { ERROR_CODES, HIS_SQL_ERROR_CODES } from '../../src/core/codes.ts';
import { advanceState } from '../../src/engine/state-machine.ts';
import type { RunState, SpecimenRun } from '../../src/core/types.ts';

/**
 * HIS / LIS 只读数据库视图测试（取数适配层 · 形态 C2，任务 26）。
 *
 * 覆盖现场真实会遇到的六类故障 + 五条纪律：
 *   连接失败 / 视图不存在或列改名 / 只读账号权限不足 / 库字符集非 UTF-8 /
 *   查回多行（歧义）/ 驱动没装；
 *   纪律：参数绑定传参绝不拼串、恒为 SELECT 只读、列名按映射差集报错、
 *   失败可归类（不静默变成「绑定不上」）、歧义即拒判不回写。
 *
 * 替身只在测试数据层：`SqlExecutor` 替身覆盖「SQL 模板 + 绑定参数 + 结果集映射」，
 * 另有**注入式 Oracle 驱动替身**跑通参考实现的真实调用链（绑定参数怎么传给驱动）。
 *
 * 真实院内 Oracle 视图本轮**未实连**：这里验证的是协议实现自洽与错误语义，
 * 不是端点可达性。缺驱动时的行为单独有断言（不静默失败）。
 */

const REPORT = {
  specimen_no: 'SP-20261209-0007',
  order_no: 'ORD-20261209-0007',
  patient_ref: 'PID-9999',
  bed_no: '',
  test_code: 'K',
};

/** 造一条运行（只为喂状态机） */
function makeRun(state: RunState): SpecimenRun {
  return {
    run_id: 'run-his-sql-0001',
    specimen_no: 'SP-20261209-0007',
    order_no: 'ORD-20261209-0007',
    patient_ref: 'PID-9999',
    analyzer_id: 'BC-6800',
    test_code: 'K',
    result_value: '5.4',
    unit: 'mmol/L',
    ref_range: '3.9-6.1',
    abnormal_flag: 'H',
    result_status: 'F',
    sampled_at: '2026-12-09T08:55:00Z',
    reported_at: '2026-12-09T09:41:00Z',
    result_version: 'v1',
    state,
    attempts: 0,
    timestamps: { queued_at: '2026-12-09T08:55:00Z', started_at: null, ended_at: null },
    steps: [],
    source: { source_kind: 'his_sql', source_ref: 'V_LAB_ORDER', source_line_ref: 0 },
  };
}

interface FakeOptions {
  /** 返回的结果集 */
  result?: SqlResultSet;
  /** 直接抛错（模拟驱动报错） */
  throwWith?: unknown;
}

/** 测试替身：记录每次执行的 SQL 与绑定参数 */
function fakeExecutor(options: FakeOptions): { executor: SqlExecutor; calls: SqlQuery[] } {
  const calls: SqlQuery[] = [];
  const executor: SqlExecutor = {
    dialect: 'fake',
    async execute(query: SqlQuery): Promise<SqlResultSet> {
      calls.push(query);
      if (options.throwWith !== undefined) throw options.throwWith;
      return options.result ?? { columns: [], rows: [] };
    },
    async close(): Promise<void> {
      /* 测试替身没有真实连接 */
    },
  };
  return { executor, calls };
}

/** 一张标准视图结果集 */
function viewResultSet(rows: Record<string, unknown>[], columns?: string[]): SqlResultSet {
  return {
    columns: columns ?? ['SPECIMEN_NO', 'ORDER_NO', 'PATIENT_REF', 'ITEM_CODES'],
    rows,
  };
}

/** 注入式 Oracle 驱动替身：验证参考实现的真实调用链 */
function fakeOracleDriver(): {
  driver: OracleDriverLike;
  calls: { sql: string; binds: unknown }[];
} {
  const calls: { sql: string; binds: unknown }[] = [];
  const driver: OracleDriverLike = {
    async getConnection() {
      return {
        async execute(sql: string, binds: unknown) {
          calls.push({ sql, binds });
          return {
            metaData: [{ name: 'SPECIMEN_NO' }, { name: 'APPLY_NO' }],
            rows: [['SP-20261209-0007', 'ORD-20261209-0007']],
          };
        },
        async close(): Promise<void> {
          /* 测试替身没有真实连接 */
        },
      };
    },
  };
  return { driver, calls };
}

describe('只读视图查询 · 正常路径', () => {
  it('查回一条申请单：字段逐项可查，列映射写进结果', async () => {
    const { executor, calls } = fakeExecutor({
      result: viewResultSet([
        { SPECIMEN_NO: 'SP-20261209-0007', ORDER_NO: 'ORD-20261209-0007', PATIENT_REF: 'PID-9999', ITEM_CODES: 'K,NA' },
      ]),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(true);
    expect(result.candidate_count).toBe(1);
    expect(result.ambiguous).toBe(false);
    expect(result.error_code).toBeNull();
    expect(result.rows[0]).toEqual({
      specimen_no: 'SP-20261209-0007',
      order_no: 'ORD-20261209-0007',
      patient_ref: 'PID-9999',
      // 申请单上的项目列按需在 LAB_SQL_COLUMNS 里映射；默认映射不含它，所以这里拿不到
      test_codes: [],
    });
    expect(result.view).toBe(DEFAULT_SQL_VIEW);
    expect(result.columns_source).toBe('default');
    expect(result.columns_used).toEqual({
      SPECIMEN_NO: 'specimen_no',
      ORDER_NO: 'order_no',
      PATIENT_REF: 'patient_ref',
    });
    expect(calls).toHaveLength(1);
  });

  it('SQL 模板里只有占位符：标本号走绑定参数，不进 SQL 文本', async () => {
    const { executor, calls } = fakeExecutor({ result: viewResultSet([]) });
    const client = new HisSqlOrdersClient({ executor });

    await client.fetchOrders('SP-20261209-0007');

    const sql = calls[0].sql;
    expect(sql).toContain(':specimen_no');
    expect(sql).not.toContain('SP-20261209-0007');
    expect(calls[0].binds).toEqual([{ name: 'specimen_no', value: 'SP-20261209-0007' }]);
  });

  it('注入样例串不生效：SQL 里没有注入串，值按绑定参数原样带下去', async () => {
    const { executor, calls } = fakeExecutor({ result: viewResultSet([]) });
    const client = new HisSqlOrdersClient({ executor });
    const injection = "SP-0001' OR '1'='1";

    await client.fetchOrders(injection);

    expect(calls[0].sql).not.toContain(injection);
    expect(calls[0].sql).not.toMatch(/'\s*OR\s*'/i);
    expect(calls[0].sql).not.toContain("'1'='1'");
    expect(calls[0].binds[0].value).toBe(injection);
  });

  it('按 LAB_SQL_COLUMNS 映射时列映射来源标成 config，视图名可覆盖', async () => {
    const { executor, calls } = fakeExecutor({
      result: viewResultSet(
        [{ BARCODE: 'SP-20261209-0007', APPLY: 'ORD-20261209-0007', ITEMS: 'K,NA' }],
        ['BARCODE', 'APPLY', 'ITEMS'],
      ),
    });
    const client = new HisSqlOrdersClient({
      executor,
      view: 'V_LAB_ORDER_NEW',
      columns: { BARCODE: 'specimen_no', APPLY: 'order_no', ITEMS: 'test_codes' },
    });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.columns_source).toBe('config');
    expect(result.view).toBe('V_LAB_ORDER_NEW');
    expect(result.columns_used).toEqual({
      BARCODE: 'specimen_no',
      APPLY: 'order_no',
      ITEMS: 'test_codes',
    });
    expect(calls[0].sql).toContain('"BARCODE"');
    expect(calls[0].sql).toContain('FROM "V_LAB_ORDER_NEW"');
    expect(result.rows[0].specimen_no).toBe('SP-20261209-0007');
    expect(result.rows[0].order_no).toBe('ORD-20261209-0007');
    // 项目列按需映射：映射了就能拿到申请单上的项目清单
    expect(result.rows[0].test_codes).toEqual(['K', 'NA']);
  });
});

describe('只读视图查询 · 失败路径分类', () => {
  it('视图不存在：ORA-00942 → VIEW_NOT_FOUND', async () => {
    const { executor } = fakeExecutor({
      throwWith: Object.assign(new Error('ORA-00942: table or view does not exist'), { code: 'ORA-00942' }),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.VIEW_NOT_FOUND);
    expect(result.error_class).toBe('schema');
    expect(result.reason).toContain('视图');
    expect(result.reason).toContain('未走通 HIS 侧核对');
  });

  it('列改名：ORA-00904 → COLUMN_MISSING 并列出缺失列名', async () => {
    const { executor } = fakeExecutor({
      throwWith: Object.assign(new Error('ORA-00904: "SPECIMEN_NO": invalid identifier'), { code: 'ORA-00904' }),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.COLUMN_MISSING);
    expect(result.evidence_span).toContain('SPECIMEN_NO');
    expect(result.evidence_span).toContain('不猜列');
  });

  it('只读账号权限不足：ORA-01031 → PERMISSION_DENIED', async () => {
    const { executor } = fakeExecutor({
      throwWith: Object.assign(new Error('ORA-01031: insufficient privileges'), { code: 'ORA-01031' }),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.PERMISSION_DENIED);
    expect(result.error_class).toBe('permission');
    expect(result.reason).toContain('权限');
  });

  it('连接失败：ECONNREFUSED → NETWORK_ERROR', async () => {
    const { executor } = fakeExecutor({
      throwWith: Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:1521'), { code: 'ECONNREFUSED' }),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.NETWORK_ERROR);
    expect(result.error_class).toBe('network');
  });

  it('查询超时：ETIMEDOUT → TIMEOUT', async () => {
    const { executor } = fakeExecutor({
      throwWith: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.TIMEOUT);
    expect(result.error_class).toBe('timeout');
  });

  it('库字符集非 UTF-8：ORA-01790 → CHARSET_MISMATCH', async () => {
    const { executor } = fakeExecutor({
      throwWith: Object.assign(new Error('ORA-01790: invalid character value'), { code: 'ORA-01790' }),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.CHARSET_MISMATCH);
    expect(result.error_class).toBe('charset');
    expect(result.reason).toContain('字符集');
  });

  it('结果集缺列：报差集，不静默置空', async () => {
    const { executor } = fakeExecutor({
      result: viewResultSet([{ SPECIMEN_NO: 'SP-20261209-0007' }], ['SPECIMEN_NO']),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.COLUMN_MISSING);
    expect(result.evidence_span).toContain('ORDER_NO');
    expect(result.evidence_span).toContain('PATIENT_REF');
  });

  it('缺驱动：SQL_DRIVER_MISSING，并提示改用 HTTP 协议（不静默失败）', async () => {
    const { executor } = fakeExecutor({
      throwWith: new SqlDriverMissingError(`未安装数据库驱动 oracledb：${DRIVER_MISSING_HINT}`),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.DRIVER_MISSING);
    expect(result.error_code).toBe('SQL_DRIVER_MISSING');
    expect(result.reason).toContain(DRIVER_MISSING_HINT);
  });

  it('每次失败都留痕：错误码 + 证据句落回调，凭据不进证据句', async () => {
    const entries: { error_code: string; evidence_span: string }[] = [];
    const { executor } = fakeExecutor({
      throwWith: Object.assign(new Error('ORA-01031: insufficient privileges'), { code: 'ORA-01031' }),
    });
    const client = new HisSqlOrdersClient({
      executor,
      onFailure: (entry) => entries.push({ error_code: entry.error_code, evidence_span: entry.evidence_span }),
    });

    await client.fetchOrders('SP-20261209-0007');

    expect(entries).toHaveLength(1);
    expect(entries[0].error_code).toBe(HIS_SQL_ERROR_CODES.PERMISSION_DENIED);
    expect(entries[0].evidence_span).toContain('ORA-01031');
  });
});

describe('只读纪律', () => {
  it('写语句一律被拒：UPDATE / DELETE / DROP / MERGE', () => {
    for (const sql of [
      'UPDATE V_LAB_ORDER SET APPLY_NO = \'X\'',
      'DELETE FROM V_LAB_ORDER',
      'DROP TABLE V_LAB_ORDER',
      'MERGE INTO V_LAB_ORDER USING DUAL ON (1=1)',
    ]) {
      expect(() => assertReadOnlySql(sql)).toThrowError(SqlSafetyError);
    }
  });

  it('分号拼接的多语句被拒，FOR UPDATE 加锁被拒', () => {
    expect(() => assertReadOnlySql('SELECT 1 FROM DUAL; DROP TABLE X')).toThrowError(SqlSafetyError);
    expect(() => assertReadOnlySql('SELECT * FROM V_LAB_ORDER FOR UPDATE')).toThrowError(SqlSafetyError);
  });

  it('注释与字面量里的关键字不误判：SELECT 仍放行', () => {
    expect(() => assertReadOnlySql('SELECT "UPDATE_TIME" FROM V_LAB_ORDER -- 删除旧数据')).not.toThrow();
    expect(() => assertReadOnlySql("SELECT * FROM V_LAB_ORDER WHERE NOTE = 'delete me'")).not.toThrow();
  });

  it('Oracle 参考实现自己也会过只读闸门：传 UPDATE 直接抛', async () => {
    const { driver } = fakeOracleDriver();
    const executor = await OracleThinExecutor.create({
      connectString: '10.0.0.7:1521/ORCL',
      user: 'lab_ro',
      password: 'secret',
      driver,
    });

    await expect(
      executor.execute({ sql: 'DELETE FROM V_LAB_ORDER', binds: [], purpose: '测试' }),
    ).rejects.toThrowError(SqlSafetyError);
  });

  it('客户端不提供写语句入口：公开方法里没有「执行任意 SQL」的口子', () => {
    const { executor } = fakeExecutor({ result: viewResultSet([]) });
    const client = new HisSqlOrdersClient({ executor });

    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(client)).filter(
      (name) => name !== 'constructor',
    );
    // 唯一对外的入口是「按标本号查申请单」；没有任何 execute / query / run 之类的通用出口
    expect(methods.filter((name) => /exec|query|run|sql|statement/i.test(name))).toEqual([]);
    expect(methods).toContain('fetchOrders');
  });
});

describe('歧义与拒判', () => {
  it('查回多张申请单：判歧义、候选数如实带出，不进回传队列', async () => {
    const { executor } = fakeExecutor({
      result: viewResultSet([
        { SPECIMEN_NO: 'SP-20261209-0007', ORDER_NO: 'ORD-A', PATIENT_REF: 'PID-9999' },
        { SPECIMEN_NO: 'SP-20261209-0007', ORDER_NO: 'ORD-B', PATIENT_REF: 'PID-9999' },
      ]),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');
    expect(result.ambiguous).toBe(true);
    expect(result.candidate_count).toBe(2);
    expect(result.distinct_order_count).toBe(2);
    expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.ROWS_AMBIGUOUS);

    const outcome = bindWithHisOrders(REPORT, result);
    expect(outcome.status).toBe('ambiguous');
    expect(outcome.binding?.error_code).toBe(ERROR_CODES.BIND_ORDER_AMBIGUOUS);
    expect(outcome.candidate_count).toBe(2);
    expect(ambiguitySummary(outcome)).toContain('2 条候选');

    // 状态机那道门禁据此拒绝放行：歧义不进回传队列
    const run = makeRun('结果已产出');
    expect(() =>
      advanceState(run, '回传中', { actor: 'program', result_status: 'F', binding: outcome.guard }),
    ).toThrowError(/绑定歧义/);
    expect(run.state).toBe('结果已产出');
  });

  it('完全重复的行合并一次，不算歧义', async () => {
    const row = { SPECIMEN_NO: 'SP-20261209-0007', ORDER_NO: 'ORD-A', PATIENT_REF: 'PID-9999' };
    const { executor } = fakeExecutor({ result: viewResultSet([row, { ...row }]) });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.candidate_count).toBe(1);
    expect(result.merged_duplicates).toBe(1);
    expect(result.ambiguous).toBe(false);
  });

  it('字符串域比对：视图把前导零吃掉（SP-12 ≠ SP-0012）判不匹配但留痕', async () => {
    const { executor } = fakeExecutor({
      result: viewResultSet([{ SPECIMEN_NO: 'SP-12', ORDER_NO: 'ORD-A', PATIENT_REF: 'PID-9999' }]),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-0012');

    expect(result.candidate_count).toBe(0);
    expect(result.mismatched_rows).toHaveLength(1);
    expect(result.mismatched_rows[0].reason).toContain('绝不按数值比较');
  });

  it('取数失败（权限被收权）：结论是「取数不可用」，绝不静默变成「绑定不上」', async () => {
    const { executor } = fakeExecutor({
      throwWith: Object.assign(new Error('ORA-01031: insufficient privileges'), { code: 'ORA-01031' }),
    });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');
    const outcome = bindWithHisOrders(REPORT, result);

    expect(outcome.status).toBe('unavailable');
    expect(outcome.binding).toBeNull();
    expect(outcome.his_queried).toBe(false);
    expect(outcome.error_code).toBe(HIS_SQL_ERROR_CODES.PERMISSION_DENIED);
    expect(isHisUnavailableCode(outcome.error_code)).toBe(true);
    expect(outcome.guard).toBe('absent');
  });

  it('查回 0 行：结论是「查无此单」，与取数失败分得开', async () => {
    const { executor } = fakeExecutor({ result: viewResultSet([]) });
    const client = new HisSqlOrdersClient({ executor });

    const result = await client.fetchOrders('SP-20261209-0007');
    const outcome = bindWithHisOrders(REPORT, result);

    expect(result.ok).toBe(true);
    expect(result.candidate_count).toBe(0);
    expect(outcome.status).toBe('not_found');
    expect(outcome.his_queried).toBe(true);
    expect(isHisUnavailableCode(outcome.error_code)).toBe(false);
  });
});

describe('列名映射校验', () => {
  it('映射里含未知标准列：报不合法并点名', () => {
    const check = checkColumnMapping({ SPECIMEN_NO: 'specimen_no', APPLY_NO: 'order_id' });
    expect(check.ok).toBe(false);
    if (check.ok) throw new Error('不该通过');
    expect(check.offending.join('；')).toContain('APPLY_NO');
    expect(check.reason).toContain('视图列名→内部标准列');
  });

  it('同一个标准列被映射两次：报不合法', () => {
    const check = checkColumnMapping({ SPECIMEN_NO: 'specimen_no', BARCODE: 'specimen_no' });
    expect(check.ok).toBe(false);
    if (check.ok) throw new Error('不该通过');
    expect(check.offending.join('；')).toContain('只能有一个来源');
  });

  it('映射里没有 specimen_no：报不合法（没法按标本号查）', () => {
    const check = checkColumnMapping({ APPLY_NO: 'order_no' });
    expect(check.ok).toBe(false);
    if (check.ok) throw new Error('不该通过');
    expect(check.reason).toContain('specimen_no');
  });

  it('不配映射时按视图公开列名走，并标出来源是 default', () => {
    const check = checkColumnMapping(undefined);
    expect(check.ok).toBe(true);
    if (!check.ok) throw new Error('不该失败');
    expect(check.source).toBe('default');
    expect(check.mappings.map((item) => item.standard_column)).toEqual([
      'specimen_no',
      'order_no',
      'patient_ref',
    ]);
    expect(Object.keys(DEFAULT_VIEW_COLUMN_MAP)).toContain('SPECIMEN_NO');
  });

  it('映射不合法时客户端直接报配置错，不去连库', async () => {
    const { executor, calls } = fakeExecutor({ result: viewResultSet([]) });
    const client = new HisSqlOrdersClient({ executor, columns: { APPLY_NO: 'order_no' } });

    const result = await client.fetchOrders('SP-20261209-0007');

    expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.CONFIG_MISSING);
    expect(calls).toHaveLength(0);
  });
});

describe('Oracle thin 参考实现（注入式驱动替身）', () => {
  it('绑定参数按名传给驱动：SQL 里是占位符，值不进 SQL 文本', async () => {
    const { driver, calls } = fakeOracleDriver();
    const executor = await OracleThinExecutor.create({
      connectString: '10.0.0.7:1521/ORCL',
      user: 'lab_ro',
      password: 'secret',
      driver,
    });

    await executor.execute({
      sql: 'SELECT "SPECIMEN_NO" FROM "V_LAB_ORDER" WHERE "SPECIMEN_NO" = :specimen_no',
      binds: [{ name: 'specimen_no', value: 'SP-20261209-0007' }],
      purpose: '按标本号查申请单',
    });

    expect(calls[0].sql).toContain(':specimen_no');
    expect(calls[0].sql).not.toContain('SP-20261209-0007');
    expect(calls[0].binds).toEqual({ specimen_no: 'SP-20261209-0007' });
  });

  it('结果集按 metaData 列名还原成对象行', async () => {
    const { driver } = fakeOracleDriver();
    const executor = await OracleThinExecutor.create({
      connectString: '10.0.0.7:1521/ORCL',
      user: 'lab_ro',
      driver,
    });

    const result = await executor.execute({
      sql: 'SELECT "SPECIMEN_NO", "APPLY_NO" FROM "V_LAB_ORDER" WHERE "SPECIMEN_NO" = :specimen_no',
      binds: [{ name: 'specimen_no', value: 'SP-20261209-0007' }],
      purpose: '按标本号查申请单',
    });

    expect(result.columns).toEqual(['SPECIMEN_NO', 'APPLY_NO']);
    expect(result.rows[0]).toEqual({ SPECIMEN_NO: 'SP-20261209-0007', APPLY_NO: 'ORD-20261209-0007' });
  });

  it('驱动没装时 create 抛 SQL_DRIVER_MISSING，提示改用 HTTP 协议', async () => {
    await expect(
      loadOracleDriver('oracledb-not-installed-for-sure'),
    ).rejects.toThrowError(SqlDriverMissingError);

    let caught: unknown;
    try {
      await loadOracleDriver('oracledb-not-installed-for-sure');
    } catch (error) {
      caught = error;
    }
    expect((caught as SqlDriverMissingError).code).toBe('SQL_DRIVER_MISSING');
    expect((caught as SqlDriverMissingError).message).toContain(DRIVER_MISSING_HINT);
  });

  it('错误归类：同一个错落到同一个码，分类顺序不被网络错盖掉', () => {
    const permission = classifySqlError(
      Object.assign(new Error('ORA-01031: insufficient privileges'), { code: 'ORA-01031' }),
    );
    expect(permission.code).toBe(HIS_SQL_ERROR_CODES.PERMISSION_DENIED);
    expect(permission.error_class).toBe('permission');

    const network = classifySqlError(
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:1521'), { code: 'ECONNREFUSED' }),
    );
    expect(network.code).toBe(HIS_SQL_ERROR_CODES.NETWORK_ERROR);

    // 兜底：结构不认识的错也要落到稳定码，不能是 undefined
    const unknown = classifySqlError(new Error('说不清是什么错'));
    expect(unknown.code).toBe(HIS_SQL_ERROR_CODES.RESPONSE_INVALID);
    expect(unknown.error_class).toBe('protocol');

    // 凭据没给是「改配置」，不是「连不上」
    const noCredential = classifySqlError(Object.assign(new Error('NJS-101: no credentials specified'), { code: 'NJS-101' }));
    expect(noCredential.code).toBe(HIS_SQL_ERROR_CODES.CONFIG_MISSING);
    expect(noCredential.error_class).toBe('config');

    // 连接阶段的错已被归好类，再归一次不跑偏
    const wrapped = classifySqlError(new SqlConnectionError(network));
    expect(wrapped.code).toBe(HIS_SQL_ERROR_CODES.NETWORK_ERROR);
    expect(wrapped.evidence_span).toBe(network.evidence_span);
  });

  it('连接阶段失败被归成 SqlConnectionError：调用方拿到的是结论而不是驱动堆栈', async () => {
    const driver: OracleDriverLike = {
      async getConnection() {
        throw Object.assign(new Error('NJS-503: connection could not be established'), { code: 'NJS-503' });
      },
    };

    let caught: unknown;
    try {
      await OracleThinExecutor.create({ connectString: '127.0.0.1:1/ORCL', user: 'lab_ro', driver });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(SqlConnectionError);
    expect((caught as SqlConnectionError).code).toBe(HIS_SQL_ERROR_CODES.NETWORK_ERROR);
    expect((caught as SqlConnectionError).error_class).toBe('network');
    expect((caught as SqlConnectionError).evidence_span).toContain('连不上数据库');
  });
});

describe('SQL 模板拼装', () => {
  it('模板是 SELECT、视图名带引号、过滤列取标本号那一列', () => {
    const mapping = checkColumnMapping({ BARCODE: 'specimen_no', APPLY: 'order_no' });
    if (!mapping.ok) throw new Error('不该失败');

    const query = buildViewQuery('V_LAB_ORDER', mapping.mappings, 'SP-20261209-0007');

    expect(query.sql.trim().startsWith('SELECT')).toBe(true);
    expect(query.sql).toContain('FROM "V_LAB_ORDER"');
    expect(query.sql).toContain('WHERE "BARCODE" = :specimen_no');
    expect(query.binds).toEqual([{ name: 'specimen_no', value: 'SP-20261209-0007' }]);
  });
});

/**
 * 真驱动路径（`oracledb` thin 模式，装了才跑）。
 *
 * 驱动在 `optionalDependencies` 里：装不上不阻断安装，但**用到视图协议时必须明确报
 * 「视图协议不可用，请改用 HTTP 协议」**，绝不静默失败。
 * 这一节验证的是**真驱动**的加载与真错误的归类，不是替身。
 */
const realDriverAvailable = await loadOracleDriver('oracledb')
  .then(() => true)
  .catch(() => false);

describe.skipIf(!realDriverAvailable)('Oracle thin 真驱动（非替身）', () => {
  it('真驱动能加载：getConnection 接口在', async () => {
    const driver = await loadOracleDriver('oracledb');
    expect(typeof driver.getConnection).toBe('function');
  });

  it('真驱动连不上时的错误被归成网络错，不是静默失败', async () => {
    let caught: unknown;
    try {
      await OracleThinExecutor.create({
        connectString: '127.0.0.1:1/ORCL',
        user: 'lab_ro',
        password: 'not-a-real-password',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();

    const classified = classifySqlError(caught);
    expect(classified.code).toBe(HIS_SQL_ERROR_CODES.NETWORK_ERROR);
    expect(classified.error_class).toBe('network');
    expect(classified.evidence_span).toContain('连不上数据库');
  });

  it('真驱动 + 视图查询：连不上时报网络错，状态不变、不静默标成功', async () => {
    let executor: OracleThinExecutor | null = null;
    try {
      executor = await OracleThinExecutor.create({
        connectString: '127.0.0.1:1/ORCL',
        user: 'lab_ro',
        password: 'not-a-real-password',
      });
    } catch {
      executor = null;
    }
    if (!executor) {
      // 连不上时执行器构造就失败，客户端层同样会拿到网络错（上面一条已覆盖）
      const classified = classifySqlError(new Error('NJS-503: connection could not be established'));
      expect(classified.code).toBe(HIS_SQL_ERROR_CODES.NETWORK_ERROR);
      return;
    }

    const client = new HisSqlOrdersClient({ executor });
    const result = await client.fetchOrders('SP-20261209-0007');
    expect(result.ok).toBe(false);
    expect(result.error_code).toBe(HIS_SQL_ERROR_CODES.NETWORK_ERROR);
    expect(result.candidate_count).toBe(0);
  });
});
