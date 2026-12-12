# LIS 出站接口规范（结果写回 / 危急值通知）

> 本文件是**与院内 LIS 对接的正式接口规范**。
> 写回是本产品唯一真正改变院内业务状态的路径 —— 结果不进 LIS，临床就看不到；
> 反过来本地标了「已回传」而 LIS 里没有，就是一条假回执，比不回传更危险。
> 所以字段、幂等键、回执语义、错误分级都写死在这里，代码与本文件逐条对齐。

## 1. 端点一览

| 端点 | 方法 | 方向 | 用途 | 本轮实现 |
|------|------|------|------|----------|
| `/api/v1/lab/results` | POST | 写 | 检验结果写回 | **已实现**（`src/outbound/results.ts`） |
| `/api/v1/lab/critical-values` | POST | 写 | 危急值通知 | **已实现**（`src/outbound/critical-values.ts`） |

- 根地址：`{LAB_LIS_BASE_URL}`（环境变量，见第 6 节）
- 编码：`Content-Type: application/json; charset=utf-8`
- 响应体：JSON 对象

## 2. `POST /api/v1/lab/results` 请求规范

### 2.1 请求头

| 头名 | 必填 | 取值 | 说明 |
|------|------|------|------|
| `Content-Type` | 是 | `application/json; charset=utf-8` | |
| `Accept` | 是 | `application/json` | |
| `Authorization` | 视院内 | `Bearer {LAB_LIS_API_KEY}` | **只从环境变量读**，不硬编码、不入库、不进日志、不进证据句 |
| `Idempotency-Key` | 是 | `{specimen_no}:{result_version}` | 见第 4 节 |

### 2.2 请求体字段（**只有这 12 个字段**）

| 字段 | 类型 | 必填 | 院内含义 | 说明 |
|------|------|------|----------|------|
| `specimen_no` | string | 是 | 标本号 | 字符串域，前导零不得丢 |
| `order_no` | string | 是 | 申请单号 | 身份查对的第二种标识 |
| `test_code` | string | 是 | 院内项目代码 | 以院内项目字典为准 |
| `result_value` | string | 是 | 结果值 | 原始文本，含 `<` `>` 时按字符串传 |
| `unit` | string | 否 | 结果单位 | 与项目字典口径一致 |
| `ref_range` | string | 否 | 参考区间 | 原文透传 |
| `abnormal_flag` | string | 否 | 异常标志 | `H` / `L` / `N` / `HH` / `LL` 等院内取值 |
| `result_status` | string | 是 | 结果状态 | 已审核态 `F` / `C` 才会走到这一步 |
| `sampled_at` | string \| null | 否 | 采样时间 | `YYYY-MM-DD HH:mm:ss` |
| `reported_at` | string \| null | 否 | 报告时间 | `YYYY-MM-DD HH:mm:ss` |
| `analyzer_id` | string | 是 | 仪器号 | 按台分组、限并发、限速的依据 |
| `result_version` | string | 是 | 结果版本号 | 由结果内容确定性推导，见第 4 节 |

> **没有 `patient_ref`。** 患者标识只在本机内存里做三元绑定用，不出本机；
> 落盘产物、请求体、日志、证据句一律不含姓名 / 住院号 / 身份证。

### 2.3 示例请求

```http
POST /api/v1/lab/results HTTP/1.1
Host: lis.example-hospital.cn
Content-Type: application/json; charset=utf-8
Accept: application/json
Authorization: Bearer <来自环境变量，不入库>
Idempotency-Key: SP-20261209-0007:a1b2c3d4e5f6

{
  "specimen_no": "SP-20261209-0007",
  "order_no": "ORD-20261209-0031",
  "test_code": "K",
  "result_value": "5.4",
  "unit": "mmol/L",
  "ref_range": "3.9-6.1",
  "abnormal_flag": "N",
  "result_status": "F",
  "sampled_at": "2026-12-09 09:12:00",
  "reported_at": "2026-12-09 09:41:00",
  "analyzer_id": "AU6800-01",
  "result_version": "a1b2c3d4e5f6"
}
```

## 2.5 `POST /api/v1/lab/critical-values` 请求规范（危急值通知）

> **这条写回前面有一道人工闸门**：无双人核对签字记录时，
> `/critical-values` **一次都不会被调用** —— 不是「发了被拒」，是根本没发。
>
> 依据：国卫医发〔2018〕8 号《医疗质量安全核心制度要点》第十四条（二）3
> 「出现危急值时，出具检查、检验结果报告的部门报出前，应当双人核对并签字确认，
> 夜间或紧急情况下可单人双次核对。」—— 签字是**报出前**的动作，
> 没有签字就不该有报出。

