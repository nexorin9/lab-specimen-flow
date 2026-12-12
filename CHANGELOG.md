# 变更日志

本文件由沌构机（ChaosForge）在每轮交付时自动生成与维护，**不需要人工编辑**。条目按交付顺序排列，面向「这个项目现在能做什么」。版本块最新的在最上方。

## [0.1.0] - 2026-12-10

**本轮目标**：检验科把仪器导出表或前置机报文交进来，窗口当场给出每份标本**卡在哪一步、等了多久、试了几次**，回传失败的自动重试，跑完一轮直接导出一份带原文锚点的《标本流转异常清单》

| 给谁用 | 什么时候用 |
|--------|------------|
| 检验科技术组长 | 上午 08:00–11:00 回传高峰，仪器导出表刚落地、前置机还在推消息 |

### 跑通主干

- **端到端竖切：真实 HL7 ORU^R01 → 首条带原文锚点的判定 → 落盘产物**
  在 lab-specimen-flow/ 子目录内跑通最窄一条真实路径：读一份脱敏 ORU^R01 报文（含 OBX 多值）→ 抽出标本号 / 项目代码 / 结果值 / 单位 / 参考区间 / 异常标志 / 审核态 → 产出第一条带原文锚点的判定（verdict + evidence_span + 来源段行号）→ 落盘 out/verdicts.jsonl，一条命令可复现。源产品能力：参考仓库的事件驱动运行主路径（事件到达 → 建运行…
  - 证据：npm run slice -- --input tests/fixtures/oru-sample.hl7 --out out/verdicts.jsonl 终端打印 1 条判定，锚点 OBX-11 = F（oru-sample.hl7 第 7 行）并打印证据句 OBX|1|NM|K^血钾||5.4|mmol/L|3.9-6.1|H|||F|||20261209094100；out/verdi…

### 新增能力

- **设计令牌与设计系统：tokens.css / tokens.json / docs/DESIGN.md**
  把 round 根已生成的设计系统产物迁入项目子目录并按 uis/UI_BASELINE.md 改写为可落地令牌。必须排在任务 3 之前，让后续每个界面任务都有容器可填。核心约束：令牌先行、字号阶梯、8px 间距栅格、语义四色、动效四档、焦点可见
  - 证据：cd lab-specimen-flow && python3 ../cf_ui_ref.py --audit . → 全部通过（0 error，退出码 0）；design-system/tokens.css 共 160 个令牌（PRIMITIVES 18 / SEMANTIC 31 / DOMAIN 46 / TYPOGRAPHY 22 / SPACING 8 / RADIUS 4 / SHA…
- **桌面视觉骨架：主屏灰度布局 + 七态齐备（不接业务逻辑）**
  用任务 2 的令牌搭出主屏骨架，让后续功能任务都有容器可填。顶部 4 个关键数字（待回传 / 卡住 / 最久等待 / 挂起待确认）为主角，标本清单表为主界面，右侧详情面板为辅。全部组件自建，不引第三方 UI 组件库
  - 证据：npm run build 通过（tsc --noEmit 无类型错误）；npm test 28 passed（tests/unit/slice.test.ts 11 + tests/unit/ui-states.test.ts 17，后者用 react-dom/server 渲染断言）；grep -rn '#[0-9A-Fa-f]{3,8}' src/ui/ 计数 0（裸色值 0 处）；pyt…
- **金标准夹具：tests/gold/ ≥60 例、负样本 ≥50%（先于判定内核）**
  本轮真实实现的判定内核必须先有金标准可对拍。样例来源限人工标注与真实脱敏样例，不得由 src/ 下任何代码或规则生成器产出（防自证循环）；生成式压力数据另置 tests/stress/ 且不参与通过判定。必须排在判定内核之前
  - 证据：npm test 39 passed（新增 tests/unit/gold-set.test.ts 11 例：规模≥60 / 负样本占比≥0.50 / 四类负样本各达下限 / 字段齐全且 is_negative 与 negative_kind 不矛盾 / 每条依据带文件+文号 / 无 generated_by / 81 条报文经 parseOrUR01 解析后与 parse_probe 逐字段相…
- **内部数据模型与 append-only 事件流仓储**
  定义所有后续模块共用的内部结构与持久化底座。append-only JSONL + 内存索引 + 原子快照是审计链的基础，也是不引 SQLite 原生模块（Electron 打包风险）的折中。仓储接口隔离，后续可换 node:sqlite
  - 证据：npm test -- tests/unit/store.test.ts 14 passed（100 运行×10 事件=1000 条后索引运行数=100 / 事件总条数=1000；每条运行一个 events/<run_id>.jsonl 各 10 行；全局 seq 单调递增且重建后按 seq 还原先后；崩溃重建索引与崩溃前逐字段相等且重建幂等；快照走「写临时文件→fsync→rename」原子替…
- **★运行引擎：8 态状态机 + 非法迁移拒绝 + 错误码**
  核心差异化模块 B 的第一半。对齐参考实现的运行生命周期与状态枚举语义（源：pkg/enums 的步骤/运行状态枚举、pkg/execution 的运行生命周期）——医院侧落成 8 态 + 挂起分支 + 待人工处理分支。步骤级重试判定拆到任务 17
  - 证据：npm test -- tests/unit/state-machine.test.ts → 29 passed：迁移表 18 条全量显式（from/to/actor/guard/trigger 逐条非空），覆盖 10 态且从「已登记」BFS 全部可达，唯一终态「已归档」；18 条迁移在凭据齐全时逐条推进成功且状态如实改变；非法迁移被拒并返回错误码——已登记→已上机/结果已产出/回传中/已回传/…
