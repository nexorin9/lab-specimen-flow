# 检验标本流转与回传系统

> 检验科把仪器导出表或前置机报文交进来，窗口当场给出每份标本**卡在哪一步、等了多久、试了几次**，回传失败的自动重试，跑完一轮直接导出一份带原文锚点的《标本流转异常清单》。

检验科上午回传高峰时，技术组长手里同时有仪器导出表和前置机推来的消息，谁也不知道哪台机器卡住了、失败几条、要不要打电话问厂商工程师。这个系统把「从收样到结果进 LIS」这段路接管下来：每份标本一条运行、每步三个时刻、失败自动重试、危急值挂起等人签字、回传拿到回执号才算数。

## 适用场景 / 目标岗位

| 岗位 | 什么时候用 | 得到什么 |
|------|------------|----------|
| 检验科技术组长 | 上午 08:00–11:00 回传高峰，仪器导出表刚落地、前置机还在推消息 | 逐标本的当前步骤、等待时长、重试次数；投递目录下一轮巡检自动拾取，回传失败自动重试，拿到回执号才算写回成功 |
| 检验科技术组长（早交班） | 夜班交到早班，要说清「昨夜哪几条没写回、哪几条卡住了、哪几条等着签字」 | 三段交接班摘要草稿（待回传 / 卡住超阈 / 挂起待确认），每段带条数与建议动作，Markdown 与纯文本两版 |
| 检验科质控岗 | 周质控会或厂商工程师问「到底是哪台机器、哪种错」 | 按仪器与失败类别聚合的异常清单，每条带原文证据句与置信度 |
| 临床联络岗 | 危急值报出后等临床签收 | 挂起清单：等了多久、依据院内危急值清单的哪一版、还没签的是哪条 |
| 信息科接口岗 | 院内接口对接、换仪器型号 | 正式字段规范、环境变量凭据位、失败带错误码，接不上时明确说缺哪一项 |

## 能力要点

- **一份报文进，一条运行出**：HL7 `ORU^R01` 报文、仪器导出文件、HIS 只读查询、HIS 只读视图四种取数形态产出同一套内部结构，常驻进程照单拾取，不再每台仪器一套脚本。
- **每条异常都能点回原文**：判定带字段位与行号锚点（`OBX-11 = F`，第 7 行），粘给厂商工程师对方能直接定位。
- **回传失败自己会重试**：按错误分类处理——配置错不重试、服务异常退避重试，重试用完转「待人工处理」并留下原始响应，不会本地假装成功。
- **危急值停住等人签字**：危急值标本进入「危急值待确认」，双人核对签字前一次都不会发出去，签字后才推进。
- **写回幂等**：同一份结果重复投递、重启后再投递，写回次数始终是 1 次，不会让同一条结果在 LIS 里出现两遍。
- **产物不带患者明细**：清单、摘要、日志、审计记录全部走字段白名单，不含姓名、住院号、身份证。

## 快速开始

### 依赖

- Node.js ≥ 22.18（开发机实测 v26.4）、npm ≥ 10；22.18 起 `node` 可直接运行 `.ts` 入口，本项目的 CLI 与脚本都走这条路，低于此版本请先升级 Node；院内环境需可访问 LIS / HIS 出站地址（未配置时只有取数与判定部分可用）

### 安装

```bash
cd lab-specimen-flow
npm install
# npm ≥ 11.17 默认拦截依赖的安装脚本；仓库已在 package.json 的 allowScripts 放行 electron（桌面运行时靠它下载）；仍报 Electron failed to install correctly 时执行 npm approve-scripts electron && npm rebuild electron
```

### 配置

复制 `.env.example` 为 `.env`，按院内实际情况填写。**所有凭据只从环境变量读取**，代码里不硬编码、不入库、不进日志。

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `LAB_LIS_BASE_URL` | 无（必填） | LIS 出站地址，回传结果与危急值通知都发到这里 |
| `LAB_LIS_API_KEY` | 无（必填） | 出站凭据，只在内存出现，日志只留末 4 位 |
| `LAB_HIS_BASE_URL` | 无 | HIS 只读查询地址，用于标本号与申请单号绑定 |
| `LAB_SQL_VIEW` | `V_LAB_ORDER` | 只读数据库视图名（院内只给只读账号时的备用通道） |
| `MLLP_BIND_HOST` / `MLLP_BIND_PORT` | `127.0.0.1` / `5157` | 采集端口绑定地址与端口；非本机地址一律拒绝绑定 |
| `LAB_DROP_DIR` | 无 | 仪器导出文件的投递目录 |
| `LAB_CRITICAL_LIST` | 无 | 院内危急值清单文件；缺失时不出危急值判定，只标「阈值来源缺失」 |
| `MODEL_BASE_URL` | 无 | 失败归因模型网关（OpenAI-compatible 协议） |

