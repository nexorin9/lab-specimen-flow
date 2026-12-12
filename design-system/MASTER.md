# 设计系统主文件 · 检验标本流转与回传系统

> **LOGIC：** 写任何界面前先读本文件与 `docs/DESIGN.md`。令牌真源是
> `design-system/tokens.css`；`design-system/tokens.json` 由
> `node scripts/build-tokens.mjs` 生成，不手改。
> 硬约束是 `uis/UI_BASELINE.md`，与本文件冲突时以基线为准。

---

**项目：** 检验标本流转与回传系统
**载体：** Electron 桌面常驻小工具（渲染进程 React 18 + 原生 CSS 令牌层）
**产品性格：** 检验科技术组长在回传高峰盯的盘。信息密度高于观感，一屏一个主角，
顶部四个关键数字是主角，标本清单表是主界面，详情面板是配角。
**令牌文件：** `design-system/tokens.css`（CSS 变量）、`design-system/tokens.json`（机器可读镜像）

---

## 一、三条不可谈判

1. **令牌先行。** 颜色、字号、间距、圆角、阴影、动效时长一律 `var(--token)`。
   除 `0`、`1px`、`100%` 外不得出现裸值。
2. **一屏一个主角。** 每屏只保留一个主操作。顶部四张关键数字卡片是主角，
   不得再放第二组同权重的按钮组。
3. **七态齐备。** 每个交互元素都有默认、悬停、按下、焦点可见、禁用、加载、空与错。
   核查类产品的现场是「数据脏、网络抖、用户点错」，只做默认态等于没做。

## 二、色彩

中性色阶取自 `uis/UI_BASELINE.md`（页面背景 `#F7F8F8`、卡片 `#FFFFFF`、
分隔线 `#E3E7EA`、主文字 `#1A1F24`、次要文字 `#5B6670`、占位 `#98A2AC`）。

| 角色 | CSS 变量 | 取值 |
|------|----------|------|
| 主色 | `--color-primary` | `#1E3A5F`（机构识别色，饱和度低于 60%） |
| 主色悬停 | `--color-primary-hover` | `#162E4C` |
| 危险 | `--color-danger` | `#B42318` |
| 警告 | `--color-warning` | `#B54708` |
| 成功 | `--color-success` | `#067647` |
| 信息 | `--color-info` | `#175CD3` |
| 焦点环 | `--color-ring` | `#162E4C`（与主色同源加深一档） |

**语义四色专用**：状态、告警、闭环状态走这四色，不得挪作装饰。
**禁止**：纯黑正文、大面积纯白配纯黑、饱和原色、渐变做页面背景、霓虹描边、
玻璃拟态、用颜色单独承载含义（状态必须同时有文案与图标）。

### 标本状态色

八个流转态 + 待人工处理 + 危急值两态，各带主色 / 底色 / 描边三档。
命名与 `src/engine/states.ts` 的 `STATE_VIEW.token` 一一对应，改名必须同步改代码。

| 状态 | 令牌 | 含义 |
|------|------|------|
| 已登记 | `--state-registered` | 收到标本号，尚未收样 |
| 已收样 | `--state-collected` | 收样完成，等上机 |
| 已上机 | `--state-analyzed` | 仪器在跑 |
| 结果已产出 | `--state-result` | 结果已出，等判定 |
| 回传中 | `--state-sending` | 已进回传队列，在途 |
| 已回传 | `--state-sent` | LIS 回执已到（终态） |
| 已归档 | `--state-archived` | 运行归档（终态） |
| 待人工处理 | `--state-manual` | 重试超次或歧义，须人工接手 |
| 危急值待确认 | `--state-critical-pending` | 挂起，等双人核对签字 |
| 危急值已通知 | `--state-critical-notified` | 已完成通知闭环（终态） |

危急值两态同色系不同强度（`#C4320A` / `#9A2E06`），表示同一族、未闭环与已闭环之别。

### 时间轴段样式

排队段 `--timeline-queued`（弱化，点纹）、执行段 `--timeline-run`（实心）、
等签字段 `--timeline-waiting`（高亮）、并发等待段 `--timeline-concurrency`（虚线）、
失败段 `--timeline-failed`（实心红）。未完成段用 `--timeline-pending-pattern` 斜纹，
**缺时间戳的段显式标「未知时长」，不按 0 计**。

## 三、字体与排版

中文字体栈落到系统字体，院内网出不去也不需要联网加载：

```css
--font-sans: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'HarmonyOS Sans SC',
  'Source Han Sans SC', 'Microsoft YaHei', system-ui, sans-serif;
--font-mono: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
```

字号阶梯（界面基数 14，正文不小于 12）：