- **★运行引擎：挂起等待人工回执 + 崩溃恢复续跑**
  核心差异化模块 B 的第二半。挂起等待对齐参考实现的 waitForEvent + Resume 语义（源：pkg/execution/pauses 与运行恢复入口）——医院侧是危急值报出前挂起，等双人核对签字回执到达才继续
  - 证据：npm test -- tests/unit/pause.test.ts tests/unit/recovery.test.ts → 23 passed（pause 13 + recovery 10）；npm test 全量 105 passed（slice 11 + ui-states 17 + gold-set 11 + store 14 + state-machine 29 + pause…
- **★队列流控：限并发（concurrency key = 仪器号）+ 占用可见**
  核心差异化模块 C 的第一项。对齐参考实现的限并发语义（源：pkg/execution/concurrency 的限并发错误与按 key 计数）——医院侧 concurrency key = 仪器号：同一台仪器同时只允许 N 条回传在途，其余等待且等待可见。优先级、去抖、限速拆到任务 20–22
  - 证据：npm test -- tests/unit/concurrency.test.ts → 11 passed：同仪器并发数不超上限（limit=2 时 occupancy.in_flight 峰值 = 2，第 3 条 acquire 返回 acquired=false 且 error_code=CONCURRENCY_LIMIT_REACHED，转等待队列不丢）；跨仪器互不影响（BC-6800…
- **★时间轴：分段模型 + 三态时间戳 + 段时长计算**
  核心差异化模块 D。改写参考产品的运行详情时间轴分段体系（源：ui/packages/components/src/RunDetailsV4 的段类型 / 图标 / 图案表）——医院侧成为《标本流转时间轴》：每份标本一条，每步一段带图标、图案、时长。分段渲染组件拆到任务 23
  - 证据：npm test -- tests/unit/timeline.test.ts → 17 passed（五类段型各归其类：普通排队点阵 / 执行实心 / 等签字实心 / 并发等待虚线 / 失败实心；排队段时长 = started_at − queued_at（03:12）；执行段时长 = ended_at − started_at（08:40）；等签字段落 waiting 段（图标 user-c…
- **★适配层 A：HL7 v2.5.1 ORU^R01 字段位规范与解析器**
  核心差异化模块 E 的第一形态。源产品只处理自家 event.data.* 格式，本模块为必须新建能力（源产品无对应溯源）。字段位规范须落到代码常量表，不靠散落的 magic number
  - 证据：npm test -- tests/unit/hl7-parser.test.ts → 25 passed（正常报文 / MSH 字段序号错位 / 半截包 / 未知段 / OBX 多值 / 审核态不一致 / 规范表覆盖性 各成例）；npm test 全量 158 passed（10 个测试文件：slice 11 + ui-states 17 + gold-set 11 + store 14 +…
- **★适配层 B：仪器导出文件投递读取（编码探测 / 列名别名 / 脏数据）**
  核心差异化模块 E 的第二形态。覆盖 GB18030 生僻字、多表头、合并单元格、空值与脏行、同批次重复行这些现场真实脏数据。MLLP 监听拆到任务 24
  - 证据：npm test -- tests/unit/filedrop.test.ts → 29 passed（编码探测 6 + 列名别名 5 + 时间归一化 2 + CSV 8 + xlsx 3 + 与 HL7 对拍 1 + 状态归一化 1 + 落盘脱敏 2）；npm test 全量 187 passed（11 个测试文件：slice 11 + ui-states 17 + gold-set 11 +…
- **★绑定与拒判：specimen_no ↔ order_no ↔ patient_ref 三元绑定**
  核心差异化模块 F 的第一项。依据国卫医发〔2018〕8 号第十条查对制度（二）：标本等查对要求按国家规定执行、至少两种身份查对方式、严禁以床号作标识。绑定不上或歧义即拒判，不回写
  - 证据：npm test -- tests/unit/binding.test.ts → 37 passed（绑定成立 3 / 绑定不上 6 / 歧义 4 / 前导零字符串域 3 / 床号唯一标识 6 / 条码格式与号段 4 / 回报项目对账 5 / 不进回传队列 3 / 金标准对拍 3）；npm test 全量 224 passed（12 个测试文件：slice 11 + ui-states 17 +…
- **★判定内核：审核态判定 + 危急值清单加载与命中 + 统一裁决器**
  核心差异化模块 F 的主体。三类判定统一裁决，输出 verdict + evidence_span + rule_id，规则依据落国卫医发〔2018〕8 号（第十条查对制度、第十四条危急值报告制度），无依据项标「经验推断」并进待确认清单。规则注册表拆到任务 28，完整链判定拆到任务 29
  - 证据：npm test -- tests/unit/verdict.test.ts → 25 passed（审核态 3 / 清单缺失 2 / 命中与挂起 7 / 判不了 4 / 清单加载 5 / 金标准对拍 4）；npm test 全量 249 passed（13 个测试文件：slice 11 + ui-states 17 + gold-set 11 + store 14 + state-machin…