### 构建与验证

```bash
npm run dev                                            # 一条命令起全栈（免打包）：主进程 + vite + Electron
npm run app                                            # 起桌面常驻应用（托盘常驻、关窗不退出、单实例）
npm run app:smoke                                      # 真机冒烟：托盘 / 单实例 / 巡检 / 推送逐项核对
npm test && npm run build                              # 跑全部测试（单元 + conformance + 集成）与类型检查
npm run slice -- --input tests/fixtures/oru-sample.hl7 --out out/verdicts.jsonl   # 竖切自检
```

### 主命令速查

```bash
npm run export -- --format csv,xlsx                   # 导出《标本流转异常清单》CSV / XLSX
npm run export -- --handover                          # 导出交接班摘要草稿（out/handover.md + .txt）
npm run cli -- doctor                                 # 配置与连通性自检：逐项通过 / 不通过 + 错误码
npm run cli -- replay --key <幂等键>                   # 按幂等键重放失败写回（幂等兜底，不重复写回）
npm run bench                                         # 基准对比：人工基线 vs 本产品单轮耗时（落 reports/bench.md）
npm run check:offline                                 # 离线自检：产物里不许出现公网 CDN / 联网字体
npm run package                                        # 出当前平台的安装包到 release/（内网离线包）
```

> 更多脚本（语料生成、规模压测、长时间运行守卫、截图采集等）见 `docs/cli.md`。

### 院内装机（离线）

装机到检验科工位机走的是**安装包**，不是源码。完整步骤见 **[`docs/install.md`](docs/install.md)**：离线包内容与 sha256 校验、Windows / macOS 安装、`.env` 放哪、采集端口放行、投递目录授权、`--doctor` 装机自检、常见安装问题与排查。

```bash
npm run package                    # 出当前平台的安装包到 release/（package:mac / package:win 分平台出包）
LabSpecimenFlow.exe --doctor --out C:\temp\doctor.txt   # 装机后在工位机上自检（不开界面，报告写到终端与文件）
```

## 命令 / API / 配置说明

### 关键配置项

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `LAB_OUTBOUND_TIMEOUT_MS` | `60000` | 出站请求超时 |
| `LAB_MAX_ATTEMPTS` | `3` | 步骤级重试次数，用完转「待人工处理」 |
| `LAB_CONCURRENCY_PER_ANALYZER` | `2` | 每台仪器同时在途的回传条数上限 |
| `LAB_SQL_COLUMNS` | 无 | 视图列名 → 内部标准列的 JSON 映射；缺列时报列名差集，不猜 |
| `LAB_SQL_CONNECT_STRING` / `LAB_SQL_USER` / `LAB_SQL_PASSWORD` | 无 | 只读视图连接参数 |
| `MODEL_NAME` / `MODEL_TIMEOUT_MS` | 无 / `60000` | 归因模型名与超时 |
| `LAB_INSPECT_INTERVAL_MS` | `60000` | 后台巡检间隔（毫秒）；巡检后刷新顶部四个数字与托盘角标，下限 1000 |
| `LAB_DATA_DIR` | `<项目>/data` | 事件流与快照落盘目录（append-only，重启后据此重建索引） |

### CLI 子命令 / 接口端点

