/**
 * 危急值双人核对签字 —— 表单模型、前置校验与提交闸门（纯 TS，不依赖 react / electron）。
 *
 * 这个抽屉是**唯一**能解除危急值挂起的地方，所以这一层必须自己站得住：
 *
 * 1. **确认人少于 2 人一律不许提交** —— 依据国卫医发〔2018〕8 号第十四条（二）2：
 *    「危急值报告应当由检验人员核实并签字确认，必要时经检验科主任审核」；
 *    夜班单人值守时按院内口径做**两次核对**（同一人两次记录），
 *    所以表单是**两栏**而不是一栏 —— 少填一栏就是少一次核对。
 * 2. **签字时刻与清单版本行必填** —— 没有清单版本行，事后追不到「当时按哪一版判的」。
 * 3. **校验不过就不发出去** —— 前置校验拦下的表单**不会**被送到主进程，
 *    出站一次都不会发生（不是「发了被拒」）。
 * 4. **提交失败不丢内容** —— 校验与提交结果都原样带回界面，
 *    组长填的姓名与时刻不会被清空重填。
 *
 * 界面只负责收集与呈现；**真正的写回**（写确认记录、解除挂起、推进状态）
 * 由主进程侧的 `src/engine/signoff.ts` 执行 —— 渲染进程碰不到事件流。
 */
import type { RunRecord, SignoffOutcome, SignoffReceipt } from '../core/types.ts';
import { UNKNOWN_TEXT } from './copy.ts';

/** 核对结论 */
export type SignoffConclusion = '一致' | '不一致';

/** 表单里的字段（报错时按字段定位） */
export type CriticalConfirmField =
  | 'confirmer_1'
  | 'confirmer_2'
  | 'signed_at'
  | 'conclusion'
  | 'threshold_source';

/** 危急值双人核对签字表单 */
export interface CriticalConfirmForm {
  /** 第一位确认人（检验师姓名） */
  confirmer_1: string;
  /**
   * 第二位确认人。
   *
   * 夜班单人值守时按院内口径填**两次核对记录** —— 同一人在两栏各填一次，
   * 记两条核对，不允许只填一栏就提交。
   */
  confirmer_2: string;
  /** 签字时刻（`datetime-local` 的本地写法 `YYYY-MM-DDTHH:mm`） */
  signed_at: string;
  /** 核对结论：两人核对的结果是否一致 */
  conclusion: SignoffConclusion;
  /** 依据的院内危急值清单版本行 */
  threshold_source: string;
}

/** 一条校验问题 */
export interface CriticalConfirmIssue {
  /** 出问题的字段 */
  field: CriticalConfirmField;
  /** 给检验师看的中文说明 */
  message: string;
}

/** 校验结果 */
export interface CriticalConfirmValidation {
  /** 能不能提交 */
  ok: boolean;
  /** 全部问题（不止一条时全列出来） */
  issues: CriticalConfirmIssue[];
  /** 一句话说明（界面上按它禁用提交按钮） */
  message: string | null;
}

/** 提交结果 */
export interface CriticalConfirmSubmitResult {
  /** 是否提交成功 */
  ok: boolean;
  /** 校验问题（前置校验拦下的） */
  issues: CriticalConfirmIssue[];
  /** 中文说明（成功与失败都有） */
  message: string | null;
  /** 主进程回执（前置校验拦下时为 null） */
  outcome: SignoffOutcome | null;
}

/** 抽屉的输入视图（从运行记录算出） */
export interface CriticalConfirmView {
  /** 运行 ID */
  run_id: string;
  /** 标本号 */
  specimen_no: string;
  /** 项目名 */
  test_name: string;
  /** 仪器号 */
  analyzer_id: string;
  /** 结果值 */
  result_value: string;
  /** 结果单位 */
  unit: string;
  /** 参考区间 */
  ref_range: string;
  /** 仪器异常标志（H / L / HH / LL） */
  abnormal_flag: string;
  /** 命中的危急值阈值；未记录为 null（**不编一个阈值出来**） */
  threshold: number | null;
  /** 命中方向：低于下限 / 高于上限 */
  threshold_side: 'low' | 'high' | null;
  /** 院内危急值清单版本行 */
  threshold_source: string | null;
  /** 等待键：签字回执按它与挂起配对 */
  wait_key: string;
  /** 已等待时长文案 */
  waited_text: string;
}