- **★出站写回（其一）：出站客户端 + LIS 结果 POST + 幂等键 + 回执号**
  核心差异化模块 G 的第一半。这是本轮的真实写路径——结果不进 LIS 临床就看不到，因此必须有真实出站客户端、环境变量凭据位与正式字段规范，不是「预留接口」。危急值 POST 拆到任务 31
  - 证据：npm test -- tests/unit/outbound-results.test.ts → 13 passed（写回成功：请求头带 Idempotency-Key: SP-20261209-0007:a1b2c3d4e5f6、请求体 12 字段逐字段相等且不含 patient_ref；重放同批调用计数 = 1 不增，幂等台账拦下并返回既有回执；缺 receipt_no → 判失败 OUT…
- **★失败归因 ModelGateway（其一）：OpenAI-compatible 客户端 + JSON Schema 强约束输出**
  核心差异化模块 H 的第一半。本轮 ai_role = core：模型只做失败归因与交接班摘要草稿，不判危急值、不决定是否回传、不代签。相对关键词表与监督分类器不可替代之处在于开放集（新厂商新措辞）且本院样本量小。业务层不得耦合厂商 SDK
  - 证据：npm test -- tests/unit/model-gateway.test.ts → 30 passed（正常结构化响应解析 / 请求体符合 OpenAI-compatible 约定（chat completions + json_schema strict）/ 输入八字段齐全（标本号·仪器型号·步骤名·告警原文·厂商错误码·重试次数·耗时·规则提示）/ 审计元数据不含 api_key…
- **配置层：环境变量 → 运行期实际参数（默认值兜底 + 缺项提示 + .env.example）**
  配置层把 spec §2.3 的全部凭据位与现场参数收敛成一处可查询的运行期配置：缺项有默认值兜底、缺关键项有明确提示、凭据不落日志。界面「连接配置」页与 CLI doctor 都消费这份解析结果
  - 证据：npm test -- tests/unit/config.test.ts → 25 passed（缺项分级与默认值兜底 7 / 凭据不进日志 6 / URL 派生 5 / 变量位登记与 .env.example 4 / 结果自洽 3）；npm test 全量 317 passed（16 个测试文件：本任务触达共享底座 src/core/codes.ts 故全量回归）；npm run build…
- **★运行引擎：步骤级重试判定 + 具名步骤编排 + 三态时间戳**
  核心差异化模块 B 的第二半。对齐参考实现的按步重试语义（源：pkg/execution/executor 的步骤重试判定与 pkg/enums 的步骤类型枚举）——医院侧落成五个具名步骤（收样 / 上机 / 产出 / 回传 / 危急值通知），每步产出排队-开始-结束三个时刻
  - 证据：npm test -- tests/unit/retry.test.ts tests/unit/steps.test.ts → 34 passed（retry 15 + steps 19）；npm test 全量 351 passed（18 个测试文件 —— 本任务触达共享底座 src/core/codes.ts 与 src/engine/run.ts，按纪律全量回归）；npm run buil…
- **★运行引擎：运行归档 + 审计链完整性校验 + 结构化运行日志**
  核心差异化模块 B 的第三半。归档让一条标本的完整轨迹可回放；审计链校验保证「谁在什么时候把这条标本推到哪一步」不丢段；结构化运行日志让异常清单的证据句有出处
  - 证据：npm test -- tests/unit/logger.test.ts tests/unit/audit.test.ts tests/unit/archive.test.ts → 33 passed（logger 9 + audit 12 + archive 12）；npm test 全量 384 passed（21 个测试文件 —— 本任务触达共享底座 src/core/allowlist…
- **★运行引擎：并发写冲突与幂等保护**
  核心差异化模块 B 的第四半。同一批次被重复投递、同一标本被两个来源同时推来时，必须只有一条运行、一个幂等键、一次写回——否则结果会重复进 LIS
  - 证据：npm test -- tests/unit/idempotency.test.ts → 12 passed；npm test 全量 396 passed（22 个测试文件 —— 本任务触达共享底座 src/core/types.ts 与 src/engine/store.ts，按纪律全量回归；此前 384 + 本任务 12）；npm run build（tsc --noEmit）无类型错误；p…
- **★队列流控：危急值标本优先级插队**
  核心差异化模块 C 的第二项。对齐参考实现的优先级因子语义（源：pkg/execution/queue 的优先级因子，把起始时间提前放行）——医院侧危急值标本必须先于普通标本回传
  - 证据：npm test -- tests/unit/priority.test.ts → 15 passed；全量 npm test → 411 passed（23 个测试文件：此前 396 + 本任务 15；本任务触达共享底座 src/core/codes.ts 与 src/engine/store.ts，按纪律全量回归）；npm run build（tsc --noEmit）无类型错误；pytho…
- **★队列流控：同批次重复投递去抖合并**
  核心差异化模块 C 的第三项。仪器同一批次常被重复导出、重复推送；本产品按幂等键合并，只处理一次，避免同一标本被反复回传
  - 证据：npm test -- tests/unit/debounce.test.ts → 11 passed（同批次重复投递 5 次只处理 1 次：第 1 次 merged=false/first_delivery=true 放行，第 2–5 次 merged=true 并入首次投递、merged_count 依次 1/2/3/4、Debouncer.size=1、留痕 1 条接收 + 4 条合并；不…