| 命令或路径 | 用途 | 关键参数 |
|------------|------|----------|
| `npm run app` | 起桌面常驻应用（Electron 主进程 + 渲染进程） | 开发态可加 `LAB_DEV_SERVER_URL` 指向 vite 服务 |
| `npm run slice` | 报文 → 运行 → 判定 → 落盘 | `--input` 输入报文；`--out` 产物 JSONL |
| `npm run filedrop` | 仪器导出表 → 逐条规范化观测 → 落盘（等同把表丢进窗口） | `--input` 导出表；`--out` 产物 JSONL |
| `npm run snapshot` | 一次性把导出表或报文摄取进事件流并落一份快照（不开桌面端也能把料备好） | `--seed-filedrop` 导出表；`--seed` 报文；`--data-dir` 事件流目录；`--out` 快照文件 |
| `npm run export` | 导出《标本流转异常清单》（CSV / XLSX，字段一致） | `--format csv,xlsx`；`--snapshot` / `--data-dir` 取数；`--analyzer` / `--category` / `--from` / `--to` 筛选 |
| `npm run export -- --handover` | 导出交接班摘要草稿（Markdown + 纯文本两版） | `--stuck-threshold-min` 卡住超阈阈值（默认 10）；`--detail-limit` 每段明细条数（默认 5） |
| `npm run his` | 按标本号查 HIS 申请单并给绑定结论 | `--specimen-no`；`--order-no` / `--patient-ref` / `--test-code` 可选 |
| `npm run his-sql` | 院内只给只读账号 + 视图时，走同一查询的备用协议 | `--specimen-no`；退出码 3 = 视图协议不可用，请改用 HTTP 协议 |
| `npm run cli -- doctor` | 配置与连通性逐项自检（与界面「连接配置」页同一套逻辑） | `--json` 机器可读输出；`--timeout-ms` 探测超时 |
| `npm run cli -- replay` | 按幂等键重放失败写回；不带 `--key` 时是**只读列表** | `--key <幂等键>`；`--data-dir` 事件流目录；`--replayed-by` 发起人；`--analyzer` 按机器筛 |
| `npm run gold:eval` | 在人工标注金标准上跑混淆矩阵（判得对不对看这里） | `--version v1` 对照旧口径；`--out-dir` 报告目录 |
| `POST {LAB_LIS_BASE_URL}/api/v1/lab/results` | 结果写回 LIS | 头 `Idempotency-Key: {标本号}:{结果版本}` |
| `POST {LAB_LIS_BASE_URL}/api/v1/lab/critical-values` | 危急值通知 LIS | 头 `Idempotency-Key: {标本号}:{通知序号}` |
| `GET {LAB_HIS_BASE_URL}/api/v1/lab/orders?specimen_no=…` | 查申请单做绑定 | 标本号按字符串域比对，前导零不失真 |

> 四个运维子命令（doctor / replay / export / bench）的**完整参数与逐项检查项清单**见 `docs/cli.md`。

### 错误与降级

| 场景 | 表现 | 处理方式 |
|------|------|----------|
| 出站 4xx（地址或凭据配错） | 不重试 | 直接转「待人工处理」，保留原始响应体，信息科改配置后重放 |
| 出站 5xx / 网络中断 | 指数退避重试，最多 3 次 | 用完转「待人工处理」，本地状态**不会**标成已回传 |
| 响应里没有回执号 | 不算写回成功 | 留在待处理队列，凭回执号才进已回传 |
| 重放同一条已写回的标本 | 幂等拦下，**不发起第二次外发** | 返回既有回执号，不会在 LIS 里多出一条结果 |
| 危急值清单缺失或解析失败 | 不出危急值判定 | 该条标「阈值来源缺失」，等院方给清单文件 |
| 归因模型不可达 | 失败类别显示「未归因（模型不可达）」 | 流水线照常按规则重试，不阻塞回传 |
| HIS 查询超时 / 连不上 | 归为「取数不可用」，**不等于查无此单** | 退避重试最多 3 次；仍失败转人工，由信息科看接口 |
| 编码不是 UTF-8（GB18030 / GBK） | 按候选集逐个试解 | 记录实际解出的编码，不静默替换成乱码 |
| 标本号对应多条申请单 | 歧义 | 标「歧义 + 候选数」，拒判不回写，绝不自动取第一条 |

> 完整的失败模式与降级口径表（出站 / 取数 / 危急值 / 模型 / 打包装机五组）见 `docs/architecture.md` §6。

### 对接现有系统