### 2.5.1 请求头

| 头名 | 必填 | 取值 | 说明 |
|------|------|------|------|
| `Content-Type` | 是 | `application/json; charset=utf-8` | |
| `Accept` | 是 | `application/json` | |
| `Authorization` | 视院内 | `Bearer {LAB_LIS_API_KEY}` | **只从环境变量读**，不硬编码、不入库、不进日志、不进证据句 |
| `Idempotency-Key` | 是 | `{specimen_no}:{notice_seq}` | 见第 4 节 |

### 2.5.2 请求体字段（**只有这 12 个字段**）

| 字段 | 类型 | 必填 | 院内含义 | 说明 |
|------|------|------|----------|------|
| `specimen_no` | string | 是 | 标本号 | 字符串域，前导零不得丢 |
| `notice_seq` | number | 是 | 通知序号 | 同一份标本的第几次危急值通知；幂等键的一部分 |
| `test_code` | string | 是 | 院内项目代码 | 以院内项目字典为准 |
| `result_value` | string \| null | 是 | 结果值 | 危急值那一项的原始值 |
| `unit` | string \| null | 否 | 结果单位 | 与项目字典口径一致 |
| `threshold_source` | string | **是** | 院内危急值清单版本行 | 事后回溯「当时按哪一版清单判的」；缺它不出通知 |
| `confirmed_by` | string[] | **是** | 双人核对确认人 | 至少 2 人（夜间单人双次记两条核对记录） |
| `signed_at` | string | **是** | 签字时刻 | 报出前签字 |
| `channel` | string \| null | 否 | 通知渠道 | 电话 / 短信 / 系统推送 |
| `received_by` | string \| null | 否 | 接报人 | 临床接报人 |
| `received_at` | string \| null | 否 | 接报时刻 | 传递链六环节之一，缺则进异常清单 |
| `final_state` | string \| null | 否 | 最终状态 | 已接报 / 处置中 / 已处置 |

> **没有 `patient_ref`，也没有 `order_no`。** 危急值通知是「报危急值这件事」，
> 不是「把患者资料再传一遍」；患者标识只在本机内存里做三元绑定用，不出本机。

### 2.5.3 前置闸门（结构性的，不是运行时判断）

| 闸门状态 | 错误码 | 外发次数 | 说明 |
|----------|--------|----------|------|
| 无挂起记录 | `SIGNATURE_MISSING` | **0** | 这条标本根本没走到危急值这一步 |
| 挂起中（等人签字） | `SIGNATURE_PENDING` | **0** | 还没签 |
| 挂起超时 | `SIGNATURE_EXPIRED` | **0** | 超时只标记，不自动通知 |
| 签字不完整（确认人 < 2 人或缺签字时刻） | `SIGNATURE_INVALID` | **0** | 记录不成立 |
| 缺清单版本行 | `THRESHOLD_SOURCE_MISSING` | **0** | 没有清单版本行就构造不出合规通知体 |
| 闸门放行 | — | 1 | 按 `Idempotency-Key` 提交一次 |

闸门口径的唯一真源是 `src/engine/pause.ts` 的 `canNotifyCritical`；
出站层先问闸门，问不过直接返回，**走不到 HTTP 调用**。

### 2.5.4 示例请求

```http
POST /api/v1/lab/critical-values HTTP/1.1
Host: lis.example-hospital.cn
Content-Type: application/json; charset=utf-8
Accept: application/json
Authorization: Bearer <来自环境变量，不入库>
Idempotency-Key: LAB20261200024:1

{
  "specimen_no": "LAB20261200024",
  "notice_seq": 1,
  "test_code": "K",
  "result_value": "6.8",
  "unit": "mmol/L",
  "threshold_source": "院内危急值清单 v2026.03 第 12 行：血钾 > 6.5 mmol/L",
  "confirmed_by": ["TECH-017", "TECH-042"],
  "signed_at": "2026-12-09T09:41:00Z",
  "channel": "检验科危急值专线",
  "received_by": "WARD-07",
  "received_at": "2026-12-09T09:46:00Z",
  "final_state": "已接报"
}
```

### 2.5.5 回执与状态语义

