/**
 * 界面打磨 · 三态齐备 + 焦点可见 + 降级 + 四视口不塌。
 *
 * 本任务的验收口径（task 43）：
 *   - 加载 / 空 / 错三态在**主屏、详情面板、异常清单抽屉**各有一处，
 *     每态都有可触发路径与文案（不是一张空图）；
 *   - 每个可交互元素（按钮 / 表格行 / 抽屉控件 / 分页 / 表单）都有
 *     `:focus-visible` 轮廓，且用的是 `--color-ring` 令牌；
 *   - `prefers-reduced-motion` 下四档动效时长全部降为 0.01ms，动效仍只三处；
 *   - 1440 / 1024 / 768 / 390 四档宽度下主屏不塌：窄屏详情面板移到清单下方，
 *     表格按列优先级隐藏（不留横向溢出）。
 *
 * 渲染用 react-dom/server（Node 环境即可跑，不需要浏览器）。
 * 本文件是 .ts（vitest 的 include 只收 tests 下的 .test.ts），因此用 createElement 而非 JSX。
 */
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DataTable, Button } from '../../src/ui/components/index.ts';
import { columnPriority } from '../../src/ui/components/DataTable.tsx';
import { SpecimenDetailPanel } from '../../src/ui/views/SpecimenDetailPanel.tsx';
import { AnomalyDrawer } from '../../src/ui/views/AnomalyDrawer.tsx';
import { COPY } from '../../src/ui/copy.ts';

const UI_DIR = join(process.cwd(), 'src/ui');
const COMPONENT_CSS = readFileSync(join(UI_DIR, 'components/components.css'), 'utf8');
const BASE_CSS = readFileSync(join(UI_DIR, 'base.css'), 'utf8');
const APP_CSS = readFileSync(join(UI_DIR, 'app.css'), 'utf8');

/** 交互元素与它们的选择器：每一条都必须有 :focus-visible 轮廓 */
const INTERACTIVE_SELECTORS = [
  '.btn',
  '.pager__page',
  '.drawer__close',
  '.table tbody tr',
  '.anomaly__head',
  '.anomaly__cell',
  '.anomaly__source',
  '.field__control',
];

describe('界面打磨 · 三态齐备（三处落点）', () => {
  it('主屏清单表：加载 / 空 / 错三态各有文案与动作', () => {
    const loading = renderToStaticMarkup(h(DataTable, { rows: [], state: 'loading' }));
    expect(loading).toContain('class="skeleton"');
    expect(loading).toContain(COPY.loading.message);

    const empty = renderToStaticMarkup(
      h(DataTable, {
        rows: [],
        state: 'empty',
        emptyAction: h(Button, { variant: 'primary', size: 'sm' }, '选择投递目录'),
      }),
    );
    expect(empty).toContain(COPY.empty.title);
    expect(empty).toContain('选择投递目录');

    const failed = renderToStaticMarkup(
      h(DataTable, {
        rows: [],
        state: 'error',
        error: { code: 'HIS_HTTP_504', title: '医嘱查询通道超时', description: '超时' },
        onRetry: () => undefined,
      }),
    );
    expect(failed).toContain('HIS_HTTP_504');
    expect(failed).toContain('重试');
  });

  it('详情面板：加载 / 空 / 错三态各有文案与动作（原先只有「有数据」一种）', () => {
    const loading = renderToStaticMarkup(h(SpecimenDetailPanel, { state: 'loading' }));
    expect(loading).toContain('data-state="loading"');
    expect(loading).toContain(COPY.loading.detailMessage);
    expect(loading).toContain('class="skeleton"');

    const empty = renderToStaticMarkup(h(SpecimenDetailPanel, { state: 'empty' }));
    expect(empty).toContain('data-state="empty"');
    expect(empty).toContain(COPY.empty.detailTitle);
    expect(empty).toContain(COPY.empty.detailAction);

    const failed = renderToStaticMarkup(
      h(SpecimenDetailPanel, {
        state: 'error',
        error: { code: 'HIS_HTTP_504', title: '标本清单取不到', description: '通道超时' },
        onRetry: () => undefined,
      }),
    );
    expect(failed).toContain('data-state="error"');
    expect(failed).toContain('HIS_HTTP_504');
    expect(failed).toContain('重试');
  });

  it('详情面板空态没有详情数据时不渲染成空白（有说明 + 有入口）', () => {
    // state=ready 但没有详情数据 —— 不能渲染成一块空白面板
    const noDetail = renderToStaticMarkup(h(SpecimenDetailPanel, { state: 'ready', detail: null }));
    expect(noDetail).toContain('data-state="empty"');
    expect(noDetail).toContain(COPY.empty.detailDescription);
  });

  it('异常清单抽屉：加载 / 空 / 错三态各有文案与动作', () => {
    const loading = renderToStaticMarkup(
      h(AnomalyDrawer, { open: true, rows: [], state: 'loading', onClose: () => undefined }),
    );
    expect(loading).toContain(COPY.loading.anomalyMessage);

    const empty = renderToStaticMarkup(
      h(AnomalyDrawer, { open: true, rows: [], state: 'empty', onClose: () => undefined }),
    );
    expect(empty).toContain(COPY.empty.anomalyTitle);
    expect(empty).toContain('重新读取');

    const failed = renderToStaticMarkup(
      h(AnomalyDrawer, {
        open: true,
        rows: [],
        state: 'error',
        error: { code: 'EVENT_STREAM_READ_FAILED', title: '异常清单取不到', description: '读不出来' },
        onClose: () => undefined,
        onRetry: () => undefined,
      }),
    );
    expect(failed).toContain('EVENT_STREAM_READ_FAILED');
    expect(failed).toContain('重试');
  });

  it('三态文案都出自文案层，改一处三处同时变（不散写句子）', () => {
    // 详情面板与抽屉都引用 COPY，不允许在组件里写死一句话
    expect(COPY.loading.detailMessage).not.toBe(COPY.loading.anomalyMessage);
    expect(COPY.empty.detailTitle).not.toBe(COPY.empty.anomalyTitle);
    expect(COPY.error.detailTitle).not.toBe(COPY.error.anomalyTitle);
  });
});