- **入站（读）**：HL7 v2.5.1 `ORU^R01` over MLLP（仅绑本机；**配了 `MLLP_BIND_PORT` 才起采集口**，没配就走投递目录那条路）、仪器导出文件投递目录（每轮巡检拾取新文件）、HIS 只读 HTTP 查询、HIS 只读数据库视图（参数绑定传参，不拼串；视图协议规范见 `docs/his-sql-interface.md`）。
- **出站（写）**：`POST {LAB_LIS_BASE_URL}/api/v1/lab/results` 写回检验结果，请求头带 `Idempotency-Key: {标本号}:{结果版本}`；**拿到回执号才算写回成功**，缺回执号一律判失败、本地不标「已回传」。
- **危急值通知（写）**：`POST {LAB_LIS_BASE_URL}/api/v1/lab/critical-values` 报危急值，请求头带 `Idempotency-Key: {标本号}:{通知序号}`；**无双人核对签字记录时一次都不会发出去**（不是「发了被拒」），签字齐备才提交一次，同样以回执号为准。完整字段规范与错误分级见 `docs/lis-interface.md`。
- **失败处置**：4xx（配置错）与协议错不重试，5xx 与网络错指数退避重试；超次转「待人工处理」，原始响应体脱敏后留存。
- **人工处理队列**：写回失败、还等着人处理的条目按**仪器**或**失败类别**筛选，四类分色各带「该找谁、重不重试」；每条可**单条重放**，原样重发当初失败的那一份请求，且**绝不产生第二次写回**。口径见 `docs/lis-interface.md` §5.3–§5.5。
- **凭据**：全部来自环境变量；日志与审计记录只出现主机名与末 4 位，不落明文。
- **脱敏替身**：协议替身只存在于测试数据层，真实院内端点本轮未实连。

## 典型场景

### 场景 1：技术组长上午回传高峰

1. 把仪器导出表放进投递目录（`LAB_DROP_DIR`），或让前置机推 HL7 报文；常驻进程下一轮巡检（默认 60 秒内）就把新材料拾取进来。
2. 窗口出现该批标本逐条的当前步骤、等待时长、重试次数；回传失败的那几条自动重试。
3. 跑完一轮后，剩余条数与「待人工处理」条数相加等于批次总数，每条都能点回原始报文行。

```bash
npm run slice -- --input tests/fixtures/oru-sample.hl7 --out out/verdicts.jsonl
# 逐条打印：标本号 / 申请单号 / 项目 / 判定 / 规则 / 锚点行号 / 证据句
```

### 场景 2：临床联络岗处理危急值挂起

1. 危急值标本进入「危急值待确认」，**停住不回传**，界面上标出等待时长与依据的院内清单版本。
2. 两人核对结果一致后，在确认抽屉里录入两位确认人与签字时刻、核对结论、所依据的清单版本行。
3. 提交成功才推进到回传队列；确认人不足两位时提交被拒并说明原因。

```bash
# 危急值判定依赖院内清单：先自检清单配了没有、读不读得动（界面上是「连接配置」页的自检按钮）
npm run cli -- doctor
```

### 场景 3：质控岗周会看异常

1. 打开异常清单抽屉，按仪器与失败类别两维聚合，看每类多少条、占比多少。
2. 展开某一条：标本号、失败类别、置信度、失败证据句、重试次数、等待时长、来源定位（文件 + 行号，点一下即可复制给厂商工程师）。
3. 导出当前筛选结果为 CSV/XLSX，进周质控会；模型不可达的那一列显示「未归因（模型不可达）」而不是编一个类别。

```bash
npm run cli -- export --format csv,xlsx --analyzer <仪器号>
```

## 输出样例

### 终端输出（竖切自检 · 摘录，全文见 `docs/examples.md`）

```text
标本流转 · 竖切自检（HL7 ORU^R01 → 判定 → 落盘）
     标本      LAB202612091234 · 申请单 ORD20261209001 · 项目 K 血钾
     结论      accept · 规则 R1,R2,R7 · 状态 结果已产出
     理由      身份查对齐备（标本号 + 申请单号），结果状态 F 为已审核态，可进入回传队列
     锚点      OBX-11 = F（oru-sample.hl7 第 7 行）
     证据句    OBX|1|NM|K^血钾||5.4|mmol/L|3.9-6.1|H|||F|||20261209094100
  产物      out/verdicts.jsonl（1 行）
```

完整输出见 [`docs/examples.md`](docs/examples.md) 与实测截图 `docs/screenshots/terminal-session.png`（原文 `terminal-session.txt`）。

### 判定产物（`out/verdicts.jsonl`，逐行一条）

