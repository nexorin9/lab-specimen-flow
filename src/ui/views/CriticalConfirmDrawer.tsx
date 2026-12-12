/**
 * 危急值确认抽屉 —— 双人核对 + 签字 + 恢复推进。
 *
 * 这是**唯一**能解除危急值挂起的地方：没有这张签字回执，
 * 出站 `/critical-values` 一次都不会被调用（闸门在 `src/engine/pause.ts`）。
 *
 * 抽屉里摆四样东西，缺一不可：
 *
 * 1. **这条结果本身** —— 结果值、单位、参考区间、异常标志；
 * 2. **核对时对着看的那一行** —— 命中的是哪条危急值阈值、偏高还是偏低、
 *    当时按的是哪一版院内清单；
 * 3. **两个人的核对记录** —— 两位确认人 + 签字时刻 + 核对结论；
 * 4. **为什么现在还不能放行** —— 缺什么就写缺什么，不写「请完善信息」。
 *
 * **只做核对，不做诊断**：抽屉里没有任何诊断或治疗建议，
 * 摆出来的都是本院清单里的阈值与这条标本的结果值。
 */
import { useEffect, useMemo, useState } from 'react';
import { ClipboardCheck, TriangleAlert } from 'lucide-react';
import type { SignoffOutcome, SignoffReceipt } from '../../core/types.ts';
import { Button, Drawer, Input } from '../components/index.ts';
import {
  emptyCriticalConfirmForm,
  resultValueText,
  submitCriticalConfirm,
  thresholdSideText,
  thresholdText,
  validateCriticalConfirm,
  type CriticalConfirmForm,
  type CriticalConfirmView,
} from '../critical-confirm.ts';

export interface CriticalConfirmDrawerProps {
  /** 抽屉是否打开 */
  open: boolean;
  /** 待确认标本；关着时可为 null */
  view: CriticalConfirmView | null;
  /** 提交回调：把签字回执交给主进程（写确认记录 + 解除挂起） */
  onSubmit?: (receipt: SignoffReceipt) => Promise<SignoffOutcome>;
  /** 提交成功后回调（界面据此刷新清单） */
  onSubmitted?: (outcome: SignoffOutcome) => void;
  /** 关闭抽屉 */
  onClose: () => void;
}

/** 结论下拉的选项 */
const CONCLUSION_OPTIONS: ReadonlyArray<{ value: '一致' | '不一致'; label: string }> = [
  { value: '一致', label: '一致：两人核对的结论相同' },
  { value: '不一致', label: '不一致：两人核对的结论不同，需上报' },
];

/** 字段 → 短标签（底部的「还差哪几项」用短名，不用整句） */
const FIELD_LABELS: Record<string, string> = {
  confirmer_1: '第一位确认人',
  confirmer_2: '第二位确认人',
  signed_at: '签字时刻',
  conclusion: '核对结论',
  threshold_source: '清单版本行',
};

/** 缺项短标签串（「还差 3 项：第一位确认人、第二位确认人、签字时刻」） */
function missingLabels(validation: { issues: ReadonlyArray<{ field: string }> }): string {
  return validation.issues.map((issue) => FIELD_LABELS[issue.field] ?? issue.field).join('、');
}

