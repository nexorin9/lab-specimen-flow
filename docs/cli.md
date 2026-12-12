# 运维通道（CLI）参数参考

> CLI 是**运维与排障通道**，不是主入口。现场岗位（技术组长、质控岗、临床联络岗）
> 用桌面应用，不开终端；信息科在服务器上排障、跑无人值守跑批时才用这四条命令。

```bash
npm run cli -- <子命令> [参数]
```

| 子命令 | 干什么 | 会不会发外发请求 |
|--------|--------|------------------|
| `doctor` | 配置与连通性自检：逐项列出通过 / 不通过 + 错误码 | **不会**（只做 TCP 握手与文件权限查询） |
| `replay` | 按幂等键重放失败写回；不带 `--key` 时是只读列表 | 带 `--key` 才会，且被幂等台账拦下的一律不发 |
| `export` | 导出《标本流转异常清单》与交接班摘要草稿 | 不会 |
| `bench` | 跑一次基准：本机「投递材料 → 判定 → 出清单」的真实耗时 | 不会 |

## 通用参数

| 参数 | 说明 |
|------|------|
| `--json` | 输出 JSON（信息科在 CI 里跑；同一份检查项，机器可读） |
| `--help` / `-h` | 看这条命令的详细参数 |

## 退出码

| 退出码 | 含义 |
|--------|------|
| **0** | 通过 / 成功 |
| **1** | 有失败项 / 命令未执行成功 |

四个子命令统一这套语义，`npm run cli -- doctor --json` 的退出码就是巡检结论。

---

## doctor —— 配置与连通性自检

```bash
npm run cli -- doctor
npm run cli -- doctor --json
npm run cli -- doctor --timeout-ms 5000
```

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `--timeout-ms <n>` | `2000` | 连通性探测的超时（毫秒），只影响探测，不影响其它检查项 |
| `--json` | 否 | 逐项输出 JSON（信息科在 CI 里按错误码聚合用） |

自检分两层，两层都过才算这条能力能用：

1. **配置层**（与界面「连接配置」页**同一套逻辑**）：环境变量齐不齐、地址派生不派生得出来、
   危急值清单在不在、投递目录是不是目录。
2. **连通性层**（只有命令行与主进程跑得起来）：采集口端口有没有人监听、投递目录能不能写、
   LIS / HIS / 模型端点的 TCP 端口通不通、视图协议那条路的驱动在不在。

逐项检查项：

| 检查项 ID | 看什么 | 不通过时的错误码 |
|-----------|--------|------------------|
| `outbound.config` | 出站写回端点与凭据 | `CONFIG_REQUIRED_MISSING` |
| `outbound.endpoint` | 结果写回地址是否派生出来 | `CONFIG_REQUIRED_MISSING` |
| `his.http` | HIS 只读 HTTP 查询是否配置 | `CONFIG_REQUIRED_MISSING` |
| `his.sql` | HIS 只读数据库视图是否配置 | `CONFIG_REQUIRED_MISSING` / `CONFIG_CAPABILITY_UNAVAILABLE` |
| `mllp.bind` | 监听地址是不是本机、端口合不合法 | `CONFIG_VALUE_INVALID` |
| `filedrop.dir` | 投递目录配没配、在不在、是不是目录 | `CONFIG_REQUIRED_MISSING` / `CONFIG_VALUE_INVALID` |
| `critical.list` | 院内危急值清单配没配、读不读得出表头 | `CONFIG_REQUIRED_MISSING` / `CONFIG_VALUE_INVALID` |
| `model.gateway` | 归因模型端点与模型名 | `CONFIG_REQUIRED_MISSING` |
| `runtime.params` | 超时 / 重试次数 / 单机在途等现场参数 | `CONFIG_VALUE_INVALID` |
| `mllp.port` | 采集口端口能不能连上 | `MLLP_CONNECTION_REFUSED` / `MLLP_CONNECTION_TIMEOUT` |
| `filedrop.writable` | 投递目录能不能写 | `CLI_DROP_DIR_MISSING` / `CLI_DROP_DIR_NOT_WRITABLE` |
| `lis.endpoint` | LIS 端点通不通 | `CLI_ENDPOINT_UNREACHABLE` / `CLI_ENDPOINT_TIMEOUT` |
| `his.endpoint` | HIS 端点通不通（当前用哪种协议查申请单） | `CLI_ENDPOINT_UNREACHABLE` / `CLI_ENDPOINT_TIMEOUT` |
| `his.sql.driver` | 视图协议驱动在不在 | `SQL_DRIVER_MISSING`（提示改用 HTTP 协议） |
| `model.endpoint` | 归因模型端点通不通 | `CLI_ENDPOINT_UNREACHABLE` / `CLI_ENDPOINT_TIMEOUT` |

**两条口径**：

- 没配的能力**不判失败**，只写「不适用」（例如只配了 HTTP 协议时，视图协议那条写「不适用」）；
- **区分「对方没起」与「链路不通」**：端口没人监听是对方的事，连接超时是链路的事，
  处置的人不一样，错误码也不一样。

---

## replay —— 按幂等键重放失败写回

