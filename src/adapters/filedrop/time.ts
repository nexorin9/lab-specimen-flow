/**
 * 导出表里的时间归一化。
 *
 * 仪器的导出表，时间列写法五花八门：
 *   `2026-12-09 09:41:00` / `2026/12/09 09:41` / `2026年12月9日 09:41` /
 *   `20261209094100` / `45995`（Excel 序列号）/ `1765200000`（Unix 秒）
 *
 * 归一化口径与 HL7 路径一致：**统一成 `YYYY-MM-DDTHH:mm:ssZ`**。
 * 两条取数路产出的时间字段必须逐字符相等 —— 一致性测试就是靠这一点对拍。
 *
 * 解析不出来就返回 null（**不猜、不补默认值**）：时间猜错比时间缺失更难发现。
 */

/** Excel 序列号的零点：1899-12-30 */
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

function toIso(year: number, month: number, day: number, hour: number, minute: number, second: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const iso = `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}Z`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/**
 * 归一化一个时间单元格。
 *
 * @param raw 单元格原文
 * @returns ISO 8601（UTC 口径）或 null（认不出来）
 */
export function normalizeFileTimestamp(raw: string): string | null {
  const value = (raw ?? '').trim();
  if (value === '') return null;

  // ---- 纯数字：三种口径各自按长度与范围区分 --------------------------------
  if (/^\d+$/.test(value)) {
    // 20261209094100（14 位）/ 202612090941（12 位）/ 20261209（8 位）
    if (value.length === 14) {
      const iso = toIso(
        Number(value.slice(0, 4)),
        Number(value.slice(4, 6)),
        Number(value.slice(6, 8)),
        Number(value.slice(8, 10)),
        Number(value.slice(10, 12)),
        Number(value.slice(12, 14)),
      );
      if (iso) return iso;
    }
    if (value.length === 12) {
      const iso = toIso(
        Number(value.slice(0, 4)),
        Number(value.slice(4, 6)),
        Number(value.slice(6, 8)),
        Number(value.slice(8, 10)),
        Number(value.slice(10, 12)),
        0,
      );
      if (iso) return iso;
    }
    if (value.length === 8) {
      const iso = toIso(
        Number(value.slice(0, 4)),
        Number(value.slice(4, 6)),
        Number(value.slice(6, 8)),
        0,
        0,
        0,
      );
      if (iso) return iso;
    }

    // Excel 序列号（约 1990-01-01 起算的日期数）
    if (value.length <= 6) {
      const serial = Number(value);
      if (serial > 20000 && serial < 80000) {
        const ms = EXCEL_EPOCH_MS + Math.floor(serial) * 86400000;
        return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
      }
    }

    // Unix 秒（10 位）
    if (value.length === 10) {
      const epoch = Number(value);
      if (epoch >= 1000000000 && epoch <= 4000000000) {
        return new Date(epoch * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      }
    }

    return null;
  }

  // ---- 带分隔符的写法 --------------------------------------------------------
  const normalized = value
    .replace(/[年月]/g, '-')
    .replace(/[日号]/g, ' ')
    .replace(/[T]/g, ' ')
    .trim();

  const match = normalized.match(
    /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ ]+(\d{1,2})(?::(\d{1,2}))?(?::(\d{1,2}))?)?/,
  );
  if (!match) return null;

  const iso = toIso(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4] ?? 0),
    Number(match[5] ?? 0),
    Number(match[6] ?? 0),
  );
  if (iso) return iso;

  // Excel 序列号带小数（如 45995.5）
  const serialMatch = normalized.match(/^(\d{5,6}(?:\.\d+)?)$/);
  if (serialMatch) {
    const serial = Number(serialMatch[1]);
    if (serial > 20000 && serial < 80000) {
      const ms = EXCEL_EPOCH_MS + Math.floor(serial) * 86400000;
      const fraction = serial - Math.floor(serial);
      return new Date(ms + Math.round(fraction * 86400000)).toISOString().replace(/\.\d{3}Z$/, 'Z');
    }
  }

  return null;
}

/**
 * 判断一个时间单元格「有值但认不出来」—— 这类单元格要进告警，
 * 不能悄悄当成空值处理（数据没丢，但时间确实没读出来）。
 */
export function isUnparsableTimestamp(raw: string): boolean {
  const value = (raw ?? '').trim();
  if (value === '') return false;
  return normalizeFileTimestamp(value) === null;
}
