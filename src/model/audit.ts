import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { assertKeysWithin, assertNoPatientIdentifiers, stripToAllowlist } from '../core/allowlist.ts';
import { EVENTS_DIR, MODEL_AUDIT_FILE } from '../core/paths.ts';

/**
 * 模型调用审计。
 *
 * 院内自建网关、本地推理与云服务**共用同一份配置面**（换端点不用改代码），
 * 于是「事后说清哪次归因是哪个模型、哪个端点、什么输入、什么结果」就成了硬需求：
 * 清单里写「未归因（模型不可达）」只是现象 —— 为什么不可达、当时用的是哪个模型、
 * 一共试了几次、这次问出去多少 token，事后都得查得到。
 *
 * 五条纪律：
 *
 * 1. **不落凭据**：`api_key` 只在网关内存里。审计记录只写 `base_url` 的**主机名**，
 *    不写路径与查询串 —— 路径里常带租户号 / 会话标识，落盘等于泄半个配置。
 * 2. **不落原文**：待归因材料是厂商告警原文，可能夹带患者信息，
 *    因此只落**输入摘要哈希**，不落输入全文；同一份输入哈希相同，可证明「问的是同一份」。
 * 3. **可检索**：记录带 `run_id` 与 `specimen_no`，
 *    能按标本回放「这条标本问过模型几次、每次结论是什么」。
 * 4. **只增不改**：与运行事件流同一条纪律 —— 追加写。
 *    崩在写一半时最多丢最后一行，后面的行不会错位。
 * 5. **不与运行事件混流**：审计记录落 `events/model-audit.jsonl`，
 *    仓储重建索引时整份跳过（与运行日志同理），否则每行都会被计成「读不出来的运行事件」。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：
 * 源产品只判定 retryable / non-retryable，不留调用侧迹，本模块为必须新建能力。
 */

/**
 * 一次模型调用的可审计元数据。
 *
 * 九项：模型名 / 端点主机名 / 请求序号 / 输入摘要哈希 / 耗时 /
 * tokens / HTTP 状态 / 解析结果 / 重试次数。
 */
export interface ModelAuditMeta {
  /** 模型名 */
  model: string;
  /** 端点主机名（不含路径、查询串与凭据） */
  endpoint_host: string;
  /** 请求序号：本机第几次模型调用 */
  request_seq: number;
  /** 输入摘要哈希（十六进制前 16 位；不落原文） */
  input_digest: string;
  /** 总耗时（毫秒） */
  elapsed_ms: number;
  /** HTTP 状态码；连接就失败为 null */
  http_status: number | null;
  /** 模型输出是否通过结构校验 */
  parsed: boolean;
  /** 实际尝试次数（首次 + 重试） */
  attempts: number;
  /** 输入 token 数；服务端没报为 null */
  prompt_tokens: number | null;
  /** 输出 token 数；服务端没报为 null */
  completion_tokens: number | null;
  /** 合计 token 数；服务端没报为 null */
  total_tokens: number | null;
}

/** 落盘的模型审计记录（元数据 + 上下文） */
export interface ModelAuditRecord extends ModelAuditMeta {
  /** 调用完成时刻（ISO 8601） */
  at: string;
  /** 重试次数（实际尝试次数 − 1；没重试为 0） */
  retries: number;
  /** 关联标本号 */
  specimen_no: string;
  /** 关联运行 ID */
  run_id: string;
  /** 归因结论（受控失败类别名；模型给不出时为 unknown） */
  failure_category: string;
  /** 模型侧错误码；成功为 null */
  error_code: string | null;
  /** 降级文案；未降级为 null */
  degrade_reason: string | null;
}