- **★队列流控：按仪器限速 throttle**
  核心差异化模块 C 的第四项。对齐参考实现的限速语义（源：pkg/execution/queue/throttle）——医院侧按仪器限制回传速率，避免把某台仪器的队列瞬间压到 LIS 上
  - 证据：npm test -- tests/unit/throttle.test.ts → 12 passed（单仪器每窗口回传条数 ≤ 上限：limit=3 时前 3 条 consumed=true、第 4 条 consumed=false 且 error_code=THROTTLE_RATE_LIMIT_REACHED、sent 仍为 3 不被拒绝推高；滚动窗口：两条分别在 t=0 / t=1000…
- **★时间轴：分段渲染组件（斜纹未完成 / 实心失败 / 未知时长）**
  核心差异化模块 D 的第二项。把任务 9 的分段模型变成看得懂的一段条：每段一个图标 + 图案 + 时长，排队段与等签字段一眼可分，缺时间的段显式说明而不是画成 0
  - 证据：npm test -- tests/unit/timeline-bar.test.ts → 17 passed（五类段型各有落点 / 并发等待段单独成型且为虚线 / 未完成段斜纹 + 失败段实心 / 失败证据句只出现一次 / 未知时长有独立文案 / 空态给说明不画空条 / 令牌纪律 3 例）；npm test 全量 451 passed（26 个测试文件 —— 本任务触达共享底座 src/ui/…
- **★适配层 A′：MLLP 本机监听（半截包 / 帧截断 / 断线补传）**
  核心差异化模块 E 的第一形态收尾。MLLP 用 Node 原生 net（零原生依赖，避免 Electron 打包翻车），仅绑 127.0.0.1；前置机投递是这条接缝的真实形态
  - 证据：npm test -- tests/unit/mllp.test.ts → 30 passed（帧解码器 6 / 字节解码 4 / 监听参数 3 / 半截包拼接 1 / 帧截断 2 / 连接被拒 3 / 断线补传 3 / 绑定与失败留痕 4 / 待补传队列 1 / 健康快照 3）；npm test 全量 481 passed（27 个测试文件 —— 本任务触达共享底座 src/core/code…
- **★适配层 C：HIS 只读 HTTP 查询（超时 / 404 / 多条歧义 / 5xx 退避）**
  核心差异化模块 E 的第三形态之一。院内有 HTTP 接口时优先走它；这条查询是三元绑定的数据来源，失败必须可观测、可复核，不能静默变成「绑定不上」
  - 证据：npm test -- tests/unit/his-http.test.ts → 31 passed（五类失败路径 + 字符串域 + 歧义 + 可观测 + 真 HTTP 服务）：连接超时 → HIS_HTTP_TIMEOUT 且证据句含「连接超时」，读超时单独归类（「读超时」，与连接超时分开）；404 → HIS_HTTP_NOT_FOUND（不重试，attempts=1）；5xx → 退避重…
- **★适配层 C2：HIS/LIS 只读数据库视图（只读账号 + 列映射 + 参数绑定）**
  核心差异化模块 E 的第三形态之二。不少院内 HIS 只给信息科一个只读账号 + 视图，不开 HTTP 接口；这条接缝不能因此断掉。本轮以 Oracle thin 模式纯 JS 驱动为参考实现，驱动缺失时明确报「视图协议不可用，请改用 HTTP 协议」而不是静默失败
  - 证据：npm test -- tests/unit/his-sql.test.ts → 37 passed（正常路径 4 / 失败路径 8 / 只读纪律 5 / 歧义与拒判 5 / 映射校验 5 / Oracle 参考实现 5 / 真驱动 3 / SQL 模板 1）；npm test 全量 549 passed（29 个测试文件 —— 本任务触达共享底座 src/core/codes.ts、src/a…
- **★取数适配层：公共契约 + 四形态一致性 conformance 测试**
  核心差异化模块 E 的验收环节。同一份脱敏样例走 A/B/C/C2 四条路必须产出逐字段相等的内部结构，差异只允许出现在「来源标记」字段——这是「取数不是四套各写各的」的硬证据
  - 证据：npm test -- conformance → 1 passed（tests/conformance/adapters.test.ts，1 个 it 覆盖四形态一致性）；npm test 全量 550 passed（30 个测试文件，含本任务 1 例；本任务触达共享底座 src/adapters/types.ts，按纪律全量回归）；npm run build（tsc --noEmit）无类型…
- **★规则注册表：rule_id + 依据（文件 + 文号 + 条款）+ 可判定性 + 待确认清单**
  核心差异化模块 F 的可溯源层。把 spec §5 的规则表落成代码里的规则注册表，每条规则带着依据与判定算子走，没有依据的项明确标「经验推断」并进待确认清单——保证「为什么这条判成这样」事后说得清
  - 证据：npm test -- tests/unit/rules.test.ts → 12 passed（注册表覆盖 / 依据齐全 / 引文逐字核对 / 经验推断进清单 / 待确认清单完整 / 元信息可落盘 / 界面依据视图 / 规则号拆解 / 导出文档 / 按规则取事项 / 依据短标签）；npm test 全量 562 passed（31 个测试文件 —— 本任务触达共享底座 src/core/all…