describe('界面打磨 · 焦点可见', () => {
  it('每个可交互元素都有 :focus-visible 轮廓', () => {
    for (const selector of INTERACTIVE_SELECTORS) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const found = new RegExp(`${escaped}[^{}]*:focus-visible`).test(COMPONENT_CSS);
      expect(found, `${selector} 缺少 :focus-visible 规则`).toBe(true);
    }
  });

  it('焦点轮廓用 --color-ring 令牌，不写死色值', () => {
    const focusRules = COMPONENT_CSS.match(/[^{}]*:focus-visible[^{}]*\{[^}]*\}/g) ?? [];
    expect(focusRules.length).toBeGreaterThanOrEqual(INTERACTIVE_SELECTORS.length);
    for (const rule of focusRules) {
      expect(rule).toContain('--color-ring');
    }
    // 基底里的全局兜底也用同一个令牌
    expect(BASE_CSS).toMatch(/:focus-visible \{[^}]*--color-ring/);
  });

  it('骨架预览的状态切换按钮也有焦点可见', () => {
    expect(APP_CSS).toMatch(/\.preview-switch__item:focus-visible/);
  });
});

describe('界面打磨 · 动效降级', () => {
  it('prefers-reduced-motion 下四档时长全部降为 0.01ms', () => {
    expect(BASE_CSS).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    for (const token of ['--dur-1', '--dur-2', '--dur-3', '--dur-4']) {
      expect(BASE_CSS).toMatch(new RegExp(`${token}: 0\\.01ms;`));
    }
  });

  it('动效仍只三处（按钮按下 / 徽标切换 / 面板进出），没多出第四处', () => {
    const transitions = COMPONENT_CSS.match(/transition:[^;]+;/g) ?? [];
    expect(transitions.length).toBeLessThanOrEqual(5);
    expect(COMPONENT_CSS).toContain('transform: translateY(var(--press-offset))');
    expect(COMPONENT_CSS).toContain('transform: translateX(100%)');
  });
});

describe('界面打磨 · 四视口不塌', () => {
  it('四档宽度对应的断点都在（1280 / 1100 / 768 / 520）', () => {
    for (const width of [1280, 1100, 768, 520]) {
      expect(APP_CSS).toContain(`@media (max-width: ${width}px)`);
    }
  });

  it('窄屏（≤1100px）详情面板从右侧移到清单下方展开', () => {
    const narrow = APP_CSS.slice(APP_CSS.indexOf('@media (max-width: 1100px)'));
    const block = narrow.slice(0, narrow.indexOf('\n}'));
    expect(block).toContain('grid-template-columns: minmax(0, 1fr)');
    expect(block).toContain('.app__detail');
    expect(block).toContain('order: 2');
  });

  it('表格列按优先级隐藏：≤768px 收起 mid 与 low，标本号 / 等待时长 / 状态始终留', () => {
    const narrow = APP_CSS.slice(APP_CSS.indexOf('@media (max-width: 768px)'));
    const block = narrow.slice(0, narrow.indexOf('\n}'));
    expect(block).toContain('.table .col-mid');
    expect(block).toContain('.table .col-low');
    expect(block).toContain('display: none');

    // 优先级表与表头一一对应
    expect(COPY.table.priority.length).toBe(COPY.table.headers.length);
    expect(columnPriority(0)).toBe('keep'); // 标本号
    expect(columnPriority(4)).toBe('keep'); // 等待时长
    expect(columnPriority(7)).toBe('keep'); // 状态
    expect(columnPriority(1)).toBe('mid'); // 仪器
    expect(columnPriority(3)).toBe('low'); // 当前步骤
  });

  it('清单表头与单元格都挂上了列优先级类名', () => {
    const markup = renderToStaticMarkup(
      h(DataTable, {
        rows: [
          {
            key: 'k1',
            specimen_no: 'SP-20261209-0007',
            analyzer_id: 'BC-6800',
            test_name: '血钾',
            current_step: '回传 LIS',
            waiting_text: '03:12',
            waiting_ms: 192000,
            attempts: 1,
            failure_category: null,
            state: '结果已产出',
            source_ref: 'oru-sample.hl7',
            source_line_ref: 7,
            in_progress: true,
            failed: false,
          },
        ],
        state: 'ready',
      }),
    );
    expect(markup).toContain('col-keep');
    expect(markup).toContain('col-mid');
    expect(markup).toContain('col-low');
  });

  it('抽屉在窄屏改全宽（420px 的抽屉在 390 屏上会挡住内容）', () => {
    const narrow = APP_CSS.slice(APP_CSS.indexOf('@media (max-width: 768px)'));
    const block = narrow.slice(0, narrow.indexOf('\n}'));
    expect(block).toContain('.drawer__panel');
    expect(block).toContain('width: 100%');
  });
});