/** 构造审计记录的入参 */
export interface ModelAuditInput {
  /** 调用完成时刻 */
  at: string;
  /** 调用元数据 */
  meta: ModelAuditMeta;
  /** 关联标本号 */
  specimen_no: string;
  /** 关联运行 ID */
  run_id: string;
  /** 归因结论（受控失败类别名） */
  failure_category: string;
  /** 模型侧错误码 */
  error_code: string | null;
  /** 降级文案 */
  degrade_reason: string | null;
}

/** token 用量（服务端没报就是 null，不按 0 计） */
export interface ModelUsage {
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
}

/**
 * 输入摘要哈希：只落哈希，不落原文。
 *
 * 同一份输入哈希相同 —— 这就是「问的是同一份材料」的凭据；
 * 不同材料哈希不同，审计记录之间不会互相串味。
 */
export function digestOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 从 OpenAI-compatible 响应信封里取 token 用量。
 *
 * 服务端可能给 `usage`、可能不给、字段名也可能不同（有的实现只给 `total_tokens`，
 * 有的用 `input_tokens` / `output_tokens`）。取不到就**如实记 null**：
 * 「服务端没报」与「真的是 0」是两件事，账单核对时两者必须分得开。
 */
export function parseUsageTokens(envelope: unknown): ModelUsage {
  const empty: ModelUsage = {
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
  };
  if (typeof envelope !== 'object' || envelope === null) return empty;
  const usage = (envelope as { usage?: unknown }).usage;
  if (typeof usage !== 'object' || usage === null) return empty;

  const source = usage as Record<string, unknown>;
  const num = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;

  const prompt = num(source.prompt_tokens) ?? num(source.input_tokens);
  const completion = num(source.completion_tokens) ?? num(source.output_tokens);
  const total =
    num(source.total_tokens) ?? (prompt !== null && completion !== null ? prompt + completion : null);

  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
  };
}

/**
 * 构造一条审计记录。
 *
 * 重试次数由「实际尝试次数 − 1」推出：第一次就成功 → 重试 0 次，
 * 5xx 退避两次后仍失败 → 尝试 3 次、重试 2 次。
 */
export function buildAuditRecord(input: ModelAuditInput): ModelAuditRecord {
  return {
    ...input.meta,
    at: input.at,
    retries: Math.max(0, input.meta.attempts - 1),
    specimen_no: input.specimen_no,
    run_id: input.run_id,
    failure_category: input.failure_category,
    error_code: input.error_code,
    degrade_reason: input.degrade_reason,
  };
}

/** 审计查询条件：按运行 ID / 标本号 / 模型名检索 */
export interface ModelAuditQuery {
  /** 运行 ID */
  run_id?: string;
  /** 标本号 */
  specimen_no?: string;
  /** 模型名 */
  model?: string;
}

/** 审计写入器构造参数 */
export interface ModelAuditLoggerOptions {
  /** 数据根目录；审计记录落 `<rootDir>/events/model-audit.jsonl` */
  rootDir: string;
  /** 可注入时钟（测试用固定时钟，产物可复现） */
  clock?: () => string;
  /** 需要抹掉的凭据（一般传 `MODEL_API_KEY`）；出现即抹成 `***` */
  secrets?: readonly string[];
}

/**
 * 审计记录里必须齐备的键（与白名单一一对应，缺一个都不许落盘）。
 *
 * 这份清单同时是**允许键集合**：落盘前逐字核对，
 * 出现清单外的键即失败 —— 审计记录是事后对账凭据，多一列就说不清了。
 */
export const AUDIT_RECORD_KEYS = [
  'at',
  'model',
  'endpoint_host',
  'request_seq',
  'input_digest',
  'elapsed_ms',
  'http_status',
  'parsed',
  'attempts',
  'retries',
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'specimen_no',
  'run_id',
  'failure_category',
  'error_code',
  'degrade_reason',
] as const;

/**
 * 模型调用审计写入器。
 *
 * 只增不改的追加写：一行一条 JSON，崩在写一半时最多丢最后一行。
 */
export class ModelAuditLogger {
  /** 审计文件路径 */
  readonly filePath: string;