/** 表单里可能出现的错误码（界面按它归类，不猜） */
export const SIGNOFF_FORM_ERROR_CODES = {
  /** 确认人不足 2 人 */
  CONFIRMERS_TOO_FEW: 'SIGNOFF_CONFIRMERS_TOO_FEW',
  /** 缺签字时刻 */
  SIGNED_AT_MISSING: 'SIGNOFF_SIGNED_AT_MISSING',
  /** 签字时刻格式不对 */
  SIGNED_AT_INVALID: 'SIGNOFF_SIGNED_AT_INVALID',
  /** 缺清单版本行 */
  THRESHOLD_SOURCE_MISSING: 'SIGNOFF_THRESHOLD_SOURCE_MISSING',
  /** 核对结论没选 */
  CONCLUSION_MISSING: 'SIGNOFF_CONCLUSION_MISSING',
  /** 主进程提交失败 */
  SUBMIT_FAILED: 'SIGNOFF_SUBMIT_FAILED',
} as const;

/** `datetime-local` 的本地写法 */
const LOCAL_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

function trimmed(value: string | undefined | null): string {
  return (value ?? '').trim();
}

/**
 * 签字时刻 → ISO 8601。
 *
 * `datetime-local` 给的是**本机本地时间**（没有时区），按本地时区解释它 ——
 * 签字时刻记的是「墙上几点几分签的」，不是某个绝对时刻。
 * 格式不对返回 null（**不猜一个时刻出来**）。
 */
export function signedAtToIso(local: string): string | null {
  const value = trimmed(local);
  if (!LOCAL_DATETIME_PATTERN.test(value)) return null;
  const parsed = new Date(value);
  const ms = parsed.getTime();
  if (!Number.isFinite(ms)) return null;
  return parsed.toISOString();
}

/** 空表单 */
export function emptyCriticalConfirmForm(thresholdSource = ''): CriticalConfirmForm {
  return {
    confirmer_1: '',
    confirmer_2: '',
    signed_at: '',
    conclusion: '一致',
    threshold_source: thresholdSource,
  };
}

/**
 * 前置校验。
 *
 * 顺序按「组长的动线」排：先人、再时刻、再结论、最后清单版本行 ——
 * 报错第一条就是他最先要填的那一栏。
 */
export function validateCriticalConfirm(form: CriticalConfirmForm): CriticalConfirmValidation {
  const issues: CriticalConfirmIssue[] = [];

  if (trimmed(form.confirmer_1) === '') {
    issues.push({
      field: 'confirmer_1',
      message: '请填第一位确认人（检验师姓名）',
    });
  }
  if (trimmed(form.confirmer_2) === '') {
    issues.push({
      field: 'confirmer_2',
      message: '请填第二位确认人；夜班单人值守时按院内口径填两次核对记录',
    });
  }
  if (trimmed(form.signed_at) === '') {
    issues.push({ field: 'signed_at', message: '请填签字时刻' });
  } else if (signedAtToIso(form.signed_at) === null) {
    issues.push({
      field: 'signed_at',
      message: '签字时刻格式不对，应为 YYYY-MM-DD HH:mm',
    });
  }
  if (form.conclusion !== '一致' && form.conclusion !== '不一致') {
    issues.push({ field: 'conclusion', message: '请选择核对结论（一致 / 不一致）' });
  }
  if (trimmed(form.threshold_source) === '') {
    issues.push({
      field: 'threshold_source',
      message: '缺院内危急值清单版本行，没法记「当时按哪一版判的」',
    });
  }

  return {
    ok: issues.length === 0,
    issues,
    message: issues.length === 0 ? null : issues[0].message,
  };
}

/**
 * 表单 → 签字回执。
 *
 * 确认人两栏都填了才调用（校验不过时调用方不会走到这里）；
 * 夜班单人双次时两栏是同一个人 —— **记两条核对记录**，不去重。
 */