```bash
# 只读列表：列出待人工处理的条目与幂等键，不发任何请求
npm run cli -- replay
npm run cli -- replay --data-dir data/anomaly-store --analyzer AU6800-01

# 重放一条（幂等键 = 标本号:结果版本）
npm run cli -- replay --key SP-20261209-0007:a1b2c3d4e5f6 --replayed-by TECH-017
```

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `--key <幂等键>` | 无 | 要重放的那一条；不给则只列队列 |
| `--data-dir <dir>` | `data/store` | 事件流目录（真源） |
| `--replayed-by <工号>` | 空 | 重放发起人，进事件流留痕 |
| `--analyzer <id>` | 无 | 按仪器筛队列（列表模式） |

**三条纪律**：

1. **绝不产生第二次写回** —— 幂等台账里有的键直接跳过，连外发都不发起；
2. **原样重发当初失败的那一份请求** —— 请求体留在事件流里，不是事后重建的；
3. **没过状态机门禁的不重放** —— 人工放行也不能越过业务规则。

---

## export —— 导出异常清单与交接班摘要

```bash
npm run cli -- export --format csv,xlsx
npm run cli -- export --handover
npm run cli -- export --analyzer AU6800-01 --from 2026-12-09T00:00 --to 2026-12-09T12:00
```

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `--format csv,xlsx,both` | `both` | 异常清单导出格式 |
| `--handover` | 否 | 只生成交接班摘要草稿（Markdown + 纯文本） |
| `--handover-name <name>` | `handover` | 交接班摘要文件名 |
| `--stuck-threshold-min <n>` | `10` | 「卡住超阈」阈值分钟数 |
| `--detail-limit <n>` | `5` | 每段明细最多列几条 |
| `--snapshot <path>` | 自动找 | 快照文件（界面同款数据源） |
| `--data-dir <dir>` | `data/store` | 事件流目录（没有快照时从这里重建） |
| `--out-dir <dir>` | `out` | 产物目录 |
| `--name <basename>` | `anomaly-list` | 产物文件名 |
| `--analyzer <id>` / `--category <key>` | 无 | 按仪器 / 失败类别筛 |
| `--from` / `--to <iso>` | 无 | 按失败时刻的时间窗筛 |

取数按**界面同款**口径：先看 `--snapshot`，再看界面的快照文件，都没有就从事件流重建索引 ——
导出的表与屏幕上看到的清单一致。

---

## bench —— 跑一次基准

```bash
npm run bench                                  # 等价于 npm run cli -- bench
npm run cli -- bench --input tests/fixtures --iterations 5
npm run cli -- bench --full                    # 必须走完整基准脚本
```

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `--input <path>` | `tests/fixtures` | 输入文件或目录（目录取其下 `.hl7`） |
| `--iterations <n>` | `3` | 复跑次数，取**中位数**（单次耗时会抖） |
| `--out-dir <dir>` | `reports` | 产物目录 |
| `--name <basename>` | `cli-bench` | 产物文件名 |
| `--full` | 否 | 必须走完整基准脚本（`scripts/bench.ts`，含人工基线对比） |

**这个命令量的是耗时与条数，不是准确率**。判得对不对看 `npm run gold:eval`
落的 `reports/gold-matrix.json`；人工基线对比看 `reports/bench.md`。

---

## `npm run gold:eval` — 金标准对拍（判得对不对看这里）

```bash
npm run gold:eval            # 当前口径（v2）：写 reports/gold-matrix-v2.json / .md（同步写通用名 gold-matrix.json / .md）
npm run gold:eval:v1         # v1 口径复现（历史基线）：写 reports/gold-matrix-v1.json / .md
npm run gold:eval -- --json  # 顺带把完整 JSON 打到 stdout
```

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `--version <v1\|v2>` | `v2` | 判定内核口径：v1 = 失败归因闸门未接入的历史基线；v2 = 闸门已接入、两个子集合并为主口径 |
| `--gold <path>` | `tests/gold/cases.jsonl` | 金标准文件 |
| `--out-dir <dir>` | `reports` | 产物目录 |
| `--baseline <path>` | `reports/gold-matrix-v1.json` | v2 口径的对照基线；三个数**都不低于**基线才算通过 |
| `--json` | 否 | 顺带把完整 JSON 打到 stdout |

v2 跑完会与 v1 基线**逐指标对照**（precision / recall / 拒判率），任一指标低于基线即**退出码 1** ——
「改完规则到底变好了还是变坏了」由代码判定，不靠人眼看。
逐条误判的成因与每处修订的依据见 `docs/gold-revision-plan.md`。

---

## 相关文档

| 文档 | 内容 |
|------|------|
| `README.md` | 产品说明：谁用、怎么装、怎么跑、怎么看结果 |
| `docs/architecture.md` | 8 态状态机与迁移表、事件流与审计链、失败模式与降级、容量与存储演进 |
| `docs/hl7-orur01.md` | HL7 v2.5.1 ORU^R01 字段位表、MSH 错位与 SPM 降级约定、异常报文样例 |
| `docs/examples.md` | 脱敏输入样例与产物样例（终端输出、清单片段、交接班摘要片段） |
| `docs/lis-interface.md` | LIS 出站写回的请求 / 响应字段规范与错误分级 |
| `docs/his-sql-interface.md` | HIS 只读视图的列映射与失败路径 |
| `docs/install.md` | 院内装机说明：离线包 / 安装 / 配置 / 端口 / 目录 / 自检 / 排障 |
| `docs/gold-revision-plan.md` | 金标准口径修订记录（每处改动依据） |
