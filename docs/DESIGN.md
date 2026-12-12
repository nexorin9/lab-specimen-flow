# 设计令牌说明（DESIGN.md）

> 真源是 `design-system/tokens.css`；`design-system/tokens.json` 由
> `node scripts/build-tokens.mjs` 生成，改令牌只改 CSS 后重新生成。
> 硬约束：`uis/UI_BASELINE.md`。本文件解释「怎么用」，不重复整份令牌值；
> 完整清单见 `design-system/MASTER.md` 与 `tokens.css`。

## 一、令牌分层

| 层 | 变量前缀 | 谁在用 | 能不能改 |
|----|-----------|--------|---------|
| 原始色阶 | `--neutral-*` / `--primary-*` | 只有语义层引用 | 只在换机构色时改 |
| 语义层 | `--color-*` | 组件、布局 | 换主题时改 |
| 业务层 | `--state-*` / `--timeline-*` / `--failure-*` | 标本清单、时间轴、详情面板、异常清单、人工处理队列 | 加状态 / 加失败类别时改 |
| 排版 / 栅格 | `--text-*` / `--space-*` / `--leading-*` | 全部界面 | 换密度时改 |
| 尺寸与动效 | `--radius-*` / `--shadow-*` / `--dur-*` | 组件 | 微调 |

规则：**业务代码只碰语义层与业务层**。组件里出现 `--neutral-300` 这类原始色阶，
说明绕过了语义层，改色时会漏掉。

## 二、字号阶梯

| 令牌 | 值 | 用途 | 谁在用 |
|------|-----|------|--------|
| `--text-2xs` | 11px | 辅助标记、单位、轴标签 | 时间轴刻度、统计角标 |
| `--text-xs` | 12px | 表头、标签、辅助说明 | 表头、字段说明、状态徽标 |
| `--text-sm` | 13px | 表格正文、紧凑列表 | 清单表各列 |
| `--text-base` | 14px | 正文、表单、按钮 | 默认正文、输入框、按钮 |
| `--text-lg` | 16px | 区块标题、强调正文 | 详情面板小标题 |
| `--text-xl` | 20px | 小节标题 | 抽屉标题 |
| `--text-2xl` | 26px | 页面主标题 | 主屏标题 |
| `--text-stat` | 28px | 顶部关键数字 | 待回传 / 卡住 / 最久等待 / 挂起待确认 |
| `--text-3xl` | 32px | 大屏标题 | 投屏场景 |

行高：标题 `--leading-tight` 1.25、正文 `--leading-normal` 1.5、
表格 `--leading-table` 1.35、数字卡片 `--leading-stat` 1.1。
字重只用 `--weight-regular` 400 / `--weight-medium` 500 / `--weight-semibold` 600。

**数字列**：表格数值、等待时长、重试次数、占比必须加 `tabular-nums`
（`.tabular` / `.stat-value` / `td.numeric` 已内置），否则数值在表里跳字。

## 三、间距栅格

4 为基数、8 为主格。任何内边距、外边距、间隙只能取下表的值。

| 令牌 | 值 | 用途 |
|------|-----|------|
| `--space-1` | 4px | 图标与文字间距、徽标内边距 |
| `--space-2` | 8px | 相邻控件、紧凑单元格 |
| `--space-3` | 12px | 表单行内间距 |
| `--space-4` | 16px | 卡片内边距、常规区块间距 |
| `--space-5` | 20px | 卡片内边距（宽松）、页面边距 |
| `--space-6` | 24px | 区块之间 |
| `--space-8` | 32px | 大区块之间 |
| `--space-10` | 40px | 页面顶部留白 |

表格行高：`--row-h-compact` 32px / `--row-h` 36px / `--row-h-active` 44px，
表头 `--header-h` 40px。布局：左侧栏 `--layout-sidebar` 240px，
内容区最大宽 `--layout-content-max` 1280px。

**响应式布局令牌**（四档宽度下主屏都不塌）：

| 令牌 | 值 | 用途 |
|------|-----|------|
| `--layout-detail-w` | 380px | 宽屏右侧详情面板宽度 |
| `--layout-detail-w-narrow` | 320px | ≤1280px 时详情面板收窄，把宽度让给清单表 |
| `--layout-list-min-h` | 320px | 单列布局下清单表至少占这么高，详情面板不把清单挤没 |