export function buildSignoffReceipt(
  form: CriticalConfirmForm,
  waitKey: string,
): SignoffReceipt {
  return {
    wait_key: waitKey,
    confirmed_by: [trimmed(form.confirmer_1), trimmed(form.confirmer_2)].filter((name) => name !== ''),
    signed_at: signedAtToIso(form.signed_at) ?? trimmed(form.signed_at),
    threshold_source: trimmed(form.threshold_source),
    conclusion: form.conclusion,
  };
}

/** 提交闸门：把表单变成一次提交 */
export interface CriticalConfirmDeps {
  /** 等待键：签字回执按它与挂起配对 */
  wait_key: string;
  /** 主进程侧的提交（写确认记录 + 解除挂起） */
  submit: (receipt: SignoffReceipt) => Promise<SignoffOutcome>;
}

/**
 * 提交。
 *
 * **前置校验不过就不调 `submit`** —— 出站一次都不会发生。
 * 主进程报错时原样带回，界面据此保留已填内容。
 */
export async function submitCriticalConfirm(
  form: CriticalConfirmForm,
  deps: CriticalConfirmDeps,
): Promise<CriticalConfirmSubmitResult> {
  const validation = validateCriticalConfirm(form);
  if (!validation.ok) {
    return {
      ok: false,
      issues: validation.issues,
      message: validation.message,
      outcome: null,
    };
  }

  const receipt = buildSignoffReceipt(form, deps.wait_key);
  try {
    const outcome = await deps.submit(receipt);
    return {
      ok: outcome.ok,
      issues: [],
      message: outcome.message,
      outcome,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      issues: [],
      message: `提交失败：${reason}（已填内容保留，可直接重试）`,
      outcome: null,
    };
  }
}

/** 阈值行的中文说法 */
export function thresholdText(view: CriticalConfirmView): string {
  if (view.threshold === null) return '未记录';
  const side = view.threshold_side === 'low' ? '低于下限' : '高于上限';
  const unit = trimmed(view.unit);
  return unit === '' ? `${side} ${view.threshold}` : `${side} ${view.threshold} ${unit}`;
}

/** 命中方向的中文说法 */
export function thresholdSideText(side: 'low' | 'high' | null): string {
  if (side === 'low') return '低于危急值下限';
  if (side === 'high') return '高于危急值上限';
  return '方向未记录';
}

/** 结果值 + 单位的说法 */
export function resultValueText(view: CriticalConfirmView): string {
  const value = trimmed(view.result_value);
  if (value === '') return UNKNOWN_TEXT;
  const unit = trimmed(view.unit);
  return unit === '' ? value : `${value} ${unit}`;
}

/**
 * 从运行记录算出抽屉的输入。
 *
 * 只有**挂着等人签字**的标本才给抽屉 —— 没有挂起就没有要解除的挂起。
 */
export function toCriticalConfirmView(run: RunRecord): CriticalConfirmView | null {
  const pause = run.pause;
  if (!pause || pause.status !== 'waiting') return null;
  const adjudication = run.adjudication;

  return {
    run_id: run.run_id,
    specimen_no: run.specimen_no || UNKNOWN_TEXT,
    test_name: run.test_name || run.test_code || UNKNOWN_TEXT,
    analyzer_id: run.analyzer_id || UNKNOWN_TEXT,
    result_value: run.result_value || '',
    unit: run.unit || '',
    ref_range: run.ref_range || '',
    abnormal_flag: run.abnormal_flag || '',
    threshold: adjudication?.critical_threshold ?? null,
    threshold_side: adjudication?.critical_side ?? null,
    threshold_source: pause.threshold_source || adjudication?.threshold_source || null,
    wait_key: pause.wait_key,
    waited_text: waitedText(pause.paused_at),
  };
}

/** 已等待时长的说法（缺时刻写「未知」，不按 0 计） */
export function waitedText(pausedAt: string, now?: string): string {
  if (!pausedAt) return '未知';
  const from = Date.parse(pausedAt);
  if (!Number.isFinite(from)) return '未知';
  const to = now ? Date.parse(now) : Date.now();
  if (!Number.isFinite(to)) return '未知';
  const ms = Math.max(0, to - from);
  const totalMinutes = Math.floor(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${totalMinutes} 分`;
}