| 事实 | 表现 |
|------|------|
| 回执语义 | 与 `/results` 一致：响应须带 `receipt_no` 才算通知成功；缺回执号判 `OUTBOUND_RECEIPT_MISSING` |
| 状态 | 危急值通知**不推进**运行状态（`危急值已通知 → 回传中` 由回传队列推进），失败如实回报当前状态 |
| 回执去向 | 事件流 `critical.notice` 事件（`result` = `sent`）+ 索引 `critical_notice.receipt_no`；**与结果写回回执分开存**，两个回执号不互相覆盖 |
| 失败留痕 | 事件流 `critical.notice`（`result` = `failed`）+ 索引 `last_error`；原始响应体脱敏后留存 |
| 被闸门挡下 | 事件流 `critical.notice`（`result` = `blocked`），只留痕 —— 标本本来就在等人签字，不是错误 |

## 3. 响应规范

### 3.1 成功响应

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `receipt_no` | string | **是** | LIS 侧回执号。**缺这个字段一律判写回失败**，本地不标「已回传」 |
| `accepted_at` | string | 否 | LIS 侧受理时刻 |

```json
{ "receipt_no": "LIS-R-20261209-000931", "accepted_at": "2026-12-09 09:41:03" }
```

> 字段名只认 `receipt_no`。收到 `receiptNo` / `id` 之类的别名**不**作数 ——
> 字段名对不上就是协议不匹配，按「缺回执号」处理（判失败），不猜。

### 3.2 失败响应

```json
{ "code": "ORDER_NOT_WRITABLE", "message": "申请单已作废，不能回传结果" }
```

失败响应体**原样脱敏留存**（见第 5 节），供技术组长直接贴给厂商工程师。

## 4. 幂等键规则

| 项 | 规则 |
|----|------|
| 键名 | `Idempotency-Key`（请求头） |
| 取值 | `{specimen_no}:{result_version}` |
| `result_version` | 由 `specimen_no` + `test_code` + `result_value` + `observed_at` 确定性推导的 12 位哈希（`src/core/ids.ts`） |
| 语义 | 同一份标本的同一版结果，**无论投递几次、LIS 收到几次，本地只认一次回执** |
| 本地拦截 | 台账（`WritebackLedger`）按幂等键记住已成功的回执；重放同批直接返回既有回执，**不发起第二次外发** |
| 跨进程 | 台账背后是事件流仓储时，回执落 `receipt.recorded` 事件；进程重启后幂等保护仍有效 |
| 仪器复测 | 复测出不同值 → `result_version` 不同 → 视为新一版结果，另起一次运行、另写一次回传 |

### 4.1 危急值通知的幂等键

| 项 | 规则 |
|----|------|
| 键名 | `Idempotency-Key`（请求头） |
| 取值 | `{specimen_no}:{notice_seq}` |
| `notice_seq` | 同一份标本的第几次危急值通知。**同一版结果的重试必须复用同一个 `notice_seq`** —— 键一变 LIS 就当成两次通知，临床上会收到两条一样的危急值 |
| 序号来源 | `nextCriticalNoticeSeq(store, specimen_no)`：**已成功发出**的通知条数 + 1。失败的**不计数**，所以同一次通知重试拿到的序号不变，幂等键拦得住重复 |
| 本地拦截 | 通知台账（`CriticalNoticeLedger`）按幂等键记住已成功的通知回执；重放同一次通知直接返回既有回执，**不发起第二次外发** |
| 跨进程 | 台账背后是事件流仓储时，通知回执落 `critical.notice` 事件；进程重启后幂等保护仍有效 |
| 与结果回执的关系 | 两套键**互不冲突**：结果写回用 `{标本号}:{结果版本}`，危急值通知用 `{标本号}:{通知序号}`；两个回执号分开存、分开追 |

## 5. 错误分级与处理

| 场景 | HTTP | 错误码 | 归类 | 是否重试 | 处置 |
|------|------|--------|------|----------|------|
| 关键配置缺失（`LAB_LIS_BASE_URL` 未配） | — | `OUTBOUND_CONFIG_MISSING` | 配置 | 否 | 提示补配置，不发起外发 |
| 连接失败 / 网络错 | — | `OUTBOUND_NETWORK_ERROR` | 网络 | **是** | 指数退避重试 |
| 请求超时 | — | `OUTBOUND_TIMEOUT` | 网络 | **是** | 指数退避重试 |
| 请求被拒（字段不被接受、申请单作废等） | 4xx | `OUTBOUND_CLIENT_ERROR` | 请求 | 否 | **不重试**：改配置 / 找信息科 |
| LIS 侧服务异常 | 5xx | `OUTBOUND_SERVER_ERROR` | 服务 | **是** | 指数退避重试 |
| 响应不是 JSON / 结构对不上 | 2xx | `OUTBOUND_RESPONSE_INVALID` | 协议 | 否 | 不重试，要人看 |
| 响应缺 `receipt_no` | 2xx | `OUTBOUND_RECEIPT_MISSING` | 回执 | 否 | **判写回失败**，本地不标「已回传」 |
| 重试超次仍未成功 | — | `OUTBOUND_RETRY_EXHAUSTED` | 重试 | 否 | 转「待人工处理」，原始响应体留存 |

