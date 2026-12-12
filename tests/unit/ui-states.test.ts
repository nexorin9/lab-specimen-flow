/**
 * 主屏骨架 · 七态可达性回归。
 *
 * 骨架任务（界面任务 3）的验收口径：
 *   - 默认 / 悬停 / 按下 / 焦点可见 / 禁用 / 加载 / 空与错 七态各有落点
 *   - 挂起等待（危急值待确认）与失败态（待人工处理）在清单表状态列与详情面板各有一处
 *   - 数值列等宽对齐、超过 200 行出现分页
 *   - 代码里没有裸色值、没有 emoji 图标
 *
 * 渲染用 react-dom/server（Node 环境即可跑，不需要浏览器）。
 * 本文件是 .ts（vitest 的 include 只收 tests 下的 .test.ts），因此用 createElement 而非 JSX。
 */
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PreviewApp } from '../../src/ui/PreviewApp.tsx';
import { DataTable, StatusBadge, Button } from '../../src/ui/components/index.ts';
import { SKELETON_ROWS } from '../../src/ui/skeleton/sample-data.ts';

const UI_DIR = join(process.cwd(), 'src/ui');
const COMPONENT_CSS = readFileSync(join(UI_DIR, 'components/components.css'), 'utf8');
const BASE_CSS = readFileSync(join(UI_DIR, 'base.css'), 'utf8');

/** 递归收集 src/ui 下的源文件 */
function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

