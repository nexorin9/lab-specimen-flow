import {
  HIS_SQL_ERROR_CODES,
  HIS_SQL_ERROR_CODE_META,
  missingSqlColumnsReason,
  type HisSqlErrorClass,
  type HisSqlErrorCode,
} from '../../core/codes.ts';

/**
 * 只读数据库视图的执行器抽象（取数适配层 · 形态 C2 的地基）。
 *
 * 这一层存在的理由是**把「连接与错误分类」和「SQL 模板与列映射」分开**：
 *
 * - 上层（`orders-sql.ts`）只管「查哪张视图、哪些列对应哪些标准列、参数怎么绑」；
 * - 下层只管「怎么连上去、执行、拿到结果集、失败了算哪一类」。
 *
 * 分开的收益在院内很具体：**换库不必重写查询，换查询不必重写连接**。
 * 院内 HIS 有 Oracle、SQL Server、达梦、人大金仓；本轮以 **Oracle thin 模式
 * 纯 JS 驱动**作为参考实现（驱动装在 `optionalDependencies`，装不上不阻断安装），
 * 其余库只要再写一个 `SqlExecutor` 就能接上，业务层一行不动。
 *
 * 三条纪律在这一层就落地，不留给调用方自觉：
 *
 * 1. **只读纪律**：本层只接受 `SELECT`（或 `WITH ... SELECT`），
 *    任何写语句 / DDL / 多语句拼接 / `FOR UPDATE` 加锁一律拒绝并抛错。
 *    这不是「调用方记得别写」，是**代码层不提供写语句入口**。
 * 2. **参数绑定，绝不拼串**：查询值走 `binds`，SQL 模板里只有占位符。
 *    标本号是条码，里面出现引号是迟早的事 —— 拼串等于把库交出去。
 * 3. **失败必须可归类**：驱动抛什么错，得落到一个**稳定的错误码**上，
 *    否则「账号被收权」与「标本不存在」在清单里会长得一模一样。
 */

import type { RuntimeHisSql } from '../../config/runtime.ts';

/** 参数绑定值（只允许标量，禁一切拼接） */
export type SqlBindValue = string | number | null;

/** 一个绑定参数 */
export interface SqlBind {
  /** 参数名（SQL 模板里写 `:name`） */
  name: string;
  /** 参数值 */
  value: SqlBindValue;
}

/** 一条只读查询 */
export interface SqlQuery {
  /** SQL 模板（含占位符，不含字面量） */
  sql: string;
  /** 绑定参数（按序） */
  binds: readonly SqlBind[];
  /** 查询用途（证据句用，例如「按标本号查申请单」） */
  purpose: string;
}

/** 结果集 */
export interface SqlResultSet {
  /** 列名（视图列名，原样；驱动若给别名以别名为准） */
  columns: readonly string[];
  /** 行（键为列名） */
  rows: readonly Record<string, unknown>[];
}

/** 只读执行器 */
export interface SqlExecutor {
  /** 方言标识（`oracle` / 其它库自报） */
  readonly dialect: string;
  /** 执行一条**只读**查询 */
  execute(query: SqlQuery): Promise<SqlResultSet>;
  /** 关闭连接 */
  close(): Promise<void>;
}

/** 只读纪律被违反（代码层拒绝了写语句） */
export class SqlSafetyError extends Error {
  readonly code: HisSqlErrorCode = HIS_SQL_ERROR_CODES.WRITE_NOT_ALLOWED;
  readonly error_class: HisSqlErrorClass = 'safety';
  readonly evidence_span: string;

  constructor(message: string) {
    super(message);
    this.name = 'SqlSafetyError';
    this.evidence_span = message;
  }
}

/** 数据库驱动没装（视图协议不可用，请改用 HTTP 协议） */
export class SqlDriverMissingError extends Error {
  readonly code: HisSqlErrorCode = HIS_SQL_ERROR_CODES.DRIVER_MISSING;
  readonly error_class: HisSqlErrorClass = 'driver';
  readonly evidence_span: string;