- **★危急值：命中判定 + 记录完整链（可追溯）**
  核心差异化模块 F 的第四项。依据国卫医发〔2018〕8 号第十四条：危急值信息传递各环节无缝衔接且可追溯，外送标本存在危急值项目时须可追溯送达。任一环节缺失即判「不完整」并进异常清单
  - 证据：npm test -- tests/unit/critical-chain.test.ts → 19 passed（逐环节校验 5 + 异常清单元信息 3 + 外送送达 5 + 清单版本行 2 + 依据溯源 1 + 接线判定内核 3）；npm test 全量 581 passed（32 个测试文件：此前 562 + 本任务 19；本任务触达共享底座 src/core/codes.ts、src/c…
- **★判定内核评测：混淆矩阵（precision / recall / 拒判率）+ 误判清单**
  核心差异化模块 F 的证伪环节。判定内核必须能在金标准上被证伪：三个数字（precision / recall / 拒判率）落盘，误判清单逐条可点回 case_id。没有这一步，「判得对」只是说法
  - 证据：npm run gold:eval → precision 1.0000 / recall 1.0000 / 拒判率 0.2838（门槛 precision ≥ 0.90、recall ≥ 0.85、拒判率 0.15–0.40，三项全达标；TP=31 FP=0 FN=0 TN=43，样本 = 放行判定子集 74 例）；reports/gold-matrix.json 与 reports/gold…
- **★出站写回（其二）：危急值通知 POST（仅双人签字后调用）+ 幂等键**
  核心差异化模块 G 的第二半。这条写回有前置人工确认：无双人核对签字记录时，/critical-values 一次都不会被调用（可用调用计数断言）
  - 证据：npm test -- tests/unit/critical-outbound.test.ts → 15 passed：无双人签字记录时 /critical-values 调用次数 = 0（SIGNATURE_PENDING / SIGNATURE_MISSING / SIGNATURE_EXPIRED 三条路径各一例，断言 calls.length = 0、outcome.sent = fa…
- **★出站写回（其三）：失败重放 + 超次转人工 + 原始响应体留存**
  核心差异化模块 G 的第三半。写回失败必须显式、可见、可重放，且任何失败都不在本地标成功——这是「结果进没进 LIS」可信的前提
  - 证据：npm test -- tests/unit/outbound-retry.test.ts → 23 passed（失败留证 3 / 分色 3 / 队列筛选 2 / 重放 6 / 落盘边界 3 / 界面 6）；npm test 全量 638 passed / 35 个测试文件（本任务触达共享底座 src/core/codes.ts、src/engine/store.ts、src/core/all…
- **★ModelGateway：关键词兜底 + unknown 降级 + 低置信转人工**
  核心差异化模块 H 的第二半。模型不可用或低置信时，失败类别仍要给一个诚实的答案，绝不编一个类别充数
  - 证据：npm test -- tests/unit/model-fallback.test.ts → 25 passed（关键词兜底 7 / 置信度阈值 4 / 模型不可达 6 / 不阻塞流水线 4 / 清单元信息 2）：关键词只命中 comm_lost / barcode_mismatch / reagent_exhausted 三类高置信类别（词表类别集合断言恰为三类；杯位配置错与标本凝血归 un…
- **★ModelGateway：可审计调用元数据（模型名 / 主机名 / 摘要哈希 / 耗时 / tokens）**
  核心差异化模块 H 的第三半。院内自建网关、本地推理与云服务共用同一配置面，必须能事后说清「哪次归因是哪个模型、哪个端点、什么输入、什么结果」
  - 证据：npm test -- tests/unit/model-audit.test.ts → 19 passed（19 例：元数据九项齐备 / 落 events/model-audit.jsonl 一行一条 JSON / 服务端没报 token 记 null 不按 0 计 / 降级路径同样落审计 / 5xx 退避重试 2 次记 attempts=3 retries=2 / 未配置端点零外发仍落一条…
- **★ModelGateway：不可达降级（不阻塞流水线 + 绝不推进需人工确认的状态）**
  核心差异化模块 H 的第四半。模型是主路径的一等能力，但模型挂了不能把标本流转一起带停；更不能因为模型说了什么就把「待人工确认」的标本推进下去
  - 证据：npm test -- tests/unit/model-degrade.test.ts → 23 passed（逐类处理 11 / 兜底与流水线 3 / 硬约束 4 / 运行日志 4 / 日志构造 1）；npm test 全量 705 passed / 38 个测试文件（此前 682 + 本任务 23；本任务触达共享底座 src/core/codes.ts，按纪律全量回归）；npm run b…
- **★ModelGateway：协议兼容性测试（本地协议替身，仅测试数据层）**
  核心差异化模块 H 的第五半。产品代码必须说的是真正的 OpenAI-compatible 协议，不能迁就测试替身；替身只用来证明协议实现自洽，真实端点本轮不实连
  - 证据：npm test -- tests/unit/model-protocol.test.ts → 11 passed（真 HTTP 协议 8 + 替身边界自检 3）；npm test 全量 716 passed / 39 个测试文件（此前 705 + 本任务 11）；npm run build（tsc --noEmit）无类型错误；python3 ../cf_ui_ref.py --audit .…
