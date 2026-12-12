/**
 * 渲染进程外壳 —— 产品界面入口。
 *
 * 数据走**真实运行数据**：主进程（或快照文件）给一份标本清单快照，
 * 这一层只负责把它摆到屏幕上（`useSpecimenData` → `MainView`）。
 *
 * 一屏一个主角：清单表是主角，顶部四个数字是它的入口，
 * 顶部操作条只有一个主操作（打开异常清单抽屉；导出在抽屉里按筛选导出）。
 */
import { useEffect, useMemo, useState } from 'react';
import { ClipboardList, Download, FlaskConical, Settings } from 'lucide-react';
import { Button } from './components/index.ts';
import { createBridgeDataSource, readLabBridge } from './data-source.ts';
import type { SpecimenDataSource } from './data-source.ts';
import { useSpecimenData } from './use-specimen-data.ts';
import { buildSpecimenDetail } from './specimen-detail.ts';
import { toCriticalConfirmView } from './critical-confirm.ts';
import { toAnomalyRows } from './anomaly-list.ts';
import { MainView } from './views/MainView.tsx';
import { SpecimenDetailPanel } from './views/SpecimenDetailPanel.tsx';
import { CriticalConfirmDrawer } from './views/CriticalConfirmDrawer.tsx';
import { AnomalyDrawer } from './views/AnomalyDrawer.tsx';
import { ConfigDrawer } from './views/ConfigView.tsx';
import type { SignoffOutcome, SignoffReceipt } from '../core/types.ts';
import type { SpecimenListRow } from './types.ts';

/** 快照文件地址（相对页面）；Electron 下由 preload 桥接管，不用它 */
export const DEFAULT_SNAPSHOT_URL = './lab-snapshot.json';

/** 默认数据源：优先用 preload 桥，其次读快照文件 */
const DEFAULT_SOURCE: SpecimenDataSource = createBridgeDataSource(DEFAULT_SNAPSHOT_URL);

export interface AppProps {
  /** 数据源（测试与 Electron 下可注入） */
  source?: SpecimenDataSource;
  /** 当前时刻（测试注入固定时钟） */
  now?: () => string;
}

/**
 * 初始选中项：支持 `?specimen=<运行 ID>` 深链。
 *
 * 深链有两个用处：主进程可以把「这条标本」直接甩到界面上，
 * 截图脚本也能确定性地截到指定那条标本的面板。
 */
function initialSelection(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return new URLSearchParams(window.location.search).get('specimen');
  } catch {
    return null;
  }
}

/**
 * 危急值确认抽屉是否一开始就是打开的：`?critical=1`。
 *
 * 与 `?specimen=` 同一用途 —— 主进程可以直接把「这条要签字的标本」
 * 甩到界面上，截图脚本也能确定性地截到抽屉打开的样子。
 */
function initialCriticalOpen(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('critical') === '1';
  } catch {
    return false;
  }
}

/**
 * 异常清单抽屉是否一开始就是打开的：`?anomaly=1`。
 *
 * 截图脚本与主进程都用它把抽屉直接甩出来。
 */
function initialAnomalyOpen(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('anomaly') === '1';
  } catch {
    return false;
  }
}

/**
 * 连接配置抽屉是否一开始就是打开的：`?config=1`。
 *
 * 截图脚本用它直接截「连接配置」那一屏。
 */
function initialConfigOpen(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('config') === '1';
  } catch {
    return false;
  }
}

