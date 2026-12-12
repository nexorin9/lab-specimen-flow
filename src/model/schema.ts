/**
 * 失败归因的受控类别与结构化输出约束。
 *
 * 这一层是「模型说什么我们都不直接信」的第一道闸：**类别是受控枚举**，
 * 模型只能在这六个里选；**结构由 JSON Schema 写死**，多字段、少字段、
 * 类型不对、类别不在枚举内 —— 一律判不合格，不入库。
 *
 * 为什么不用自由文本：失败类别要进《标本流转异常清单》的「失败类别」列，
 * 还要按类别聚合计数、按类别分色。模型若能自由造词，聚合就聚不起来，
 * 清单上会出现同一类问题五种叫法，质控岗周会根本没法看。
 *
 * 源产品侧对应能力（见 `spec.md` → `## 开源对照`）：源产品只判定 retryable /
 * non-retryable，**不给业务归因**，本模块为必须新建能力。
 */

/** 受控失败类别（模型只能从中选一个） */
export const FAILURE_CATEGORIES = [
  'comm_lost',
  'barcode_mismatch',
  'sample_cup_config',
  'reagent_exhausted',
  'sample_coagulated',
  'unknown',
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

/** 类别的中文说明（清单「失败类别」列直接显示） */
export const FAILURE_CATEGORY_META: Record<FailureCategory, { label: string; description: string }> = {
  comm_lost: { label: '通信中断', description: '仪器与工作站断连、超时或心跳丢失' },
  barcode_mismatch: { label: '条码不匹配', description: '条码扫不上，或条码与申请单对不上' },
  sample_cup_config: { label: '样本杯配置错', description: '杯位错位、样本杯未配置或项目未绑定' },
  reagent_exhausted: { label: '试剂耗尽', description: '试剂余量不足、试纸或耗材用完' },
  sample_coagulated: { label: '标本凝血', description: '采血管内凝块、离心失败或吸样异常' },
  unknown: { label: '未归因', description: '证据不足或以上都不像，需人工判断' },
};

/** 判断一个字符串是不是受控类别 */
export function isFailureCategory(value: unknown): value is FailureCategory {
  return typeof value === 'string' && (FAILURE_CATEGORIES as readonly string[]).includes(value);
}

/** 归因结论（模型输出的唯一合法形状） */
export interface Attribution {
  /** 受控失败类别 */
  failure_category: FailureCategory;
  /** 置信度 0–1 */
  confidence: number;
  /** 告警原文里的一段（不改写），最长 200 字 */
  evidence_span: string;
  /** 给检验科同事的一句处理提示，最长 120 字 */
  human_hint: string;
}

/** 结构化输出的 JSON Schema 名称 */
export const ATTRIBUTION_SCHEMA_NAME = 'lab_specimen_failure_attribution';

/**
 * 结构化输出约束。
 *
 * 这份 schema 同时做两件事：
 * 1. 作为 OpenAI-compatible 请求体里的 `response_format.json_schema.schema` 发出去，
 *    让支持该约定的服务端在生成时就按结构产出；
 * 2. 作为本地校验的依据 —— 服务端不支持 strict 时靠它兜底，
 *    所以**它必须与校验器读的是同一份对象**，不能各写各的。
 */
export const ATTRIBUTION_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['failure_category', 'confidence', 'evidence_span', 'human_hint'],
  properties: {
    failure_category: {
      type: 'string',
      enum: [...FAILURE_CATEGORIES],
      description: '受控失败类别，只能取枚举内的值',
    },
    confidence: {
      type: 'number',
      minimum: 0,
      maximum: 1,
      description: '置信度，0 到 1 之间的小数',
    },
    evidence_span: {
      type: 'string',
      minLength: 1,
      maxLength: 200,
      description: '告警原文里的一段，逐字摘录，不得改写',
    },
    human_hint: {
      type: 'string',
      minLength: 1,
      maxLength: 120,
      description: '给检验科同事的一句处理提示',
    },
  },
} as const;

/** 本模块支持的 JSON Schema 子集（够用即可，不追求通用实现） */
export interface JsonSchema {
  type: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array';
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
  enum?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  items?: JsonSchema;
}

/** 一处不合规 */
export interface SchemaIssue {
  /** 字段路径，如 `failure_category` */
  path: string;
  /** 中文原因 */
  reason: string;
}

export type SchemaValidation = { ok: true } | { ok: false; issues: SchemaIssue[] };