  constructor(message: string) {
    super(message);
    this.name = 'SqlDriverMissingError';
    this.evidence_span = message;
  }
}

/**
 * 连接阶段失败（驱动报的网络错 / 认证错，已归类）。
 *
 * 为什么要单独一类：**连接失败发生在执行之前**，请求还没进业务层，
 * 若原样抛出，命令行会打一屏堆栈，现场看不懂「是没配还是连不上」。
 * 这里把错误码与证据句先归好，调用方直接打印。
 */
export class SqlConnectionError extends Error {
  readonly code: HisSqlErrorCode;
  readonly error_class: HisSqlErrorClass;
  readonly evidence_span: string;

  constructor(classification: SqlErrorClassification) {
    super(classification.evidence_span);
    this.name = 'SqlConnectionError';
    this.code = classification.code;
    this.error_class = classification.error_class;
    this.evidence_span = classification.evidence_span;
  }
}

/** 驱动缺位时给现场看的说法（同一句话，不因出处不同而变） */
export const DRIVER_MISSING_HINT = '视图协议不可用，请改用 HTTP 协议';

/** 不允许出现的关键字（写语句 / DDL / 事务控制） */
const FORBIDDEN_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'DROP',
  'ALTER',
  'CREATE',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'LOCK',
  'RENAME',
  'COMMENT',
  'PURGE',
  'FLASHBACK',
  'EXPLAIN',
  'EXECUTE',
  'CALL',
] as const;

/**
 * 去掉字符串字面量与注释，只留下可判定的语句骨架。
 *
 * 为什么要先剥：视图列名常写成 `"UPDATE_TIME"`，
 * 直接扫关键字会把一个纯查询判成写语句。
 */
