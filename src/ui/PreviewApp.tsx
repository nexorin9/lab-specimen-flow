/**
 * 骨架预览页 —— 把七态都摆出来看的一屏。
 *
 * 这不是产品界面，是**评审用**的骨架预览：
 * 数据来自 `src/ui/skeleton/sample-data.ts` 的确定性样例，
 * 顶部可切换「满数据 / 加载 / 空 / 错」四条路径，
 * 用来检查七态、间距、字号、徽标与底纹在一屏里是否协调。
 *
 * 三态开关同时驱动**主屏清单表**与**右侧详情面板**（真实界面里两者是同一次取数的两个落点），
 * 异常清单抽屉另有自己的状态开关 —— 三处三态都能在这一屏里逐个点出来。
 *
 * 真正的产品界面是 `src/ui/App.tsx`（接真实运行数据）。
 */
import { useMemo, useState } from 'react';
import { Copy, Download, FlaskConical, Settings } from 'lucide-react';
import { Button, DataTable, StatusBadge, TimelineBar } from './components/index.ts';
import type { TableState } from './components/index.ts';
import { SpecimenDetailPanel } from './views/SpecimenDetailPanel.tsx';
import { AnomalyDrawer } from './views/AnomalyDrawer.tsx';
import {
  SKELETON_BLOCKED,
  SKELETON_EVIDENCE,
  SKELETON_ROWS,
  SKELETON_SEGMENTS,
  SKELETON_STATS,
  SKELETON_WALL_SPAN,
} from './skeleton/sample-data.ts';
import type { SpecimenListRow } from './types.ts';

/** 骨架预览：把加载 / 空 / 错三态也摆出来看 */
const PREVIEW_OPTIONS: { key: TableState; label: string }[] = [
  { key: 'ready', label: '满数据' },
  { key: 'loading', label: '加载' },
  { key: 'empty', label: '空' },
  { key: 'error', label: '错' },
];

/**
 * 深链：`?state=loading|empty|error` 与 `?drawer=1&drawerState=…`。
 *
 * 与 `?specimen=` 同一用途 —— 截图脚本据此确定性地截到指定的那一态，
 * 评审时也能直接把某一态发给同事看，不用先点一遍开关。
 */
function initialState(param: string): TableState {
  if (typeof window === 'undefined') return 'ready';
  try {
    const value = new URLSearchParams(window.location.search).get(param);
    const hit = PREVIEW_OPTIONS.find((option) => option.key === value);
    return hit ? hit.key : 'ready';
  } catch {
    return 'ready';
  }
}

function initialDrawerOpen(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('drawer') === '1';
  } catch {
    return false;
  }
}