断点数值本身写在 `src/ui/app.css` 的响应式小节（CSS 媒体查询不支持引用变量）：

| 断点 | 变化 |
|------|------|
| ≤1280px | 详情面板收窄到 `--layout-detail-w-narrow` |
| ≤1100px | 详情面板从右侧移到**清单下方**展开（单列），关键数字两列 |
| ≤768px | 表格按**列优先级**隐藏（`col-mid` / `col-low`），抽屉改全宽，顶栏与状态条收紧 |
| ≤520px | 标本号截断收窄，关键数字两列，筛选器竖排 |

**列优先级**（`src/ui/copy.ts` 的 `COPY.table.priority`，与表头一一对应）：
`keep` 任何宽度都留（标本号 / 等待时长 / 状态 —— 组长盯的就是这三样）；
`mid` ≤768px 隐藏（仪器 / 项目）；`low` ≤768px 隐藏（当前步骤 / 重试次数 / 失败类别）。
窄屏**按优先级收列，不横向溢出**：被收起的列在详情面板与异常清单里仍在。

## 四、语义色用法

四色是**状态专用**，不得挪作装饰；同一屏最多五个语义色。

| 语义 | 令牌 | 取值 | 场景 |
|------|------|------|------|
| 危险 | `--color-danger` | `#B42318` | 回传失败、超次转人工、必须处理 |
| 警告 | `--color-warning` | `#B54708` | 危急值待确认、等待双人签字 |
| 成功 | `--color-success` | `#067647` | 已回传、已闭环 |
| 信息 | `--color-info` | `#175CD3` | 提示、说明、加载进度 |
| 主色 | `--color-primary` | `#1E3A5F` | 主按钮、选中态、关键数据 |

每色三档：`--color-*`（主色）、`--color-*-soft`（底色）、`--color-*-border`（描边）。
底色给徽标与行底，描边给输入框错误态与徽标描边，**不用大色块**。

**标本状态**走业务层 `--state-*`（10 个状态，各带主色 / 底色 / 描边），
与 `src/engine/states.ts` 的 `STATE_VIEW.token` 一一对应。
**颜色不单独承载含义**：每个状态同时带院内文案（`StateView.label`）与图标，
色觉障碍用户靠文案也能分辨。

**时间轴段**走 `--timeline-*`（排队 / 执行 / 等签字 / 并发等待 / 失败），
每个段另带一个图案令牌（点纹、实心、虚线、斜纹），保证不靠颜色也能区分段类型。
未完成段用 `--timeline-pending-pattern` 斜纹，失败段实心红。

**出站失败分色**走 `--failure-*`（配置错 / 服务异常 / 网络错 / 待人工核对），
与 `src/core/codes.ts` 的 `FAILURE_BUCKET_META.token` 一一对应。
分色只回答一件事：**这条失败该找谁、该不该再试** —— 与标本状态色是两回事，
不要混用（标本状态回答「走到哪一步了」，失败分色回答「为什么卡住、找谁」）。

| 分色 | 主色令牌 | 底色令牌 | 描边令牌 | 归入 | 可重试 | 处置方 |
|------|----------|----------|----------|------|--------|--------|
| 配置错 | `--failure-config` | `--failure-config-bg` | `--failure-config-border` | 4xx、缺配置 | 否 | 信息科 |
| 服务异常 | `--failure-service` | `--failure-service-bg` | `--failure-service-border` | 5xx | **是** | 厂商 / 信息科 |
| 网络错 | `--failure-network` | `--failure-network-bg` | `--failure-network-border` | 连接失败、超时 | **是** | 信息科 |
| 待人工核对 | `--failure-manual` | `--failure-manual-bg` | `--failure-manual-border` | 缺回执号、响应格式不对 | 否 | 技术组长 |

时间轴的图案与宽度令牌（渲染任务补齐）：

| 令牌 | 值 | 用在哪 |
|------|-----|--------|
| `--timeline-pattern-dotted` | 点阵渐变 | 排队段（弱化） |
| `--timeline-pattern-dashed` | 竖向虚线渐变 | 并发等待段 |
| `--timeline-pattern-striped` | 斜纹渐变 | 未完成段（含等签字段） |
| `--timeline-pattern-opacity` | 0.55 | 图案层透明度：叠在段底色上，不遮住等签字段的警告色 |
| `--timeline-pattern-dot-size` | 6px 6px | 点阵平铺尺寸 |
| `--timeline-segment-min-width` | 24px | 段的保底宽度：窄段也要留得下一条看得见的缝 |
| `--timeline-segment-floored-min-width` | 56px | 无时长段（未知时长 / 0 毫秒）的保底宽度：刚好放得下「未知时长」四个字 |

