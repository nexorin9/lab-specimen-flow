/**
 * 连接配置页 —— 技术组长现场按仪器逐台调参数时看的那一屏。
 *
 * 这一屏回答三个问题，一个都不能靠猜：
 *
 * 1. **现在真正生效的是什么** —— 连接地址、监听端口、投递目录、危急值清单路径、
 *    模型端点主机名，全部显示解析后的实际值，不是字段说明；
 * 2. **缺了什么、少了哪条能力** —— 关键项缺失红字标「不可用」并写明影响哪条能力
 *    （结果写不回去？申请单查不到？），非关键项缺失显示默认值并注明「使用默认值」；
 * 3. **自检过了没有** —— 「自检」按钮跑的是 CLI `doctor` 的**同一套逻辑**
 *    （`src/config/doctor.ts`），逐条列出通过项与不通过项。
 *
 * 凭据只显示「已配置（末 4 位）」，页面**没有**明文回显的位置 ——
 * 这一屏经常被截图进工单。
 */
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import {
  Activity,
  CircleAlert,
  CircleHelp,
  CheckCircle2,
  KeyRound,
  Link2,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-react';
import { Button, Drawer, EmptyState, ErrorState, LoadingState } from '../components/index.ts';
import type { ConfigIssueRow, ConfigViewModel } from '../config-view.ts';
import { createConfigSource, type ConfigBundle, type ConfigSource } from '../config-source.ts';
import {
  DOCTOR_STATUS_LABELS,
  type DoctorCheck,
  type DoctorReport,
  type DoctorStatus,
} from '../../config/doctor.ts';

/* ------------------------------------------------------------------ *
 * 小组件
 * ------------------------------------------------------------------ */

/** 状态图标（自检结果用） */
const STATUS_ICON: Record<DoctorStatus, typeof CheckCircle2> = {
  pass: CheckCircle2,
  fail: CircleAlert,
  warn: CircleHelp,
};

/** 状态徽标的类名后缀 */
const STATUS_CLASS: Record<DoctorStatus, string> = {
  pass: 'cfg__check--pass',
  fail: 'cfg__check--fail',
  warn: 'cfg__check--warn',
};

/** 能力块卡片 */
function CapabilityCard({ row }: { row: ConfigViewModel['capabilities'][number] }) {
  return (
    <div className={row.available ? 'cfg__cap' : 'cfg__cap cfg__cap--down'}>
      <div className="cfg__cap-head">
        <span className="cfg__cap-name">{row.label}</span>
        <span className={row.available ? 'cfg__pill cfg__pill--ok' : 'cfg__pill cfg__pill--down'}>
          {row.available ? '可用' : '不可用'}
        </span>
      </div>
      <p className="cfg__cap-meta">
        {row.available
          ? row.degraded
            ? '可用（有项走了默认值）'
            : '可用'
          : `不可用：${row.impact}`}
      </p>
      {row.missing.length > 0 ? (
        <p className="cfg__cap-keys tabular">{row.missing.join('、')}</p>
      ) : null}
    </div>
  );
}

/** 缺项提示一条 */
function IssueLine({ issue }: { issue: ConfigIssueRow }) {
  return (
    <li className={`cfg__issue cfg__issue--${issue.severity}`}>
      <span className="cfg__issue-key tabular">{issue.key}</span>
      <span className="cfg__issue-text">{issue.message}</span>
      <span className="cfg__issue-group">{issue.group}</span>
    </li>
  );
}

/** 自检检查项一条 */
function CheckLine({ check }: { check: DoctorCheck }) {
  const Icon = STATUS_ICON[check.status];
  return (
    <li className={`cfg__check ${STATUS_CLASS[check.status]}`}>
      <Icon className="cfg__check-icon" size={14} aria-hidden="true" />
      <span className="cfg__check-label">{check.label}</span>
      <span className="cfg__check-status">{DOCTOR_STATUS_LABELS[check.status]}</span>
      <span className="cfg__check-detail">{check.detail}</span>
    </li>
  );
}

/* ------------------------------------------------------------------ *
 * 页面内容
 * ------------------------------------------------------------------ */

export interface ConfigViewProps {
  /** 视图模型（凭据已脱敏） */
  model: ConfigViewModel;
  /** 自检报告 */
  doctor: DoctorReport;
  /** 自检进行中 */
  checking?: boolean;
  /** 跑自检 */
  onSelfCheck?: () => void;
  /** 重新读取配置 */
  onReload?: () => void;
}

export function ConfigView({
  model,
  doctor,
  checking = false,
  onSelfCheck,
  onReload,
}: ConfigViewProps) {
  /** 参数按能力块分组展示：一组一行标题，读起来像一张配置单 */
  const groupedParams = useMemo(() => {
    const groups: { group: string; rows: ConfigViewModel['params'] }[] = [];
    for (const row of model.params) {
      const last = groups[groups.length - 1];
      if (last && last.group === row.group) {
        last.rows.push(row);
        continue;
      }
      groups.push({ group: row.group, rows: [row] });
    }
    return groups;
  }, [model.params]);

  const orderedIssues = useMemo(
    () => [
      ...model.criticalIssues,
      ...model.capabilityIssues,
      ...model.invalidIssues,
      ...model.optionalIssues,
    ],
    [model],
  );

  return (
    <div className="cfg">
      <section className="cfg__block">
        <div className="cfg__block-head">
          <h3 className="cfg__block-title">能力可用性</h3>
          <span className="cfg__hint">
            {model.capabilities.filter((row) => row.available).length} / {model.capabilities.length}{' '}
            条能力可用
          </span>
        </div>
        <div className="cfg__cap-grid">
          {model.capabilities.map((row) => (
            <CapabilityCard key={row.capability} row={row} />
          ))}
        </div>
      </section>

      <section className="cfg__block">
        <div className="cfg__block-head">
          <h3 className="cfg__block-title">
            <Link2 size={14} aria-hidden="true" /> 连接地址
          </h3>
          <span className="cfg__hint">显示的是解析后的实际地址</span>
        </div>
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">用途</th>
                <th scope="col">生效地址</th>
                <th scope="col">状态</th>
              </tr>
            </thead>
            <tbody>
              {model.endpoints.map((row) => (
                <tr key={row.name}>
                  <th scope="row">{row.name}</th>
                  <td className="table__mono">
                    <span className="table__truncate" title={row.url}>
                      {row.url || '未派生'}
                    </span>
                  </td>
                  <td>
                    {row.available ? (
                      <span className="cfg__pill cfg__pill--ok">可用</span>
                    ) : (
                      <span className="cfg__pill cfg__pill--down">不可用</span>
                    )}
                    {row.note ? <span className="cfg__cell-note">{row.note}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="cfg__block">
        <div className="cfg__block-head">
          <h3 className="cfg__block-title">
            <SlidersHorizontal size={14} aria-hidden="true" /> 现场参数
          </h3>
          <span className="cfg__hint">缺项走默认值时标「使用默认值」</span>
        </div>
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">参数</th>
                <th scope="col">生效值</th>
                <th scope="col">来源</th>
                <th scope="col">说明</th>
              </tr>
            </thead>
            <tbody>
              {groupedParams.map((group) => (
                <Fragment key={group.group}>
                  <tr className="cfg__group-row">
                    <th scope="row" colSpan={4}>
                      {group.group}
                    </th>
                  </tr>
                  {group.rows.map((row) => (
                    <tr key={row.key}>
                      <th scope="row">
                        {row.label}
                        {row.required ? <span className="cfg__req">关键</span> : null}
                      </th>
                      <td className="table__mono">
                        <span className="table__truncate" title={row.value}>
                          {row.value}
                        </span>
                        {row.defaulted ? <span className="cfg__tag">使用默认值</span> : null}
                        {!row.present && !row.defaulted ? (
                          <span className="cfg__tag cfg__tag--down">未配置</span>
                        ) : null}
                      </td>
                      <td className="table__mono cfg__src">{row.key}</td>
                      <td>
                        <span className="cfg__cell-note">{row.note ?? ''}</span>
                      </td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="cfg__block">
        <div className="cfg__block-head">
          <h3 className="cfg__block-title">
            <KeyRound size={14} aria-hidden="true" /> 凭据
          </h3>
          <span className="cfg__hint">只显示末 4 位，页面不回显明文</span>
        </div>
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">凭据</th>
                <th scope="col">状态</th>
              </tr>
            </thead>
            <tbody>
              {model.credentials.map((row) => (
                <tr key={row.key}>
                  <th scope="row">
                    {row.label}
                    <span className="cfg__src tabular">{row.key}</span>
                  </th>
                  <td className="table__mono">{row.display}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="cfg__block">
        <div className="cfg__block-head">
          <h3 className="cfg__block-title">缺项与提示</h3>
          <span className="cfg__hint">
            关键项 {model.criticalIssues.length} · 能力缺项 {model.capabilityIssues.length} · 其他{' '}
            {model.optionalIssues.length + model.invalidIssues.length}
          </span>
        </div>
        {orderedIssues.length === 0 ? (
          <p className="cfg__ok">全部变量位都已配置，没有缺项。</p>
        ) : (
          <ul className="cfg__issues">
            {orderedIssues.map((issue) => (
              <IssueLine key={`${issue.key}-${issue.severity}`} issue={issue} />
            ))}
          </ul>
        )}
      </section>

      <section className="cfg__block">
        <div className="cfg__block-head">
          <h3 className="cfg__block-title">
            <Activity size={14} aria-hidden="true" /> 自检
          </h3>
          <div className="cfg__actions">
            {onReload ? (
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw size={14} aria-hidden="true" />}
                onClick={onReload}
              >
                重新读取
              </Button>
            ) : null}
            {onSelfCheck ? (
              <Button
                variant="primary"
                size="sm"
                loading={checking}
                icon={<Activity size={14} aria-hidden="true" />}
                onClick={onSelfCheck}
              >
                跑一次自检
              </Button>
            ) : null}
          </div>
        </div>
        <p className="cfg__note">
          自检与命令行自检是同一套检查项；文件存在性由主进程侧探测，
          渲染进程读不到时会显示「未核对」而不是「通过」。
        </p>
        <ul className="cfg__checks">
          {doctor.checks.map((check) => (
            <CheckLine key={check.id} check={check} />
          ))}
        </ul>
        <p className="cfg__note">
          合计：<span className="tabular">{doctor.passed}</span> 项通过 ·{' '}
          <span className="tabular">{doctor.failed}</span> 项不通过 ·{' '}
          <span className="tabular">{doctor.warned}</span> 项未核对
        </p>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 抽屉外壳
 * ------------------------------------------------------------------ */

export interface ConfigDrawerProps {
  /** 抽屉是否打开 */
  open: boolean;
  /** 数据源（测试可注入） */
  source?: ConfigSource;
  /** 关闭抽屉 */
  onClose: () => void;
}

/**
 * 连接配置抽屉。
 *
 * 打开时读一次配置，「跑一次自检」按钮单独触发一次自检。
 * 数据源默认取本进程环境变量；Electron 下主进程桥接上后由主进程提供权威值。
 */
export function ConfigDrawer({ open, source, onClose }: ConfigDrawerProps) {
  const dataSource = useMemo(() => source ?? createConfigSource(), [source]);
  const [bundle, setBundle] = useState<ConfigBundle | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<{ code?: string; title: string; description: string } | null>(
    null,
  );
  const [checking, setChecking] = useState(false);

  const load = useCallback(async () => {
    setState('loading');
    try {
      const next = await dataSource.load();
      setBundle(next);
      setState('ready');
      setError(null);
    } catch (err) {
      setError({
        code: 'CONFIG_LOAD_FAILED',
        title: '配置读不出来',
        description:
          err instanceof Error
            ? err.message
            : '读取运行期配置失败，请让信息科确认启动环境变量后重试。',
      });
      setState('error');
    }
  }, [dataSource]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load]);

  const runSelfCheck = useCallback(async () => {
    setChecking(true);
    try {
      const report = await dataSource.selfCheck();
      setBundle((current) => (current ? { ...current, doctor: report } : current));
    } catch {
      // 自检失败就如实说失败，不假装通过。
      setError({
        code: 'SELF_CHECK_FAILED',
        title: '自检没跑起来',
        description: '自检过程出错，请改用命令行自检复核。',
      });
    } finally {
      setChecking(false);
    }
  }, [dataSource]);

  const renderBody = (): ReactElement => {
    if (state === 'loading') {
      return <LoadingState rows={6} message="正在读运行期实际参数…" />;
    }
    if (state === 'error') {
      return (
        <ErrorState
          code={error?.code}
          title={error?.title ?? '配置读不出来'}
          description={error?.description ?? '读取运行期配置失败，请让信息科确认启动环境变量后重试。'}
        />
      );
    }
    if (!bundle) {
      return (
        <EmptyState
          title="还没有读到运行期配置"
          description="请让信息科确认启动时带上环境变量后点「重新读取」。"
        />
      );
    }
    return (
      <ConfigView
        model={bundle.model}
        doctor={bundle.doctor}
        checking={checking}
        onSelfCheck={() => {
          void runSelfCheck();
        }}
        onReload={() => {
          void load();
        }}
      />
    );
  };

  return (
    <Drawer
      open={open}
      wide
      title="连接配置"
      subtitle={
        bundle
          ? `数据来源：${bundle.origin === 'bridge' ? '主进程桥' : '本进程环境变量'} · 自检 ${bundle.doctor.passed} 项通过 / ${bundle.doctor.failed} 项不通过`
          : '现在真正生效的参数与缺项提示'
      }
      onClose={onClose}
    >
      {renderBody()}
    </Drawer>
  );
}

export default ConfigView;