export function PreviewApp() {
  const [preview, setPreview] = useState<TableState>(() => initialState('state'));
  const [drawerOpen, setDrawerOpen] = useState(initialDrawerOpen);
  const [drawerState, setDrawerState] = useState<TableState>(() => initialState('drawerState'));
  const [selectedKey, setSelectedKey] = useState<string | null>(
    SKELETON_ROWS.find((row) => row.state === '危急值待确认')?.key ?? null,
  );

  const selected = useMemo(
    () => SKELETON_ROWS.find((row) => row.key === selectedKey) ?? null,
    [selectedKey],
  );

  const onSelect = (row: SpecimenListRow): void => setSelectedKey(row.key);

  /** 主屏与详情面板共用一个数据状态 —— 真实界面里也是同一次取数 */
  const detailState: TableState = preview;

  return (
    <div className="app">
      <header className="app__topbar">
        <div className="app__brand">
          <span className="app__logo">
            <FlaskConical size={18} aria-hidden="true" />
          </span>
          <div>
            <h1 className="app__title">检验标本流转与回传</h1>
            <p className="app__subtitle">上午回传高峰 · 2026-12-09 08:00–11:00 · 检验中心</p>
          </div>
        </div>
        <div className="app__actions">
          <Button variant="ghost" size="sm" icon={<Settings size={14} aria-hidden="true" />}>
            连接配置
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={<Download size={14} aria-hidden="true" />}
            onClick={() => setDrawerOpen(true)}
          >
            异常清单
          </Button>
        </div>
      </header>

      <section className="app__stats" aria-label="关键数字">
        <div className="stat stat--primary">
          <span className="stat__label">待回传</span>
          <span className="stat__value">{SKELETON_STATS.pending}</span>
          <span className="stat__meta">结果已产出、尚未出站</span>
        </div>
        <div className="stat">
          <span className="stat__label">卡住</span>
          <span className="stat__value">{SKELETON_STATS.stuck}</span>
          <span className="stat__meta">回传失败待人工处理</span>
        </div>
        <div className="stat">
          <span className="stat__label">最久等待</span>
          <span className="stat__value">{SKELETON_STATS.longestWaiting}</span>
          <span className="stat__meta">同仪器并发排队中</span>
        </div>
        <div className="stat">
          <span className="stat__label">挂起待确认</span>
          <span className="stat__value">{SKELETON_STATS.pendingConfirm}</span>
          <span className="stat__meta">危急值等待双人签字</span>
        </div>
      </section>

      <main className="app__main">
        <section className="app__list">
          <div className="panel-head">
            <div className="panel-head__title">
              <h2>标本清单</h2>
              <span className="panel-head__count">共 {SKELETON_ROWS.length} 条</span>
            </div>
            <div className="preview-switch" role="group" aria-label="骨架预览">
              <span className="preview-switch__label">骨架预览</span>
              {PREVIEW_OPTIONS.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  className={
                    option.key === preview
                      ? 'preview-switch__item is-active'
                      : 'preview-switch__item'
                  }
                  aria-pressed={option.key === preview}
                  onClick={() => setPreview(option.key)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          <DataTable
            rows={SKELETON_ROWS}
            state={preview}
            selectedKey={selectedKey}
            onSelect={onSelect}
            error={{
              code: 'HIS_HTTP_504',
              title: '医嘱查询通道超时',
              description:
                'HIS 只读接口在 60 秒内没有返回，已保留上一次清单。请让信息科确认接口状态，或改用只读视图协议。',
            }}
            emptyAction={
              <Button variant="primary" size="sm" icon={<Download size={14} aria-hidden="true" />}>
                选择投递目录
              </Button>
            }
          />
        </section>

        <aside className="app__detail">
          {preview === 'ready' ? (
            <div className="panel">
              <div className="panel__head">
                <div>
                  <span className="text-subtle">标本号</span>
                  <h2 className="panel__title">{selected?.specimen_no ?? '—'}</h2>
                  <p className="panel__source">
                    来源：{selected?.source_ref ?? '—'} 第 {selected?.source_line_ref ?? 0} 行
                  </p>
                </div>
                {selected ? <StatusBadge state={selected.state} /> : null}
              </div>

              <div className="panel__block">
                <h3 className="panel__block-title">标本流转时间轴</h3>
                <TimelineBar segments={SKELETON_SEGMENTS} wallSpanText={SKELETON_WALL_SPAN} />
              </div>

              <div className="panel__block">
                <h3 className="panel__block-title">证据句</h3>
                <pre className="evidence">{SKELETON_EVIDENCE}</pre>
                <div className="evidence__bar">
                  <span className="text-subtle">OBX-11 = F，审核态通过</span>
                  <Button variant="ghost" size="sm" icon={<Copy size={14} aria-hidden="true" />}>
                    复制
                  </Button>
                </div>
              </div>

              <div className="panel__block">
                <h3 className="panel__block-title">阻断与待确认</h3>
                <ul className="blocked">
                  {SKELETON_BLOCKED.map((item) => (
                    <li className="blocked__item" key={item.key}>
                      <div className="blocked__head">
                        <span className="blocked__specimen">{item.specimen_no}</span>
                        <StatusBadge state={item.state} />
                      </div>
                      <span className="blocked__hint">{item.hint}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : (
            <SpecimenDetailPanel
              state={detailState}
              error={{
                code: 'HIS_HTTP_504',
                title: '标本清单取不到',
                description:
                  'HIS 只读接口在 60 秒内没有返回，已保留上一次清单。请让信息科确认接口状态，或改用只读视图协议。',
              }}
              onRetry={() => undefined}
              emptyAction={
                <Button variant="primary" size="sm" icon={<Download size={14} aria-hidden="true" />}>
                  选择投递目录
                </Button>
              }
            />
          )}
        </aside>
      </main>

      <footer className="app__statusbar">
        <span className="app__status">
          <span className="app__status-dot" />
          监听 127.0.0.1:5157 · 已就绪
        </span>
        <span className="app__status">
          <span className="app__status-dot app__status-dot--warn" />
          数据目录 …/lab-specimen-flow · 本机投递目录已挂载
        </span>
      </footer>

      {/* 异常清单抽屉的三态：状态开关就在抽屉上方的工具条里 */}
      <div className="preview-drawer-bar">
        <div className="preview-switch" role="group" aria-label="异常清单抽屉状态">
          <span className="preview-switch__label">抽屉状态</span>
          {PREVIEW_OPTIONS.map((option) => (
            <button
              key={option.key}
              type="button"
              className={
                option.key === drawerState ? 'preview-switch__item is-active' : 'preview-switch__item'
              }
              aria-pressed={option.key === drawerState}
              onClick={() => setDrawerState(option.key)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="preview-switch__item"
          onClick={() => setDrawerOpen((open) => !open)}
        >
          {drawerOpen ? '收起异常清单' : '展开异常清单'}
        </button>
      </div>

      <AnomalyDrawer
        open={drawerOpen}
        rows={[]}
        state={drawerState}
        onClose={() => setDrawerOpen(false)}
        onRetry={() => undefined}
      />
    </div>
  );
}

export default PreviewApp;