```json
{"specimen_no":"LAB202612091234","order_no":"ORD20261209001","test_code":"K","test_name":"血钾","result_value":"5.4","unit":"mmol/L","ref_range":"3.9-6.1","abnormal_flag":"H","result_status":"F","result_version":"a1bd472adc1a","state":"结果已产出","attempts":0,"verdict":"accept","rule_id":"R1,R2,R7","reason":"身份查对齐备（标本号 + 申请单号），结果状态 F 为已审核态，可进入回传队列","error_code":null,"evidence_span":{"field":"OBX-11","value":"F","segment":"OBX|1|NM|K^血钾||5.4|mmol/L|3.9-6.1|H|||F|||20261209094100","line":7},"source_kind":"hl7","source_ref":"oru-sample.hl7","source_line_ref":7,"waited_seconds":3120,"retries":0,"generated_at":"2026-12-09T01:07:28.297Z"}
```

产物里**没有 `patient_ref`** —— 患者标识只在内存里参与绑定，落盘前已剥离。

### 《标本流转异常清单》片段（`out/anomaly-list.csv`，一条异常一行）

```text
# 《标本流转异常清单》
# 导出条数：13（筛选前异常 13 条）
标本号,仪器号,项目名,当前步骤,状态,失败类别,失败证据句,重试次数,等待时长,回执号,来源定位,来源行号,失败类别置信度
LAB202612090402,BC-6800,血钠,回传 LIS,待人工处理,服务异常,HTTP 503 upstream unavailable,3,04:12,—,bc-6800-export.csv 第 18 行（未核对原文）,18,—
LAB202612090301,AU6800-02,血钾,回传 LIS,待人工处理,通信中断,E-104 COMM TIMEOUT after 3 retries,3,03:12,—,au6800-02-export.csv 第 12 行（未核对原文）,12,—
LAB202612090361,AU6800-02,谷丙转氨酶,回传 LIS,待人工处理,未归因（模型不可达）,MODEL_NETWORK_ERROR: 模型端点连不上（ECONNREFUSED）,3,01:12,—,au6800-02-export.csv 第 72 行（未核对原文）,72,—
```

「来源定位」是给人看的一句话，括号里写明**核没核对过原文** —— 没配投递目录时写「未核对原文」，不假装核过；模型没给结论的条目，置信度写占位符「—」（不写 0 冒充「模型有 0% 把握」）。XLSX 与 CSV **字段完全一致**（同一批行、同一份元信息，逐格相等），差别只在格式。

交接班摘要草稿、仪器导出表读取输出、规模压测与基准对比产物等更多样例见 [`docs/examples.md`](docs/examples.md)；HL7 字段位表与异常报文样例见 [`docs/hl7-orur01.md`](docs/hl7-orur01.md)。

## 概念 / 实测对照

### 视觉目标

视觉目标卡见 `docs/concepts/visual-goal.md`：起始态 / 首个可用瞬间 / 成形态三屏的结构化描述（起始态为空态引导、首个可用瞬间为一条带锚点的判定、成形态为满数据主屏 + 详情时间轴）。**视觉北极星**：像 Stripe Dashboard 的数据密度 + 医院纸质交班本的结构。

### 实测证据

采集脚本 `scripts/screenshots.ts` 用 **Playwright 驱动真实桌面应用**（Electron 主进程 + 真实渲染进程 + 真实事件流），不是预览页、不是设计稿；采集前先过回归（`npm test` 61 个文件 / 1109 例全绿 + `python3 ../cf_ui_ref.py --audit .` 0 error）。图里每条数据都来自事件流重放；终端会话与异常清单两张另有**原文**可核对（`docs/screenshots/terminal-session.txt`、`docs/screenshots/anomaly-list-export.csv`）。

![主屏满数据（1440 宽，真实事件流：待回传 7 / 卡住 13 / 挂起待确认 1）](docs/screenshots/ui-app-main-1440.png)

![挂起待确认（1440 宽，危急值抽屉：6.8 mmol/L 高于院内清单上限 6.2，等双人核对签字）](docs/screenshots/ui-app-critical-pending-1440.png)

![失败待人工（1440 宽，异常清单抽屉：按仪器 × 失败类别聚合，格子可点回明细）](docs/screenshots/ui-app-manual-failure-1440.png)

![空态（1440 宽，全新工作站刚开机，给的是下一步动作）](docs/screenshots/ui-app-empty-1440.png)

![加载态（1440 宽，快照到达前的骨架行）](docs/screenshots/ui-app-loading-1440.png)

![错态（1440 宽，快照取不到：SNAPSHOT_HTTP_ERROR + 重试）](docs/screenshots/ui-app-error-1440.png)