| 令牌 | 值 | 用途 |
|------|-----|------|
| `--text-2xs` | 11px | 辅助标记、单位、图表轴标签 |
| `--text-xs` | 12px | 表头、标签、辅助说明 |
| `--text-sm` | 13px | 表格正文、紧凑列表 |
| `--text-base` | 14px | 正文、表单、按钮 |
| `--text-lg` | 16px | 区块标题、强调正文 |
| `--text-xl` | 20px | 小节标题 |
| `--text-2xl` | 26px | 页面主标题 |
| `--text-stat` | 28px | 顶部关键数字 |
| `--text-3xl` | 32px | 大屏标题 |

行高：标题 1.25、正文 1.5、表格 1.35、数字卡片 1.1。字重只用 400 / 500 / 600。

**数值列必须 `font-variant-numeric: tabular-nums`**（`.tabular`、`.stat-value`
与 `td.numeric` 已内置）。等待时长、重试次数、占比在表里跳字，一眼就看出是随手写的。

## 四、间距与栅格

4 为基数、8 为主格：`--space-1` 4px、`--space-2` 8px、`--space-3` 12px、
`--space-4` 16px、`--space-5` 20px、`--space-6` 24px、`--space-8` 32px、`--space-10` 40px。

表格行高三档：`--row-h-compact` 32px、`--row-h` 36px、`--row-h-active` 44px，
表头 `--header-h` 40px。左侧栏 `--layout-sidebar` 240px，
内容区最大宽 `--layout-content-max` 1280px。

## 五、圆角、阴影、动效

圆角：`--radius-sm` 4px、`--radius-md` 6px（按钮）、`--radius-lg` 10px、
`--radius-pill` 999px。
阴影只三级：`--shadow-1` 卡片、`--shadow-2` 浮层、`--shadow-3` 模态。

动效四档，用途固定：

| 令牌 | 值 | 用在哪 |
|------|-----|--------|
| `--dur-1` | 120ms | 按钮按下位移 1px |
| `--dur-2` | 180ms | 状态徽标切换 |
| `--dur-3` | 240ms | 面板、抽屉进出 |
| `--dur-4` | 320ms | 路由切换、视图过渡 |

缓动：入场 `--ease-in`、出场 `--ease-out`、位移 `--ease-in-out`。位移幅度不超过 24px。
**超过三处就是装饰**：新增动效前先删一处。
降级：`@media (prefers-reduced-motion: reduce)` 在 `src/ui/base.css` 把四档时长降到 0.01ms。

## 六、组件规范

**按钮**：高度 32 / 36 / 44 三档（`--btn-h-sm/md/lg`），圆角 6px，主按钮每屏最多一个。
按下时 `transform: translateY(var(--press-offset))` 并收紧阴影。
**焦点态**：`outline: var(--ring-width) solid var(--color-ring)`，
偏移 `var(--ring-offset)`，禁止 `outline: none` 了事。

**表格**（本产品的主界面）：表头粘性固定、行悬停高亮、数值列右对齐加
`tabular-nums`、长文本截断加 title、空态给文案与下一步动作、超过 200 行分页。

**弹窗**：优先原生 `<dialog>`，支持 Esc 关闭、焦点陷阱、关闭后焦点回到触发元素。

**图标**：一律 `lucide-react`（SVG）。**禁止 emoji 当图标**——这是「像 demo」的最强信号。
图标与文字并排留 4px（`--space-1`），尺寸跟字号走（14 / 16 / 20）。

**提示**：同一时刻最多一个 toast，4 秒自动消失。

**进度**：超过 400ms 给即时反馈，超过 2s 给进度条或可取消，超过 10s 给分步日志。
跑一次全量清单可能要几十秒，没有进度就是「看起来死了」。

## 七、禁止事项

- 裸色值、裸字号、裸间距（除 `0` / `1px` / `100%`）
- emoji 当图标；`.png` 缩放当图标
- 浏览器默认样式裸奔（默认按钮、默认表格、衬线正文）
- `outline: none` 不补替代焦点样式
- 用动效掩盖加载慢；无限循环装饰性动效；动 `width` / `height` / `top` / `left`
- 同一屏两个同权重主按钮；超过 5 个语义色
- 一行文字超过 80 字符宽

## 八、交付前自检

- [ ] `python3 ../cf_ui_ref.py --audit .` 输出 0 error
- [ ] 源码裸色值 0 处（令牌文件除外）
- [ ] 无 emoji 图标
- [ ] 每个可交互元素有 `:focus-visible`
- [ ] 有 `prefers-reduced-motion` 降级块
- [ ] 数值列 `tabular-nums`
- [ ] 正文与按钮文字对比度 ≥ 4.5:1
- [ ] `node scripts/build-tokens.mjs --check` 通过（tokens.json 与 tokens.css 同步）
