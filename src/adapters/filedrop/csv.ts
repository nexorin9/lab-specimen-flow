/**
 * CSV 读取（带引号解析）。
 *
 * 仪器导出的「CSV」经常不是真 CSV：
 *   - 逗号分隔但文件其实是制表符分隔（Excel 中文版另存为 CSV 常见）；
 *   - 字段里有逗号（参考区间写成 `3.9,6.1`）必须加引号；
 *   - 字段里有换行（备注写了半句话）；
 *   - 行尾是 CRLF。
 *
 * 这里实现 RFC 4180 的引号规则（`""` 表示一个引号），并对「分隔符嗅探」做兜底：
 * 若首行里逗号比分号/制表符少，按实际最多的那个分隔符重切一次。
 */

/** 猜分隔符：统计首行里各候选分隔符的出现次数，取最多的 */
export function sniffDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const candidates = [',', '\t', ';'];
  let best = ',';
  let bestCount = -1;
  for (const candidate of candidates) {
    const count = firstLine.split(candidate).length - 1;
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return bestCount > 0 ? best : ',';
}

/**
 * 解析分隔符文本 → 行 × 列（带每行的物理起始行号）。
 *
 * 行号用于异常清单「点回原始报文行」：引号字段里可能有换行，
 * 解析出来的第 N 行未必对应文件的第 N 行，所以要单独记。
 */
export function parseDelimitedWithLines(
  text: string,
  delimiter?: string,
): { rows: string[][]; lineNumbers: number[] } {
  const sep = delimiter ?? sniffDelimiter(text);
  const rows: string[][] = [];
  const lineNumbers: number[] = [];

  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let index = 0;
  /** 当前物理行号（1 基） */
  let currentLine = 1;
  /** 当前行的起始物理行号 */
  let rowStartLine = 1;

  const pushField = (): void => {
    row.push(field);
    field = '';
  };
  const pushRow = (): void => {
    pushField();
    rows.push(row);
    lineNumbers.push(rowStartLine);
    row = [];
  };

  while (index < text.length) {
    const char = text[index];

    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      if (char === '\n') {
        // 引号里的换行属于字段内容，但物理行号照样要往上走
        currentLine += 1;
      }
      field += char;
      index += 1;
      continue;
    }

    if (char === '"' && field.trim() === '') {
      field = '';
      inQuotes = true;
      index += 1;
      continue;
    }
    if (char === sep) {
      pushField();
      index += 1;
      continue;
    }
    if (char === '\r') {
      if (text[index + 1] === '\n') index += 1;
      pushRow();
      currentLine += 1;
      rowStartLine = currentLine;
      index += 1;
      continue;
    }
    if (char === '\n') {
      pushRow();
      currentLine += 1;
      rowStartLine = currentLine;
      index += 1;
      continue;
    }
    field += char;
    index += 1;
  }

  if (field !== '' || row.length > 0) {
    pushRow();
  }

  // 丢掉末尾整行空行
  while (rows.length > 0) {
    const last = rows[rows.length - 1];
    if (last.every((cell) => cell.trim() === '')) {
      rows.pop();
      lineNumbers.pop();
    } else break;
  }

  return { rows, lineNumbers };
}

/** CSV 快捷入口（只要行，不要行号） */
export function parseCsv(text: string): string[][] {
  return parseDelimitedWithLines(text).rows;
}

/** 分隔符文本入口（只要行，不要行号） */
export function parseDelimited(text: string, delimiter?: string): string[][] {
  return parseDelimitedWithLines(text, delimiter).rows;
}