export function stripSqlLiterals(sql: string): string {
  let out = '';
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    if (char === "'") {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === "'") {
          if (sql[index + 1] === "'") {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      out += " '' ";
      continue;
    }
    if (char === '"') {
      index += 1;
      while (index < sql.length && sql[index] !== '"') index += 1;
      index += 1;
      out += ' quoted ';
      continue;
    }
    if (char === '-' && sql[index + 1] === '-') {
      while (index < sql.length && sql[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && sql[index + 1] === '*') {
      index += 2;
      while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/**
 * 只读纪律闸门：非 `SELECT` / `WITH` 一律拒绝。
 *
 * 拒绝的四种形态：
 * 1. 不是查询（`UPDATE` / `DELETE` / `DROP` …）；
 * 2. 查询里藏着写关键字；
 * 3. `FOR UPDATE` 加锁（只读账号也不该锁行）；
 * 4. 分号拼接的多语句。
 */
export function assertReadOnlySql(sql: string): void {
  const skeleton = stripSqlLiterals(sql);
  const trimmed = skeleton.trim();
  if (trimmed === '') {
    throw new SqlSafetyError('SQL 语句为空');
  }
  const first = /^[A-Za-z]+/.exec(trimmed)?.[0]?.toUpperCase() ?? '';
  if (first !== 'SELECT' && first !== 'WITH') {
    throw new SqlSafetyError(`只读账号下只允许 SELECT 查询，收到 ${first || '非语句'} 开头的语句`);
  }
  for (const keyword of FORBIDDEN_KEYWORDS) {
    if (new RegExp(`\\b${keyword}\\b`, 'i').test(skeleton)) {
      throw new SqlSafetyError(`只读账号下不允许出现 ${keyword} 语句`);
    }
  }
  if (/\bFOR\s+UPDATE\b/i.test(skeleton)) {
    throw new SqlSafetyError('只读查询不允许 FOR UPDATE 加锁');
  }
  const body = trimmed.replace(/;\s*$/, '');
  if (body.includes(';')) {
    throw new SqlSafetyError('一次只允许一条语句，不接受分号拼接的多语句');
  }
}

/** 错误归类结果 */
export interface SqlErrorClassification {
  /** 稳定错误码 */
  code: HisSqlErrorCode;
  /** 失败归类 */
  error_class: HisSqlErrorClass;
  /** 证据句（已截断，可直接贴给信息科） */
  evidence_span: string;
  /** 从错误里抽出来的缺失列名（能抽到才有） */
  missing_columns: string[];
}

/** 证据句截断（与运行日志口径一致） */
export function truncateSqlEvidence(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** 从错误消息里抽出带双引号的标识符（ORA-00904 会带上列名） */
export function extractQuotedIdentifiers(message: string): string[] {
  const found = message.match(/"([^"]+)"/g) ?? [];
  const unique: string[] = [];
  for (const item of found) {
    const name = item.slice(1, -1).trim();
    if (name !== '' && !unique.includes(name)) unique.push(name);
  }
  return unique;
}

/**
 * 把驱动抛出来的错归到稳定的错误码。
 *
 * 归类顺序有讲究：**先看结构性的错（字符集 / 视图 / 列 / 权限），再看网络类的错**。
 * 因为 Oracle 的网络错常常带一句「connection」，
 * 而权限错的消息里也可能带「connect」—— 先判网络会把权限错盖掉。
 */
export function classifySqlError(error: unknown): SqlErrorClassification {
  if (error instanceof SqlConnectionError) {
    return {
      code: error.code,
      error_class: error.error_class,
      evidence_span: error.evidence_span,
      missing_columns: [],
    };
  }
  if (error instanceof SqlDriverMissingError) {
    return {
      code: HIS_SQL_ERROR_CODES.DRIVER_MISSING,
      error_class: 'driver',
      evidence_span: truncateSqlEvidence(error.evidence_span),
      missing_columns: [],
    };
  }
  if (error instanceof SqlSafetyError) {
    return {
      code: HIS_SQL_ERROR_CODES.WRITE_NOT_ALLOWED,
      error_class: 'safety',
      evidence_span: truncateSqlEvidence(error.evidence_span),
      missing_columns: [],
    };
  }

  const raw = (error ?? {}) as { code?: unknown; message?: unknown };
  const driverCode = typeof raw.code === 'string' ? raw.code : '';
  const message = typeof raw.message === 'string' ? raw.message : String(error ?? '');
  const text = `${driverCode} ${message}`;

  // 1) 字符集：生僻字 / 乱码，常见于库是 GBK 而客户端按 UTF-8 取
  if (/ORA-01790|ORA-12899|NLS-0|invalid character value|character set|charset|character encoding/i.test(text)) {
    return {
      code: HIS_SQL_ERROR_CODES.CHARSET_MISMATCH,
      error_class: 'charset',
      evidence_span: truncateSqlEvidence(`库字符集与客户端不一致（多为 GBK / UTF-8 口径不一致）：${message}`),
      missing_columns: [],
    };
  }

  // 2) 视图不存在：视图名改了或视图被删
  if (/ORA-00942|ORA-04043|ORA-00903|table or view does not exist|does not exist/i.test(text)) {
    const names = extractQuotedIdentifiers(message);
    return {
      code: HIS_SQL_ERROR_CODES.VIEW_NOT_FOUND,
      error_class: 'schema',
      evidence_span: truncateSqlEvidence(
        `视图不存在或已被改名${names.length > 0 ? `（${names.join('、')}）` : ''}：${message}`,
      ),
      missing_columns: [],
    };
  }

  // 3) 列改名：invalid identifier —— 报差集，不猜列
  if (/ORA-00904|ORA-00908|invalid identifier/i.test(text)) {
    const columns = extractQuotedIdentifiers(message);
    return {
      code: HIS_SQL_ERROR_CODES.COLUMN_MISSING,
      error_class: 'schema',
      evidence_span: truncateSqlEvidence(
        columns.length > 0 ? `${missingSqlColumnsReason(columns)}：${message}` : `视图列不存在：${message}`,
      ),
      missing_columns: columns,
    };
  }

  // 4) 权限：只读账号被回收 / 口令不对
  if (/ORA-01031|ORA-01017|insufficient privileges|invalid username|logon denied|permission denied|NJS-10[23]|password authentication failed/i.test(text)) {
    return {
      code: HIS_SQL_ERROR_CODES.PERMISSION_DENIED,
      error_class: 'permission',
      evidence_span: truncateSqlEvidence(`只读账号权限不足或口令不对：${message}`),
      missing_columns: [],
    };
  }

  // 5) 凭据没给：账号或口令压根没传 —— 改配置，不是库的问题
  if (/NJS-101|no credentials specified/i.test(text)) {
    return {
      code: HIS_SQL_ERROR_CODES.CONFIG_MISSING,
      error_class: 'config',
      evidence_span: truncateSqlEvidence(`只读账号或口令没给（LAB_SQL_USER / LAB_SQL_PASSWORD）：${message}`),
      missing_columns: [],
    };
  }

  // 5) 超时
  if (/ETIMEDOUT|ESOCKETTIMEDOUT|timeout|timed out|NJS-0(4[0-9]|7[0-9])/i.test(text)) {
    return {
      code: HIS_SQL_ERROR_CODES.TIMEOUT,
      error_class: 'timeout',
      evidence_span: truncateSqlEvidence(`数据库查询超时：${message}`),
      missing_columns: [],
    };
  }

  // 6) 网络：连不上 / 监听没起
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|NJS-|ORA-12170|ORA-12541|ORA-12514|unable to connect|connection (refused|reset|failed)/i.test(text)) {
    return {
      code: HIS_SQL_ERROR_CODES.NETWORK_ERROR,
      error_class: 'network',
      evidence_span: truncateSqlEvidence(`连不上数据库：${message}`),
      missing_columns: [],
    };
  }

  // 7) 兜底：结构不认识，要人看
  return {
    code: HIS_SQL_ERROR_CODES.RESPONSE_INVALID,
    error_class: 'protocol',
    evidence_span: truncateSqlEvidence(`视图查询失败（${driverCode || '无错误码'}）：${message}`),
    missing_columns: [],
  };
}

/** Oracle 驱动的最小接口（不绑具体版本，便于测试替身） */
export interface OracleConnectionLike {
  execute(sql: string, binds: unknown): Promise<{
    rows?: readonly unknown[];
    metaData?: readonly { name?: string }[];
  }>;
  close(): Promise<void>;
}

/** Oracle 驱动的最小接口 */
export interface OracleDriverLike {
  getConnection(config: {
    user: string;
    password?: string;
    connectString: string;
  }): Promise<OracleConnectionLike>;
}

/** 构造执行器时的参数 */
export interface OracleThinExecutorOptions {
  /** 连接串（host:port/service） */
  connectString: string;
  /** 只读账号 */
  user: string;
  /** 口令 */
  password?: string;
  /** 驱动模块名；缺省 `oracledb` */
  driverModule?: string;
  /** 注入驱动（测试替身只用在这一层） */
  driver?: OracleDriverLike;
}

/**
 * 动态加载数据库驱动。
 *
 * 驱动装在 `optionalDependencies`：装不上**不阻断 `npm install`**，
 * 但用到视图协议时必须**明确报「视图协议不可用，请改用 HTTP 协议」**，
 * 绝不静默失败 —— 静默失败的表现是「这条标本永远绑不上」，最难查。
 */
export async function loadOracleDriver(moduleName = 'oracledb'): Promise<OracleDriverLike> {
  const name: string = moduleName;
  try {
    const mod = (await import(/* @vite-ignore */ name)) as unknown as Record<string, unknown>;
    const candidate = (mod.default ?? mod) as Partial<OracleDriverLike>;
    if (!candidate || typeof candidate.getConnection !== 'function') {
      throw new SqlDriverMissingError(
        `数据库驱动 ${moduleName} 已加载但没有 getConnection 接口：${DRIVER_MISSING_HINT}`,
      );
    }
    return candidate as OracleDriverLike;
  } catch (error) {
    if (error instanceof SqlDriverMissingError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new SqlDriverMissingError(
      `未安装数据库驱动 ${moduleName}（${detail}）：${DRIVER_MISSING_HINT}`,
    );
  }
}

/**
 * Oracle thin 模式参考实现。
 *
 * `oracledb` 的 thin 模式是纯 JS，不需要在院内机器上装 Oracle 客户端 ——
 * 这对「信息科给一个只读账号 + 一个视图」的现实很重要。
 */
export class OracleThinExecutor implements SqlExecutor {
  readonly dialect = 'oracle';

  private readonly connection: OracleConnectionLike;

  constructor(connection: OracleConnectionLike) {
    this.connection = connection;
  }

  /** 打开连接；驱动缺失时抛 `SqlDriverMissingError` */
  static async create(options: OracleThinExecutorOptions): Promise<OracleThinExecutor> {
    if (options.connectString.trim() === '' || options.user.trim() === '') {
      throw new SqlDriverMissingError(
        `缺只读视图连接串或账号（LAB_SQL_CONNECT_STRING / LAB_SQL_USER）：${DRIVER_MISSING_HINT}`,
      );
    }
    const driver = options.driver ?? (await loadOracleDriver(options.driverModule));
    let connection: OracleConnectionLike;
    try {
      connection = await driver.getConnection({
        user: options.user,
        password: options.password,
        connectString: options.connectString,
      });
    } catch (error) {
      // 连接失败在这里就归好类：调用方拿到的是「连不上」而不是一屏驱动堆栈
      if (error instanceof SqlDriverMissingError) throw error;
      throw new SqlConnectionError(classifySqlError(error));
    }
    return new OracleThinExecutor(connection);
  }

  /** 执行只读查询：先过只读闸门，再按绑定参数执行 */
  async execute(query: SqlQuery): Promise<SqlResultSet> {
    assertReadOnlySql(query.sql);

    const binds: Record<string, SqlBindValue> = {};
    for (const bind of query.binds) {
      binds[bind.name] = bind.value;
    }

    const result = await this.connection.execute(query.sql, binds);
    const metaNames = (result.metaData ?? []).map((meta) => meta.name ?? '');
    const rawRows = result.rows ?? [];

    const rows = rawRows.map((raw) => {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as Record<string, unknown>;
      }
      if (Array.isArray(raw)) {
        const row: Record<string, unknown> = {};
        raw.forEach((value, index) => {
          row[metaNames[index] ?? `col_${index + 1}`] = value;
        });
        return row;
      }
      return { value: raw };
    });

    const columns = metaNames.length > 0 ? metaNames : Object.keys(rows[0] ?? {});
    return { columns, rows };
  }

  /** 关闭连接 */
  async close(): Promise<void> {
    await this.connection.close();
  }
}

/**
 * 按运行期参数打开视图执行器。
 *
 * 缺驱动 / 缺配置在这里就报清楚，界面「连接配置」页与 CLI `doctor` 消费同一份结论。
 */
export async function createSqlExecutor(runtime: RuntimeHisSql): Promise<SqlExecutor> {
  if (!runtime.available) {
    throw new SqlDriverMissingError(
      `只读视图查询能力不可用（缺 LAB_SQL_CONNECT_STRING / LAB_SQL_USER）：${DRIVER_MISSING_HINT}`,
    );
  }
  return OracleThinExecutor.create({
    connectString: runtime.connectString,
    user: runtime.user,
    password: runtime.password,
  });
}

/** 错误码元信息转出（清单按类聚合用） */
export { HIS_SQL_ERROR_CODE_META };
