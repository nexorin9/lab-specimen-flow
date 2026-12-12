# HIS / LIS 只读数据库视图对接规范（形态 C2）

> 这条协议是**同一条申请单查询的备用协议**。院内有 HTTP 接口时走形态 C（`npm run his`）；
> **只给只读账号 + 视图、不开 HTTP 接口**时走本条（`npm run his-sql`）。
> 两者产出**同一份申请单行结构**，三元绑定、状态机门禁、异常清单全部复用。

---

## 1. 什么时候用这条路

| 院内情况 | 走哪条 |
|---|---|
| HIS 开放了 `GET /api/v1/lab/orders` | 形态 C（HIS 只读 HTTP），优先 |
| HIS 只给信息科一个只读账号 + 一个视图 | **形态 C2（本协议）** |
| 两条都通 | 形态 C 优先；视图作为回退（`doctor` 会报出当前可用协议） |

选这条路的真实原因：**不少院内 HIS 只给只读账号 + 视图**。只做 HTTP 协议，
这条接缝在真实院内就是断的 —— 标本绑不上，而界面只显示「绑定不上」，
没人知道其实是协议没打通。

---

## 2. 环境变量位（凭据只从这里来，不硬编码、不入库、不进日志）

| 变量 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `LAB_SQL_CONNECT_STRING` | 是 | — | 只读账号连接串（`host:port/service`） |
| `LAB_SQL_USER` | 是 | — | 只读账号 |
| `LAB_SQL_PASSWORD` | 否 | — | 口令；院内走外部认证时可不配 |
| `LAB_SQL_VIEW` | 否 | `V_LAB_ORDER` | 申请单视图名；院内视图改名时改这里 |
| `LAB_SQL_COLUMNS` | 否 | 见 §3 | 视图列名 → 内部标准列的 JSON 映射 |

---

## 3. 视图契约

`V_LAB_ORDER` 的公开列（缺省映射按此三列）：

| 视图列名 | 内部标准列 | 用途 |
|---|---|---|
| `SPECIMEN_NO` | `specimen_no` | 标本号（条码）；查询的过滤列 |
| `ORDER_NO` | `order_no` | 申请单号；身份查对的第二种方式 |
| `PATIENT_REF` | `patient_ref` | 患者标识；与报文 `PID-3` 交叉核对 |
| `ITEM_CODES` | `test_codes` | 申请单上的项目清单；**按需**在 `LAB_SQL_COLUMNS` 里加 |

映射写法（方向固定为「**视图列名 → 内部标准列**」）：

```bash
LAB_SQL_COLUMNS={"SPECIMEN_NO":"specimen_no","ORDER_NO":"order_no","PATIENT_REF":"patient_ref"}
```

三条校验规则（任一不满足直接报明确错误，不猜列、不静默置空）：

1. 值必须是已知标准列（`specimen_no` / `order_no` / `patient_ref` / `test_codes`）；
2. 同一个标准列不能映射两次（一条数据只能有一个来源）；
3. 必须有 `specimen_no`（没有它没法按标本号查）。

---

## 4. 查询语句（参数绑定，绝不拼串）

```sql
SELECT "SPECIMEN_NO", "ORDER_NO", "PATIENT_REF"
FROM "V_LAB_ORDER"
WHERE "SPECIMEN_NO" = :specimen_no
ORDER BY "SPECIMEN_NO"
```

- 标本号走**绑定参数**（`:specimen_no`），SQL 文本里没有它的字面量。
  标本号是条码，里面出现引号是迟早的事 —— 拼串等于把只读账号之外的东西一起交出去。
- 视图名与列名按配置原样加双引号（Oracle 标识符区分大小写）。
- **恒为 `SELECT`**：非查询语句、写关键字、分号拼接的多语句、`FOR UPDATE` 加锁，
  一律在代码层被拒（错误码 `HIS_SQL_WRITE_NOT_ALLOWED`），不靠调用方自觉。

---

## 5. 错误码与处置