![四档视口之 768 宽（窄屏收起低优先级列，只留标本号 / 等待时长 / 状态）](docs/screenshots/ui-app-viewport-768.png)

![四档视口之 390 宽（手机宽度下清单仍可读，不横向溢出）](docs/screenshots/ui-app-viewport-390.png)

![真实终端会话（竖切自检：一条报文 → 一条带锚点的判定）](docs/screenshots/terminal-session.png)

![《标本流转异常清单》导出片段（真实导出产物，含元信息行与失败证据句）](docs/screenshots/anomaly-list-export.png)

四档视口里的 1440 / 1024 两档（`ui-app-viewport-1440.png`、`ui-app-viewport-1024.png`）与早期阶段采的令牌渲染、细节面板（`token-sheet-1440.png`、`ui-detail-1440.png`、`ui-critical-1440.png`、`ui-anomaly-1440.png`）同样是真机渲染，非设计稿。

> **诚实标注**：上面十张全部是**实测画面**，没有一张是设计稿或概念图。差距也写清楚：加载态与错态在**浏览器形态**下采（渲染进程 + 真实 HTTP 快照），因为这两种状态只在「快照还没到 / 取不到」时出现，桌面形态的 preload 桥同步取数、不会停在加载态；危急值那张的阈值取自样例清单 `tests/fixtures/critical-list.csv`，真实环境要换本院清单，命中与否随清单版本变化；主屏那 21 条运行来自**种子事件流**，不是院内真实标本。`docs/concepts/` 是**目标**、`docs/screenshots/` 是**实测**，两者必然有差距。

## 架构与数据流

```
┌──────────────────── 入站（四种真实形态）─────────────────────┐
│  MLLP 报文        导出文件投递      HIS 只读 HTTP    只读数据库视图 │
│  ORU^R01            xlsx/csv         orders 查询        V_LAB_ORDER │
└──────────────┬──────────────┬──────────────┬───────────────────┘
               └──────────────┴──────┬───────┘
                                     ▼
              ┌──────────────────────────────────────────────┐
              │ 规范化 + 校验 + 拒判标记（四条路共用同一段）   │
              └──────────────────────┬───────────────────────┘
                                     ▼
              ┌──────────────────────────────────────────────┐
              │ 运行引擎：建运行 → 推进步骤（具名步骤 + 三态时刻）│
              │ 收样 / 上机 / 产出 / 回传（步骤级重试 + 挂起等待）│
              │ 判定内核：R1 R2 R7 …（输出 verdict + 原文锚点） │
              └──────────────────────┬───────────────────────┘
                                     ▼
        ┌───────────────────────────┴───────────────────────────┐
        ▼                                                       ▼
┌───────────────────┐                            ┌────────────────────┐
│ 出站写回 LIS       │                            │ 产物               │
│ /lab/results       │  幂等键 + 回执号            │ 异常清单 CSV/XLSX   │
│ /lab/critical-values│  无回执号不算成功          │ 交接班摘要草稿      │
└───────────────────┘                            └────────────────────┘
```

事件流 `events/<run>.jsonl` 是唯一事实来源；内存索引、归档文件与桌面界面读的都是它的投影。

### 关键不变量

- **幂等键**：幂等键 = 标本号 + 结果版本；重复投递、重启重放，写回调用次数不变。
- **失败不静默改数据**：没有回执号就不算写回成功；重试用完转「待人工处理」并留原始响应体，绝不本地标成功。
- **状态校验**：非法的状态跃迁被拒并记错误码；程序只推进机械步骤，不推进业务结论状态。
- **挂起等人**：危急值在双人核对签字回执到达前不推进、不发通知。
- **产物无患者明细**：落盘前统一按字段白名单剥离，产物与日志中不含姓名、住院号、身份证。

> 完整的状态机迁移表、事件流结构与审计链校验见 `docs/architecture.md` §2–§3。

## 安全与合规边界

- 不产出诊断与治疗建议，不解释检验结果的临床含义；危急值必须由医务人员双人核对并签字确认，系统只挂起与留痕，不代签、不代确认。
- 危急值阈值一律取院内清单，**不猜阈值**；清单缺失时不出危急值判定。
- 产物与日志不含姓名、住院号、身份证；患者标识只在内存里做绑定，落盘前剥离。
- 归因模型输出只作草稿，不决定是否回传、不推进任何需人工确认的状态。

## 验收与自检