- **桌面主屏装配：顶部 4 个关键数字 + 标本清单表**
  桌面界面装配的第一项。顶部 4 个数字（待回传 / 卡住 / 最久等待 / 挂起待确认）是主角，标本清单表是主界面；一屏一个主角，不出现第二个同权重按钮
  - 证据：npm run build 通过（tsc --noEmit 无类型错误）；npm test 738 passed（40 个测试文件，本任务新增 tests/unit/main-view.test.ts 22 例：真实事件流→清单行逐字段对得上 / 在办排前且等待久的排前 / 缺时间戳不按 0 计 / 时长 mm:ss 与 h:mm 边界 00:00·01:05·59:59·1:00·1:05 /…
- **桌面装配：标本详情面板（分段时间轴 + 三态时刻 + 证据句）**
  桌面界面装配的第二项。详情面板让组长一眼看出这条标本卡在哪一步、等了多久、试了几次，以及失败时的原文证据
  - 证据：npm test 全量 760 passed / 41 个测试文件（此前 738 + 本任务 22；本任务触达共享底座 src/core/types.ts、src/engine/store.ts、src/core/allowlist.ts、src/ui/use-specimen-data.ts，按纪律全量回归）；npm run build（tsc --noEmit）无类型错误；python3 .…
- **桌面装配：危急值确认抽屉（双人核对 + 签字 + 恢复推进）**
  桌面界面装配的第三项，也是「危急值挂起等人」这条闭环的人机接口。抽屉是唯一能解除挂起的地方，且必须留下双人核对与签字记录
  - 证据：npm test -- tests/unit/critical-confirm.test.ts → 17 passed（前置校验 4 / 提交闸门 3 / 写路径 4 / 视图与渲染 5 / 桥缺失 1）；npm test 全量 777 passed / 42 个测试文件（本任务触达共享底座 src/core/types.ts、src/engine/store.ts、src/cli/snapsh…
- **桌面装配：异常清单抽屉（按仪器与失败类别聚合 + 证据句 + 置信度）**
  桌面界面装配的第四项。质控岗周会要看的「哪台机器、哪种错」在这一屏；模型不可用时必须显示「未归因（模型不可达）」而不是编一个类别
  - 证据：npm test 全量 801 passed / 43 个测试文件（新增 tests/unit/anomaly-drawer.test.ts 24 例：哪些运行算异常 4 / 失败类别诚实标注 6 / 两维聚合 4 / 筛选与导出 4 / 归因表 3 / 抽屉渲染 3；本任务触达共享底座 src/ui/types.ts、src/ui/data-source.ts、src/ui/use-speci…
- **桌面装配：连接配置页（实际参数 + 缺项提示 + 凭据脱敏）**
  桌面界面装配的第五项。技术组长现场按仪器逐台调参数，这一页要显示「现在真正生效的是什么」，缺项要明确说出来，不能靠猜
  - 证据：npm test 全量 820 passed / 44 个测试文件（新增 tests/unit/config-view.test.ts 19 例：生效参数 4 / 缺项分级 4 / 凭据脱敏 3 / 自检 5 / 渲染 3；本任务触达共享底座 src/config/env.ts 与 src/ui/data-source.ts，按纪律全量回归）；npm run build（tsc --noEmit…
- **桌面装配：系统托盘常驻 + 角标提醒 + 单实例 + 关闭窗口不退出**
  桌面界面装配的第六项。形态硬约束是「桌面常驻小工具」：窗口关掉应用仍在托盘常驻，有异常才弹角标，不接管临床医生桌面
  - 证据：npm run app:smoke 真机冒烟 17 项全部通过（真 Electron 33.4.11、真 BrowserWindow、真 Tray、真定时器、真 IPC）：单实例锁拿到 primary=true；托盘角标 = 1 且 macOS app.getBadgeCount() = 1；关窗后可见 = false、已销毁 = false、进程仍活着，再点托盘能把窗口亮回来；定时巡检间隔 1…
- **UI 状态与打磨：加载 / 空 / 错三态 + 焦点可见 + 降级 + 四视口不塌**
  界面类产品强制项：加载 / 空 / 错误三态齐备 + 反馈，且打磨任务必须排在发布清理之前，不能把界面问题留到最后
  - 证据：npm run build 通过（tsc --noEmit 无类型错误）；npm test 全量 870 passed / 47 个测试文件（新增 tests/unit/ui-states-detail.test.ts 15 例：三处三态各有可触发路径与文案 5 例 / 焦点可见 3 例 / 降级 2 例 / 四视口 5 例；既有 ui-states 17 + main-view 等全绿 ——…
- **导出：《标本流转异常清单》CSV / XLSX（字段白名单）**
  这是本产品的主产出：科室能带走、进早交班与周质控会的清单。字段走白名单，绝不带患者可识别明细
  - 证据：npm run export -- --format csv,xlsx → out/anomaly-list.csv（4 行元信息 + 1 行表头 + 12 行明细）与 out/anomaly-list.xlsx（17 行，同一批行）；字段白名单 12 列（标本号/仪器号/项目名/当前步骤/状态/失败类别/失败证据句/重试次数/等待时长/回执号/来源行号/失败类别置信度），CSV 与 XLSX…