export function App({ source = DEFAULT_SOURCE, now }: AppProps) {
  const data = useSpecimenData(source, now);
  const [selectedKey, setSelectedKey] = useState<string | null>(initialSelection);
  const [criticalOpen, setCriticalOpen] = useState<boolean>(initialCriticalOpen);
  const [anomalyOpen, setAnomalyOpen] = useState<boolean>(initialAnomalyOpen);
  const [configOpen, setConfigOpen] = useState<boolean>(initialConfigOpen);

  /**
   * 异常清单条目：只有**失败的**才进清单（写回失败待人工、已转待人工处理、
   * 裁决判了拒判）。挂着等人签字的危急值不算异常 —— 那是待办。
   */
  const anomalyRows = useMemo(
    () =>
      toAnomalyRows(
        data.runs,
        now?.() ?? new Date().toISOString(),
        data.attributions,
      ),
    [data.runs, data.attributions, now],
  );

  const onSelect = (row: SpecimenListRow) => setSelectedKey(row.key);

  /**
   * 详情面板吃的是**运行记录本身**（不是清单行）—— 分段时间轴、每步三态时刻、
   * 绑定结论与危急值分支都只存在于运行索引里。
   *
   * 没选中任何一行时，默认展示清单**第一行**（在办优先、等待最久的排最前）
   * —— 技术组长打开这一屏就该先看到最卡的那条标本，而不是一块空白。
   */
  const effectiveKey = selectedKey ?? data.rows[0]?.key ?? null;
  const selectedRun = useMemo(
    () => data.runs.find((run) => run.run_id === effectiveKey) ?? null,
    [data.runs, effectiveKey],
  );
  const detail = useMemo(
    () => (selectedRun ? buildSpecimenDetail(selectedRun, now?.()) : null),
    [selectedRun, now],
  );

  /**
   * 危急值确认抽屉的输入：只有**挂着等人签字**的标本才给抽屉。
   */
  const criticalView = useMemo(
    () => (selectedRun ? toCriticalConfirmView(selectedRun) : null),
    [selectedRun],
  );

  /**
   * 提交签字回执。
   *
   * 渲染进程不碰事件流 —— 写确认记录、解除挂起由主进程那一侧执行
   * （`src/engine/signoff.ts`）。桥不在时（浏览器预览）如实报失败，
   * **绝不假装提交成功**。
   */
  const submitSignoff = async (receipt: SignoffReceipt): Promise<SignoffOutcome> => {    const bridge = readLabBridge();
    if (!bridge?.submitSignoff) {
      return {
        ok: false,
        error_code: 'SIGNOFF_BRIDGE_MISSING',
        message: '当前未连接主进程，签字无法提交（已填内容保留，可连接后重试）',
        state: null,
        confirmed_by: [],
        signed_at: null,
        threshold_source: null,
      };
    }
    if (!criticalView) {
      return {
        ok: false,
        error_code: 'SIGNOFF_RUN_NOT_FOUND',
        message: '这条标本已经不在了',
        state: null,
        confirmed_by: [],
        signed_at: null,
        threshold_source: null,
      };
    }
    return bridge.submitSignoff(criticalView.run_id, receipt);
  };

  /**
   * 托盘菜单「导出异常清单」走这条指令：主进程让界面打开异常清单抽屉。
   *
   * 组长不打开窗口也能进清单 —— 这是「常驻」带来的便利，
   * 不是多一个入口而已。
   */
  useEffect(() => {
    const bridge = readLabBridge();
    if (!bridge?.onOpenAnomaly) return;
    return bridge.onOpenAnomaly(() => setAnomalyOpen(true));
  }, []);

  return (
    <div className="app">
      <header className="app__topbar">
        <div className="app__brand">
          <span className="app__logo">
            <FlaskConical size={18} aria-hidden="true" />
          </span>
          <div>
            <h1 className="app__title">检验标本流转与回传</h1>
            <p className="app__subtitle">检验中心 · 标本运行看板</p>
          </div>
        </div>
        <div className="app__actions">
          <Button
            variant="ghost"
            size="sm"
            icon={<Settings size={14} aria-hidden="true" />}
            onClick={() => setConfigOpen(true)}
          >
            连接配置
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={<ClipboardList size={14} aria-hidden="true" />}
            onClick={() => setAnomalyOpen(true)}
          >
            异常清单
          </Button>
        </div>
      </header>

      <MainView
        stats={data.stats}
        rows={data.rows}
        state={data.state}
        error={data.error ?? undefined}
        onRetry={data.reload}
        selectedKey={selectedKey}
        onSelect={onSelect}
        detail={
          <SpecimenDetailPanel
            state={data.state}
            detail={detail}
            error={data.error ?? undefined}
            onRetry={data.reload}
            emptyAction={
              <Button
                variant="primary"
                size="sm"
                icon={<Download size={14} aria-hidden="true" />}
              >
                选择投递目录
              </Button>
            }
            onOpenCriticalConfirm={criticalView ? () => setCriticalOpen(true) : undefined}
          />
        }
      />

      <CriticalConfirmDrawer
        open={criticalOpen}
        view={criticalView}
        onSubmit={submitSignoff}
        onSubmitted={() => {
          setCriticalOpen(false);
          data.reload();
        }}
        onClose={() => setCriticalOpen(false)}
      />

      <AnomalyDrawer
        open={anomalyOpen}
        rows={anomalyRows}
        state={data.state}
        error={data.error ?? undefined}
        onRetry={data.reload}
        onClose={() => setAnomalyOpen(false)}
      />

      <ConfigDrawer open={configOpen} onClose={() => setConfigOpen(false)} />

      <footer className="app__statusbar">
        <span className="app__status">
          <span className="app__status-dot" />
          监听 127.0.0.1:5157 · 已就绪
        </span>
        <span className="app__status">
          <span className="app__status-dot app__status-dot--warn" />
          {data.loadedAt ? `数据快照 ${data.loadedAt.replace('T', ' ').slice(0, 19)}` : '正在取标本清单…'}
        </span>
      </footer>
    </div>
  );
}

export default App;