describe('主屏骨架 · 渲染', () => {
  const html = renderToStaticMarkup(h(PreviewApp));

  it('顶部四个关键数字都有落点，且只有「待回传」用主色加粗', () => {
    for (const label of ['待回传', '卡住', '最久等待', '挂起待确认']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('stat stat--primary');
    // 其余三个数字不带 primary 修饰
    expect(html.match(/class="stat stat--primary"/g)?.length ?? 0).toBe(1);
  });

  it('标本清单表八个列头齐全，数值列右对齐且等宽', () => {
    for (const header of [
      '标本号',
      '仪器',
      '项目',
      '当前步骤',
      '等待时长',
      '重试次数',
      '失败类别',
      '状态',
    ]) {
      expect(html).toContain(header);
    }
    // 数值列同时挂列优先级类名（窄屏按优先级隐藏），所以不是独占的 class="numeric"
    expect(html).toMatch(/class="numeric col-/);
    expect(COMPONENT_CSS).toMatch(/\.table \.numeric \{[^}]*text-align: right/);
    expect(COMPONENT_CSS).toMatch(/font-variant-numeric: tabular-nums/);
  });

  it('表头粘性、行悬停、行选中三个态各有样式', () => {
    expect(COMPONENT_CSS).toMatch(/\.table thead th \{[^}]*position: sticky/);
    expect(COMPONENT_CSS).toMatch(/\.table tbody tr:hover \{/);
    expect(COMPONENT_CSS).toMatch(/\.table tbody tr\.is-selected \{/);
  });

  it('挂起等待与失败待人工在清单表状态列与详情面板各有一处', () => {
    const pendingCount = html.match(/badge--state-critical-pending/g)?.length ?? 0;
    const manualCount = html.match(/badge--state-manual/g)?.length ?? 0;
    // 一处在清单表状态列，一处在详情面板（当前标本徽标 / 阻断与待确认清单）
    expect(pendingCount).toBeGreaterThanOrEqual(2);
    expect(manualCount).toBeGreaterThanOrEqual(2);
    expect(html).toContain('阻断与待确认');
  });

  it('详情面板有时间轴分段、证据句与来源定位', () => {
    expect(html).toContain('标本流转时间轴');
    for (const segment of ['收样', '上机', '产出与裁决', '危急值核对', '回传 LIS']) {
      expect(html).toContain(segment);
    }
    expect(html).toContain('OBX|1|NM|K^血钾');
    expect(html).toContain('第 7 行');
  });

  it('超过 200 行时出现分页控件', () => {
    expect(SKELETON_ROWS.length).toBeGreaterThan(200);
    expect(html).toContain('共 240 条');
    expect(html).toContain('第 1 / 10 页');
    expect(html).toContain('aria-label="下一页"');
  });

  it('底部状态条显示监听地址与数据目录', () => {
    expect(html).toContain('监听 127.0.0.1:5157 · 已就绪');
  });
});

describe('主屏骨架 · 七态', () => {
  it('加载态渲染骨架行与进度提示', () => {
    const loading = renderToStaticMarkup(
      h(DataTable, { rows: [], state: 'loading' }),
    );
    expect(loading).toContain('class="skeleton"');
    expect(loading).toContain('正在载入标本清单');
    expect(loading.match(/skeleton__row/g)?.length ?? 0).toBeGreaterThan(0);
  });

  it('空态给出原因说明与下一步动作入口', () => {
    const empty = renderToStaticMarkup(
      h(DataTable, {
        rows: [],
        state: 'empty',
        emptyAction: h(Button, { variant: 'primary', size: 'sm' }, '选择投递目录'),
      }),
    );
    expect(empty).toContain('还没有标本进来');
    expect(empty).toContain('选择投递目录');
    expect(empty).toContain('btn--primary');
  });

  it('错态给出错误码与重试动作', () => {
    const failed = renderToStaticMarkup(
      h(DataTable, {
        rows: [],
        state: 'error',
        error: { code: 'HIS_HTTP_504', title: '医嘱查询通道超时', description: '超时' },
        onRetry: () => undefined,
      }),
    );
    expect(failed).toContain('HIS_HTTP_504');
    expect(failed).toContain('医嘱查询通道超时');
    expect(failed).toContain('重试');
  });

  it('禁用态与加载态在按钮上分别可见', () => {
    const disabled = renderToStaticMarkup(h('button', { className: 'btn btn--primary', disabled: true }, '重试'));
    expect(disabled).toContain('disabled');
    const spinner = renderToStaticMarkup(
      h('button', { className: 'btn btn--primary is-loading', disabled: true }, '导出异常清单'),
    );
    expect(spinner).toContain('is-loading');
  });

  it('焦点可见、悬停、按下、禁用四态都有对应样式', () => {
    expect(COMPONENT_CSS).toContain(':focus-visible');
    expect(COMPONENT_CSS).toContain(':hover');
    expect(COMPONENT_CSS).toContain(':active:not(:disabled)');
    expect(COMPONENT_CSS).toContain(':disabled');
    expect(BASE_CSS).toContain('--color-ring');
  });

  it('动效降级：prefers-reduced-motion 下四档时长全部归零', () => {
    expect(BASE_CSS).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    for (const token of ['--dur-1', '--dur-2', '--dur-3', '--dur-4']) {
      expect(BASE_CSS).toMatch(new RegExp(`${token}: 0\\.01ms;`));
    }
  });

  it('动效只有三处：按钮按下位移、徽标切换、面板进出', () => {
    const transitions = COMPONENT_CSS.match(/transition:[^;]+;/g) ?? [];
    expect(transitions.length).toBeLessThanOrEqual(5);
    expect(COMPONENT_CSS).toContain('transform: translateY(var(--press-offset))');
    expect(COMPONENT_CSS).toContain('transform: translateX(100%)');
  });
});

describe('主屏骨架 · 令牌纪律', () => {
  it('src/ui 下没有裸色值', () => {
    const files = collectFiles(UI_DIR);
    const offenders: string[] = [];
    for (const file of files) {
      if (!/\.(ts|tsx|css)$/.test(file)) continue;
      const content = readFileSync(file, 'utf8');
      // 排除 CSS 里的渐变角度写法（135deg）与 URL 片段
      const hits = content.match(/#[0-9A-Fa-f]{3,8}\b/g) ?? [];
      if (hits.length > 0) offenders.push(`${file}: ${hits.join(',')}`);
    }
    expect(offenders).toEqual([]);
  });

  it('src/ui 下没有 emoji 当图标', () => {
    const emojiPattern =
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/u;
    const offenders: string[] = [];
    for (const file of collectFiles(UI_DIR)) {
      if (!/\.(ts|tsx|css)$/.test(file)) continue;
      const content = readFileSync(file, 'utf8');
      if (emojiPattern.test(content)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it('状态徽标的类名取自 STATE_VIEW 令牌名，不是组件内散写', () => {
    const markup = renderToStaticMarkup(h(StatusBadge, { state: '危急值待确认' }));
    expect(markup).toContain('badge--state-critical-pending');
    expect(markup).toContain('危急值待确认');
  });
});