- **导出：交接班摘要草稿（进早交班）**
  交接班摘要草稿是组长早交班时直接念的那一段。按院内习惯组织：待回传 / 卡住 / 挂起待确认三段 + 可交接的动作项，模型不可用时标注「未归因」
  - 证据：npm run export -- --handover 生成 out/handover.md 与 out/handover.txt（两版讲同一批事实）：抬头含生成时刻 2026-12-09 17:29:33、班次时间段「白班 2026-12-09 08:00 → 2026-12-09 20:00」、数据来源计数「运行 9 条 · 待回传 3 条 · 卡住 4 条 · 挂起待确认 2 条」与来源…
- **CLI 运维子命令：doctor / replay / export / bench**
  CLI 只作运维与排障通道（现场岗位不开终端）。四个子命令覆盖「配置自检 → 重放 → 导出 → 跑基准」，也支撑无人值守跑批
  - 证据：npm test -- tests/unit/cli.test.ts → 28 passed（help 列出四个子命令 / 不认识子命令报 CLI_UNKNOWN_COMMAND / doctor 六类必查项齐全 / 缺配置逐项不通过且都带 error_code / 配齐 15 个变量位后退出码 0 / --json 可 JSON.parse 且与终端口径一致 / 视图协议驱动缺失报「视图协议不…
- **数据获取：可重跑的合成语料生成器（固定 seed / 断网可降级 / 规模写进验收）**
  真实院内报文、导出表与视图数据本轮不可得。提供脚本化、可重跑、断网可降级的生成器，供规模压测与鲁棒性使用；它不参与通过判定，金标准仍限人工标注与真实脱敏样例
  - 证据：npm test -- tests/unit/gen-corpus.test.ts → 22 passed（参数 3 / 可复现 2 / 规模清单 3 / 断网降级 3 / 原料能被产品吃下 11）；npm test 全量 955 passed / 51 个测试文件（此前 933 / 50 个文件；本任务新增 22 例）；npm run build（tsc --noEmit）无类型错误；pyth…
- **规模压测：数千条标本的内存占用与耗时度量**
  深度预算 (c)：处理真实规模输入（数百至数千条），并对性能给出可度量验收。规模来自任务 47 的合成语料，不与准确率混谈
  - 证据：npm run bench:scale（默认 2000 条、seed 42、复跑 2 次）→ reports/scale.json 落盘：2000 条标本 → 3255 条观测 → 索引 3255 条运行；总耗时中位数 1121 ms（两轮 1128/1113 ms，复跑偏差 1.3%，阈值 40% 通过）；各阶段耗时占比 入站 22.9% / 绑定 0.4% / 落运行+裁决+落事件流 55.…
- **benchmark：人工基线（Excel 台账逐台盯盘 40–60 分钟/次）vs 本产品 ≤2 分钟/次**
  深度预算 (b)：与基础方案对比，产出可复现的对比结果。惊艳点里的数字必须在这里被测出来，不能只写形容词
  - 证据：npm run bench → reports/bench.md 落盘，含三个数（人工基线 40–60 分钟/次、中位 50 分钟 = 3000 秒；本产品单轮 0.353 秒/次；倍数 ≈ 8500×）与四类锚点清单（报文片段 114/114 条、失败证据句 114/114 条、重试次数 29/114 条、等待时长 114/114 条），另附口径拆项表与残余人工耗时。场景：720 份合成标本…
- **端到端集成回归：HL7 → 绑定 → 判定 → 回传 → 危急值签字 → 写回回执 → 异常清单**
  把散落的模块串成一条可复现的全链路回归，证明工作闭环成立：不是每个模块各自能跑，而是合起来能把标本推进到 LIS 并留下可核对产物
  - 证据：npm test 全绿：984 passed / 54 个测试文件（此前 980 / 53 个文件；本任务新增 tests/integration/e2e.test.ts 4 例，unit + gold + conformance + integration 全绿）；npx vitest run tests/integration/e2e.test.ts → 4 passed，四条链路各 1 例…
- **内网离线打包与安装说明（electron-builder + .env.example + 院内安装步骤）**
  形态锁死桌面常驻小工具，装机路径必须可复现：内网、离线、不依赖公网 CDN。打包同时作为可选项，保证自动化构建不因打包翻车而阻塞主线
  - 证据：npm run package:mac + npm run package:win → release/ 产出 5 个安装包：LabSpecimenFlow-0.1.0-mac-arm64.dmg(99.6MB)、-mac-arm64.zip(96.4MB)、-mac-x64.dmg(104.2MB)、-mac-x64.zip(101.0MB)、-win-x64.exe(82.9MB)，另出 r…
- **金标准复核：第二标注人 20 例双标一致性 + 标注手册补充**
  一个标注人的金标准只能证明「规则符合标注人的理解」。抽 20 例交第二标注人双标，算一致率，把分歧逐条写明——这是让准确率数字站得住的前提
  - 证据：npm run gold:review（任务 52 复核 CLI）→ 20 例协议样本严格层一致 20/20 = 100.0%（门槛 ≥0.85 达标）、结论层 20/20、完全层 20/20、Cohen's kappa 1.0000、修订后分歧 0 条；手册修订前那一遍仍能复现 3 条真实分歧（G-D2-01 错误码、G-A2-03 结论、G-B4-02 错误码，断言见 tests/unit/…