function typeName(value: unknown): string {
  if (value === null) return '空值';
  if (Array.isArray(value)) return '数组';
  if (typeof value === 'object') return '对象';
  if (typeof value === 'number') return Number.isInteger(value) ? '整数' : '数字';
  if (typeof value === 'string') return '字符串';
  if (typeof value === 'boolean') return '布尔值';
  return typeof value;
}

function join(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

/**
 * 按 schema 校验一个值。
 *
 * 刻意**不用**第三方校验库：产品要在院内离线装、零原生依赖，
 * 而且 schema 只有一份、字段有限，自己写反而更可控 ——
 * 报错说的是中文，能直接贴进异常清单。
 */
export function validateAgainstSchema(value: unknown, schema: JsonSchema): SchemaValidation {
  const issues: SchemaIssue[] = [];
  validateValue(value, schema, '', issues);
  return issues.length === 0 ? { ok: true } : { ok: false, issues };
}

function validateValue(value: unknown, schema: JsonSchema, path: string, issues: SchemaIssue[]): void {
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      issues.push({ path, reason: `应为对象，实为${typeName(value)}` });
      return;
    }
    const obj = value as Record<string, unknown>;
    const properties = schema.properties ?? {};

    for (const key of schema.required ?? []) {
      if (!(key in obj)) {
        issues.push({ path: join(path, key), reason: '缺必填字段' });
      }
    }
    for (const [key, sub] of Object.entries(properties)) {
      if (key in obj) {
        validateValue(obj[key], sub, join(path, key), issues);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in properties)) {
          issues.push({ path: join(path, key), reason: '出现未登记字段' });
        }
      }
    }
    return;
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      issues.push({ path, reason: `应为数组，实为${typeName(value)}` });
      return;
    }
    if (schema.items) {
      value.forEach((item, index) => {
        validateValue(item, schema.items as JsonSchema, join(path, String(index)), issues);
      });
    }
    return;
  }

  if (schema.type === 'string') {
    if (typeof value !== 'string') {
      issues.push({ path, reason: `应为字符串，实为${typeName(value)}` });
      return;
    }
    if (schema.enum && !schema.enum.includes(value)) {
      issues.push({ path, reason: `取值不在受控集合内（允许：${schema.enum.join('、')}）` });
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      issues.push({ path, reason: `长度不足 ${schema.minLength}` });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      issues.push({ path, reason: `长度超过 ${schema.maxLength}` });
    }
    return;
  }

  if (schema.type === 'number' || schema.type === 'integer') {
    if (typeof value !== 'number' || Number.isNaN(value)) {
      issues.push({ path, reason: `应为数字，实为${typeName(value)}` });
      return;
    }
    if (schema.type === 'integer' && !Number.isInteger(value)) {
      issues.push({ path, reason: '应为整数' });
      return;
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push({ path, reason: `小于下限 ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push({ path, reason: `大于上限 ${schema.maximum}` });
    }
    return;
  }

  if (schema.type === 'boolean' && typeof value !== 'boolean') {
    issues.push({ path, reason: `应为布尔值，实为${typeName(value)}` });
  }
}

/** 解析结果分类 */
export type AttributionParse =
  | { ok: true; value: Attribution }
  | { ok: false; kind: 'not_json' | 'schema'; reason: string; issues: SchemaIssue[] };

/**
 * 解析模型返回的 content 文本并按 schema 校验。
 *
 * 分两种失败：`not_json`（根本没解析成 JSON，模型没听话）与
 * `schema`（解析了但字段/类型/枚举不合规）。两者都**不入库**，
 * 但区分开是为了让异常清单能看出「模型不听话」还是「模型说了别的」。
 */
export function parseAttributionContent(content: string): AttributionParse {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      kind: 'not_json',
      reason: `模型输出不是 JSON：${message}`,
      issues: [{ path: '', reason: '模型输出不是 JSON' }],
    };
  }

  const validation = validateAgainstSchema(raw, ATTRIBUTION_JSON_SCHEMA as unknown as JsonSchema);
  if (!validation.ok) {
    return {
      ok: false,
      kind: 'schema',
      reason: `模型输出未通过结构校验：${validation.issues
        .map((issue) => `${issue.path || '根对象'} ${issue.reason}`)
        .join('；')}`,
      issues: validation.issues,
    };
  }

  return { ok: true, value: raw as Attribution };
}