图案层用 `::after` 叠在段底色之上，不改底色本身；
未完成段另加虚线边框，表示「这一步不在时间刻度上」。

## 五、动效只用在三处

| 令牌 | 值 | 用在哪 |
|------|-----|--------|
| `--dur-1` | 120ms | 按钮按下位移 1px（`--press-offset`） |
| `--dur-2` | 180ms | 状态徽标切换（新增 → 回传中 → 已回传） |
| `--dur-3` | 240ms | 面板、抽屉、弹窗进出 |

`--dur-4` 320ms 留给路由切换与视图过渡，本产品单页桌面应用，通常用不到。

缓动：入场 `--ease-in`、出场 `--ease-out`、位移 `--ease-in-out`。
位移幅度不超过 24px，并配合透明度变化，不要只动位置。
**动效不得超过三处**——超出即为装饰，先删一处再加。
降级：`src/ui/base.css` 里的 `@media (prefers-reduced-motion: reduce)`
把四档时长统一降到 0.01ms。

## 六、焦点可见规则

每个可交互元素都要有可见焦点环，写法固定：

```css
:focus-visible {
  outline: var(--ring-width) solid var(--color-ring);
  outline-offset: var(--ring-offset);
}
```

规则：

- `outline: none` 之后必须补上替代样式，否则键盘用户看不到焦点在哪
- 焦点环颜色 `--color-ring` 与主色同源但加深一档，保证与相邻色 3:1 对比
- 表格行内操作按钮同样要有焦点态；行本身聚焦时用 `outline-offset: -2px` 免得被裁掉
- 抽屉打开后焦点进入抽屉，关闭后焦点回到触发元素

**逐元素落点**（每个可交互元素一条显式规则，机检按这张表核对）：

| 元素 | 选择器 | 偏移 |
|------|--------|------|
| 按钮 | `.btn:focus-visible` | `var(--ring-offset)` 外扩 |
| 分页控件 | `.pager__page:focus-visible` | `var(--ring-offset)` 外扩 |
| 抽屉关闭按钮 | `.drawer__close:focus-visible` | `var(--ring-offset)` 外扩 |
| 清单表行 | `.table tbody tr:focus-visible` | `outline-offset: -2px`（免得被表格裁掉） |
| 异常清单表头 / 格子 / 来源行号 | `.anomaly__head` / `.anomaly__cell` / `.anomaly__source` | 外扩 |
| 表单控件 | `.field__control:focus-visible` | 外扩 |
| 骨架预览状态切换 | `.preview-switch__item:focus-visible` | 外扩 |

基底 `src/ui/base.css` 另有一条全局 `:focus-visible` 兜底 —— 显式规则是为了**逐个元素
定偏移**（行内偏移、外扩、贴边各不同），不是为了覆盖全局那条。

## 七、禁止裸值清单

| 禁止 | 允许 | 说明 |
|------|------|------|
| `#1E3A5F` 这类色值 | `var(--color-primary)` | 除令牌文件本身 |
| `font-size: 14px` | `var(--text-base)` | 字号一律走 rem 阶梯 |
| `padding: 12px` | `var(--space-3)` | 间距只取栅格值 |
| `border-radius: 6px` | `var(--radius-md)` | 圆角四档 |
| `transition: all 200ms` | `var(--dur-2)` + 明确属性 | 只过渡 transform / opacity / color |
| `box-shadow: 0 1px 2px …` | `var(--shadow-1)` | 阴影只三级 |
| `z-index: 999` | `var(--z-modal)` 等 | 层级五档 |

允许的例外只有三个：`0`、`1px`（发丝线）、`100%`。

**禁止把令牌复制成局部常量**：需要新颜色时先加到 `tokens.css`，
再在组件里引用，不在组件里现算。

## 八、自检

```bash
node scripts/build-tokens.mjs --check   # tokens.json 与 tokens.css 同步
python3 ../cf_ui_ref.py --audit .        # 裸色值 / emoji / 焦点态 / 降级 / 截图证据
```