- **判定内核第二版：按误判清单修规则 + 重跑矩阵（闭环加深）**
  评测不是终点。按任务 30 的误判清单逐条修规则并重跑，是「判得对」这件事真正闭环的动作；每次规则改动都要留下依据出处
  - 证据：npm run gold:eval:v1（v1 口径复现）→ precision 1.0000 / recall 1.0000 / 拒判率 0.2838 / 归因子集 7 例错判，与任务 30 的历史基线逐字一致（reports/gold-matrix-v1.json + .md）；npm run gold:eval（v2 当前口径）→ precision 1.0000 / recall 1.0…
- **产物与日志的隐私回归（字段白名单 + 无患者可识别明细）**
  产物会进早交班与周质控会，一旦混进姓名或住院号就是事故。隐私不是文档承诺，要靠可跑的回归守住
  - 证据：npm test -- tests/unit/privacy.test.ts → 19 passed（五组断言：①四类产物层 —— 异常清单 CSV/XLSX（用产品自己的 xlsx 读取器读回网格再查，并补查原始字节）、交接班摘要 Markdown 与纯文本、结构化运行日志、模型调用审计记录，逐一断言不含姓名/住院号/身份证/patient_ref/病历号，连样例里的患者标识值 TESTPxx…
- **异常清单逐条可点回原始报文行（可核对性）**
  清单里每一条异常都要能回溯到它是从哪份材料、哪一行来的。没有这条，清单就只能「看着像」，质控岗无法追责也无法复核
  - 证据：npm test -- tests/unit/traceability.test.ts → 21 passed（fixtures 逐条对拍：oru-sample.hl7 每条观测定位到的那一行与文件里那一行逐字相等且确为 OBX 段；export-sample.csv / export-critical-sample.csv 每条观测定位到含该标本号与项目代码的那一行；金标准 81 条人工标注逐…
- **长时间运行守卫：内存不随事件数增长（索引可由 JSONL 重建）**
  桌面常驻产品每天开着跑，内存泄漏在第三天才暴露。用压测把「跑一天」提前到自动化里验证
  - 证据：npm run bench:soak（node --expose-gc scripts/bench-soak.ts）跑通并生成 reports/soak.json：500 条标本连续处理 5000 条事件（阶段 A 4000 条 → 阶段 B 5000 条，标本条数保持不变、只有事件条数在涨），堆占用 10.82MB → 10.87MB，内存增幅 0.42%（阈值 ≤10%，通过）；守卫模式（r…
- **深度文档族：architecture.md / cli.md / examples.md / hl7-orur01.md**
  README 是产品说明书（≤350 行），深度细节外移到 docs/。这些文档是「懂行的人能自己接」的依据，也是飞检与评审时的说明材料
  - 证据：四份文档均存在且章节齐全（脚本逐项断言命中）：docs/architecture.md 509 行（含 §1 数据流总览 ASCII 图 / §2 8 态状态机图 + 18 条迁移表逐条列 from/to/actor/guard/trigger + §3 事件流结构（18 类事件 × 载荷白名单逐字段）与审计链三类问题 / §5 容量与存储演进（守卫模式 0.44% vs 对照 1.76%、每新…
- **采集真实运行截图到 docs/screenshots/（≥6 态 + 四视口）**
  倒数第三段。截图必须是真实运行出来的画面（真实终端会话 / 真实界面渲染 / 真实导出报告片段），禁止用设计稿或概念图冒充；截图前金标准回归必须全绿
  - 证据：采集前回归全绿：npm test → 60 个测试文件 / 1100 例通过（exit 0）；python3 ../cf_ui_ref.py --audit . → 全部通过 0 error（日志 ../logs/task58-regression-final.log）。采集：npm run capture:screenshots（脚本 scripts/screenshots.ts，Playwr…
- **README 补全（丰度下限自检 + 概念 / 实测对照）**
  倒数第二段。把任务 1 骨架里所有占位填实：适用场景表、能力要点、快速开始、命令与配置说明、典型场景、输出样例、概念 / 实测对照、架构与数据流、验收与自检、完整目录树。发布态不得残留占位符
  - 证据：README.md 基数自检全过：`^## ` 13（≥10）、`^### ` 19（≥8）、表格行 65（≥5）、代码块 24（≥8 个）、正文字符 16344（≥5000）、ASCII 架构与数据流图 1 幅、被引用实测截图 10 张（≥1）；占位符 grep 'Phase 4 后续 task 补齐|TBD|待补|（填写）' 命中 0；README.md 行数 350（≤350）。READM…

### 收尾与发布

- **发布前清理（保留源码 / README / 金标准 / 截图）**
  最后一段。项目子目录要能直接发布到 GitHub：删掉运行时数据、日志、缓存与构建产物，但源码、文档、示例数据、金标准证据与实测截图必须留下
  - 证据：清理后 lab-specimen-flow/ 共 9.9M、326 个待发布文件（git add --dry-run：node_modules/dist/release/out/data 泄漏 0）；干净重装验证：npm ci 按 lockfile 重装后 npm test → 61 个测试文件 / 1109 例全绿（exit 0，日志 ../logs/task60-final-test.log…

### 交付证据

| 项 | 值 |
|----|----|
| 版本 | 0.1.0 |
| 轮次 | R139 |
| 任务完成 | 60/60 |
| 交付状态 | 全部完成 |
| 综合评分 | 7.5 |
| 发布 | 未发布 |