| 场景 | 错误码 | 中文理由（摘要） | 该谁处理 | 重试 |
|---|---|---|---|---|
| 驱动没装 | `SQL_DRIVER_MISSING` | 视图协议不可用，请改用 HTTP 协议 | 信息科装驱动 / 改走 HTTP | 否 |
| 连接串或账号没配 | `HIS_SQL_CONFIG_MISSING` | 缺只读视图连接串或账号 | 信息科补配置 | 否 |
| 凭据没给（`NJS-101`） | `HIS_SQL_CONFIG_MISSING` | 只读账号或口令没给 | 信息科补配置 | 否 |
| 连不上 | `HIS_SQL_NETWORK_ERROR` | 连不上数据库 | 信息科看网络 / 监听 | 是 |
| 查询超时 | `HIS_SQL_TIMEOUT` | 数据库查询超时 | 信息科看负载 | 是 |
| 只读账号被收权 / 口令不对 | `HIS_SQL_PERMISSION_DENIED` | 只读账号权限不足或口令不对 | 信息科申请账号 | 否 |
| 视图改名或被删 | `HIS_SQL_VIEW_NOT_FOUND` | 视图不存在或已改名 | 信息科改 `LAB_SQL_VIEW` | 否 |
| 视图列改名 | `HIS_SQL_COLUMN_MISSING` | 视图缺必需列（报差集） | 信息科改 `LAB_SQL_COLUMNS` | 否 |
| 库字符集与客户端不一致 | `HIS_SQL_CHARSET_MISMATCH` | 库字符集与客户端不一致 | 信息科对连接参数 | 否 |
| 查回多张申请单 | `HIS_SQL_ROWS_AMBIGUOUS` | 命中多条不同申请单，判歧义 | 检验科人工确认哪张单 | 否 |
| 代码层拒绝写语句 | `HIS_SQL_WRITE_NOT_ALLOWED` | 只读账号下不允许写操作 | 程序问题 | 否 |

**这一族码说的是「HIS 那边怎么了」，不是「标本与申请单对不上」。**
取数失败（超时 / 连不上 / 权限被收权 / 视图改名）一律**不产出绑定结论**，
绝不静默变成「查无此单」—— 否则组长会去核标本，而真正的原因是信息科那边的问题。

---

## 6. 驱动

`oracledb`（thin 模式，纯 JS，不需要在院内机器上装 Oracle 客户端）放在 **`optionalDependencies`**：

- 装不上**不阻断** `npm install`；
- 用到视图协议而驱动缺失时，报 `SQL_DRIVER_MISSING` 并提示「视图协议不可用，请改用 HTTP 协议」，
  **绝不静默失败**；
- 需要手动装时：`npm install oracledb`。

其他数据库（SQL Server / 达梦 / 人大金仓）只要再实现一个 `SqlExecutor`
（`execute` + `close`），业务层与查询模板一行不动。

---

## 7. 排障命令

```bash
# 视图协议自检：按标本号查申请单 → 三元绑定 → 打印结论
npm run his-sql -- --specimen-no SP-20261209-0007 \
  --order-no ORD-20261209-0007 --patient-ref PID-9999 \
  --out out/his-sql-query.json
```

退出码：

| 码 | 含义 |
|---|---|
| 0 | 绑定成立 |
| 2 | 查到了但绑不上 / 有歧义 / 取数失败 |
| 3 | 视图协议不可用（没装驱动或没配连接串）—— 请改用 HTTP 协议 |
| 1 | 用法错误（缺标本号 / 缺配置） |

落盘产物 `out/his-sql-query.json` 走字段白名单：患者标识、姓名、住院号一律不落盘。

---

## 8. 本轮实连边界（如实说明）

| 项 | 状态 |
|---|---|
| 协议实现（SQL 模板、参数绑定、列映射、只读闸门、错误归类） | **本轮真实实现** |
| Oracle thin 驱动加载与真实连接失败路径（NJS-503 → `HIS_SQL_NETWORK_ERROR`） | **本轮真机验证**（真驱动，非替身） |
| `oracledb` 驱动的查询调用链（绑定参数怎么传给驱动） | **本轮用注入式驱动替身验证**（`tests/unit/his-sql.test.ts`） |
| **真实院内 Oracle 视图**（`V_LAB_ORDER` 的真实列名、真实只读账号、真实字符集） | **本轮未实连** —— 院内凭据不可得 |

测试替身只出现在**测试数据层**（`tests/unit/his-sql.test.ts`），
产品代码保留真实协议与真实驱动边界；院内接入时按 §3 对一遍列名、按 §2 配好环境变量即可。
