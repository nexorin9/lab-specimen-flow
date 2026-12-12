/**
 * 标本详情面板 —— 技术组长看「这条标本卡在哪一步」的那一屏。
 *
 * 面板回答四个问题，每个问题一个区块：
 *
 * 1. **它卡在哪一步、等了多久** —— 分段时间轴（`TimelineBar`）+ 每步三态时刻；
 * 2. **失败时原文是什么** —— 失败证据句（等宽字体，可一键复制给厂商工程师）；
 * 3. **为什么没绑上** —— 绑定结论、候选数、拒绝原因码；
 * 4. **危急值还欠什么** —— 清单版本行、确认人、签字时刻。
 *
 * 组件是**纯展示**：数据由 `src/ui/specimen-detail.ts` 算好传进来，
 * 这里不自己解释口径、不自己造数据、不写裸色值与裸字号。
 */
import { useState } from 'react';
import { Check, ClipboardCheck, Copy, TriangleAlert } from 'lucide-react';
import { Button, StatusBadge, TimelineBar } from '../components/index.ts';
import { copyText } from '../clipboard.ts';
import { UNKNOWN_TEXT } from '../copy.ts';
import { candidateCountText, formatMoment } from '../specimen-detail.ts';
import type { SpecimenDetailView } from '../types.ts';

/** 复制按钮的三种状态 */
type CopyState = 'idle' | 'copied' | 'failed';

export interface SpecimenDetailProps {
  /** 详情视图模型 */
  detail: SpecimenDetailView;
  /** 复制回调（测试可注入；不给则走系统剪贴板） */
  onCopy?: (text: string) => void;
  /** 打开危急值确认抽屉（挂着等人签字时才有这个动作） */
  onOpenCriticalConfirm?: () => void;
}

/** 键值对一行 */
function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="facts__row">
      <dt className="facts__label">{label}</dt>
      <dd className={mono ? 'facts__value facts__value--mono' : 'facts__value'}>{value}</dd>
    </div>
  );
}