  private readonly clock: () => string;
  private readonly secrets: readonly string[];
  private scrubbedCount = 0;

  constructor(options: ModelAuditLoggerOptions) {
    const dir = join(options.rootDir, EVENTS_DIR);
    mkdirSync(dir, { recursive: true });
    this.filePath = join(dir, MODEL_AUDIT_FILE);
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.secrets = options.secrets ?? [];
  }

  /** 累计被兜底抹掉的凭据出现次数（正常情况下恒为 0） */
  get scrubbed(): number {
    return this.scrubbedCount;
  }

  /** 当前时刻（与审计记录同一只时钟） */
  now(): string {
    return this.clock();
  }

  /**
   * 写一条审计记录。
   *
   * 三道闸门，顺序不能换：
   *
   * 1. **白名单裁剪**：不在白名单的键直接落不下去（凭据结构上进不来）；
   * 2. **键齐备校验**：裁剪后少任何一个键就抛错 ——
   *    免得「加了字段忘了加白名单」变成静默丢字段，事后查不到还以为没调过；
   * 3. **患者标识断言**：混进姓名 / 住院号 / 身份证直接抛错，宁可这条审计写不进去。
   *
   * 凭据兜底：即便前两道闸门被绕过（将来有人改了白名单），
   * 已知密钥仍会在落盘前被抹成 `***`，并计入 `scrubbed`。
   */
  write(record: ModelAuditRecord, options: { secrets?: readonly string[] } = {}): ModelAuditRecord {
    const raw = record as unknown as Record<string, unknown>;
    const scrubbed = stripToAllowlist(raw) as unknown as ModelAuditRecord;

    const dropped = AUDIT_RECORD_KEYS.filter((key) => !(key in scrubbed));
    if (dropped.length > 0) {
      throw new Error(`模型审计记录缺字段（不在产物白名单里）：${dropped.join('、')}`);
    }

    assertKeysWithin(
      scrubbed as unknown as Record<string, unknown>,
      AUDIT_RECORD_KEYS,
      '模型调用审计记录',
    );
    assertNoPatientIdentifiers(scrubbed as unknown as Record<string, unknown>);

    let line = JSON.stringify(scrubbed);
    for (const secret of [...this.secrets, ...(options.secrets ?? [])]) {
      if (!secret) continue;
      if (line.includes(secret)) {
        line = line.split(secret).join('***');
        this.scrubbedCount += 1;
      }
    }

    appendFileSync(this.filePath, `${line}\n`, 'utf8');
    return scrubbed;
  }

  /**
   * 读回审计记录。
   *
   * 返回解析出来的记录与**读不出来的行数** —— 后者不为 0 说明文件被外部改过
   * 或崩在写一半，得让人看见，不静默吞掉。
   */
  read(): { records: ModelAuditRecord[]; skipped_lines: number } {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch {
      return { records: [], skipped_lines: 0 };
    }
    const records: ModelAuditRecord[] = [];
    let skippedLines = 0;
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        records.push(JSON.parse(trimmed) as ModelAuditRecord);
      } catch {
        skippedLines += 1;
      }
    }
    return { records, skipped_lines: skippedLines };
  }

  /**
   * 按运行 ID / 标本号 / 模型名检索。
   *
   * 读整份文件后过滤 —— 审计记录条数远少于运行事件（每条标本才问一次模型），
   * 全量扫描的代价可以接受，换来的是「跨进程也能查」（上一轮进程写的那几条也在里面）。
   */
  query(filter: ModelAuditQuery): ModelAuditRecord[] {
    const { records } = this.read();
    return records.filter((record) => {
      if (filter.run_id !== undefined && record.run_id !== filter.run_id) return false;
      if (filter.specimen_no !== undefined && record.specimen_no !== filter.specimen_no) return false;
      if (filter.model !== undefined && record.model !== filter.model) return false;
      return true;
    });
  }
}