### 5.1 重试与退避

| 项 | 值 |
|----|-----|
| 最多尝试次数（含首次） | 3（`maxAttempts`，默认 3） |
| 退避序列 | `base × 2^(n-1)`，base 默认 500ms |
| 第 1 次失败后 | 退避 500ms |
| 第 2 次失败后 | 退避 1000ms |
| 第 3 次失败后 | 不再重试，转「待人工处理」 |

### 5.2 失败后的状态语义

| 事实 | 表现 |
|------|------|
| 写回失败 | 运行状态 `回传中 → 待人工处理`（迁移门禁 `error_evidence`：必须带错误码与证据句） |
| 本地状态 | **绝不**标「已回传」；状态迁移 `回传中 → 已回传` 的门禁要求 `receipt_no` 非空，缺回执号时迁移被拒（`RECEIPT_MISSING`） |
| 原始响应体 | 脱敏后存进事件流（`outbound.failed` 事件的 `raw_body`）与**结构化运行日志**（`events/run.log.jsonl` 的 `raw_body`）；含患者标识时换成「未留存」占位并明确标注 |
| 凭据 | API Key 只在请求头出现一次；证据句、事件流、日志中均已脱敏（`***`） |

### 5.3 失败分色（异常清单「失败类别」列）

分色只回答一件事：**这条失败该找谁、该不该再试**。

| 分色 | 令牌 | 归入的错误码 | 可重试 | 处置方 | 处置动作 |
|------|------|-------------|--------|--------|----------|
| 配置错 | `--failure-config` | 4xx（`OUTBOUND_CLIENT_ERROR`）、缺配置（`OUTBOUND_CONFIG_MISSING`） | 否 | 信息科 | 核对写回地址、凭据与字段规范，改完再重放 |
| 服务异常 | `--failure-service` | 5xx（`OUTBOUND_SERVER_ERROR`） | **是** | 厂商 / 信息科 | 退避重放；连续多次请厂商查服务状态 |
| 网络错 | `--failure-network` | 连接失败（`OUTBOUND_NETWORK_ERROR`）、超时（`OUTBOUND_TIMEOUT`） | **是** | 信息科 | 确认网络与前置机后重放 |
| 待人工核对 | `--failure-manual` | 缺回执号（`OUTBOUND_RECEIPT_MISSING`）、响应格式不对（`OUTBOUND_RESPONSE_INVALID`） | 否 | 技术组长 | 拿原始响应体与厂商核对后再重放 |

> 「重试超次」（`OUTBOUND_RETRY_EXHAUSTED`）本身不带信息量：5xx 超次算**服务异常**，
> 网络错超次算**网络错** —— 分错色的代价是组长对着一条网络错去改配置。

### 5.4 失败留证与人工处理队列

| 事实 | 表现 |
|------|------|
| 失败事件 | `outbound.failed` 事件（带 `request_body` / `idempotency_key` / `error_code` / `error_class` / `error_bucket` / `evidence_span` / `raw_body` / `attempts` / `failed_at`） |
| 留存请求体 | **当初发出去的那一份**（12 字段，逐字段白名单，无患者标识）。重放原样重发这一份，不是事后重建的一份 |
| 待重放条目 | 运行记录的 `pending_writeback` 字段；写回成功后清空 |
| 人工处理队列 | 成员 = 有 `pending_writeback` 的运行（**写回失败过、还等着人处理**的条目）；拒判类的「待人工处理」不可重放，不混进队列 |
| 筛选 | 按**仪器号** / **错误码** / **分色** 三种口径筛；队列按失败时刻从早到晚排（卡得最久的排最前） |
| 运行日志 | 同一份失败在 `events/run.log.jsonl` 再落一行（`event` = `outbound.failed`，带 `raw_body`）—— 异常清单那一行能点回这一行 |

### 5.5 单条重放（人工处理队列的「重放」按钮）