export function CriticalConfirmDrawer({
  open,
  view,
  onSubmit,
  onSubmitted,
  onClose,
}: CriticalConfirmDrawerProps) {
  const [form, setForm] = useState<CriticalConfirmForm>(() =>
    emptyCriticalConfirmForm(view?.threshold_source ?? ''),
  );
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  /**
   * 有没有尝试过提交。
   *
   * 决定缺项怎么显示：**还没提交过就摆中性提示**（还差哪几项），
   * 提交被拒后才把红框与红字摆出来 —— 一打开就一片红，
   * 看着像表单坏了，而不是像「还差几项」。
   */
  const [attempted, setAttempted] = useState(false);

  // 换一条标本就重置表单 —— 上一条的姓名与时刻不能带到下一条上
  useEffect(() => {
    setForm(emptyCriticalConfirmForm(view?.threshold_source ?? ''));
    setFailure(null);
    setAttempted(false);
  }, [view?.run_id, view?.threshold_source]);

  const validation = useMemo(() => validateCriticalConfirm(form), [form]);
  const issueOf = (field: string): string | undefined =>
    validation.issues.find((issue) => issue.field === field)?.message;

  const patch = (next: Partial<CriticalConfirmForm>): void => {
    setForm((current) => ({ ...current, ...next }));
  };

  /** 回车也算一次提交尝试（提交按钮此刻是禁用的） */
  const attempt = (): void => {
    setAttempted(true);
  };

  const handleSubmit = async (): Promise<void> => {
    if (!view || !onSubmit) return;
    setAttempted(true);
    if (!validation.ok) {
      // 前置校验拦下：**一次都不发出去**，只说清缺什么
      setFailure(validation.message);
      return;
    }
    setSubmitting(true);
    setFailure(null);
    const result = await submitCriticalConfirm(form, {
      wait_key: view.wait_key,
      submit: onSubmit,
    });
    setSubmitting(false);
    if (!result.ok) {
      // 失败**保留已填内容** —— 组长填的姓名与时刻不丢，改一处就能重试
      setFailure(result.message);
      return;
    }
    onSubmitted?.(result.outcome as SignoffOutcome);
  };

  return (
    <Drawer
      open={open}
      title="危急值双人核对签字"
      subtitle={
        view
          ? `${view.specimen_no} · ${view.test_name} · ${view.analyzer_id} · 已等待 ${view.waited_text}`
          : undefined
      }
      onClose={onClose}
      footer={
        <div className="cc__footer">
          <span className="cc__footer-note">
            {validation.ok
              ? '核对无误后提交，写入确认记录并解除挂起'
              : attempted
                ? validation.message
                : `还差 ${validation.issues.length} 项：${missingLabels(validation)}`}
          </span>
          <div className="cc__footer-actions">
            <Button variant="ghost" size="sm" onClick={onClose}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<ClipboardCheck size={14} aria-hidden="true" />}
              disabled={!validation.ok}
              loading={submitting}
              onClick={() => {
                void handleSubmit();
              }}
            >
              双人核对签字
            </Button>
          </div>
        </div>
      }
    >
      {!view ? (
        <p className="text-subtle">没有待确认的危急值标本。</p>
      ) : (
        <>
          <section className="cc__block">
            <h3 className="cc__block-title">这条结果</h3>
            <div className="cc__result">
              <span className="cc__result-value tabular">{resultValueText(view)}</span>
              <span className="cc__result-flag">{view.abnormal_flag || '—'}</span>
            </div>
            <dl className="facts">
              <div className="facts__row">
                <dt className="facts__label">参考区间</dt>
                <dd className="facts__value facts__value--mono">{view.ref_range || '—'}</dd>
              </div>
              <div className="facts__row">
                <dt className="facts__label">危急值阈值</dt>
                <dd className="facts__value facts__value--mono">{thresholdText(view)}</dd>
              </div>
              <div className="facts__row">
                <dt className="facts__label">命中方向</dt>
                <dd className="facts__value">{thresholdSideText(view.threshold_side)}</dd>
              </div>
            </dl>
            <p className="cc__note">
              抽屉只摆本院清单里的阈值与这条结果，供两人核对；不给诊断或治疗建议。
            </p>
          </section>

          <section className="cc__block" onKeyDown={(event) => {
            if (event.key === 'Enter') attempt();
          }}>
            <h3 className="cc__block-title">双人核对记录</h3>

            <Input
              label="第一位确认人"
              id="cc-confirmer-1"
              value={form.confirmer_1}
              error={attempted ? issueOf('confirmer_1') : undefined}
              hint={attempted ? undefined : issueOf('confirmer_1') ?? '检验师姓名'}
              autoComplete="off"
              onChange={(event) => patch({ confirmer_1: event.target.value })}
            />

            <Input
              label="第二位确认人"
              id="cc-confirmer-2"
              value={form.confirmer_2}
              error={attempted ? issueOf('confirmer_2') : undefined}
              hint={
                attempted
                  ? undefined
                  : (issueOf('confirmer_2') ?? '夜班单人值守时按院内口径填两次核对记录（同一人填两栏）')
              }
              autoComplete="off"
              onChange={(event) => patch({ confirmer_2: event.target.value })}
            />

            <Input
              label="签字时刻"
              id="cc-signed-at"
              type="datetime-local"
              value={form.signed_at}
              error={attempted ? issueOf('signed_at') : undefined}
              hint={attempted ? undefined : issueOf('signed_at') ?? '两人核完结果、签下名字的时刻'}
              onChange={(event) => patch({ signed_at: event.target.value })}
            />

            <div className={attempted && issueOf('conclusion') ? 'field field--error' : 'field'}>
              <label className="field__label" htmlFor="cc-conclusion">
                核对结论
              </label>
              <div className="field__row">
                <select
                  id="cc-conclusion"
                  className="field__control"
                  value={form.conclusion}
                  onChange={(event) =>
                    patch({ conclusion: event.target.value as '一致' | '不一致' })
                  }
                >
                  {CONCLUSION_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              {attempted && issueOf('conclusion') ? (
                <span className="field__error" role="alert">
                  {issueOf('conclusion')}
                </span>
              ) : null}
            </div>

            {/*
              清单版本行**只读**：它写的是「当时按哪一版清单判的」，
              改了就等于把判定依据换掉了 —— 所以锁死，不给改。
            */}
            <Input
              label="所依据的院内危急值清单版本行"
              id="cc-threshold-source"
              value={form.threshold_source}
              readOnly
              disabled
              error={attempted ? issueOf('threshold_source') : undefined}
              hint={
                attempted
                  ? undefined
                  : (issueOf('threshold_source') ?? '这一版是判定时用的清单版本行，随签字记录一起留档')
              }
            />
          </section>

          {failure ? (
            <p className="cc__failure" role="alert">
              <TriangleAlert size={14} aria-hidden="true" />
              {failure}
            </p>
          ) : null}
        </>
      )}
    </Drawer>
  );
}

export default CriticalConfirmDrawer;
