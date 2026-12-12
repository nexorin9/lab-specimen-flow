/**
 * HIS 申请单行 —— **两条协议共用的行归一化**。
 *
 * 形态 C（HIS 只读 HTTP）与形态 C2（HIS 只读数据库视图）是**同一条查询的两套协议**：
 * 院内有 HTTP 接口走 HTTP，只有只读账号 + 视图时走视图。两者拿回来的都是
 * 「这张标本对应哪几张申请单」，因此**行的归一化必须只有一份实现** ——
 * 否则两条协议会各自漂移，最后落成「同一张单，走 HTTP 绑得上、走视图绑不上」，
 * 而现场根本查不出是哪边错了。
 *
 * 这一份实现守住三条纪律（HTTP 与视图两条路共同遵守）：
 *
 * 1. **字符串域比对，绝不按数值比较** —— 标本号带前导零（`SP-0012`）被库里的
 *    NUMBER 列转成 `SP-12` / `12` 是最常见的坑。数值相等但字符串不同 ⇒ **不匹配**。
 *    不匹配的行**不丢弃**，逐条记进 `mismatched_rows`，让人看见「HIS 把前导零吃了」。
 * 2. **歧义即拒判，绝不自动取第一条** —— 命中多条不同申请单，候选数如实带出。
 * 3. **完全重复的行合并一次** —— 同一行投递两遍不是歧义，按同一行合并计数。
 */

/** HIS 侧查回的一条申请单行 */
export interface HisOrderRow {
  /** 标本号（字符串域原样，不做数值化） */
  specimen_no: string;
  /** 申请单号 */
  order_no: string;
  /** 患者标识：只存在于内存，落盘前剥离 */
  patient_ref: string;
  /** 申请单上的项目代码集合 */
  test_codes: string[];
}

/** 字符串域不匹配的行（**不丢弃**，逐条留痕） */
export interface HisMismatchedRow {
  /** 行序号（0 基，响应数组下标） */
  index: number;
  /** HIS 侧回的标本号原样 */
  specimen_no: string;
  /** 不匹配的中文理由 */
  reason: string;
}

/** 跳过的行 */
export interface HisSkippedRow {
  index: number;
  reason: string;
}

/** 行归一化的结果 */
export interface HisRowMatch {
  /** 字符串域匹配上且已去重的行 */
  rows: HisOrderRow[];
  /** 字符串域不匹配的行 */
  mismatched_rows: HisMismatchedRow[];
  /** 跳过的行 */
  skipped_rows: HisSkippedRow[];
  /** 按幂等键合并掉的完全重复行数 */
  merged_duplicates: number;
  /** 命中的不同申请单号个数（>1 即歧义） */
  distinct_order_count: number;
  /** 是否歧义（命中多条不同申请单） */
  ambiguous: boolean;
  /** 告警（不构成失败） */
  warnings: string[];
}

/** 行内字段别名表（院内接口字段名各家不同，按别名取，不猜） */
export const ROW_FIELD_ALIASES = {
  specimen_no: ['specimen_no', 'specimenNo', 'sample_no', 'sampleNo', 'barcode_no'],
  order_no: ['order_no', 'orderNo', 'apply_no', 'applyNo', 'request_no'],
  patient_ref: ['patient_ref', 'patientRef', 'patient_id', 'patientId'],
  test_codes: ['test_codes', 'testCodes', 'item_codes', 'itemCodes'],
} as const;

/** 取别名表里的第一个非空字符串（**不猜**：都没有就留空） */
export function pickString(row: Record<string, unknown>, aliases: readonly string[]): string {
  for (const alias of aliases) {
    const value = row[alias];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

/** 取别名表里的第一个数组（字符串数组；非数组返回空数组） */
export function pickStringArray(row: Record<string, unknown>, aliases: readonly string[]): string[] {
  for (const alias of aliases) {
    const value = row[alias];
    if (Array.isArray(value)) {
      return value
        .map((item) => (typeof item === 'string' ? item.trim() : typeof item === 'number' ? String(item) : ''))
        .filter((item) => item !== '');
    }
    if (typeof value === 'string' && value.trim() !== '') {
      return value
        .split(/[,;、]/)
        .map((item) => item.trim())
        .filter((item) => item !== '');
    }
  }
  return [];
}

/**
 * 把原始行归一成申请单行。
 *
 * `queried` 是本次查询用的标本号（字符串域原样）。
 * 返回值里的 `mismatched_rows` / `skipped_rows` 是**给人看的**：
 * 前者让人看见「HIS 把前导零吃了」，后者让人看见「有一行结构对不上」。
 */
export function matchHisOrderRows(queried: string, rawRows: readonly unknown[]): HisRowMatch {
  const matched: HisOrderRow[] = [];
  const seen = new Set<string>();
  const mismatched_rows: HisMismatchedRow[] = [];
  const skipped_rows: HisSkippedRow[] = [];
  const warnings: string[] = [];
  let mergedDuplicates = 0;

  rawRows.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      skipped_rows.push({ index, reason: '行不是对象（结构对不上）' });
      return;
    }
    const row = raw as Record<string, unknown>;
    const specimenNo = pickString(row, ROW_FIELD_ALIASES.specimen_no);
    if (specimenNo === '') {
      skipped_rows.push({ index, reason: '缺标本号字段（按别名表也取不到）' });
      return;
    }
    if (specimenNo !== queried) {
      mismatched_rows.push({
        index,
        specimen_no: specimenNo,
        reason:
          specimenNo.replace(/^0+/, '') === queried.replace(/^0+/, '')
            ? `HIS 侧标本号 ${specimenNo} 与查询值 ${queried} 只在数值上相等，字符串域不同（前导零被吃掉），按不匹配处理，绝不按数值比较`
            : `HIS 侧标本号 ${specimenNo} 与查询值 ${queried} 在字符串域上不同，按不匹配处理，绝不按数值比较`,
      });
      return;
    }
    const orderNo = pickString(row, ROW_FIELD_ALIASES.order_no);
    const patientRef = pickString(row, ROW_FIELD_ALIASES.patient_ref);
    const testCodes = pickStringArray(row, ROW_FIELD_ALIASES.test_codes);
    const key = `${specimenNo}|${orderNo}|${patientRef}`;
    if (seen.has(key)) {
      mergedDuplicates += 1;
      return;
    }
    seen.add(key);
    matched.push({ specimen_no: specimenNo, order_no: orderNo, patient_ref: patientRef, test_codes: testCodes });
  });

  if (mismatched_rows.length > 0) {
    warnings.push(
      `HIS 回了 ${mismatched_rows.length} 行标本号与查询值在字符串域上不一致（${mismatched_rows
        .map((row) => row.specimen_no)
        .join('、')}），已按不匹配处理；前导零被吃掉是接口侧的常见问题`,
    );
  }
  if (mergedDuplicates > 0) {
    warnings.push(`HIS 回了 ${mergedDuplicates} 行完全重复的申请单，已按同一行合并`);
  }
  if (matched.some((row) => row.patient_ref === '')) {
    warnings.push('HIS 侧至少一行未回患者标识，患者查对只依据报文 PID-3');
  }

  const distinctOrders = new Set(matched.map((row) => row.order_no).filter((value) => value !== ''));

  return {
    rows: matched,
    mismatched_rows,
    skipped_rows,
    merged_duplicates: mergedDuplicates,
    distinct_order_count: distinctOrders.size,
    ambiguous: distinctOrders.size > 1,
    warnings,
  };
}