export function SpecimenDetail({ detail, onCopy, onOpenCriticalConfirm }: SpecimenDetailProps) {
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const failure = detail.failure;

  const handleCopy = async (): Promise<void> => {
    if (!failure?.evidence_span) return;
    const ok = onCopy ? await copyText(failure.evidence_span, onCopy) : await copyText(failure.evidence_span);
    setCopyState(ok ? 'copied' : 'failed');
  };

  return (
    <div className="panel" data-run-id={detail.run_id}>
      <div className="panel__head">
        <div>
          <span className="text-subtle">标本号</span>
          <h2 className="panel__title">{detail.specimen_no}</h2>
          <p className="panel__source">
            来源：{detail.source_ref || UNKNOWN_TEXT} 第 {detail.source_line_ref || 0} 行 ·{' '}
            {detail.analyzer_id} · {detail.test_name}
          </p>
        </div>
        <StatusBadge state={detail.state} />
      </div>

      <div className="panel__block">
        <h3 className="panel__block-title">标本流转时间轴</h3>
        <TimelineBar segments={detail.segments} wallSpanText={detail.wall_span_text} />

        <table className="trace">
          <thead>
            <tr>
              <th scope="col">步骤</th>
              <th scope="col">排队</th>
              <th scope="col">开始</th>
              <th scope="col">结束</th>
              <th scope="col" className="numeric">
                时长
              </th>
            </tr>
          </thead>
          <tbody>
            {detail.steps.length === 0 ? (
              <tr>
                <td colSpan={5} className="trace__empty">
                  还没有步骤记录，这条标本刚登记。
                </td>
              </tr>
            ) : (
              detail.steps.map((step, index) => (
                <tr
                  key={`${step.name}-${index}`}
                  className={step.status === 'failed' ? 'trace__row is-failed' : 'trace__row'}
                >
                  <th scope="row" className="trace__step">
                    {step.name}
                  </th>
                  <td className="trace__moment">{step.queued_clock}</td>
                  <td className="trace__moment">{step.started_clock}</td>
                  <td className="trace__moment">{step.ended_clock}</td>
                  <td className="numeric trace__duration">{step.duration_text}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {failure ? (
        <div className="panel__block">
          <h3 className="panel__block-title">失败证据</h3>
          <dl className="facts">
            <Fact label="失败步骤" value={failure.step_name ?? UNKNOWN_TEXT} />
            <Fact label="错误码" value={failure.error_code ?? UNKNOWN_TEXT} mono />
            <Fact label="失败分类" value={failure.error_class ?? UNKNOWN_TEXT} />
            <Fact label="重试次数" value={String(failure.attempts)} />
          </dl>
          {failure.evidence_span ? (
            <>
              {failure.anchor ? (
                <p className="detail__anchor">
                  原文锚点 {failure.anchor.field} = {failure.anchor.value}（第 {failure.anchor.line} 行）
                </p>
              ) : null}
              <pre className="evidence" data-evidence="true">
                {failure.evidence_span}
              </pre>
              <div className="evidence__bar">
                <span className="text-subtle">
                  {copyState === 'copied'
                    ? '已复制，可直接粘给厂商工程师'
                    : copyState === 'failed'
                      ? '复制失败，请手动选中上面的原文'
                      : '原文摘录，一个字未改'}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={
                    copyState === 'copied' ? (
                      <Check size={14} aria-hidden="true" />
                    ) : (
                      <Copy size={14} aria-hidden="true" />
                    )
                  }
                  onClick={() => {
                    void handleCopy();
                  }}
                >
                  {copyState === 'copied' ? '已复制' : '复制'}
                </Button>
              </div>
            </>
          ) : (
            <p className="text-subtle">这条没有留下失败证据句（失败发生在取数阶段，原始报文里没有对应摘录）。</p>
          )}
        </div>
      ) : null}

      <div className="panel__block">
        <h3 className="panel__block-title">绑定与拒判</h3>
        <dl className="facts">
          <Fact label="绑定结论" value={detail.binding.label} />
          <Fact label="候选数" value={candidateCountText(detail.binding)} />
          <Fact label="申请单号" value={detail.binding.order_no || UNKNOWN_TEXT} mono />
          <Fact label="拒绝原因码" value={detail.binding.error_code ?? UNKNOWN_TEXT} mono />
          <Fact label="规则号" value={detail.binding.rule_id ?? UNKNOWN_TEXT} mono />
        </dl>
        {detail.binding.reason ? <p className="detail__reason">{detail.binding.reason}</p> : null}
      </div>

      {detail.critical ? (
        <div className="panel__block">
          <h3 className="panel__block-title">危急值</h3>
          <dl className="facts">
            <Fact label="清单版本行" value={detail.critical.threshold_source ?? UNKNOWN_TEXT} />
            <Fact
              label="危急值阈值"
              value={
                detail.critical.threshold === null
                  ? UNKNOWN_TEXT
                  : `${detail.critical.side === 'low' ? '低于下限' : '高于上限'} ${detail.critical.threshold}`
              }
            />
            <Fact
              label="当前状态"
              value={
                detail.critical.status === 'waiting'
                  ? '待确认'
                  : detail.critical.status === 'resumed'
                    ? '已签字'
                    : detail.critical.status === 'timed_out'
                      ? '待确认超时'
                      : UNKNOWN_TEXT
              }
            />
            <Fact
              label="确认人"
              value={detail.critical.confirmed_by.length > 0 ? detail.critical.confirmed_by.join('、') : '尚无'}
            />
            <Fact label="签字时刻" value={detail.critical.signed_at ? formatMoment(detail.critical.signed_at) : '尚无'} />
          </dl>
          <p className={detail.critical.pending ? 'detail__hint detail__hint--pending' : 'detail__hint'}>
            {detail.critical.pending ? (
              <TriangleAlert size={14} aria-hidden="true" />
            ) : null}
            {detail.critical.hint}
          </p>
          {detail.critical.pending && onOpenCriticalConfirm ? (
            <div className="detail__action">
              <Button
                variant="primary"
                size="sm"
                icon={<ClipboardCheck size={14} aria-hidden="true" />}
                onClick={onOpenCriticalConfirm}
              >
                双人核对签字
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default SpecimenDetail;