| 验收项 | 命令 | 期望结果 |
|--------|------|----------|
| 竖切跑通 | `npm run slice -- --input tests/fixtures/oru-sample.hl7 --out out/verdicts.jsonl` | 终端打印 1 条带锚点的判定；`out/verdicts.jsonl` 恰好 1 行 |
| 判定内核 | `npm test -- tests/unit/slice.test.ts` | 11 项通过：accept / 初步结果拒判 / 状态矛盾拒判 / 床号唯一标识拒判 / 缺申请单拒判 / 绑定矛盾拒判 |
| 判定质量 | `npm run gold:eval` | `reports/gold-matrix.md` 落盘：precision / recall / 拒判率三个数，且不低于 v1 基线 |
| 类型检查 + 真机冒烟 | `npm run build && npm run app:smoke` | 类型检查无错误；真机冒烟 18 项全通过（托盘常驻 / 单实例 / 关窗不退出 / 巡检 / 快照推送 / 角标提醒） |
| 四形态一致性 | `npm test -- tests/conformance/adapters.test.ts` | 1 项通过：同一份脱敏样例走 HL7 / 导出文件 / HIS HTTP / 只读视图四条路，产出的内部结构逐字段相等（差异只在来源标记） |
| 规模压测 | `npm run bench:scale` | `reports/scale.json` 落盘：总耗时 / 各阶段耗时占比 / 内存峰值 / 事件流体积 / 索引条数；同 seed 复跑偏差在写明的阈值内 |
| 基准对比 | `npm run bench` | `reports/bench.md` 落盘：人工基线（标注为估计值）/ 本产品单轮耗时 / 倍数 / 四类锚点覆盖；本产品单轮 ≤ 120 秒 |
| 长时间运行守卫 | `npm run bench:soak` | `reports/soak.json` 落盘：5000 条事件下内存增幅 ≤ 10%、索引条数与事件条数一致、由 JSONL 重建前后逐字段一致 |
| 关注区块 | `test -f qrcode.jpg && grep -q '## 关注我们' README.md && grep -q 'qrcode.jpg' README.md` | 全部通过 |

## 项目结构

```
lab-specimen-flow/
├── src/
│   ├── core/ binding/ adjudicate/ critical/ gold/   # 内部类型与产物白名单（患者明细在此剥离）；三元绑定与拒判；裁决器与规则表；危急值清单与传递链；金标准口径
│   ├── adapters/                                      # 四形态取数适配层：HL7 / 导出文件 / HIS HTTP / HIS 视图，四条路共用同一段规范化
│   ├── engine/                                        # 运行引擎：8 态状态机 / 具名步骤 / 重试 / 挂起 / 幂等 / 归档 / 审计链
│   ├── queue/ timeline/                               # 队列流控（限并发 / 插队 / 去抖 / 限速）；标本流转时间轴分段
│   ├── outbound/ model/                               # 出站写回 LIS（幂等键 + 回执号，唯一改变真实业务状态的一条腿）；失败归因（唯一 ModelGateway）
│   ├── export/ config/                                # 异常清单与交接班摘要导出、来源可回溯；环境变量 → 运行期参数（缺项分级 + 凭据脱敏）
│   ├── main/ ui/ cli/                                 # Electron 主进程（托盘常驻 / MLLP 监听 / watcher / 巡检）；React 渲染进程（主屏 + 三个抽屉）；运维通道四条子命令
├── tests/
│   ├── gold/ fixtures/                                # 人工标注金标准 81 例（唯一参与通过判定的数据集）；真实形态脱敏样例
│   ├── conformance/ integration/ stress/ unit/        # 四形态一致性测试；端到端集成测试；生成压力集（只做鲁棒性）；各模块单元测试
├── design-system/ scripts/ assets/ docs/              # 设计令牌（令牌先行）；构建 / 基准 / 语料 / 截图脚本；图标；深度文档
├── reports/                                           # 判定质量与基准报告（gold-matrix / bench / scale / soak）随仓库入库；运行时数据（data/）、导出产物（out/）与安装包（release/）本地生成，均不进仓库
├── .env.example package.json README.md LICENSE        # 凭据位与现场参数模板；依赖、脚本与打包配置；本文件；MIT 许可
```

> 逐文件职责注释的完整目录树见 `docs/architecture.md` §9。

## License

MIT

---

## 关注我们

欢迎扫码关注公众号，获取项目更新与交流加群：

![关注我们](qrcode.jpg)