| 步骤 | 行为 | 不满足时的错误码 |
|------|------|------------------|
| 1. 认位 | 按幂等键 `{标本号}:{结果版本}` 找那一条 | 找不到：`OUTBOUND_REPLAY_NOT_FOUND` |
| 2. 幂等兜底 | 台账里已有回执 → **直接跳过，不发起外发** | — |
| 3. 状态前置 | 必须是「待人工处理」态 | `OUTBOUND_REPLAY_STATE_INVALID` |
| 4. 请求体留存 | 必须留有当初那份请求体 | `OUTBOUND_REPLAY_NO_PENDING_REQUEST` |
| 5. 人工放行 | `待人工处理 → 回传中`（**人工**推进；门禁 `reviewed` 照旧，审核态不通过照样被拒） | `OUTBOUND_REPLAY_BLOCKED` |
| 6. 重新写回 | 同一幂等键、同一个请求体再 POST 一次 | 失败按 §5.3 重新分色 |
| 7. 留痕 | `outbound.replayed` 事件（`result` = `sent` / `skipped` / `failed` / `blocked`，带 `replayed_by` / `replayed_at`） | — |

> 重放**不是**「再写一遍」：同一份标本的同一版结果，写回 LIS 的次数只能是 1 次。
> 进程重启后重建索引，幂等仍然有效。

### 5.6 回执号去向

| 去向 | 位置 |
|------|------|
| 事件流 | `receipt.recorded` 事件（`receipt_no` / `idempotency_key` / `at`） |
| 内存索引 | 运行记录的 `receipt.receipt_no` |
| 异常清单 | 「回执号」列（清单「这条到底进没进 LIS」这一列的来源） |

### 5.7 危急值通知回执号去向（与结果回执分开）

| 去向 | 位置 |
|------|------|
| 事件流 | `critical.notice` 事件（`result` = `sent`，带 `receipt_no` / `idempotency_key` / `notice_seq` / `threshold_source` / `signed_at` / `confirmed_by`） |
| 内存索引 | 运行记录的 `critical_notice.receipt_no`（**独立字段**，不覆盖结果回执） |
| 异常清单 | 「回执号」列与「通知序号 / 清单版本行 / 签字时刻」两列 |

## 6. 凭据与配置（全部来自环境变量）

| 环境变量 | 必填 | 默认值 | 说明 |
|----------|------|--------|------|
| `LAB_LIS_BASE_URL` | **是** | — | LIS 接口根地址，如 `https://lis.example-hospital.cn` |
| `LAB_LIS_API_KEY` | 视院内 | — | 接口凭据；只进请求头，不落盘、不进日志 |
| `LAB_OUTBOUND_TIMEOUT_MS` | 否 | `60000` | 单次请求超时（毫秒） |
| `LAB_MAX_ATTEMPTS` | 否 | `3` | 最多尝试次数（含首次） |
| `LAB_OUTBOUND_RETRY_BASE_MS` | 否 | `500` | 退避基数（毫秒） |

> 缺 `LAB_LIS_BASE_URL` 时**不发起外发**，明确报 `OUTBOUND_CONFIG_MISSING` ——
> 不拿默认地址试，也不静默跳过。

> **落地边界**：本轮出站客户端以**构造参数**接收上述值（`OutboundClient`），
> 环境变量 → 运行期实际参数的解析与缺项提示由配置层承担（`src/config/env.ts`）。
> 变量名以 `.env.example` 为准，本文件与它保持一致。

## 7. 替身与真实端点的边界（诚实声明）

| 部分 | 本轮状态 |
|------|----------|
| **协议实现** | **真实**：两条出站路径（`/results` 与 `/critical-values`）都是真实的 HTTP POST、真实的请求头（`Idempotency-Key` / `Authorization`）、真实的 JSON 请求体、真实的错误分级与退避逻辑。代码不依赖替身做任何分支判断。 |
| **测试替身** | 仅存在于 `tests/` 目录：一个按 OpenAI/HTTP 约定回包的本地函数，用于断言请求体、请求头、重试次数、退避时长、闸门与回执语义。替身**不是**产品的一部分。 |
| **真实院内端点** | **本轮未实连**。院内 LIS 的实际地址、字段命名与回执字段需在信息科对接时按本文件逐条核对；若院内 LIS 的回执字段名不是 `receipt_no`，按第 3.1 节口径改本文件与 `extractReceiptNo`，**不改**「缺回执号即判失败」这条语义。危急值通知端点的 12 个字段名与 `notice_seq` 口径同样需按院内 LIS 的实际接口核对（第 2.5 节）。 |
| **脱敏样例** | 请求/响应示例中的标本号、申请单号、患者标识均为占位或脱敏值，不含真实患者明细。 |
